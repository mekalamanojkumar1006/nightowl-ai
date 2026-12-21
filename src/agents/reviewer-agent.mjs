import { spawn } from "node:child_process";
import path from "node:path";
import {
  detectSecretPatterns,
  isProtectedPath,
  redactSecrets,
  sanitizeErrorMessage
} from "../core/safety.mjs";

const ALLOWED_EXECUTABLES = new Set(["node", path.basename(process.execPath)]);

export class ReviewRejectedError extends Error {
  constructor(review) {
    const reasons = review.findings
      .filter(finding => finding.severity === "error")
      .map(finding => finding.message)
      .join(" | ");
    super(`Review rejected: ${reasons || "Validation did not pass."}`);
    this.name = "ReviewRejectedError";
    this.code = "review_rejected";
    this.review = review;
  }
}

export function runDefaultTestRunner(testCommands, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? 120000;

  return Promise.all(testCommands.map(spec => new Promise(resolve => {
    const command = spec.command ?? process.execPath;
    const baseName = path.basename(command);
    if (!ALLOWED_EXECUTABLES.has(baseName)) {
      resolve({
        command,
        args: Array.isArray(spec.args) ? spec.args : [],
        passed: false,
        exitCode: 126,
        durationMs: 0,
        summary: `Disallowed test executable: ${baseName}`
      });
      return;
    }

    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    const started = Date.now();
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      shell: false,
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (exitCode, extraSummary = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const summaryText = redactSecrets(extraSummary || `${stdout}\n${stderr}`.trim()).slice(0, 1000);
      resolve({
        command: baseName,
        args,
        passed: exitCode === 0,
        exitCode,
        durationMs: Date.now() - started,
        summary: summaryText
      });
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(124, `Test command timed out after ${timeoutMs}ms.`);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (stdout.length < 200000) stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < 200000) stderr += chunk;
    });
    child.on("error", error => finish(1, `Unable to start test runner: ${error.message}`));
    child.on("close", code => finish(code ?? 1));
  })));
}

function inspectChanges(codingResult) {
  const findings = [];
  let protectedPathsClean = true;
  let secretsFree = true;

  const repoRoot = path.resolve(process.cwd()).toLowerCase();
  const workspacePath = typeof codingResult.workspace?.path === "string"
    ? path.resolve(codingResult.workspace.path).toLowerCase()
    : "";
  const workspaceIsolated = codingResult.workspace?.isolated === true
    && workspacePath.length > 0
    && workspacePath !== repoRoot;

  if (!workspaceIsolated) {
    findings.push({
      code: "workspace_not_isolated",
      severity: "error",
      message: "Coding Agent output does not confirm an isolated workspace."
    });
  }

  if (codingResult.inspection?.performed !== true || codingResult.inspection?.readOnly !== true) {
    findings.push({
      code: "readonly_inspection_missing",
      severity: "error",
      message: "Read-only inspection phase was not completed before review."
    });
  }

  const appliedList = Array.isArray(codingResult.appliedChanges) ? codingResult.appliedChanges : [];
  if (appliedList.length > 0 && codingResult.permission?.modificationGranted !== true) {
    findings.push({
      code: "unapproved_modification",
      severity: "error",
      message: "Applied changes present without explicit modification permission."
    });
  }

  const allChanges = [
    ...(Array.isArray(codingResult.proposedChanges) ? codingResult.proposedChanges : []),
    ...appliedList
  ];

  for (const change of allChanges) {
    const filePath = typeof change?.path === "string" ? change.path : "";
    if (!filePath || isProtectedPath(filePath)) {
      protectedPathsClean = false;
      findings.push({
        code: "protected_path_violation",
        severity: "error",
        path: filePath,
        message: `Change touches protected or unsafe path "${filePath}".`
      });
    }

    const contentToScan = [change?.summary, change?.diff, change?.content]
      .filter(value => typeof value === "string")
      .join("\n");
    const secretRules = detectSecretPatterns(contentToScan);
    if (secretRules.length > 0) {
      secretsFree = false;
      findings.push({
        code: "secret_detected",
        severity: "error",
        path: filePath,
        message: `Secret pattern detected (${secretRules.join(", ")}). Value withheld.`
      });
    }
  }

  const outputSecretRules = detectSecretPatterns(String(codingResult.rawOutputSummary ?? ""));
  if (outputSecretRules.length > 0) {
    secretsFree = false;
    findings.push({
      code: "secret_detected_in_output",
      severity: "error",
      message: `Secret pattern detected in worker output (${outputSecretRules.join(", ")}). Value withheld.`
    });
  }

  return {
    findings,
    workspaceIsolated,
    protectedPathsClean,
    secretsFree,
    inspectionCompleted: codingResult.inspection?.performed === true && codingResult.inspection?.readOnly === true
  };
}

