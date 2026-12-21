import {
  buildIdempotencyKey,
  isCompleted,
  stableTaskId
} from "../core/journal.mjs";
import {
  PROTECTED_PATH_LABELS,
  isProtectedPath,
  sanitizeErrorMessage
} from "../core/safety.mjs";

export const PRIORITY_RANKS = Object.freeze({
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
});

const VALID_TASK_ID = /^[A-Za-z0-9._:-]{3,64}$/;
const VALID_DUPLICATE_POLICIES = new Set(["deduplicate", "reject"]);

export class PlannerValidationError extends Error {
  constructor(message, code = "planner_validation_error", details = {}) {
    super(message);
    this.name = "PlannerValidationError";
    this.code = code;
    this.details = details;
  }
}

function normalizePriority(value, index) {
  if (value === undefined || value === null || value === "") {
    return "medium";
  }
  const normalized = String(value).trim().toLowerCase();
  if (!Object.hasOwn(PRIORITY_RANKS, normalized)) {
    throw new PlannerValidationError(
      `Task at index ${index} has invalid priority "${String(value)}". Expected critical, high, medium, or low.`,
      "invalid_priority",
      { index, priority: String(value) }
    );
  }
  return normalized;
}

function normalizeTaskId(rawTask, index, title, description) {
  const provided = rawTask.taskId ?? rawTask.id;
  if (provided === undefined || provided === null || provided === "") {
    return stableTaskId(`${title}|${description}`);
  }
  const trimmed = String(provided).trim();
  if (!VALID_TASK_ID.test(trimmed)) {
    throw new PlannerValidationError(
      `Task at index ${index} has invalid taskId "${trimmed}".`,
      "invalid_task_id",
      { index, taskId: trimmed }
    );
  }
  return trimmed;
}

function validateTargetPaths(rawPaths, taskId) {
  if (rawPaths === undefined) return [];
  if (!Array.isArray(rawPaths)) {
    throw new PlannerValidationError(
      `Task ${taskId} targetPaths must be an array.`,
      "invalid_target_paths",
      { taskId }
    );
  }
  const sanitized = [];
  for (const entry of rawPaths) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new PlannerValidationError(
        `Task ${taskId} contains an empty target path.`,
        "invalid_target_paths",
        { taskId }
      );
    }
    if (isProtectedPath(entry)) {
      throw new PlannerValidationError(
        `Task ${taskId} targets protected path "${entry}".`,
        "protected_target_path",
        { taskId, path: entry }
      );
    }
    sanitized.push(entry.trim());
  }
  return sanitized;
}

function normalizeStringList(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter(item => typeof item === "string" && item.trim().length > 0)
    .map(item => item.trim());
}

function validateQueueInput(input) {
  if (!input || typeof input !== "object") {
    throw new PlannerValidationError("Planner input must be an object.", "invalid_input");
  }
  const runId = typeof input.runId === "string" ? input.runId.trim() : "";
  if (!runId || runId.includes("/") || runId.includes("\\") || runId.includes("..")) {
    throw new PlannerValidationError("Planner requires a valid non-empty runId.", "invalid_run_id");
  }
  const duplicatePolicy = input.duplicatePolicy ?? "deduplicate";
  if (!VALID_DUPLICATE_POLICIES.has(duplicatePolicy)) {
    throw new PlannerValidationError(
      `Unsupported duplicatePolicy "${duplicatePolicy}".`,
      "invalid_duplicate_policy"
    );
  }
  if (!Array.isArray(input.taskQueue) || input.taskQueue.length === 0) {
    throw new PlannerValidationError(
      "Planner taskQueue must be a non-empty array.",
      "empty_task_queue"
    );
  }
  return { runId, duplicatePolicy, taskQueue: input.taskQueue };
}

function validateTaskEntry(rawTask, index) {
  if (!rawTask || typeof rawTask !== "object") {
    throw new PlannerValidationError(
      `Task at index ${index} must be an object.`,
      "invalid_task_entry",
      { index }
    );
  }
  const description = typeof rawTask.description === "string" ? rawTask.description.trim() : "";
  if (description.length < 5) {
    throw new PlannerValidationError(
      `Task at index ${index} requires a description of at least 5 characters.`,
      "invalid_task_description",
      { index }
    );
  }
  const titleRaw = typeof rawTask.title === "string" ? rawTask.title.trim() : "";
  const title = titleRaw || description.slice(0, 72);
  const priority = normalizePriority(rawTask.priority, index);
  const taskId = normalizeTaskId(rawTask, index, title, description);
  const targetPaths = validateTargetPaths(rawTask.targetPaths, taskId);

  return {
    taskId,
    title,
    description,
    priority,
    priorityRank: PRIORITY_RANKS[priority],
    targetPaths,
    acceptanceCriteria: normalizeStringList(rawTask.acceptanceCriteria, [
      "Complete read-only inspection before any modification.",
      "Pass automated validation tests and safety checks."
    ]),
    targetTests: normalizeStringList(rawTask.targetTests),
    requestModification: rawTask.requestModification === true
  };
}

