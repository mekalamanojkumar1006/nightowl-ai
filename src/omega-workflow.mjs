import {
  createOmega,
  defineWorkflow,
  toolStep,
  FileWorkflowRunStore,
  FileOmegaDurableTaskJournalStore,
  createWorkflowCheckpointer
} from "@future-agi/omega-core";

import { runTirion } from "./integrations/tirion.mjs";
import { appendFile, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

async function appendEvent(runId, event, data = {}) {
  const directory = path.resolve("runs", runId);
  await mkdir(directory, { recursive: true });
  const record = {
    timestamp: new Date().toISOString(),
    runId,
    event,
    data
  };
  await appendFile(
    path.join(directory, "events.jsonl"),
    JSON.stringify(record) + "\n",
    "utf8"
  );
}

const runId = `omega-${randomUUID()}`;
const task = "Inspect the NightOwl AI project and report a safe next implementation step. Do not modify files.";

const plannerTool = {
  name: "nightowl_planner",
  description: "Prepare a safe development task for the NightOwl AI worker.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false
  },
  execute: async () => {
    const result = {
      runId,
      task,
      worker: "Tirion",
      permission: "manual"
    };
    await appendEvent(runId, "omega.planner.completed", result);
    return result;
  }
};

const tirionTool = {
  name: "nightowl_tirion_worker",
  description: "Run Tirion to inspect the NightOwl AI project and recommend a next step.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string" }
    },
    required: ["prompt"],
    additionalProperties: false
  },
  mutating: false,
  annotations: {
    readOnly: true
  },
  execute: async ({ prompt }) => {
    await appendEvent(runId, "omega.tirion.started", { prompt });

    const result = await runTirion(prompt, {
      timeoutMs: 180000,
      access: "manual"
    });

    const output = {
      success: true,
      output: String(result.stdout ?? result.output ?? result).slice(0, 12000)
    };

    await appendEvent(runId, "omega.tirion.completed", {
      outputLength: output.output.length
    });

    return output;
  }
};

const reviewerTool = {
  name: "nightowl_reviewer",
  description: "Record the review stage of the NightOwl workflow.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false
  },
  execute: async () => {
    const result = {
      reviewStage: "completed",
      humanApprovalRequired: true,
      autoMerge: false
    };
    await appendEvent(runId, "omega.reviewer.completed", result);
    return result;
  }
};

const workflow = defineWorkflow({
  name: "NightOwl Overnight Development Workflow",
  description: "Planner, Tirion coding worker, and reviewer stages.",
  steps: [
    toolStep("planner", plannerTool, { arguments: {} }),
    toolStep("tirion-worker", tirionTool, {
      arguments: {
        prompt: task
      }
    }),
    toolStep("reviewer", reviewerTool, { arguments: {} })
  ]
});

const toolJournalPath = path.resolve(
  "data",
  `${runId}.tool-journal.jsonl`
);

const toolJournalStore = new FileOmegaDurableTaskJournalStore(
  toolJournalPath
);

const app = createOmega({
  tools: [plannerTool, tirionTool, reviewerTool],
  journal: {
    store: toolJournalStore,
    runId
  }
});

const storePath = path.resolve("data", "omega-workflow-runs.json");
const store = new FileWorkflowRunStore(storePath);

const checkpointer = createWorkflowCheckpointer({
  store,
  durability: "sync",
  claimLeaseMs: 300000,
  maxCheckpoints: 100
});

await appendEvent(runId, "omega.workflow.started", {
  workflow: workflow.name,
  storePath
});

console.log("Run ID:", runId);
console.log("Workflow:", workflow.name);
console.log("Checkpoint store:", storePath);
console.log("\n=== RUNNING OMEGA WORKFLOW ===");

const result = await app.runWorkflow(
  workflow,
  {
    input: {
      runId,
      task
    }
  },
  {
    threadId: runId,
    checkpointer
  }
);

await appendEvent(runId, "omega.workflow.finished", {
  status: result?.status ?? "returned",
  result
});

console.log("\n=== OMEGA WORKFLOW RESULT ===");
console.log(JSON.stringify(result, null, 2));

if (result?.status === "failed" || result?.status === "refused") {
  process.exitCode = 1;
} else {
  console.log("\nOMEGA WORKFLOW CALL COMPLETED.");
}
