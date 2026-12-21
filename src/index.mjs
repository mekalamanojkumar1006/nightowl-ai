import crypto from "node:crypto";
import { updateTask, taskIdFor, isCompleted } from "./core/journal.mjs";
import { createLogger } from "./core/logger.mjs";
import { plannerWorker } from "./workers/planner.mjs";
import { reviewerWorker } from "./workers/reviewer.mjs";

const runId = process.argv[2] || `nightowl-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const simulateCrash = process.argv.includes("--simulate-crash");
const log = await createLogger(runId);

await log("run.started", { runId });

const planId = await taskIdFor(runId, "planner");
let plan;

if (await isCompleted(planId)) {
  await log("planner.skipped.already_completed");
} else {
  await updateTask(planId, { status: "running", attempts: 1 });
  plan = await plannerWorker({ task: "Prepare nightly developer maintenance" }, log);
  await updateTask(planId, { status: "completed", result: plan });
}

if (!plan) {
  const { readJournal } = await import("./core/journal.mjs");
  const journal = await readJournal();
  plan = journal.tasks[planId]?.result;
}

if (!plan) throw new Error("Planner checkpoint is missing; cannot continue.");

if (simulateCrash) {
  await log("run.interrupted.intentionally", { runId });
  console.log("\nSimulated interruption. Restart with the same run ID to continue.");
  process.exit(23);
}

const reviewId = await taskIdFor(runId, "reviewer");

if (await isCompleted(reviewId)) {
  await log("reviewer.skipped.already_completed");
} else {
  await updateTask(reviewId, { status: "running", attempts: 1 });
  const review = await reviewerWorker(plan, log);
  await updateTask(reviewId, { status: "completed", result: review });
}

await log("run.completed", { runId });
console.log(`\nNightOwl run completed: ${runId}`);