export async function runPlannerAgent(input, context = {}) {
  const logger = context.logger;
  const journalOptions = context.journalOptions ?? {};
  const emit = async (event, data, taskId) => {
    if (logger) {
      await logger.emit(event, data, { agent: "planner", taskId });
    }
  };

  await emit("agent.started", { agent: "planner" });

  try {
    const { runId, duplicatePolicy, taskQueue } = validateQueueInput(input);
    const seenIds = new Set();
    const duplicateIds = [];
    const accepted = [];
    const skippedTasks = [];

    for (let index = 0; index < taskQueue.length; index += 1) {
      const normalized = validateTaskEntry(taskQueue[index], index);

      if (seenIds.has(normalized.taskId)) {
        duplicateIds.push(normalized.taskId);
        if (duplicatePolicy === "reject") {
          continue;
        }
        const skipRecord = { taskId: normalized.taskId, reason: "duplicate_in_queue" };
        skippedTasks.push(skipRecord);
        await emit("task.skipped", skipRecord, normalized.taskId);
        continue;
      }
      seenIds.add(normalized.taskId);

      const alreadyCompleted = await isCompleted(normalized.taskId, journalOptions);
      if (alreadyCompleted) {
        duplicateIds.push(normalized.taskId);
        if (duplicatePolicy === "reject") {
          continue;
        }
        const skipRecord = { taskId: normalized.taskId, reason: "already_completed" };
        skippedTasks.push(skipRecord);
        await emit("task.skipped", skipRecord, normalized.taskId);
        continue;
      }

      const idempotencyKey = buildIdempotencyKey({
        runId,
        agent: "planner",
        taskId: normalized.taskId,
        stage: "contract"
      });

      accepted.push({
        taskId: normalized.taskId,
        idempotencyKey,
        sequence: index,
        title: normalized.title,
        description: normalized.description,
        priority: normalized.priority,
        priorityRank: normalized.priorityRank,
        workspaceMode: "isolated",
        permission: "manual",
        readOnlyFirst: true,
        requestModification: normalized.requestModification,
        targetPaths: normalized.targetPaths,
        protectedPaths: [...PROTECTED_PATH_LABELS],
        acceptanceCriteria: normalized.acceptanceCriteria,
        targetTests: normalized.targetTests
      });
    }

    if (duplicatePolicy === "reject" && duplicateIds.length > 0) {
      throw new PlannerValidationError(
        `Duplicate or already-completed task IDs detected: ${duplicateIds.join(", ")}.`,
        "duplicate_task_id",
        { duplicateTaskIds: [...new Set(duplicateIds)] }
      );
    }

    accepted.sort((a, b) => {
      if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
      if (a.sequence !== b.sequence) return a.sequence - b.sequence;
      return a.taskId.localeCompare(b.taskId);
    });

    for (const contract of accepted) {
      await emit(
        "task.assigned",
        {
          taskId: contract.taskId,
          idempotencyKey: contract.idempotencyKey,
          priority: contract.priority,
          title: contract.title
        },
        contract.taskId
      );
    }

    const result = {
      schemaVersion: "1.0",
      runId,
      generatedAt: new Date().toISOString(),
      duplicatePolicy,
      totalSubmitted: taskQueue.length,
      assignedCount: accepted.length,
      skippedCount: skippedTasks.length,
      tasks: accepted,
      skippedTasks,
      activeTask: accepted[0] ?? null
    };

    await emit("agent.completed", {
      agent: "planner",
      assignedCount: accepted.length,
      skippedCount: skippedTasks.length,
      activeTaskId: result.activeTask?.taskId ?? null
    }, result.activeTask?.taskId);

    return result;
  } catch (error) {
    await emit("agent.failed", {
      agent: "planner",
      code: error?.code ?? "planner_error",
      error: sanitizeErrorMessage(error)
    });
    throw error;
  }
}
