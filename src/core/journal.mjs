import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const DATA_DIR = path.resolve("data");
const JOURNAL = path.join(DATA_DIR, "task-journal.json");

async function ensureStore() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(JOURNAL);
  } catch {
    await atomicWrite(JOURNAL, { version: 1, tasks: {} });
  }
}

async function atomicWrite(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(temp, file);
}

export async function readJournal() {
  await ensureStore();
  return JSON.parse(await fs.readFile(JOURNAL, "utf8"));
}

export async function updateTask(taskId, patch) {
  const journal = await readJournal();
  const previous = journal.tasks[taskId] ?? {
    id: taskId,
    status: "pending",
    attempts: 0,
    createdAt: new Date().toISOString()
  };

  journal.tasks[taskId] = {
    ...previous,
    ...patch,
    updatedAt: new Date().toISOString()
  };

  await atomicWrite(JOURNAL, journal);
  return journal.tasks[taskId];
}

export async function taskIdFor(runId, name) {
  return crypto.createHash("sha256")
    .update(`${runId}:${name}`)
    .digest("hex")
    .slice(0, 24);
}

export async function isCompleted(taskId) {
  const journal = await readJournal();
  return journal.tasks[taskId]?.status === "completed";
}
