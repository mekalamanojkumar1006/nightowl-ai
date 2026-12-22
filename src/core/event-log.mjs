import fs from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "./safety.mjs";

export const DEFAULT_RUNS_DIR = path.resolve("runs");

export const OBSERVABILITY_EVENTS = Object.freeze([
  "agent.started",
  "agent.completed",
  "agent.failed",
  "task.assigned",
  "task.skipped",
  "review.passed",
  "review.failed",
  "github.prepared",
  "workflow.resumed"
]);

export function resolveEventLogPath(runId, runsDir = DEFAULT_RUNS_DIR) {
  if (typeof runId !== "string" || !runId.trim()) {
    throw new Error("A non-empty runId is required for event logging.");
  }
  if (runId.includes("/") || runId.includes("\\") || runId.includes("..")) {
    throw new Error(`Invalid runId for event log path: ${runId}`);
  }
  return path.join(path.resolve(runsDir), runId, "events.jsonl");
}

export function createEventLogger(runId, options = {}) {
  const runsDir = options.runsDir ?? DEFAULT_RUNS_DIR;
  const silent = options.silent ?? false;
  const logFile = resolveEventLogPath(runId, runsDir);
  let dirReady = false;
  let writeChain = Promise.resolve();

  async function writeRecord(event, data = {}, context = {}) {
    if (typeof event !== "string" || !event.trim()) {
      throw new Error("A non-empty event name is required.");
    }

    const record = {
      timestamp: new Date().toISOString(),
      runId,
      event,
      ...(context.agent ? { agent: String(context.agent) } : {}),
      ...(context.taskId ? { taskId: String(context.taskId) } : {}),
      data: redactSecrets(data)
    };

    const line = `${JSON.stringify(record)}\n`;

    const operation = async () => {
      if (!dirReady) {
        await fs.mkdir(path.dirname(logFile), { recursive: true });
        dirReady = true;
      }
      const handle = await fs.open(logFile, "a");
      try {
        await handle.write(line, null, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (!silent) {
        console.log(`[${record.timestamp}] ${event}`);
      }
    };

    const next = writeChain.then(operation, operation);
    writeChain = next.catch(() => {});
    await next;
    return record;
  }

  return Object.freeze({
    runId,
    logFile,
    emit: writeRecord
  });
}

export async function readEvents(runId, options = {}) {
  const logFile = resolveEventLogPath(runId, options.runsDir ?? DEFAULT_RUNS_DIR);
  try {
    const content = await fs.readFile(logFile, "utf8");
    return content
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}
