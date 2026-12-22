import fs from "node:fs/promises";
import path from "node:path";
import { runTirion } from "../integrations/tirion.mjs";
import { buildIdempotencyKey } from "../core/journal.mjs";
import {
  detectSecretPatterns,
  isProtectedPath,
  redactSecrets,
  resolveIsolatedWorkspace,
  sanitizeErrorMessage
} from "../core/safety.mjs";

export const DEFAULT_WORKSPACE_ROOT = path.resolve("data", "workspaces");
const MAX_OUTPUT_CHARS = 12000;

export class CodingSafetyError extends Error {
  constructor(message, code = "coding_safety_violation", details = {}) {
    super(message);
    this.name = "CodingSafetyError";
    this.code = code;
    this.details = details;
  }
}

export class PermissionDeniedError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "PermissionDeniedError";
    this.code = "modification_permission_required";
    this.details = details;
  }
}

function extractTaskContract(input) {
  if (!input || typeof input !== "object") {
    throw new CodingSafetyError("Coding Agent requires a structured task contract.", "invalid_contract");
  }
  const task = input.activeTask && typeof input.activeTask === "object"
    ? input.activeTask
    : input;
  const runId = input.runId ?? task.runId;
  if (!runId || typeof runId !== "string") {
    throw new CodingSafetyError("Task contract is missing runId.", "invalid_contract");
  }
  if (!task.taskId || typeof task.taskId !== "string") {
    throw new CodingSafetyError("Task contract is missing taskId.", "invalid_contract");
  }
  if (!task.description || typeof task.description !== "string") {
    throw new CodingSafetyError("Task contract is missing description.", "invalid_contract");
  }
  return { runId, task };
}

function assertChangesAreSafe(changes, label) {
  if (!Array.isArray(changes)) return [];
  const validated = [];
  for (const change of changes) {
    if (!change || typeof change !== "object") {
      throw new CodingSafetyError(`${label} entry must be an object.`, "invalid_change_entry");
    }
    const targetPath = typeof change.path === "string" ? change.path.trim() : "";
    if (!targetPath || isProtectedPath(targetPath)) {
      throw new CodingSafetyError(
        `Refusing ${label} touching protected or unsafe path "${targetPath}".`,
        "protected_path_blocked",
        { path: targetPath }
      );
    }
    const textFields = [change.summary, change.diff, change.content]
      .filter(value => typeof value === "string")
      .join("\n");
    const detected = detectSecretPatterns(textFields);
    if (detected.length > 0) {
      throw new CodingSafetyError(
        `Refusing ${label} for "${targetPath}" containing secret-like content (${detected.join(", ")}).`,
        "secret_pattern_blocked",
        { path: targetPath, rules: detected }
      );
    }
    validated.push({
      path: targetPath,
      action: typeof change.action === "string" ? change.action : "modify",
      summary: typeof change.summary === "string" ? change.summary.slice(0, 500) : "",
      ...(typeof change.diff === "string" ? { diff: change.diff.slice(0, 4000) } : {})
    });
  }
  return validated;
}

function validateModificationPermission(modificationPermission) {
  const grantedBy = typeof modificationPermission?.grantedBy === "string"
    ? modificationPermission.grantedBy.trim()
    : "";
  const reason = typeof modificationPermission?.reason === "string"
    ? modificationPermission.reason.trim()
    : "";
  if (modificationPermission?.granted !== true || !grantedBy || !reason) {
    throw new PermissionDeniedError(
      "Explicit human modification permission (granted: true, grantedBy, reason) is required before modifying files."
    );
  }
  return { granted: true, grantedBy, reason };
}

function extractSummaryText(rawResult) {
  const raw = rawResult?.stdout ?? rawResult?.output ?? "";
  return redactSecrets(String(raw)).slice(0, MAX_OUTPUT_CHARS);
}

