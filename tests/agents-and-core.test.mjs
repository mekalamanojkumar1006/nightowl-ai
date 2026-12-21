import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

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
  runDefaultTestRunner,
  ReviewRejectedError
} from "../src/agents/reviewer-agent.mjs";
import {
  runGitHubAgent,
  createMockGitHubAdapter,
  ApprovalRequiredError
} from "../src/agents/github-agent.mjs";
import {
  createEventLogger,
  readEvents,
  resolveEventLogPath
} from "../src/core/event-log.mjs";
import {
  recordReceipt,
  getReceipt,
  getTask,
  stableTaskId
} from "../src/core/journal.mjs";
import {
  isPathTraversal,
  isProtectedPath,
  resolveIsolatedWorkspace,
  redactSecrets,
  sanitizeErrorMessage
} from "../src/core/safety.mjs";
import {
  startMultiAgentWorkflow,
  resumeMultiAgentWorkflow,
  readWorkflowRunRecord
} from "../src/orchestrator/multi-agent-workflow.mjs";
import { runTirion } from "../src/integrations/tirion.mjs";

let baseDir;
let testEnv;
let originalOmegaHome;
let originalStoreKey;

function makeDynamicToken() {
  return ["gh", "p_", "Z9y8X7w6V5", "u4T3s2R1q0", "P9o8N7m6L5"].join("");
}

function makePaths(subDir, runId) {
  const dir = path.join(baseDir, subDir);
  return {
    storePath: path.join(dir, "omega-runs.json"),
    journalPath: path.join(dir, "task-journal.json"),
    toolJournalPath: path.join(dir, `${runId}.tool-journal.jsonl`),
    runsDir: path.join(dir, "runs"),
    workspaceRoot: path.join(dir, "workspaces")
  };
}

