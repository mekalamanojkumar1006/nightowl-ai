import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";

import {
  createOmega,
  defineWorkflow,
  toolStep,
  FileWorkflowRunStore,
  FileOmegaDurableTaskJournalStore,
  createWorkflowCheckpointer,
  claimWaitingWorkflowRun,
  continueWorkflowRunRecord,
  saveClaimedWorkflowRun
} from "@future-agi/omega-core";

const mode = process.argv[2];
const runId = process.argv[3];
const storePath = process.argv[4];
const logPath = process.argv[5];

const task = "Verify Omega checkpoint recovery without repeating completed work.";

async function event(name, data = {}) {
  await mkdir(path.dirname(logPath), { recursive: true });
  await appendFile(
    logPath,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      runId,
      event: name,
      data
    }) + "\n",
    "utf8"
  );
}

function buildWorkflow() {
  const planner = {
    name: "recovery_test_planner",
    description: "Record the planner stage for the recovery test.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    execute: async () => {
      await event("planner.completed");
      return { planned: true };
    }
  };

  const worker = {
    name: "recovery_test_worker",
    description: "Simulate a deterministic worker for recovery testing.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    execute: async () => {
      await event("worker.completed");
      return { workerCompleted: true };
    }
  };

  const reviewer = {
    name: "recovery_test_reviewer",
    description: "Record the final reviewer stage.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    execute: async () => {
      await event("reviewer.completed");
      return {
        reviewCompleted: true,
        humanApprovalRequired: true,
        autoMerge: false
      };
    }
  };

  const workflow = defineWorkflow({
    name: "NightOwl Isolated Recovery Test",
    description: "Tests checkpoint recovery across separate Node.js processes.",
    steps: [
      toolStep("planner", planner, { arguments: {} }),
      toolStep("worker", worker, { arguments: {} }),
      toolStep("reviewer", reviewer, { arguments: {} })
    ]
  });

  return {
    workflow,
    app: createOmega({
      tools: [planner, worker, reviewer],
      journal: {
        store: new FileOmegaDurableTaskJournalStore(
          path.join(path.dirname(storePath), `${runId}.tool-journal.jsonl`)
        ),
        runId
      }
    })
  };
}

async function pauseProcess() {
  const store = new FileWorkflowRunStore(storePath);
  const checkpointer = createWorkflowCheckpointer({
    store,
    durability: "sync",
    claimLeaseMs: 300000,
    maxCheckpoints: 100
  });

  const { workflow, app } = buildWorkflow();

  console.log("PROCESS 1: Starting workflow.");
  const result = await app.runWorkflow(
    workflow,
    { input: { runId, task } },
    {
      threadId: runId,
      checkpointer,
      breakpoints: { after: ["planner"] }
    }
  );

  assert.equal(result.status, "waiting", "Expected Omega to pause at planner breakpoint.");

  const records = await store.readRecords();
  const record = [...records.values()].find(
    item => item.metadata?.threadId === runId
  );

  assert.ok(record, "Waiting workflow record was not persisted.");
  assert.equal(record.status, "waiting");

  const checkpoint = record.run.checkpoints.at(-1);
  assert.ok(checkpoint, "Missing checkpoint.");
  assert.ok(
    checkpoint.completedNodeIds.includes("planner"),
    "Planner was not recorded as completed."
  );
  assert.ok(
    checkpoint.nextNodeIds.includes("worker"),
    "Worker was not recorded as the next stage."
  );

  console.log("PASS: Planner checkpoint persisted.");
  console.log("PASS: Workflow paused with waiting status.");
  console.log("PASS: Worker is the next scheduled stage.");
  console.log("PROCESS 1 EXITING.");
}

async function resumeProcess() {
  const store = new FileWorkflowRunStore(storePath);
  const records = await store.readRecords();

  const record = [...records.values()].find(
    item => item.metadata?.threadId === runId
  );

  assert.ok(record, "Could not find the interrupted workflow.");
  assert.equal(record.status, "waiting", "Workflow is not waiting.");

  const previousCheckpoint = record.run.checkpoints.at(-1);
  assert.ok(previousCheckpoint, "Missing recovery checkpoint.");

  console.log("PROCESS 2: Loaded persisted workflow.");
  console.log("Claiming durable run:", record.id);

  const claim = await claimWaitingWorkflowRun(store, record.id, {
    source: "nightowl-recovery-test",
    expectedCheckpointId: previousCheckpoint.id,
    leaseMs: 300000
  });

  const claimedRecord = claim.record;
  const checkpoint = claimedRecord.run.checkpoints.at(-1);

  const { workflow, app } = buildWorkflow();

  const resumed = await app.resumeWorkflow(
    workflow,
    claimedRecord.input.input,
    {
      checkpoint,
      previousSteps: claimedRecord.run.steps,
      previousCheckpoints: claimedRecord.run.checkpoints,
      runId: claimedRecord.run.id
    }
  );

  const continuation = continueWorkflowRunRecord({
    record: claimedRecord,
    workflow: workflow.workflow,
    input: claimedRecord.input,
    run: resumed,
    checkpointId: checkpoint.id,
    source: "nightowl-recovery-test"
  });

  const saved = await saveClaimedWorkflowRun(
    store,
    continuation,
    claim.claimId
  );

  assert.equal(saved.status, "succeeded", "Resumed workflow did not succeed.");

  console.log("PASS: Workflow resumed from its saved checkpoint.");
  console.log("PASS: Continuation saved under original durable run ID.");
  console.log("PASS: Final workflow status is succeeded.");
}

