import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";

import {
  FileWorkflowRunStore
} from "@future-agi/omega-core";

import {
  startMultiAgentWorkflow,
  resumeMultiAgentWorkflow,
  createGracefulShutdownController,
  APPROVAL_ID
} from "../src/orchestrator/multi-agent-workflow.mjs";
import {
  runPlannerAgent,
  PlannerValidationError
} from "../src/agents/planner-agent.mjs";
import {
  runCodingAgent,
  CodingSafetyError,
  PermissionDeniedError
} from "../src/agents/coding-agent.mjs";
import {
  runReviewerAgent,
  ReviewRejectedError
} from "../src/agents/reviewer-agent.mjs";
import {
  createMockGitHubAdapter,
  ApprovalRequiredError
} from "../src/agents/github-agent.mjs";
import { readJournal, updateTask, taskIdFor } from "../src/core/journal.mjs";
import { createEventLogger, readEvents, OBSERVABILITY_EVENTS } from "../src/core/event-log.mjs";
import { sanitizeIdSegment, isProtectedPath, detectSecretPatterns } from "../src/core/safety.mjs";

const childMode = process.argv[2];

function makeFakeGitHubToken() {
  return ["gh", "p_", "A1b2C3d4E5", "f6G7h8I9j0", "K1l2M3n4O5"].join("");
}

function makeFakeApiKey() {
  return ["sk", "-", "mock123456", "7890abcdef"].join("");
}

function buildPaths(baseDir, runId) {
  return {
    storePath: path.join(baseDir, "omega-runs.json"),
    journalPath: path.join(baseDir, "task-journal.json"),
    toolJournalPath: path.join(baseDir, `${runId}.tool-journal.jsonl`),
    runsDir: path.join(baseDir, "runs"),
    workspaceRoot: path.join(baseDir, "workspaces")
  };
}

function createPassingTestRunner(capture) {
  return async (commands, ctx) => {
    if (capture) capture.push({ commands, ctx });
    return commands.map(spec => ({
      command: "node",
      args: spec.args ?? [],
      passed: true,
      exitCode: 0,
      durationMs: 2,
      summary: "Deterministic mock test passed."
    }));
  };
}

function createMockTirion(options = {}) {
  return async (prompt, callOptions) => {
    if (options.onCall) options.onCall(prompt, callOptions);
    if (options.shouldFail) {
      throw new Error(options.errorMessage ?? "Simulated Tirion failure");
    }
    return {
      exitCode: 0,
      stdout: options.stdout ?? "Read-only inspection completed cleanly.",
      proposedChanges: options.proposedChanges ?? [
        {
          path: "src/example-safe-module.mjs",
          action: "modify",
          summary: "Add deterministic helper validation."
        }
      ],
      appliedChanges: options.appliedChanges ?? []
    };
  };
}

async function appendCounter(counterFile, name, payload = {}) {
  await fs.mkdir(path.dirname(counterFile), { recursive: true });
  await fs.appendFile(
    counterFile,
    JSON.stringify({ name, payload, at: new Date().toISOString() }) + "\n",
    "utf8"
  );
}