before(async () => {
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightowl-edges-"));
  const omegaHome = path.join(baseDir, "omega-home");
  await fs.mkdir(omegaHome, { recursive: true });
  originalOmegaHome = process.env.OMEGA_HOME;
  originalStoreKey = process.env.OMEGA_STORE_KEY;
  const ephemeralStoreKey = originalStoreKey || randomBytes(32).toString("base64");
  testEnv = { ...process.env, OMEGA_HOME: omegaHome, OMEGA_STORE_KEY: ephemeralStoreKey };
  process.env.OMEGA_HOME = omegaHome;
  process.env.OMEGA_STORE_KEY = ephemeralStoreKey;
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

test("planner validates queue structure, priorities, task IDs, target paths, and tie-breaking", async () => {
  const p = makePaths("planner-edges", "plan-1");
  const journalOptions = { journalPath: p.journalPath };
  const logger = createEventLogger("plan-1", { runsDir: p.runsDir, silent: true });

  await assert.rejects(() => runPlannerAgent(null, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "../bad", taskQueue: [{ description: "valid task" }] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", duplicatePolicy: "ignore", taskQueue: [{ description: "valid task" }] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [null] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [{ description: "no" }] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [{ description: "valid task", priority: "urgent" }] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [{ taskId: "bad id!", description: "valid task" }] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [{ description: "valid task", targetPaths: "src/a.mjs" }] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [{ description: "valid task", targetPaths: ["   "] }] }, { logger, journalOptions }), PlannerValidationError);
  await assert.rejects(() => runPlannerAgent({ runId: "p1", taskQueue: [{ description: "valid task", targetPaths: [".env.local"] }] }, { logger, journalOptions }), PlannerValidationError);

  const plan = await runPlannerAgent({
    runId: "plan-1",
    taskQueue: [
      { description: "Auto ID task without explicit priority or id", targetPaths: ["src/safe.mjs"] },
      { taskId: "task-crit", title: "Critical", description: "Critical safety check", priority: "critical", targetPaths: ["src/other.mjs"] },
      { description: "Second medium task", priority: "medium" }
    ]
  }, { logger, journalOptions });

  assert.equal(plan.assignedCount, 3);
  assert.equal(plan.tasks[0].taskId, "task-crit");
  assert.equal(plan.tasks[1].priority, "medium");
  assert.equal(plan.tasks[1].taskId, stableTaskId("Auto ID task without explicit priority or id|Auto ID task without explicit priority or id"));
  assert.equal(plan.tasks[2].priority, "medium");
});

test("coding agent enforces contract fields, safe changes, and explicit modification permission", async () => {
  const wsRoot = path.join(baseDir, "coding-ws");

  await assert.rejects(() => runCodingAgent(null, { workspaceRoot: wsRoot }), CodingSafetyError);
  await assert.rejects(() => runCodingAgent({ taskId: "t1", description: "Missing run id" }, { workspaceRoot: wsRoot }), CodingSafetyError);
  await assert.rejects(() => runCodingAgent({ runId: "r1", description: "Missing task id" }, { workspaceRoot: wsRoot }), CodingSafetyError);
  await assert.rejects(() => runCodingAgent({ runId: "r1", taskId: "t1" }, { workspaceRoot: wsRoot }), CodingSafetyError);

  await assert.rejects(
    () => runCodingAgent(
      { runId: "r1", taskId: "t1", description: "Bad change entry" },
      {
        workspaceRoot: wsRoot,
        tirionRunner: async () => ({ stdout: "ok", proposedChanges: [null] })
      }
    ),
    CodingSafetyError
  );

  await assert.rejects(
    () => runCodingAgent(
      { runId: "r1", taskId: "t1", description: "Protected proposed change" },
      {
        workspaceRoot: wsRoot,
        tirionRunner: async () => ({ stdout: "ok", proposedChanges: [{ path: "package.json", action: "modify" }] })
      }
    ),
    CodingSafetyError
  );

  const secret = makeDynamicToken();
  await assert.rejects(
    () => runCodingAgent(
      { runId: "r1", taskId: "t1", description: "Secret in diff" },
      {
        workspaceRoot: wsRoot,
        tirionRunner: async () => ({
          stdout: "ok",
          proposedChanges: [{ path: "src/ok.mjs", action: "modify", diff: `+ ${secret}` }]
        })
      }
    ),
    CodingSafetyError
  );

  await assert.rejects(
    () => runCodingAgent(
      { runId: "r1", taskId: "t1", description: "Incomplete permission", requestModification: true },
      {
        workspaceRoot: wsRoot,
        modificationPermission: { granted: true, grantedBy: "alice" },
        tirionRunner: async () => ({ output: "read only ok" })
      }
    ),
    PermissionDeniedError
  );

  const phases = [];
  const modified = await runCodingAgent(
    {
      runId: "r1",
      taskId: "t-approved",
      description: "Approved isolated implementation.",
      requestModification: true,
      targetPaths: ["src/safe-helper.mjs"]
    },
    {
      workspaceRoot: wsRoot,
      modificationPermission: {
        granted: true,
        grantedBy: "manoj",
        reason: "Approved isolated test edit."
      },
      tirionRunner: async (prompt, opts) => {
        phases.push(opts.phase);
        if (opts.phase === "read-only-inspection") {
          return { output: "Inspected cleanly.", proposedChanges: [] };
        }
        return {
          stdout: "Applied approved change.",
          proposedChanges: [{ path: "src/safe-helper.mjs", action: "modify", summary: "Added guard.", diff: "+ export const ok = true;" }],
          appliedChanges: [{ path: "src/safe-helper.mjs", action: "modify", summary: "Applied." }]
        };
      }
    }
  );

  assert.deepEqual(phases, ["read-only-inspection", "implementation"]);
  assert.equal(modified.permission.modificationGranted, true);
  assert.equal(modified.permission.grantedBy, "manoj");
  assert.equal(modified.appliedChanges.length, 1);
  assert.equal(modified.proposedChanges.length, 1);
});

test("reviewer agent validates inputs, safety rules, and default test runner behavior", async () => {
  await assert.rejects(() => runReviewerAgent(null), Error);

  await assert.rejects(
    () => runReviewerAgent(
      {
        runId: "rev-1",
        taskId: "t-1",
        workspace: { path: process.cwd(), isolated: false },
        inspection: { performed: false, readOnly: false },
        permission: { modificationGranted: false },
        proposedChanges: [],
        appliedChanges: [{ path: "src/unapproved.mjs", action: "modify" }],
        rawOutputSummary: `leaked ${makeDynamicToken()}`
      },
      { testRunner: async () => [{ command: "node", args: [], passed: true, exitCode: 0, durationMs: 1, summary: "ok" }] }
    ),
    error => error instanceof ReviewRejectedError
      && error.review.checks.workspaceIsolated === false
      && error.review.checks.inspectionCompleted === false
      && error.review.checks.secretsFree === false
  );

  const passScript = path.join(baseDir, "pass-check.mjs");
  const failScript = path.join(baseDir, "fail-check.mjs");
  const slowScript = path.join(baseDir, "slow-check.mjs");
  await fs.writeFile(passScript, "console.log('EDGE_PASS');\n", "utf8");
  await fs.writeFile(failScript, "console.error('EDGE_FAIL'); process.exit(2);\n", "utf8");
  await fs.writeFile(slowScript, "setTimeout(() => {}, 5000);\n", "utf8");

  const results = await runDefaultTestRunner([
    { command: process.execPath, args: [passScript] },
    { command: process.execPath, args: [failScript] },
    { command: "disallowed-shell", args: ["echo"] }
  ]);
  assert.equal(results[0].passed, true);
  assert.equal(results[0].exitCode, 0);
  assert.equal(results[1].passed, false);
  assert.equal(results[1].exitCode, 2);
  assert.equal(results[2].passed, false);
  assert.equal(results[2].exitCode, 126);

  const timedOut = await runDefaultTestRunner(
    [{ command: process.execPath, args: [slowScript] }],
    { timeoutMs: 80 }
  );
  assert.equal(timedOut[0].passed, false);
  assert.equal(timedOut[0].exitCode, 124);
});

test("github agent refuses unvalidated reviews, checks runId match, and snapshots mock adapter", async () => {
  const adapter = createMockGitHubAdapter();

  await assert.rejects(
    () => runGitHubAgent({ runId: "g1", taskId: "t1", approved: false, verdict: "rejected", validationExecuted: true }, { githubAdapter: adapter }),
    ApprovalRequiredError
  );

  const prepared = await runGitHubAgent(
    {
      runId: "g1",
      taskId: "t1",
      approved: true,
      verdict: "passed",
      validationExecuted: true,
      tests: [{ command: "node", args: ["t.mjs"], passed: true, exitCode: 0 }],
      checks: { workspaceIsolated: true, protectedPathsClean: true, secretsFree: true },
      taskContract: { title: "Edge PR", description: "Prepare PR safely." }
    },
    { githubAdapter: adapter, baseBranch: "develop" }
  );
  assert.equal(prepared.branch.baseBranch, "develop");
  assert.equal(prepared.published, false);

  await assert.rejects(
    () => adapter.publish(prepared, {
      runId: "different-run",
      approvalId: "github-publish-approval",
      approved: true,
      approvedBy: "manoj"
    }),
    ApprovalRequiredError
  );

  const snap = adapter.snapshot();
  assert.equal(snap.preparedBranches.length, 1);
  assert.equal(snap.preparedPullRequests.length, 1);
  assert.equal(snap.publishedRecords.length, 0);
});

test("safety, event-log, and journal helpers handle boundary and error cases", async () => {
  assert.equal(isPathTraversal(""), true);
  assert.equal(isPathTraversal("a\0b"), true);
  assert.equal(isPathTraversal("C:\\Windows\\System32"), true);
  assert.equal(isPathTraversal("../secret"), true);
  assert.equal(isProtectedPath(""), true);
  assert.throws(() => resolveIsolatedWorkspace("", "r1", "t1"));

  const circular = { safe: "ok" };
  circular.self = circular;
  let deep = { leaf: "end" };
  for (let i = 0; i < 16; i += 1) {
    deep = { nested: deep };
  }
  const redacted = redactSecrets({ circular, deep, list: ["plain", makeDynamicToken()], apiKey: "abc" });
  assert.equal(redacted.circular.self, "[CIRCULAR]");
  assert.equal(redacted.apiKey, "[REDACTED]");
  assert.equal(redacted.list[1], "[REDACTED]");
  assert.ok(JSON.stringify(redacted.deep).includes("[TRUNCATED]"));
  assert.equal(sanitizeErrorMessage(`failed with ${makeDynamicToken()}`), "failed with [REDACTED]");

  assert.throws(() => resolveEventLogPath(""));
  assert.throws(() => resolveEventLogPath("../escape"));
  const p = makePaths("log-edges", "ev-1");
  const logger = createEventLogger("ev-1", { runsDir: p.runsDir, silent: true });
  await assert.rejects(() => logger.emit(""), Error);
  assert.deepEqual(await readEvents("non-existent-run", { runsDir: p.runsDir }), []);

  const jOpts = { journalPath: p.journalPath };
  await recordReceipt("rcpt-1", { status: "completed", result: { ok: true } }, jOpts);
  assert.deepEqual((await getReceipt("rcpt-1", jOpts)).result, { ok: true });
  assert.equal(await getTask("missing-task", jOpts), undefined);
  await assert.rejects(
    () => recordReceipt("rcpt-1", { status: "failed", error: "bad overwrite" }, jOpts),
    Error
  );
});

test("orchestrator validates resume arguments, replays receipts, and reads records", async () => {
  const p = makePaths("orch-edges", "orch-1");
  await assert.rejects(() => resumeMultiAgentWorkflow({}), Error);
  await assert.rejects(() => resumeMultiAgentWorkflow({ runId: "missing", ...p }), Error);

  const started = await startMultiAgentWorkflow({
    runId: "orch-1",
    ...p,
    silent: true,
    taskQueue: [{ taskId: "task-orch-edge", title: "Edge", description: "Check resume validation errors." }],
    adapters: {
      tirionRunner: async () => ({ exitCode: 0, stdout: "ok", proposedChanges: [] }),
      testRunner: async cmds => cmds.map(c => ({ command: "node", args: c.args ?? [], passed: true, exitCode: 0, durationMs: 1, summary: "ok" }))
    }
  });
  assert.equal(started.status, "waiting");
  assert.ok(await readWorkflowRunRecord("orch-1", p.storePath));

  await assert.rejects(() => resumeMultiAgentWorkflow({ runId: "orch-1", ...p, silent: true, approval: {} }), Error);
  await assert.rejects(() => resumeMultiAgentWorkflow({ runId: "orch-1", ...p, silent: true, approval: { approved: false, reason: "  " } }), Error);

  const approved = await resumeMultiAgentWorkflow({
    runId: "orch-1",
    ...p,
    silent: true,
    approval: { approved: true, approvedBy: "manoj", reason: "ok" }
  });
  assert.equal(approved.status, "succeeded");
  await assert.rejects(() => resumeMultiAgentWorkflow({ runId: "orch-1", ...p, silent: true }), Error);

  // Re-running same runId replays completed stage receipts without invoking workers again.
  const replayed = await startMultiAgentWorkflow({
    runId: "orch-1",
    ...p,
    silent: true,
    taskQueue: [{ taskId: "task-orch-edge", title: "Edge", description: "Check resume validation errors." }],
    adapters: {
      tirionRunner: () => { throw new Error("Should replay receipt, not execute."); },
      testRunner: () => { throw new Error("Should replay receipt, not execute."); }
    }
  });
  assert.equal(replayed.status, "waiting");
  const events = await readEvents("orch-1", { runsDir: p.runsDir });
  assert.ok(events.some(item => item.event === "task.skipped" && item.data?.reason === "idempotency_receipt_replayed"));
});

test("multi-agent CLI covers mock start, approve, reject, and error paths in isolated temp cwd", async () => {
  const cliScript = path.resolve("src", "multi-agent.mjs");
  const cliCwd = path.join(baseDir, "cli-cwd");
  await fs.mkdir(cliCwd, { recursive: true });

  const runCli = args => spawnSync(process.execPath, [cliScript, ...args], {
    cwd: cliCwd,
    env: testEnv,
    encoding: "utf8",
    timeout: 60000,
    windowsHide: true
  });

  const startRes = runCli(["start", "--mock", "--run-id", "cli-approve-run", "--task", "Inspect CLI flow.", "--priority", "high"]);
  assert.equal(startRes.status, 0, `${startRes.stdout}\n${startRes.stderr}`);
  assert.equal(JSON.parse(startRes.stdout.slice(startRes.stdout.indexOf("{"))).status, "waiting");

  const approveRes = runCli(["approve", "cli-approve-run", "--mock", "--approver", "cli-user", "--reason", "Verified.", "--publish-mock"]);
  assert.equal(approveRes.status, 0, `${approveRes.stdout}\n${approveRes.stderr}`);
  const approvedJson = JSON.parse(approveRes.stdout.slice(approveRes.stdout.indexOf("{")));
  assert.equal(approvedJson.status, "succeeded");
  assert.equal(approvedJson.published, true);
  assert.equal(approvedJson.autoMerge, false);

  const rejectStart = runCli(["start", "--mock", "--run-id", "cli-reject-run", "--task", "Inspect rejection flow."]);
  assert.equal(rejectStart.status, 0, `${rejectStart.stdout}\n${rejectStart.stderr}`);
  const rejectRes = runCli(["reject", "cli-reject-run", "--mock", "--reason", "Needs edits."]);
  assert.equal(rejectRes.status, 1);
  assert.equal(JSON.parse(rejectRes.stdout.slice(rejectRes.stdout.indexOf("{"))).status, "failed");

  assert.equal(runCli(["reject", "cli-reject-run", "--mock"]).status, 1);
  assert.equal(runCli(["resume"]).status, 1);
  assert.equal(runCli(["unknown", "cli-reject-run"]).status, 1);
});

test("tirion wrapper rejects empty prompt and reports missing executable cleanly", async () => {
  assert.throws(() => runTirion("   "), Error);
  const previous = process.env.TIRION_EXE;
  process.env.TIRION_EXE = path.join(baseDir, "nonexistent-tirion-binary.exe");
  try {
    await assert.rejects(() => runTirion("ping", { timeoutMs: 5000 }), /Unable to launch Tirion/);
  } finally {
    if (previous === undefined) delete process.env.TIRION_EXE;
    else process.env.TIRION_EXE = previous;
  }
});