async function parentTest() {
  const id = randomUUID();
  const testRunId = `omega-recovery-${id}`;
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "nightowl-omega-recovery-"));
  const omegaHome = path.join(tempRoot, "omega-home");
  await mkdir(omegaHome, { recursive: true });
  const testStoreKey = randomBytes(32).toString("base64");
  const testStore = path.join(tempRoot, "data", `${testRunId}.json`);
  const testLog = path.join(tempRoot, "runs", testRunId, "events.jsonl");
  const journalPath = path.join(tempRoot, "data", `${testRunId}.tool-journal.jsonl`);
  const script = path.resolve("tests", "omega-recovery.test.mjs");

  const originalOmegaHome = process.env.OMEGA_HOME;
  const originalStoreKey = process.env.OMEGA_STORE_KEY;
  process.env.OMEGA_HOME = omegaHome;
  process.env.OMEGA_STORE_KEY = testStoreKey;

  const childEnv = {
    ...process.env,
    OMEGA_HOME: omegaHome,
    OMEGA_STORE_KEY: testStoreKey
  };

  function runChild(childMode) {
    const result = spawnSync(
      process.execPath,
      [script, childMode, testRunId, testStore, testLog],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 120000,
        env: childEnv,
        windowsHide: true
      }
    );

    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");

    if (result.error) throw result.error;
    assert.equal(
      result.status,
      0,
      `${childMode} process failed with exit code ${result.status}`
    );
  }

  try {
    console.log("\n=== OMEGA CROSS-PROCESS RECOVERY TEST ===");
    console.log("Test run:", testRunId);

    // First independent Node process.
    runChild("pause");

    // Verify encrypted persistence on disk without weakening encryption.
    const encryptedStoreRaw = await readFile(testStore, "utf8");
    assert.ok(
      !encryptedStoreRaw.includes(task),
      "Workflow store unexpectedly contained plaintext task data."
    );
    const markerRaw = await readFile(`${testStore}.encrypted`, "utf8");
    assert.ok(markerRaw.trim().length > 0, "Missing encrypted store marker.");

    // Confirm the first process left a durable waiting run.
    const store = new FileWorkflowRunStore(testStore);
    const records = await store.readRecords();
    const waitingRecord = [...records.values()].find(
      item => item.metadata?.threadId === testRunId
    );

    assert.ok(waitingRecord, "First process did not persist a run.");
    assert.equal(waitingRecord.status, "waiting");

    // Second independent Node process.
    runChild("resume");

    const journalContents = await readFile(journalPath, "utf8");

    assert.ok(
      journalContents.trim().length > 0,
      "Durable tool journal was not persisted."
    );

    console.log("PASS: Durable tool journal persisted across processes.");

    // Verify the durable result and execution counts.
    const finalRecords = await store.readRecords();
    const finalRecord = finalRecords.get(waitingRecord.id);

    assert.ok(finalRecord, "Final durable record is missing.");
    assert.equal(finalRecord.status, "succeeded");

    const lines = (await readFile(testLog, "utf8"))
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => JSON.parse(line));

    const count = name => lines.filter(item => item.event === name).length;

    assert.equal(count("planner.completed"), 1, "Planner executed more than once.");
    assert.equal(count("worker.completed"), 1, "Worker did not execute exactly once.");
    assert.equal(count("reviewer.completed"), 1, "Reviewer did not execute exactly once.");

    console.log("\n=== RECOVERY TEST RESULTS ===");
    console.log("PASS: Two separate Node.js processes executed.");
    console.log("PASS: Isolated ephemeral encryption key used (no user store.key touched).");
    console.log("PASS: Encrypted checkpoint store survived process exit.");
    console.log("PASS: Planner was executed exactly once.");
    console.log("PASS: Worker executed after restart.");
    console.log("PASS: Reviewer executed after restart.");
    console.log("PASS: Durable run completed successfully.");
    console.log("PASS: No completed test stage was repeated.");
    console.log("\nOMEGA CROSS-PROCESS RECOVERY TEST PASSED.");
  } finally {
    if (originalOmegaHome === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = originalOmegaHome;
    }
    if (originalStoreKey === undefined) {
      delete process.env.OMEGA_STORE_KEY;
    } else {
      process.env.OMEGA_STORE_KEY = originalStoreKey;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

try {
  if (mode === "pause") {
    await pauseProcess();
  } else if (mode === "resume") {
    await resumeProcess();
  } else {
    await parentTest();
  }
} catch (error) {
  console.error("\nOMEGA RECOVERY TEST FAILED:");
  console.error(error);
  process.exitCode = 1;
}
