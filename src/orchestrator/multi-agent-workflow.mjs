import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  createOmega,
  defineWorkflow,
  toolStep,
  approvalStep,
  outputStep,
  workflowEdge,
  FileWorkflowRunStore,
  FileOmegaDurableTaskJournalStore,
  createWorkflowCheckpointer,
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  saveClaimedWorkflowRun,
  releaseWorkflowRunClaim,
  workflowRunApprovalRequests,
  workflowRunCheckpoint
} from "@future-agi/omega-core";

import { runPlannerAgent, PlannerValidationError } from "../agents/planner-agent.mjs";
import {
  runCodingAgent,
  CodingSafetyError,
  PermissionDeniedError
} from "../agents/coding-agent.mjs";
import { runReviewerAgent, ReviewRejectedError } from "../agents/reviewer-agent.mjs";
import {
  runGitHubAgent,
  createMockGitHubAdapter,
  ApprovalRequiredError
} from "../agents/github-agent.mjs";
import {
  buildIdempotencyKey,
  getReceipt,
  getTask,
  recordFailureAttempt,
  recordReceipt,
  taskIdFor,
  updateTask
} from "../core/journal.mjs";
import { createEventLogger, DEFAULT_RUNS_DIR } from "../core/event-log.mjs";
import { sanitizeErrorMessage } from "../core/safety.mjs";

export const WORKFLOW_ID = "nightowl-multi-agent-v1";
export const WORKFLOW_NAME = "NightOwl Multi-Agent Development Workflow";
export const APPROVAL_ID = "github-publish-approval";
export const DEFAULT_STORE_PATH = path.resolve("data", "omega-multi-agent-runs.json");
export const DEFAULT_JOURNAL_PATH = path.resolve("data", "task-journal.json");
export const DEFAULT_CLAIM_LEASE_MS = 300000;

function isRetryableStageError(error) {
  if (
    error instanceof PlannerValidationError
    || error instanceof CodingSafetyError
    || error instanceof PermissionDeniedError
    || error instanceof ReviewRejectedError
    || error instanceof ApprovalRequiredError
  ) {
    return false;
  }
  const code = error?.code ?? "";
  return ![
    "planner_validation_error",
    "duplicate_task_id",
    "invalid_priority",
    "protected_path_blocked",
    "secret_pattern_blocked",
    "modification_permission_required",
    "review_rejected",
    "human_approval_required"
  ].includes(code);
}

function resolvePaths(runId, options = {}) {
  const storePath = path.resolve(options.storePath ?? DEFAULT_STORE_PATH);
  const journalPath = path.resolve(options.journalPath ?? DEFAULT_JOURNAL_PATH);
  const toolJournalPath = path.resolve(
    options.toolJournalPath ?? path.join(path.dirname(storePath), `${runId}.tool-journal.jsonl`)
  );
  const runsDir = path.resolve(options.runsDir ?? DEFAULT_RUNS_DIR);
  const workspaceRoot = path.resolve(
    options.workspaceRoot ?? path.join(path.dirname(storePath), "workspaces")
  );
  return { storePath, journalPath, toolJournalPath, runsDir, workspaceRoot };
}

function buildStageRetry(options = {}) {
  const maxAttempts = Number.isInteger(options.maxAttempts) ? options.maxAttempts : 1;
  const backoffMs = Number.isInteger(options.backoffMs) ? options.backoffMs : 0;
  return {
    maxAttempts,
    backoffMs,
    retryOn: isRetryableStageError
  };
}

