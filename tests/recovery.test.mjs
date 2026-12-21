import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";

const runId = `recovery-test-${Date.now()}`;
const first = spawnSync(process.execPath, [
  "src/index.mjs", runId, "--simulate-crash"
], { encoding: "utf8" });

assert.equal(first.status, 23, `Expected simulated interruption. Output: ${first.stdout}\n${first.stderr}`);

const second = spawnSync(process.execPath, [
  "src/index.mjs", runId
], { encoding: "utf8" });

assert.equal(second.status, 0, `Recovery failed. Output: ${second.stdout}\n${second.stderr}`);

const journal = JSON.parse(await fs.readFile("data/task-journal.json", "utf8"));
const planner = Object.values(journal.tasks).find(t => t.id && t.status === "completed" && t.result?.tasks);
assert.ok(planner, "Planner completion receipt not found.");

const events = await fs.readFile(`runs/${runId}/events.jsonl`, "utf8");
assert.match(events, /planner\.skipped\.already_completed/, "Planner was not skipped after restart.");
assert.match(events, /reviewer\.completed/, "Reviewer did not complete after restart.");

console.log("PASS: interruption simulated.");
console.log("PASS: completed planner was not repeated after restart.");
console.log("PASS: reviewer resumed and completed.");
