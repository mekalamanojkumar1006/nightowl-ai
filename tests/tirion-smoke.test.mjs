import assert from "node:assert/strict";
import { runTirion } from "../src/integrations/tirion.mjs";
import { createLogger } from "../src/core/logger.mjs";

const runId = `tirion-smoke-${Date.now()}`;
const log = await createLogger(runId);

await log("tirion.test.started");

const result = await runTirion(
  "Reply with exactly this text and nothing else: NIGHTOWL_TIRION_OK",
  { access: "manual", timeoutMs: 120000 }
);

assert.equal(result.exitCode, 0);
assert.ok(
  result.stdout.includes("NIGHTOWL_TIRION_OK"),
  `Expected response marker not found. Output:\n${result.stdout}`
);

await log("tirion.test.passed", {
  exitCode: result.exitCode,
  responseMarker: "NIGHTOWL_TIRION_OK"
});

console.log("\nPASS: Node.js successfully invoked Tirion.");
console.log("PASS: Tirion returned the expected response.");
console.log("PASS: Integration test was recorded.");