function createStageExecutor({ runId, stage, logger, journalOptions, getTaskId, execute }) {
  return async args => {
    const taskId = getTaskId(args);
    const stageTaskKey = await taskIdFor(runId, stage);
    const receiptKey = buildIdempotencyKey({ runId, agent: stage, taskId, stage });

    const existingReceipt = await getReceipt(receiptKey, journalOptions);
    if (existingReceipt?.status === "completed" && existingReceipt.result !== undefined) {
      await logger.emit(
        "task.skipped",
        {
          reason: "idempotency_receipt_replayed",
          agent: stage,
          idempotencyKey: receiptKey
        },
        { agent: stage, taskId }
      );
      return existingReceipt.result;
    }

    const previousStage = await getTask(stageTaskKey, journalOptions);
    const attempts = (previousStage?.attempts ?? 0) + 1;
    let businessAttempts = null;

    if (stage === "coding-agent" && taskId && taskId !== "batch") {
      const previousBusiness = await getTask(taskId, journalOptions);
      businessAttempts = (previousBusiness?.attempts ?? 0) + 1;
      await updateTask(
        taskId,
        { id: taskId, runId, status: "running", lastStage: stage, attempts: businessAttempts },
        journalOptions
      );
    }

    await updateTask(
      stageTaskKey,
      { id: stageTaskKey, runId, stage, taskId, status: "running", attempts },
      journalOptions
    );
    await recordReceipt(
      receiptKey,
      { runId, agent: stage, taskId, stage, status: "started", attempts },
      journalOptions
    );

    try {
      const result = await execute(args);

      await recordReceipt(
        receiptKey,
        { runId, agent: stage, taskId, stage, status: "completed", attempts, result },
        journalOptions
      );
      await updateTask(
        stageTaskKey,
        { id: stageTaskKey, runId, stage, taskId, status: "completed", attempts, idempotencyKey: receiptKey },
        journalOptions
      );

      if (stage === "github-agent" && taskId && taskId !== "batch") {
        await updateTask(
          taskId,
          { id: taskId, runId, status: "awaiting_approval", lastStage: stage },
          journalOptions
        );
      }

      return result;
    } catch (error) {
      const message = sanitizeErrorMessage(error);
      await recordFailureAttempt(stageTaskKey, message, journalOptions);
      if (taskId && taskId !== "batch") {
        if (businessAttempts !== null) {
          await updateTask(
            taskId,
            {
              id: taskId,
              runId,
              status: "failed",
              lastStage: stage,
              attempts: businessAttempts,
              lastError: message,
              failedAt: new Date().toISOString()
            },
            journalOptions
          );
        } else {
          const existingBusiness = await getTask(taskId, journalOptions);
          await updateTask(
            taskId,
            {
              id: taskId,
              runId,
              status: "failed",
              lastStage: stage,
              attempts: Math.max(existingBusiness?.attempts ?? 0, 1),
              lastError: message,
              failedAt: new Date().toISOString()
            },
            journalOptions
          );
        }
      }
      await recordReceipt(
        receiptKey,
        { runId, agent: stage, taskId, stage, status: "failed", attempts, error: message },
        journalOptions
      );
      throw error;
    }
  };
}

export function createGracefulShutdownController() {
  const controller = new AbortController();
  return Object.freeze({
    signal: controller.signal,
    requestShutdown(reason = "graceful_shutdown") {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    },
    isShuttingDown() {
      return controller.signal.aborted;
    }
  });
}