async function readCounters(counterFile) {
  try {
    const raw = await fs.readFile(counterFile, "utf8");
    return raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function runCrossProcessChild() {
  const [, , mode, runId, baseDir, counterFile] = process.argv;
  const paths = buildPaths(baseDir, runId);

  const tirionRunner = async (prompt, callOptions) => {
    await appendCounter(counterFile, "tirion.called", {
      phase: callOptions.phase,
      taskId: callOptions.taskId
    });
    return {
      exitCode: 0,
      stdout: "Cross-process inspection OK.",
      proposedChanges: [{ path: "src/safe-feature.mjs", action: "modify", summary: "Safe plan." }]
    };
  };

  const testRunner = async commands => {
    await appendCounter(counterFile, "tests.called", { count: commands.length });
    return commands.map(spec => ({
      command: "node",
      args: spec.args ?? [],
      passed: true,
      exitCode: 0,
      durationMs: 1,
      summary: "OK"
    }));
  };

  if (mode === "child-pause") {
    const outcome = await startMultiAgentWorkflow({
      runId,
      ...paths,
      silent: true,
      taskQueue: [{
        taskId: "task-xproc-001",
        title: "Cross-process task",
        description: "Verify completed agents do not re-execute after restart.",
        priority: "high",
        targetTests: ["tests/recovery.test.mjs"]
      }],
      breakpoints: { after: ["coding-agent"] },
      adapters: { tirionRunner, testRunner }
    });
    assert.equal(outcome.status, "waiting");
    return;
  }

  if (mode === "child-resume") {
    const outcome = await resumeMultiAgentWorkflow({
      runId,
      ...paths,
      silent: true,
      source: "multi-agent-test-resume",
      adapters: { tirionRunner, testRunner }
    });
    assert.equal(outcome.status, "waiting");
    assert.equal(outcome.pendingApprovals.length, 1);
    assert.equal(outcome.pendingApprovals[0].approvalId, APPROVAL_ID);
    return;
  }

  if (mode === "child-approve") {
    const outcome = await resumeMultiAgentWorkflow({
      runId,
      ...paths,
      silent: true,
      source: "multi-agent-test-approve",
      approval: {
        approved: true,
        approvedBy: "human-lead",
        reason: "Reviewed deterministic output and tests."
      },
      publishOnApproval: true,
      adapters: { tirionRunner, testRunner }
    });
    assert.equal(outcome.status, "succeeded");
    assert.equal(outcome.publishedReceipt?.published, true);
    assert.equal(outcome.publishedReceipt?.mock, undefined);
    assert.equal(outcome.publishedReceipt?.mode, "mock");
    assert.equal(outcome.publishedReceipt?.autoMerge, false);
    assert.equal(outcome.publishedReceipt?.externalSideEffects, false);
    return;
  }

  throw new Error(`Unknown child mode: ${mode}`);
}

function runChildProcess(mode, runId, baseDir, counterFile, testEnv) {
  const script = path.resolve("tests", "multi-agent.test.mjs");
  const result = spawnSync(
    process.execPath,
    [script, mode, runId, baseDir, counterFile],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 120000,
      windowsHide: true,
      env: { ...process.env, ...testEnv }
    }
  );
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${mode} failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`
  );
}

async function testOrderStructuredInputsAndApproval(baseDir) {
  const runId = `ma-order-${randomUUID().slice(0, 8)}`;
  const paths = buildPaths(baseDir, runId);
  const tirionCalls = [];
  const testCalls = [];
  const adapter = createMockGitHubAdapter();

  const started = await startMultiAgentWorkflow({
    runId,
    ...paths,
    silent: true,
    taskQueue: [
      {
        taskId: "task-low",
        title: "Low priority task",
        description: "Low priority maintenance inspection.",
        priority: "low"
      },
      {
        taskId: "task-high",
        title: "High priority task",
        description: "Inspect repository and prepare deterministic verification.",
        priority: "high",
        targetTests: ["tests/recovery.test.mjs"]
      }
    ],
    adapters: {
      tirionRunner: createMockTirion({
        onCall: (prompt, opts) => tirionCalls.push({ prompt, opts })
      }),
      testRunner: createPassingTestRunner(testCalls),
      githubAdapter: adapter
    }
  });

  // 1. Paused at human approval gate.
  assert.equal(started.status, "waiting");
  assert.equal(started.pendingApprovals.length, 1);
  assert.equal(started.pendingApprovals[0].approvalId, APPROVAL_ID);

  // 2. Four agents executed in exact intended order.
  const executedNodes = started.result.steps
    .filter(step => step.status === "succeeded" && step.kind === "tool")
    .map(step => step.nodeId);
  assert.deepEqual(executedNodes, ["planner", "coding-agent", "reviewer", "github-agent"]);

  const waitingStep = started.result.steps.find(step => step.nodeId === "human-approval");
  assert.equal(waitingStep?.status, "waiting");

  // 3. Structured inputs passed across every stage.
  const plannerOut = started.result.steps.find(step => step.nodeId === "planner").output.content;
  assert.equal(plannerOut.activeTask.taskId, "task-high", "Higher priority task must run first.");
  assert.equal(plannerOut.activeTask.permission, "manual");
  assert.equal(plannerOut.activeTask.readOnlyFirst, true);

  const codingStep = started.result.steps.find(step => step.nodeId === "coding-agent");
  assert.equal(codingStep.input.activeTask.taskId, "task-high");
  assert.equal(tirionCalls.length, 1);
  assert.equal(tirionCalls[0].opts.phase, "read-only-inspection");
  assert.equal(tirionCalls[0].opts.access, "manual");
  assert.ok(tirionCalls[0].opts.cwd.startsWith(paths.workspaceRoot));

  const reviewerStep = started.result.steps.find(step => step.nodeId === "reviewer");
  assert.equal(reviewerStep.input.taskId, "task-high");
  assert.equal(reviewerStep.input.workspace.isolated, true);
  assert.equal(reviewerStep.input.inspection.readOnly, true);
  assert.equal(testCalls.length, 1);

  const githubStep = started.result.steps.find(step => step.nodeId === "github-agent");
  assert.equal(githubStep.input.approved, true);
  assert.equal(githubStep.input.verdict, "passed");
  assert.equal(githubStep.input.validationExecuted, true);

  const prepared = githubStep.output.content;
  assert.equal(prepared.published, false);
  assert.equal(prepared.merged, false);
  assert.equal(prepared.autoMerge, false);
  assert.equal(prepared.externalSideEffects, false);
  assert.equal(prepared.humanApprovalRequired, true);

  // 4. Direct publish without approval MUST be rejected.
  await assert.rejects(
    () => adapter.publish(prepared),
    error => error instanceof ApprovalRequiredError
  );

  // 5. Approval unlocks mock publication only (no auto-merge).
  const approved = await resumeMultiAgentWorkflow({
    runId,
    ...paths,
    silent: true,
    approval: { approved: true, approvedBy: "manoj", reason: "Checks verified." },
    publishOnApproval: true,
    adapters: { githubAdapter: adapter }
  });
  assert.equal(approved.status, "succeeded");
  assert.equal(approved.publishedReceipt?.published, true);
  assert.equal(approved.publishedReceipt?.merged, false);
  assert.equal(approved.publishedReceipt?.autoMerge, false);
  assert.equal(approved.publishedReceipt?.externalSideEffects, false);

  const events = await readEvents(runId, { runsDir: paths.runsDir });
  const startedEvent = events.find(item => item.event === "workflow.started");
  assert.equal(startedEvent?.data?.workflowId, "nightowl-multi-agent-v1");
  const eventNames = events.map(item => item.event);
  for (const name of [
    "agent.started",
    "agent.completed",
    "task.assigned",
    "review.passed",
    "github.prepared",
    "workflow.resumed"
  ]) {
    assert.ok(eventNames.includes(name), `Missing expected event: ${name}`);
  }

  const orderJournal = await readJournal({ journalPath: paths.journalPath });
  assert.equal(orderJournal.tasks["task-high"]?.status, "completed");
  assert.equal(orderJournal.tasks["task-high"]?.attempts, 1);

  console.log("PASS 1 & 2: Four agents execute in order with exact structured inputs.");
  return { completedTaskId: "task-high", sharedJournalPath: paths.journalPath };
}

async function testCrossProcessRestart(baseDir, testEnv) {
  const runId = `ma-xproc-${randomUUID().slice(0, 8)}`;
  const counterFile = path.join(baseDir, `${runId}.counters.jsonl`);
  const paths = buildPaths(baseDir, runId);

  runChildProcess("child-pause", runId, baseDir, counterFile, testEnv);

  const store = new FileWorkflowRunStore(paths.storePath);
  const afterPause = [...(await store.readRecords()).values()].find(
    record => record.metadata?.threadId === runId
  );
  assert.ok(afterPause, "Waiting checkpoint was not persisted.");
  assert.equal(afterPause.status, "waiting");

  runChildProcess("child-resume", runId, baseDir, counterFile, testEnv);
  runChildProcess("child-approve", runId, baseDir, counterFile, testEnv);

  const events = await readEvents(runId, { runsDir: paths.runsDir });
  const completedCount = agent => events.filter(
    item => item.event === "agent.completed" && item.agent === agent
  ).length;

  assert.equal(completedCount("planner"), 1, "Planner executed more than once across restart.");
  assert.equal(completedCount("coding-agent"), 1, "Coding Agent executed more than once across restart.");
  assert.equal(completedCount("reviewer"), 1, "Reviewer executed more than once across restart.");
  assert.equal(completedCount("github-agent"), 1, "GitHub Agent executed more than once across restart.");

  const counters = await readCounters(counterFile);
  assert.equal(counters.filter(item => item.name === "tirion.called").length, 1);
  assert.equal(counters.filter(item => item.name === "tests.called").length, 1);
  assert.ok(events.some(item => item.event === "workflow.resumed"));

  console.log("PASS 3: Completed agents are not re-executed across separate Node processes.");
}

async function testFailuresAndSafety(baseDir) {
  // 4a. Coding Agent throws -> failed, NOT completed; downstream never runs.
  const failRunId = `ma-fail-coding-${randomUUID().slice(0, 8)}`;
  const failPaths = buildPaths(baseDir, failRunId);
  const failedCoding = await startMultiAgentWorkflow({
    runId: failRunId,
    ...failPaths,
    silent: true,
    taskQueue: [{
      taskId: "task-fail-coding",
      title: "Failing coding task",
      description: "Verify coding failures are never marked completed."
    }],
    adapters: {
      tirionRunner: createMockTirion({ shouldFail: true, errorMessage: "Synthetic worker crash" }),
      testRunner: createPassingTestRunner()
    }
  });
  assert.equal(failedCoding.status, "failed");
  const journalAfterCodingFail = await readJournal({ journalPath: failPaths.journalPath });
  const codingStageKey = await taskIdFor(failRunId, "coding-agent");
  assert.equal(journalAfterCodingFail.tasks[codingStageKey]?.status, "failed");
  assert.equal(journalAfterCodingFail.tasks["task-fail-coding"]?.status, "failed");
  assert.equal(journalAfterCodingFail.tasks["task-fail-coding"]?.attempts, 1);
  assert.ok(!failedCoding.result.steps.some(step => step.nodeId === "reviewer"));
  assert.ok(!failedCoding.result.steps.some(step => step.nodeId === "github-agent"));

  // 4b. Reviewer fails automated test -> review.failed, NOT completed, GitHub Agent skipped.
  const revFailRunId = `ma-fail-review-${randomUUID().slice(0, 8)}`;
  const revFailPaths = buildPaths(baseDir, revFailRunId);
  const failedReview = await startMultiAgentWorkflow({
    runId: revFailRunId,
    ...revFailPaths,
    silent: true,
    taskQueue: [{
      taskId: "task-fail-review",
      title: "Failing review task",
      description: "Verify failed tests block approval and GitHub metadata."
    }],
    adapters: {
      tirionRunner: createMockTirion(),
      testRunner: async commands => commands.map(spec => ({
        command: "node",
        args: spec.args ?? [],
        passed: false,
        exitCode: 1,
        durationMs: 3,
        summary: "Assertion failed."
      }))
    }
  });
  assert.equal(failedReview.status, "failed");
  const revJournal = await readJournal({ journalPath: revFailPaths.journalPath });
  const revStageKey = await taskIdFor(revFailRunId, "reviewer");
  assert.equal(revJournal.tasks[revStageKey]?.status, "failed");
  assert.equal(revJournal.tasks["task-fail-review"]?.status, "failed");
  assert.equal(revJournal.tasks["task-fail-review"]?.attempts, 1);
  assert.ok(!failedReview.result.steps.some(step => step.nodeId === "github-agent"));
  const revEvents = await readEvents(revFailRunId, { runsDir: revFailPaths.runsDir });
  assert.ok(revEvents.some(item => item.event === "review.failed"));
  assert.ok(revEvents.some(item => item.event === "agent.failed"));

  // 4c. Reviewer rejects zero tests executed (never claims approval without validation).
  await assert.rejects(
    () => runReviewerAgent(
      {
        runId: "r-notests",
        taskId: "t-notests",
        workspace: { path: path.join(baseDir, "ws-isolated"), isolated: true },
        inspection: { performed: true, readOnly: true },
        proposedChanges: [],
        appliedChanges: []
      },
      { testRunner: async () => [] }
    ),
    error => error instanceof ReviewRejectedError
  );

  // 4d. Reviewer rejects protected path and secret patterns.
  const fakeSecret = makeFakeGitHubToken();
  await assert.rejects(
    () => runReviewerAgent(
      {
        runId: "r-unsafe",
        taskId: "t-unsafe",
        workspace: { path: path.join(baseDir, "ws-isolated"), isolated: true },
        inspection: { performed: true, readOnly: true },
        proposedChanges: [{ path: ".env", action: "modify", summary: `leak ${fakeSecret}` }],
        appliedChanges: []
      },
      { testRunner: createPassingTestRunner() }
    ),
    error => error instanceof ReviewRejectedError
      && error.review.checks.protectedPathsClean === false
      && error.review.checks.secretsFree === false
  );

  // 4e. Coding Agent refuses unapproved modification and protected paths.
  await assert.rejects(
    () => runCodingAgent(
      {
        runId: "r-perm",
        taskId: "t-perm",
        description: "Try modifying without permission.",
        requestModification: true
      },
      { workspaceRoot: path.join(baseDir, "ws"), tirionRunner: createMockTirion() }
    ),
    error => error instanceof PermissionDeniedError
  );

  await assert.rejects(
    () => runCodingAgent(
      {
        runId: "r-prot",
        taskId: "t-prot",
        description: "Try touching protected workflow config.",
        targetPaths: [".github/workflows/quality.yml"]
      },
      { workspaceRoot: path.join(baseDir, "ws"), tirionRunner: createMockTirion() }
    ),
    error => error instanceof CodingSafetyError
  );

  // 4f. Retryable transient error increments attempts and succeeds.
  const retryRunId = `ma-retry-${randomUUID().slice(0, 8)}`;
  const retryPaths = buildPaths(baseDir, retryRunId);
  let codingAttempts = 0;
  const retried = await startMultiAgentWorkflow({
    runId: retryRunId,
    ...retryPaths,
    silent: true,
    retry: { maxAttempts: 2, backoffMs: 5 },
    taskQueue: [{
      taskId: "task-retry-001",
      title: "Transient retry task",
      description: "Verify transient failure retries safely."
    }],
    adapters: {
      tirionRunner: async () => {
        codingAttempts += 1;
        if (codingAttempts === 1) throw new Error("Transient ETIMEDOUT");
        return { exitCode: 0, stdout: "Recovered on attempt 2", proposedChanges: [] };
      },
      testRunner: createPassingTestRunner()
    }
  });
  assert.equal(retried.status, "waiting");
  assert.equal(codingAttempts, 2);
  const retryJournal = await readJournal({ journalPath: retryPaths.journalPath });
  assert.equal(retryJournal.tasks["task-retry-001"]?.status, "awaiting_approval");
  assert.equal(retryJournal.tasks["task-retry-001"]?.attempts, 2);
  const retryEvents = await readEvents(retryRunId, { runsDir: retryPaths.runsDir });
  assert.ok(retryEvents.some(item => item.event === "agent.retrying"));

  console.log("PASS 4: Failed and unsafe stages are rejected, never marked completed, and retries are logged.");
}

async function testDuplicatesAndDeduplication(baseDir) {
  const runId = `ma-dup-${randomUUID().slice(0, 8)}`;
  const paths = buildPaths(baseDir, runId);
  const journalOptions = { journalPath: paths.journalPath };
  const logger = createEventLogger(runId, { runsDir: paths.runsDir, silent: true });

  await updateTask("task-already-done", { id: "task-already-done", status: "completed" }, journalOptions);

  // 5a. Deduplicate duplicates in queue and already-completed journal tasks.
  const plan = await runPlannerAgent(
    {
      runId,
      duplicatePolicy: "deduplicate",
      taskQueue: [
        { taskId: "task-dup-1", title: "First", description: "First copy of duplicate task." },
        { taskId: "task-dup-1", title: "Second", description: "Duplicate copy in same batch." },
        { taskId: "task-already-done", title: "Old", description: "Already finished earlier." }
      ]
    },
    { logger, journalOptions }
  );
  assert.equal(plan.assignedCount, 1);
  assert.equal(plan.skippedCount, 2);
  const events = await readEvents(runId, { runsDir: paths.runsDir });
  assert.equal(events.filter(item => item.event === "task.skipped").length, 2);

  // 5b. Reject mode throws on duplicate IDs.
  await assert.rejects(
    () => runPlannerAgent(
      {
        runId: `${runId}-reject`,
        duplicatePolicy: "reject",
        taskQueue: [
          { taskId: "task-dup-reject", title: "One", description: "First duplicate entry." },
          { taskId: "task-dup-reject", title: "Two", description: "Second duplicate entry." }
        ]
      },
      { logger, journalOptions }
    ),
    error => error instanceof PlannerValidationError && error.code === "duplicate_task_id"
  );

  // 5c. Workflow fallback skips coding/review/github when all tasks are already completed.
  const allSkipOutcome = await startMultiAgentWorkflow({
    runId: `ma-allskip-${randomUUID().slice(0, 8)}`,
    ...paths,
    silent: true,
    taskQueue: [{
      taskId: "task-already-done",
      title: "Already done",
      description: "Must not execute downstream agents."
    }],
    adapters: {
      tirionRunner: () => { throw new Error("Tirion must not run for already completed task."); },
      testRunner: () => { throw new Error("Tests must not run for already completed task."); }
    }
  });
  assert.equal(allSkipOutcome.status, "succeeded");
  assert.ok(!allSkipOutcome.result.steps.some(step => step.nodeId === "coding-agent"));

  console.log("PASS 5: Duplicate task IDs are safely deduplicated and rejected under strict policy.");
}

async function testHumanApprovalRejection(baseDir) {
  const runId = `ma-reject-${randomUUID().slice(0, 8)}`;
  const paths = buildPaths(baseDir, runId);
  const adapter = createMockGitHubAdapter();

  const paused = await startMultiAgentWorkflow({
    runId,
    ...paths,
    silent: true,
    taskQueue: [{
      taskId: "task-reject-gate",
      title: "Rejection gate test",
      description: "Verify rejecting human approval blocks publication."
    }],
    adapters: {
      tirionRunner: createMockTirion(),
      testRunner: createPassingTestRunner(),
      githubAdapter: adapter
    }
  });
  assert.equal(paused.status, "waiting");

  const rejected = await resumeMultiAgentWorkflow({
    runId,
    ...paths,
    silent: true,
    approval: { approved: false, reason: "Needs additional security check." },
    publishOnApproval: true,
    adapters: { githubAdapter: adapter }
  });
  assert.equal(rejected.status, "failed");
  assert.equal(rejected.publishedReceipt, null);
  assert.equal(adapter.snapshot().publishedRecords.length, 0);

  const rejectEvents = await readEvents(runId, { runsDir: paths.runsDir });
  assert.ok(rejectEvents.some(item => item.event === "workflow.approval.rejected"));
  const rejectJournal = await readJournal({ journalPath: paths.journalPath });
  assert.equal(rejectJournal.tasks["task-reject-gate"]?.status, "failed");
  assert.equal(rejectJournal.tasks["task-reject-gate"]?.attempts, 1);

  console.log("PASS 6: Human approval rejection stops the workflow and blocks publication.");
}

async function testGracefulShutdownAndSecretRedaction(baseDir) {
  const runId = `ma-drain-${randomUUID().slice(0, 8)}`;
  const paths = buildPaths(baseDir, runId);
  const shutdown = createGracefulShutdownController();
  let plannerRuns = 0;

  const logger = createEventLogger(runId, { runsDir: paths.runsDir, silent: true });
  const fakeGh = makeFakeGitHubToken();
  const fakeSk = makeFakeApiKey();
  await logger.emit("agent.started", {
    apiKey: fakeSk,
    note: `token=${fakeGh}`,
    authorization: `Bearer ${fakeGh}`
  });

  const rawLog = await fs.readFile(logger.logFile, "utf8");
  assert.ok(!rawLog.includes(fakeGh), "Secret GitHub token leaked into event log!");
  assert.ok(!rawLog.includes(fakeSk), "Secret API key leaked into event log!");
  assert.ok(rawLog.includes("[REDACTED]"));

  const drained = await startMultiAgentWorkflow({
    runId,
    ...paths,
    silent: true,
    drain: shutdown.signal,
    taskQueue: [{
      taskId: "task-drain-001",
      title: "Graceful drain task",
      description: "Verify graceful shutdown drains superstep and resumes cleanly."
    }],
    adapters: {
      tirionRunner: async () => {
        plannerRuns += 1;
        shutdown.requestShutdown("test_drain");
        return { exitCode: 0, stdout: "Inspection before drain.", proposedChanges: [] };
      },
      testRunner: createPassingTestRunner()
    }
  });
  assert.equal(drained.status, "waiting");
  assert.equal(drained.pendingApprovals.length, 0, "Should pause from drain before approval gate.");

  const resumed = await resumeMultiAgentWorkflow({
    runId,
    ...paths,
    silent: true,
    adapters: {
      tirionRunner: () => { throw new Error("Coding Agent must not re-run after drain resume."); },
      testRunner: createPassingTestRunner()
    }
  });
  assert.equal(resumed.status, "waiting");
  assert.equal(resumed.pendingApprovals.length, 1);
  assert.equal(plannerRuns, 1);

  const drainedEvents = await readEvents(runId, { runsDir: paths.runsDir });
  assert.ok(drainedEvents.some(item => item.event === "workflow.shutdown"));
  assert.ok(drainedEvents.some(item => item.event === "workflow.resumed"));

  console.log("PASS 7 & 8: Secret redaction and graceful shutdown/resumption verified.");
}

if (childMode && childMode.startsWith("child-")) {
  try {
    await runCrossProcessChild();
  } catch (error) {
    console.error("\nMULTI-AGENT CHILD PROCESS FAILED:");
    console.error(error);
    process.exitCode = 1;
  }
} else {
  let baseDir;
  let testEnv;
  let originalOmegaHome;
  let originalStoreKey;

  before(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightowl-phase1-"));
    const omegaHome = path.join(baseDir, "omega-home");
    await fs.mkdir(omegaHome, { recursive: true });
    originalOmegaHome = process.env.OMEGA_HOME;
    originalStoreKey = process.env.OMEGA_STORE_KEY;
    const ephemeralStoreKey = originalStoreKey || randomBytes(32).toString("base64");
    testEnv = { OMEGA_HOME: omegaHome, OMEGA_STORE_KEY: ephemeralStoreKey };
    process.env.OMEGA_HOME = omegaHome;
    process.env.OMEGA_STORE_KEY = ephemeralStoreKey;
    console.log("\n=== NIGHTOWL PHASE 1 MULTI-AGENT TEST SUITE ===");
  });

  after(async () => {
    if (originalOmegaHome === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = originalOmegaHome;
    }
    if (originalStoreKey === undefined) {
      delete process.env.OMEGA_STORE_KEY;
    } else {
      process.env.OMEGA_STORE_KEY = originalStoreKey;
    }
    if (baseDir) {
      await fs.rm(baseDir, { recursive: true, force: true });
    }
  });

  test("four agents execute in order with exact structured inputs and human approval", async () => {
    await testOrderStructuredInputsAndApproval(baseDir);
  });

  test("completed agents are not re-executed across separate Node processes", async () => {
    await testCrossProcessRestart(baseDir, testEnv);
  });

  test("failed and unsafe stages are rejected, never marked completed, and retries are logged", async () => {
    await testFailuresAndSafety(baseDir);
  });

  test("duplicate task IDs are safely deduplicated and rejected under strict policy", async () => {
    await testDuplicatesAndDeduplication(baseDir);
  });

  test("human approval rejection stops workflow and blocks publication", async () => {
    await testHumanApprovalRejection(baseDir);
  });

  test("secret redaction and graceful shutdown/resumption work cleanly", async () => {
    await testGracefulShutdownAndSecretRedaction(baseDir);
  });

  test("sanitizeIdSegment handles long dash runs linearly and safety checks remain intact", () => {
    assert.equal(sanitizeIdSegment("--NightOwl_Task 01--"), "nightowl-task-01");
    assert.equal(sanitizeIdSegment("---", "fallback"), "fallback");
    const started = performance.now();
    assert.equal(sanitizeIdSegment(`${"-".repeat(60000)}a`), "a");
    assert.ok(performance.now() - started < 500, "sanitizeIdSegment should run in linear time.");
    assert.equal(isProtectedPath(".env"), true);
    assert.equal(isProtectedPath(".github/workflows/quality.yml"), true);
    assert.equal(isProtectedPath("src/safe-module.mjs"), false);
    assert.ok(detectSecretPatterns(makeFakeGitHubToken()).includes("github_classic_token"));
  });

  test("all 9 required JSONL observability events are emitted", async () => {
    const runsRoot = path.join(baseDir, "runs");
    const runDirs = await fs.readdir(runsRoot);
    const seen = new Set();
    for (const dir of runDirs) {
      const items = await readEvents(dir, { runsDir: runsRoot });
      for (const item of items) seen.add(item.event);
    }
    for (const required of OBSERVABILITY_EVENTS) {
      assert.ok(seen.has(required), `Required observability event never emitted: ${required}`);
    }
    console.log("PASS: All 9 required JSONL observability events verified.");
    console.log("\nALL MULTI-AGENT PHASE 1 TESTS PASSED.");
  });
}