export async function runCodingAgent(input, context = {}) {
  const logger = context.logger;
  const tirionRunner = context.tirionRunner ?? runTirion;
  const workspaceRoot = context.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const timeoutMs = context.timeoutMs ?? 180000;

  let runId = input?.runId ?? null;
  let taskId = input?.activeTask?.taskId ?? input?.taskId ?? null;

  const emit = async (event, data) => {
    if (logger) {
      await logger.emit(event, data, { agent: "coding-agent", taskId: taskId ?? undefined });
    }
  };

  await emit("agent.started", { agent: "coding-agent", taskId });

  try {
    const extracted = extractTaskContract(input);
    runId = extracted.runId;
    const task = extracted.task;
    taskId = task.taskId;

    if (Array.isArray(task.targetPaths)) {
      for (const targetPath of task.targetPaths) {
        if (isProtectedPath(targetPath)) {
          throw new CodingSafetyError(
            `Task targets protected path "${targetPath}".`,
            "protected_path_blocked",
            { path: targetPath }
          );
        }
      }
    }

    const workspace = resolveIsolatedWorkspace(workspaceRoot, runId, taskId);
    const repoRoot = path.resolve(process.cwd());
    if (workspace.path.toLowerCase() === repoRoot.toLowerCase()) {
      throw new CodingSafetyError(
        "Coding Agent refuses to run directly in the repository root.",
        "workspace_not_isolated"
      );
    }

    await fs.mkdir(workspace.path, { recursive: true });

    const inspectionPrompt = [
      "READ-ONLY INSPECTION ONLY. Do not modify, create, or delete files.",
      "Do not read .env files, keys, credentials, or protected configuration.",
      `Task (${task.taskId}, priority ${task.priority ?? "medium"}): ${task.description}`,
      `Isolated workspace: ${workspace.path}`
    ].join("\n");

    const inspectionRaw = await tirionRunner(inspectionPrompt, {
      access: "manual",
      cwd: workspace.path,
      timeoutMs,
      phase: "read-only-inspection",
      taskId,
      runId
    });

    const inspectionSummary = extractSummaryText(inspectionRaw);
    const wantsModification = task.requestModification === true || context.requestModification === true;

    let permissionRecord = { mode: "manual", modificationGranted: false };
    let proposedChanges = assertChangesAreSafe(inspectionRaw?.proposedChanges ?? [], "proposedChanges");
    let appliedChanges = [];
    let implementationSummary = "";

    if (wantsModification) {
      const granted = validateModificationPermission(context.modificationPermission);
      permissionRecord = {
        mode: "manual",
        modificationGranted: true,
        grantedBy: granted.grantedBy,
        reason: granted.reason
      };

      const implementationPrompt = [
        "Implement only the approved change inside the isolated workspace.",
        "Never access secrets or modify protected configuration.",
        `Task (${task.taskId}): ${task.description}`,
        `Approved by: ${granted.grantedBy}`,
        `Isolated workspace: ${workspace.path}`
      ].join("\n");

      const implRaw = await tirionRunner(implementationPrompt, {
        access: "manual",
        cwd: workspace.path,
        timeoutMs,
        phase: "implementation",
        taskId,
        runId,
        modificationApproved: true
      });

      implementationSummary = extractSummaryText(implRaw);
      const implProposed = assertChangesAreSafe(implRaw?.proposedChanges ?? [], "proposedChanges");
      if (implProposed.length > 0) {
        proposedChanges = implProposed;
      }
      appliedChanges = assertChangesAreSafe(implRaw?.appliedChanges ?? [], "appliedChanges");
    }

    const idempotencyKey = buildIdempotencyKey({
      runId,
      agent: "coding-agent",
      taskId,
      stage: wantsModification ? "implement" : "inspect"
    });

    const result = {
      schemaVersion: "1.0",
      runId,
      taskId,
      idempotencyKey,
      worker: "tirion",
      workspace,
      inspection: {
        performed: true,
        readOnly: true,
        summary: inspectionSummary
      },
      permission: permissionRecord,
      proposedChanges,
      appliedChanges,
      protectedPathsChecked: true,
      secretsAccessed: false,
      rawOutputSummary: implementationSummary || inspectionSummary,
      taskContract: {
        taskId: task.taskId,
        idempotencyKey: task.idempotencyKey,
        title: task.title,
        description: task.description,
        priority: task.priority,
        permission: task.permission ?? "manual",
        readOnlyFirst: true,
        acceptanceCriteria: task.acceptanceCriteria ?? [],
        targetTests: task.targetTests ?? []
      }
    };

    await emit("agent.completed", {
      agent: "coding-agent",
      taskId,
      workspaceBranch: workspace.branchName,
      readOnlyInspection: true,
      modificationGranted: permissionRecord.modificationGranted,
      proposedChangeCount: proposedChanges.length,
      appliedChangeCount: appliedChanges.length
    });

    return result;
  } catch (error) {
    await emit("agent.failed", {
      agent: "coding-agent",
      taskId,
      code: error?.code ?? "coding_error",
      error: sanitizeErrorMessage(error)
    });
    throw error;
  }
}