export function createMultiAgentWorkflowBundle(config) {
  const { runId, logger, paths, adapters = {}, retry = {} } = config;
  const journalOptions = { journalPath: paths.journalPath };
  const githubAdapter = adapters.githubAdapter ?? createMockGitHubAdapter();
  const stageRetry = buildStageRetry(retry);

  const plannerTool = {
    name: "nightowl_planner_agent",
    description: "Validate task queue, assign stable IDs, deduplicate, and emit task contracts.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        taskQueue: { type: "array" },
        duplicatePolicy: { type: "string" }
      },
      required: ["runId", "taskQueue"],
      additionalProperties: true
    },
    mutating: false,
    annotations: { readOnly: true },
    execute: createStageExecutor({
      runId,
      stage: "planner",
      logger,
      journalOptions,
      getTaskId: () => "batch",
      execute: args => runPlannerAgent(args, { logger, journalOptions })
    })
  };

  const codingTool = {
    name: "nightowl_coding_agent",
    description: "Run isolated read-only-first inspection and optional approved edits via Tirion.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        activeTask: { type: "object" }
      },
      required: ["runId"],
      additionalProperties: true
    },
    mutating: true,
    execute: createStageExecutor({
      runId,
      stage: "coding-agent",
      logger,
      journalOptions,
      getTaskId: args => args?.activeTask?.taskId ?? args?.taskId ?? "unknown",
      execute: args => runCodingAgent(args, {
        logger,
        tirionRunner: adapters.tirionRunner,
        workspaceRoot: paths.workspaceRoot,
        timeoutMs: config.tirionTimeoutMs,
        requestModification: config.requestModification,
        modificationPermission: config.modificationPermission
      })
    })
  };

  const reviewerTool = {
    name: "nightowl_reviewer_agent",
    description: "Inspect changes, run automated validation tests, and reject failed or unsafe work.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        taskId: { type: "string" }
      },
      required: ["runId", "taskId"],
      additionalProperties: true
    },
    mutating: false,
    annotations: { readOnly: true },
    execute: createStageExecutor({
      runId,
      stage: "reviewer",
      logger,
      journalOptions,
      getTaskId: args => args?.taskId ?? "unknown",
      execute: args => runReviewerAgent(args, {
        logger,
        testRunner: adapters.testRunner,
        testCommands: config.testCommands,
        testCwd: config.testCwd
      })
    })
  };

  const githubTool = {
    name: "nightowl_github_agent",
    description: "Prepare safe branch and draft pull-request metadata without publishing or merging.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        taskId: { type: "string" },
        approved: { type: "boolean" }
      },
      required: ["runId", "taskId"],
      additionalProperties: true
    },
    mutating: false,
    annotations: { idempotent: true },
    execute: createStageExecutor({
      runId,
      stage: "github-agent",
      logger,
      journalOptions,
      getTaskId: args => args?.taskId ?? "unknown",
      execute: args => runGitHubAgent(args, {
        logger,
        githubAdapter,
        baseBranch: config.baseBranch
      })
    })
  };

  const workflow = defineWorkflow({
    id: WORKFLOW_ID,
    name: WORKFLOW_NAME,
    description: "Planner -> Coding Agent -> Reviewer -> GitHub Agent -> Human Approval",
    steps: [
      toolStep("planner", plannerTool, {
        label: "Planner Agent",
        inputFrom: "input",
        retry: stageRetry
      }),
      toolStep("coding-agent", codingTool, {
        label: "Coding Agent",
        inputFrom: "nodes.planner.content",
        retry: stageRetry
      }),
      toolStep("reviewer", reviewerTool, {
        label: "Reviewer Agent",
        inputFrom: "nodes.coding-agent.content",
        retry: stageRetry
      }),
      toolStep("github-agent", githubTool, {
        label: "GitHub Agent",
        inputFrom: "nodes.reviewer.content",
        retry: stageRetry
      }),
      approvalStep("human-approval", {
        label: "Human Approval",
        approvalId: APPROVAL_ID,
        required: true,
        reason: "Human approval is required before publishing branch and pull-request metadata to GitHub.",
        inputFrom: "nodes.github-agent.content"
      }),
      outputStep("output", { label: "Workflow Output" })
    ],
    edges: [
      workflowEdge("planner", "coding-agent", {
        id: "planner-to-coding",
        condition: { path: "output.content.assignedCount", gt: 0 }
      }),
      workflowEdge("planner", "output", {
        id: "planner-no-work-fallback",
        kind: "fallback"
      }),
      workflowEdge("coding-agent", "reviewer", { id: "coding-to-reviewer" }),
      workflowEdge("reviewer", "github-agent", { id: "reviewer-to-github" }),
      workflowEdge("github-agent", "human-approval", { id: "github-to-approval" }),
      workflowEdge("human-approval", "output", { id: "approval-to-output" })
    ],
    entryNodeIds: ["planner"],
    outputNodeId: "output"
  });

  const toolJournalStore = new FileOmegaDurableTaskJournalStore(paths.toolJournalPath);
  const app = createOmega({
    tools: [plannerTool, codingTool, reviewerTool, githubTool],
    journal: {
      store: toolJournalStore,
      runId
    }
  });

  return { workflow, app, githubAdapter, toolJournalStore };
}

function createStreamEventHandler(logger) {
  return async event => {
    if (event.kind === "workflow.step.retrying") {
      await logger.emit(
        "agent.retrying",
        {
          nodeId: event.nodeId,
          attempt: event.attempt,
          error: sanitizeErrorMessage(event.error ?? "retrying")
        },
        { agent: event.nodeId }
      );
    }
    if (event.kind === "workflow.waiting") {
      await logger.emit("workflow.paused", {
        nodeId: event.nodeId,
        waitingKind: event.output?.waiting?.kind ?? "waiting"
      });
    }
  };
}

function findPreparedMetadata(runOutput) {
  const step = runOutput?.steps?.find(item => item.nodeId === "github-agent" && item.status === "succeeded");
  return step?.output?.content ?? null;
}

