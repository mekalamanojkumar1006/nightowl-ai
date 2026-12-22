import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const DATA_DIR = path.resolve("data");
const JOURNAL = path.join(DATA_DIR, "task-journal.json");
let tempCounter = 0;

function resolveJournalPath(options) {
  return options?.journalPath ? path.resolve(options.journalPath) : JOURNAL;
}

async function ensureStore(journalFile) {
  await fs.mkdir(path.dirname(journalFile), { recursive: true });
  try {
    await fs.access(journalFile);
  } catch {
    await atomicWrite(journalFile, { version: 1, tasks: {}, receipts: {} });
  }
}

async function atomicWrite(file, value) {
  tempCounter += 1;
  const temp = `${file}.${process.pid}.${tempCounter}.tmp`;
  const handle = await fs.open(temp, "w");
  try {
    await handle.writeFile(JSON.stringify(value, null, 2), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temp, file);
}

export async function readJournal(options = {}) {
  const journalFile = resolveJournalPath(options);
  await ensureStore(journalFile);
  const parsed = JSON.parse(await fs.readFile(journalFile, "utf8"));
  return {
    version: parsed.version ?? 1,
    tasks: parsed.tasks ?? {},
    receipts: parsed.receipts ?? {}
  };
}

export async function getTask(taskId, options = {}) {
  const journal = await readJournal(options);
  return journal.tasks[taskId];
}

export async function updateTask(taskId, patch, options = {}) {
  const journalFile = resolveJournalPath(options);
  const journal = await readJournal(options);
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

  await atomicWrite(journalFile, journal);
  return journal.tasks[taskId];
}

export async function recordFailureAttempt(taskId, errorMessage, options = {}) {
  const previous = await getTask(taskId, options);
  const attempts = (previous?.attempts ?? 0) + 1;
  return updateTask(
    taskId,
    {
      status: "failed",
      attempts,
      lastError: String(errorMessage ?? "Unknown error").slice(0, 1000),
      failedAt: new Date().toISOString()
    },
    options
  );
}

export async function taskIdFor(runId, name) {
  return crypto.createHash("sha256")
    .update(`${runId}:${name}`)
    .digest("hex")
    .slice(0, 24);
}

export function stableTaskId(descriptor) {
  const normalized = String(descriptor ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const digest = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `task-${digest}`;
}

export function buildIdempotencyKey({ runId, agent, taskId, stage }) {
  const parts = [runId, agent, taskId, stage ?? agent].map(value => String(value ?? ""));
  return crypto.createHash("sha256").update(parts.join(":")).digest("hex").slice(0, 32);
}

export async function getReceipt(idempotencyKey, options = {}) {
  const journal = await readJournal(options);
  return journal.receipts[idempotencyKey];
}

export async function recordReceipt(idempotencyKey, receipt, options = {}) {
  const journalFile = resolveJournalPath(options);
  const journal = await readJournal(options);
  const existing = journal.receipts[idempotencyKey];
  if (existing?.status === "completed" && receipt.status !== "completed") {
    throw new Error(`Cannot overwrite completed receipt ${idempotencyKey} with status ${receipt.status}.`);
  }
  const now = new Date().toISOString();
  journal.receipts[idempotencyKey] = {
    ...(existing ?? { idempotencyKey, createdAt: now }),
    ...receipt,
    idempotencyKey,
    updatedAt: now
  };
  await atomicWrite(journalFile, journal);
  return journal.receipts[idempotencyKey];
}

export async function isCompleted(taskId, options = {}) {
  const journal = await readJournal(options);
  return journal.tasks[taskId]?.status === "completed";
}
