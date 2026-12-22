import { randomUUID } from "node:crypto";
import {
  createGracefulShutdownController,
  startMultiAgentWorkflow,
  resumeMultiAgentWorkflow
} from "./orchestrator/multi-agent-workflow.mjs";

function parseFlagValue(args, flag) {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) return undefined;
  return args[index + 1];
}

function createMockTirionRunner() {
  return async (prompt, options) => ({
    exitCode: 0,
    stdout: `MOCK_INSPECTION_OK phase=${options.phase} task=${options.taskId}`,
    proposedChanges: []
  });
}

function createMockTestRunner() {
  return async commands => commands.map(spec => ({
    command: "node",
    args: spec.args ?? [],
    passed: true,
    exitCode: 0,
    durationMs: 1,
    summary: "MOCK_VALIDATION_PASSED"
  }));
}

function buildAdapters(useMock) {
  if (!useMock) return {};
  return {
    tirionRunner: createMockTirionRunner(),
    testRunner: createMockTestRunner()
  };
}

function printSummary(outcome) {
  console.log(JSON.stringify({
    runId: outcome.runId,
    durableRunId: outcome.durableRunId,
    status: outcome.status,
    pendingApprovals: outcome.pendingApprovals.map(item => ({
      approvalId: item.approvalId,
      nodeId: item.nodeId,
      reason: item.reason
    })),
    preparedBranch: outcome.preparedGitHub?.branch?.branchName ?? null,
    published: outcome.publishedReceipt?.published ?? false,
    autoMerge: false
  }, null, 2));
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "start";
  const useMock = args.includes("--mock");
  const shutdown = createGracefulShutdownController();

  const onSignal = signal => {
    console.log(`\nReceived ${signal}; draining current superstep before exit...`);
    shutdown.requestShutdown(signal);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    if (command === "start") {
      const runId = parseFlagValue(args, "--run-id") ?? `nightowl-ma-${randomUUID()}`;
      const description = parseFlagValue(args, "--task")
        ?? "Inspect the NightOwl AI repository and report a safe next implementation step.";
      const priority = parseFlagValue(args, "--priority") ?? "medium";
      const outcome = await startMultiAgentWorkflow({
        runId,
        taskQueue: [{ title: "NightOwl Task", description, priority }],
        adapters: buildAdapters(useMock),
        drain: shutdown.signal
      });
      printSummary(outcome);
      if (outcome.status === "failed" || outcome.status === "refused") {
        process.exitCode = 1;
      }
      return;
    }

    const runId = args[1];
    if (!runId) {
      throw new Error(`Usage: node src/multi-agent.mjs ${command} <runId> [--mock]`);
    }

    if (command === "resume") {
      const outcome = await resumeMultiAgentWorkflow({
        runId,
        adapters: buildAdapters(useMock),
        drain: shutdown.signal
      });
      printSummary(outcome);
      if (outcome.status === "failed" || outcome.status === "refused") {
        process.exitCode = 1;
      }
      return;
    }

    if (command === "approve") {
      const approvedBy = parseFlagValue(args, "--approver") ?? "human-operator";
      const reason = parseFlagValue(args, "--reason") ?? "Approved after review.";
      const outcome = await resumeMultiAgentWorkflow({
        runId,
        adapters: buildAdapters(useMock),
        approval: { approved: true, approvedBy, reason },
        publishOnApproval: args.includes("--publish-mock")
      });
      printSummary(outcome);
      if (outcome.status !== "succeeded") {
        process.exitCode = 1;
      }
      return;
    }

    if (command === "reject") {
      const reason = parseFlagValue(args, "--reason");
      if (!reason) {
        throw new Error("Rejecting a run requires --reason \"<explanation>\".");
      }
      const outcome = await resumeMultiAgentWorkflow({
        runId,
        adapters: buildAdapters(useMock),
        approval: { approved: false, reason }
      });
      printSummary(outcome);
      process.exitCode = 1;
      return;
    }

    throw new Error(`Unknown command "${command}". Expected start, resume, approve, or reject.`);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

await main();