export async function startMultiAgentWorkflow(options = {}) {
  const runId = options.runId || `nightowl-ma-${randomUUID()}`;
  const paths = resolvePaths(runId, options);
  const logger = createEventLogger(runId, {
    runsDir: paths.runsDir,
    silent: options.silent ?? false
  });
  const store = new FileWorkflowRunStore(paths.storePath);
  const checkpointer = createWorkflowCheckpointer({
    store,
    durability: "sync",
    claimLeaseMs: options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS,
    maxCheckpoints: options.maxCheckpoints ?? 100
  });

  const { workflow, app, githubAdapter } = createMultiAgentWorkflowBundle({
    ...options,
    runId,
    logger,
    paths
  });

  const workflowInput = {
    runId,
    taskQueue: options.taskQueue ?? [],
    duplicatePolicy: options.duplicatePolicy ?? "deduplicate"
  };

  await logger.emit("workflow.started", {
    workflowId: workflow.workflow?.id ?? workflow.id ?? WORKFLOW_ID,
    taskCount: Array.isArray(workflowInput.taskQueue) ? workflowInput.taskQueue.length : 0,
    duplicatePolicy: workflowInput.duplicatePolicy,
    storePath: paths.storePath
  });

  const result = await app.runWorkflow(workflow, workflowInput, {
    threadId: runId,
    checkpointer,
    breakpoints: options.breakpoints,
    drain: options.drain,
    onEvent: createStreamEventHandler(logger)
  });

  const records = await store.readRecords();
  const persistedRecord = [...records.values()].find(
    item => item.metadata?.threadId === runId
  );

  if (result.status === "waiting") {
    const pendingApprovals = persistedRecord ? workflowRunApprovalRequests(persistedRecord) : [];
    if (pendingApprovals.length > 0) {
      await logger.emit("workflow.approval.waiting", {
        approvalIds: pendingApprovals.map(item => item.approvalId),
        durableRunId: persistedRecord?.id
      });
    } else if (result.output?.waiting?.drained) {
      await logger.emit("workflow.shutdown", {
        drained: true,
        durableRunId: persistedRecord?.id
      });
    }
  } else if (result.status === "succeeded") {
    await logger.emit("workflow.completed", { status: result.status });
  } else {
    await logger.emit("workflow.failed", {
      status: result.status,
      reason: result.statusReason ?? null
    });
  }

  return {
    runId,
    durableRunId: persistedRecord?.id ?? result.id,
    status: result.status,
    result,
    pendingApprovals: persistedRecord ? workflowRunApprovalRequests(persistedRecord) : [],
    preparedGitHub: findPreparedMetadata(result),
    paths,
    githubAdapter
  };
}

