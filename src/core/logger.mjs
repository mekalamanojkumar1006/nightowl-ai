import fs from "node:fs/promises";
import path from "node:path";

export async function createLogger(runId) {
  const dir = path.resolve("runs", runId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "events.jsonl");

  return async function log(event, details = {}) {
    const record = {
      timestamp: new Date().toISOString(),
      runId,
      event,
      details
    };
    await fs.appendFile(file, JSON.stringify(record) + "\n", "utf8");
    console.log(`[${record.timestamp}] ${event}`);
  };
}
