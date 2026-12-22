import {
  redactSecrets,
  sanitizeErrorMessage,
  sanitizeIdSegment
} from "../core/safety.mjs";

export class ApprovalRequiredError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "ApprovalRequiredError";
    this.code = "human_approval_required";
    this.details = details;
  }
}

export function createMockGitHubAdapter() {
  const preparedBranches = [];
  const preparedPullRequests = [];
  const publishedRecords = [];

  return Object.freeze({
    name: "mock-github-adapter",
    isMock: true,

    async prepareBranch(spec) {
      const record = {
        mode: "mock",
        branchName: spec.branchName,
        baseBranch: spec.baseBranch,
        createdRemotely: false,
        preparedAt: new Date().toISOString()
      };
      preparedBranches.push(record);
      return record;
    },

    async preparePullRequest(spec) {
      const record = {
        mode: "mock",
        title: spec.title,
        body: spec.body,
        head: spec.branchName,
        base: spec.baseBranch,
        draft: true,
        autoMerge: false,
        published: false,
        merged: false,
        preparedAt: new Date().toISOString()
      };
      preparedPullRequests.push(record);
      return record;
    },

    async publish(prepared, approvalReceipt) {
      if (
        !approvalReceipt
        || approvalReceipt.approved !== true
        || typeof approvalReceipt.approvedBy !== "string"
        || !approvalReceipt.approvedBy.trim()
        || typeof approvalReceipt.approvalId !== "string"
        || !approvalReceipt.approvalId.trim()
      ) {
        throw new ApprovalRequiredError(
          "GitHub publication refused: verified human approval receipt is required."
        );
      }

      if (approvalReceipt.runId && prepared?.runId && approvalReceipt.runId !== prepared.runId) {
        throw new ApprovalRequiredError(
          "GitHub publication refused: approval receipt runId does not match prepared metadata."
        );
      }

      const published = {
        mode: "mock",
        runId: prepared.runId,
        taskId: prepared.taskId,
        branchName: prepared.branch.branchName,
        title: prepared.pullRequest.title,
        published: true,
        merged: false,
        autoMerge: false,
        externalSideEffects: false,
        approvalId: approvalReceipt.approvalId,
        approvedBy: approvalReceipt.approvedBy.trim(),
        reason: approvalReceipt.reason ?? "Approved by human reviewer.",
        publishedAt: new Date().toISOString()
      };
      publishedRecords.push(published);
      return published;
    },

    snapshot() {
      return {
        preparedBranches: [...preparedBranches],
        preparedPullRequests: [...preparedPullRequests],
        publishedRecords: [...publishedRecords]
      };
    }
  });
}

function buildPullRequestBody(reviewResult) {
  const contract = reviewResult.taskContract ?? {};
  const tests = Array.isArray(reviewResult.tests) ? reviewResult.tests : [];
  const testLines = tests.map(
    test => `- [${test.passed ? "PASS" : "FAIL"}] ${test.command} ${test.args.join(" ")} (exit ${test.exitCode})`
  );

  return redactSecrets([
    "## Summary",
    contract.description ?? `NightOwl task ${reviewResult.taskId}`,
    "",
    "## Validation",
    ...testLines,
    "",
    "## Safety",
    `- Isolated workspace: ${reviewResult.checks?.workspaceIsolated === true}`,
    `- Protected paths clean: ${reviewResult.checks?.protectedPathsClean === true}`,
    `- Secrets free: ${reviewResult.checks?.secretsFree === true}`,
    "- Auto-merge: disabled",
    "- Human approval: required before publication"
  ].join("\n"));
}

export async function runGitHubAgent(reviewResult, context = {}) {
  const logger = context.logger;
  const adapter = context.githubAdapter ?? createMockGitHubAdapter();
  const baseBranch = typeof context.baseBranch === "string" && context.baseBranch.trim()
    ? context.baseBranch.trim()
    : "main";
  const runId = reviewResult?.runId ?? null;
  const taskId = reviewResult?.taskId ?? null;

  const emit = async (event, data) => {
    if (logger) {
      await logger.emit(event, data, { agent: "github-agent", taskId: taskId ?? undefined });
    }
  };

  await emit("agent.started", { agent: "github-agent", taskId, adapter: adapter.name });

  try {
    if (
      !reviewResult
      || reviewResult.approved !== true
      || reviewResult.verdict !== "passed"
      || reviewResult.validationExecuted !== true
    ) {
      throw new ApprovalRequiredError(
        "GitHub Agent refuses to prepare pull-request metadata without a passing validated review."
      );
    }

    const fallbackBranch = `nightowl/${sanitizeIdSegment(runId, "run")}/${sanitizeIdSegment(taskId, "task")}`;
    const branchName = reviewResult.codingSummary?.workspace?.branchName || fallbackBranch;
    const title = redactSecrets(
      `[NightOwl] ${reviewResult.taskContract?.title ?? reviewResult.taskId}`
    ).slice(0, 120);
    const body = buildPullRequestBody(reviewResult);

    const branch = await adapter.prepareBranch({ runId, taskId, branchName, baseBranch });
    const pullRequest = await adapter.preparePullRequest({
      runId,
      taskId,
      branchName,
      baseBranch,
      title,
      body
    });

    const prepared = {
      schemaVersion: "1.0",
      runId,
      taskId,
      adapter: adapter.name,
      mock: adapter.isMock === true,
      branch,
      pullRequest,
      published: false,
      merged: false,
      autoMerge: false,
      humanApprovalRequired: true,
      externalSideEffects: false,
      reviewVerdict: reviewResult.verdict,
      preparedAt: new Date().toISOString()
    };

    await emit("github.prepared", {
      taskId,
      adapter: adapter.name,
      branchName: branch.branchName,
      baseBranch,
      title: pullRequest.title,
      draft: true,
      published: false,
      autoMerge: false,
      humanApprovalRequired: true
    });

    await emit("agent.completed", {
      agent: "github-agent",
      taskId,
      published: false,
      autoMerge: false
    });

    return prepared;
  } catch (error) {
    await emit("agent.failed", {
      agent: "github-agent",
      taskId,
      code: error?.code ?? "github_agent_error",
      error: sanitizeErrorMessage(error)
    });
    throw error;
  }
}