export async function resumeMultiAgentWorkflow(options = {}) {
  const runId = options.runId;
  if (!runId || typeof runId !== "string") {
    throw new Error("resumeMultiAgentWorkflow requires a non-empty runId.");
  }

  const paths = resolvePaths(runId, options);
  const logger = createEventLogger(runId, {
    runsDir: paths.runsDir,
    silent: options.silent ?? false
  });
  const journalOptions = { journalPath: paths.journalPath };
  const store = new FileWorkflowRunStore(paths.storePath);
  const records = await store.readRecords();
  const existingRecord = [...records.values()].find(
    item => item.metadata?.threadId === runId || item.id === runId
  );

  if (!existingRecord) {
    throw new Error(`Could not find persisted workflow record for runId "${runId}".`);
  }
  if (existingRecord.status !== "waiting" && existingRecord.status !== "failed") {
    throw new Error(`Workflow run "${runId}" is already ${existingRecord.status}; cannot resume.`);
  }

  const previousCheckpoint = workflowRunCheckpoint(existingRecord, "latest");
  const source = options.source ?? "nightowl-multi-agent";
  const hasApproval = options.approval !== undefined;

  if (hasApproval) {
    const approval = options.approval;
    if (!approval || typeof approval.approved !== "boolean") {
      throw new Error("Approval decision must include a boolean approved field.");
    }
    if (!approval.approved && (!approval.reason || !String(approval.reason).trim())) {
      throw new Error("Rejecting an approval requires a non-empty reason.");
    }
  }

  const { workflow, app, githubAdapter } = createMultiAgentWorkflowBundle({
    ...options,
    runId,
    logger,
    paths
  });

  const claim = await claimWaitingWorkflowRun(store, existingRecord.id, {
    source,
    expectedCheckpointId: previousCheckpoint.id,
    leaseMs: options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS
  });

  try {
    const claimedRecord = claim.record;
    const checkpoint = claimedRecord.run.checkpoints.at(-1);

    await logger.emit("workflow.resumed", {
      durableRunId: claimedRecord.id,
      previousCheckpointId: checkpoint.id,
      previousStatus: claimedRecord.status,
      source,
      hasApprovalDecision: hasApproval
    });

    const baseMetadata = claimedRecord.input?.metadata ?? {};
    const resumeMetadata = hasApproval
      ? {
          ...baseMetadata,
          workflowApprovals: {
            ...(baseMetadata.workflowApprovals ?? {}),
            [APPROVAL_ID]: {
              approved: options.approval.approved,
              ...(options.approval.approvedBy ? { approvedBy: options.approval.approvedBy } : {}),
              ...(options.approval.reason ? { reason: options.approval.reason } : {})
            }
          }
        }
      : baseMetadata;

    const resumed = await app.resumeWorkflow(
      workflow,
      claimedRecord.input.input,
      {
        checkpoint,
        previousSteps: claimedRecord.run.steps,
        previousCheckpoints: claimedRecord.run.checkpoints,
        runId: claimedRecord.run.id,
        metadata: resumeMetadata,
        drain: options.drain,
        onEvent: createStreamEventHandler(logger)
      }
    );

    const continuation = continueWorkflowRunRecord({
      record: claimedRecord,
      workflow: workflow.workflow,
      input: {
        ...claimedRecord.input,
        metadata: resumeMetadata
      },
      run: resumed,
      checkpointId: checkpoint.id,
      source,
      ...(hasApproval
        ? {
            approval: {
              approvalId: APPROVAL_ID,
              approved: options.approval.approved,
              ...(options.approval.approvedBy ? { approvedBy: options.approval.approvedBy } : {}),
              ...(options.approval.reason ? { reason: options.approval.reason } : {})
            }
          }
        : {})
    });

    const saved = await saveClaimedWorkflowRun(store, continuation, claim.claimId);
    const preparedGitHub = findPreparedMetadata(saved.run);
    let publishedReceipt = null;

    if (saved.status === "succeeded" && hasApproval && options.approval.approved === true) {
      await logger.emit("workflow.approval.approved", {
        approvalId: APPROVAL_ID,
        approvedBy: options.approval.approvedBy ?? "human",
        reason: options.approval.reason ?? ""
      });

      if (preparedGitHub?.taskId) {
        await updateTask(
          preparedGitHub.taskId,
          { id: preparedGitHub.taskId, runId, status: "completed", approvedBy: options.approval.approvedBy ?? "human" },
          journalOptions
        );
      }

      if (options.publishOnApproval === true && preparedGitHub) {
        publishedReceipt = await githubAdapter.publish(preparedGitHub, {
          approvalId: APPROVAL_ID,
          runId,
          approved: true,
          approvedBy: options.approval.approvedBy ?? "human",
          reason: options.approval.reason ?? "Approved via NightOwl human gate."
        });
      }

      await logger.emit("workflow.completed", {
        status: saved.status,
        published: publishedReceipt?.published === true,
        autoMerge: false
      });
    } else if (hasApproval && options.approval.approved === false) {
      await logger.emit("workflow.approval.rejected", {
        approvalId: APPROVAL_ID,
        reason: options.approval.reason
      });
      await logger.emit("agent.failed", {
        agent: "human-approval",
        code: "approval_rejected",
        error: options.approval.reason
      });
      if (preparedGitHub?.taskId) {
        const existingBusiness = await getTask(preparedGitHub.taskId, journalOptions);
        await updateTask(
          preparedGitHub.taskId,
          {
            id: preparedGitHub.taskId,
            runId,
            status: "failed",
            lastStage: "human-approval",
            attempts: Math.max(existingBusiness?.attempts ?? 0, 1),
            lastError: `Approval rejected: ${options.approval.reason}`,
            failedAt: new Date().toISOString()
          },
          journalOptions
        );
      }
      await logger.emit("workflow.failed", {
        status: saved.status,
        reason: "approval_rejected"
      });
    } else if (saved.status === "waiting") {
      const pendingApprovals = workflowRunApprovalRequests(saved);
      if (pendingApprovals.length > 0) {
        await logger.emit("workflow.approval.waiting", {
          approvalIds: pendingApprovals.map(item => item.approvalId),
          durableRunId: saved.id
        });
      }
    } else if (saved.status === "succeeded") {
      await logger.emit("workflow.completed", { status: saved.status });
    } else {
      await logger.emit("workflow.failed", {
        status: saved.status,
        reason: saved.run.statusReason ?? null
      });
    }

    return {
      runId,
      durableRunId: saved.id,
      status: saved.status,
      result: saved.run,
      pendingApprovals: saved.status === "waiting" ? workflowRunApprovalRequests(saved) : [],
      preparedGitHub,
      publishedReceipt,
      paths,
      githubAdapter
    };
  } catch (error) {
    await releaseWorkflowRunClaim(store, existingRecord.id, claim.claimId).catch(() => {});
    throw error;
  }
}

export async function readWorkflowRunRecord(runId, storePath = DEFAULT_STORE_PATH) {
  const store = new FileWorkflowRunStore(path.resolve(storePath));
  const records = await store.readRecords();
  return [...records.values()].find(
    item => item.metadata?.threadId === runId || item.id === runId
  );
}