function normalizeTestCommands(codingResult, context) {
  if (Array.isArray(context.testCommands) && context.testCommands.length > 0) {
    return context.testCommands;
  }
  const targetTests = codingResult.taskContract?.targetTests;
  if (Array.isArray(targetTests) && targetTests.length > 0) {
    return targetTests.map(testFile => ({ command: process.execPath, args: [testFile] }));
  }
  return [{ command: process.execPath, args: ["tests/recovery.test.mjs"] }];
}

export async function runReviewerAgent(codingResult, context = {}) {
  const logger = context.logger;
  const runId = codingResult?.runId ?? null;
  const taskId = codingResult?.taskId ?? null;
  const testRunner = context.testRunner ?? runDefaultTestRunner;

  const emit = async (event, data) => {
    if (logger) {
      await logger.emit(event, data, { agent: "reviewer", taskId: taskId ?? undefined });
    }
  };

  await emit("agent.started", { agent: "reviewer", taskId });

  try {
    if (!codingResult || typeof codingResult !== "object" || !runId || !taskId) {
      throw new Error("Reviewer Agent requires a structured Coding Agent result with runId and taskId.");
    }

    const inspection = inspectChanges(codingResult);
    const findings = [...inspection.findings];
    const testCommands = normalizeTestCommands(codingResult, context);
    const rawTests = await testRunner(testCommands, {
      cwd: context.testCwd ?? process.cwd(),
      runId,
      taskId
    });

    const tests = Array.isArray(rawTests)
      ? rawTests.map(entry => ({
          command: String(entry.command ?? "unknown"),
          args: Array.isArray(entry.args) ? entry.args.map(String) : [],
          passed: entry.passed === true && entry.exitCode === 0,
          exitCode: Number.isInteger(entry.exitCode) ? entry.exitCode : 1,
          durationMs: Number.isFinite(entry.durationMs) ? entry.durationMs : 0,
          summary: redactSecrets(String(entry.summary ?? "")).slice(0, 1000)
        }))
      : [];

    const validationExecuted = tests.length > 0;
    const testsPassed = validationExecuted && tests.every(test => test.passed);

    if (!validationExecuted) {
      findings.push({
        code: "no_tests_executed",
        severity: "error",
        message: "Reviewer cannot approve without executing at least one automated validation test."
      });
    }

    for (const test of tests) {
      if (!test.passed) {
        findings.push({
          code: "test_failed",
          severity: "error",
          message: `Test failed (${test.command} ${test.args.join(" ")}): exit code ${test.exitCode}.`
        });
      }
    }

    const safetyPassed = inspection.workspaceIsolated
      && inspection.protectedPathsClean
      && inspection.secretsFree
      && inspection.inspectionCompleted;
    const approved = safetyPassed && testsPassed && validationExecuted;

    const review = {
      schemaVersion: "1.0",
      runId,
      taskId,
      approved,
      verdict: approved ? "passed" : "rejected",
      validationExecuted,
      checks: {
        safetyPassed,
        workspaceIsolated: inspection.workspaceIsolated,
        protectedPathsClean: inspection.protectedPathsClean,
        secretsFree: inspection.secretsFree,
        inspectionCompleted: inspection.inspectionCompleted,
        testsPassed
      },
      tests,
      findings,
      humanApprovalRequired: true,
      autoMerge: false,
      reviewedAt: new Date().toISOString(),
      taskContract: codingResult.taskContract ?? { taskId },
      codingSummary: {
        workspace: codingResult.workspace,
        worker: codingResult.worker,
        proposedChangeCount: Array.isArray(codingResult.proposedChanges) ? codingResult.proposedChanges.length : 0,
        appliedChangeCount: Array.isArray(codingResult.appliedChanges) ? codingResult.appliedChanges.length : 0,
        modificationGranted: codingResult.permission?.modificationGranted === true
      }
    };

    if (!approved) {
      await emit("review.failed", {
        taskId,
        verdict: review.verdict,
        findings: review.findings,
        checks: review.checks
      });
      throw new ReviewRejectedError(review);
    }

    await emit("review.passed", {
      taskId,
      verdict: review.verdict,
      testsPassed: tests.length,
      checks: review.checks
    });

    await emit("agent.completed", {
      agent: "reviewer",
      taskId,
      verdict: review.verdict,
      testsExecuted: tests.length
    });

    return review;
  } catch (error) {
    await emit("agent.failed", {
      agent: "reviewer",
      taskId,
      code: error?.code ?? "reviewer_error",
      error: sanitizeErrorMessage(error)
    });
    throw error;
  }
}
