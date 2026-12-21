# NightOwl AI

**A durable multi-agent developer-assistant workflow powered by Omega 1.5.x and Tirion.**

NightOwl AI coordinates four cooperating AI agents through a checkpointed Omega workflow, preserves execution state across restarts, enforces read-only-first safety boundaries, validates work through automated checks, and requires human approval before any GitHub publication.

## Architecture

### Phase 1 Multi-Agent Workflow (`src/multi-agent.mjs`)

```text
Task Queue + Options (runId, duplicatePolicy, adapters)
   |
   v
Planner Agent (toolStep: planner)
   |-- [assignedCount == 0: fallback] ----------------------------+
   |                                                              |
   v [assignedCount > 0]                                          |
Coding Agent (toolStep: coding-agent)                             |
   |  (isolated workspace, read-only-first via runTirion)         |
   v                                                              |
Reviewer Agent (toolStep: reviewer)                               |
   |  (safety checks + allowlisted automated tests)               |
   |  (failed/unsafe -> review.failed, halts; NOT completed)      |
   v                                                              |
GitHub Agent (toolStep: github-agent)                             |
   |  (mock adapter: branch + draft PR metadata only)             |
   v                                                              |
Human Approval Gate (approvalStep: github-publish-approval)       |
   |  (required: true -> pauses with status: "waiting")           |
   |  (approve -> succeeds; reject -> fails, never publishes)     |
   v                                                              v
Workflow Output (autoMerge: false, externalSideEffects: false)
```

### Legacy Sequential Prototype (Preserved)

The original prototype workflow (`src/index.mjs` and `src/omega-workflow.mjs`) remains intact so existing scripts and recovery tests continue working unchanged.

## Agent Responsibilities

| Agent | Module | Responsibility |
|---|---|---|
| Planner Agent | `src/agents/planner-agent.mjs` | Validates task queues and priorities (`critical`, `high`, `medium`, `low`), assigns stable SHA-256 task IDs, prevents duplicate execution (`deduplicate` or `reject`), and outputs structured task contracts. |
| Coding Agent | `src/agents/coding-agent.mjs` | Delegates execution to `runTirion()` inside an isolated workspace (`data/workspaces/<runId>/<taskId>`), performs read-only inspection first, requires explicit human permission before file modifications, and blocks protected paths and secret-like content. |
| Reviewer Agent | `src/agents/reviewer-agent.mjs` | Verifies workspace isolation, read-only inspection, protected paths, and secret patterns; runs allowlisted automated tests (`node` only, `shell: false`); rejects failed, unsafe, or unvalidated runs and never claims approval without executing tests. |
| GitHub Agent | `src/agents/github-agent.mjs` | Provides a safe integration boundary and mock adapter (`createMockGitHubAdapter`). Prepares branch and draft pull-request metadata only; never publishes or merges automatically and refuses `publish()` without a verified human approval receipt. |

### Supporting Core Modules

| Module | Responsibility |
|---|---|
| `src/orchestrator/multi-agent-workflow.mjs` | Defines the Omega 1.5.0 workflow graph (`defineWorkflow`, `toolStep`, `approvalStep`, `outputStep`, `workflowEdge`), sync checkpointer, cross-process resume (`claimWaitingWorkflowRun`, `continueWorkflowRunRecord`, `saveClaimedWorkflowRun`), claim release on error, and graceful `drain` shutdown controller. |
| `src/core/journal.mjs` | Atomic, fsynced task journal (`data/task-journal.json`) storing task status, attempt counts, failure metadata, and idempotency receipts (backwards-compatible with `src/index.mjs`). |
| `src/core/event-log.mjs` | Secret-redacted, fsynced JSONL observability logger writing `runs/<runId>/events.jsonl`. |
| `src/core/safety.mjs` | Protected path patterns, path traversal checks, isolated workspace resolver, branch segment sanitizer, secret pattern detector, and deep secret redaction. |
| `src/integrations/tirion.mjs` | Safe `spawn` wrapper for the Tirion CLI (`shell: false`, `windowsHide: true`, timeout, 1 MB output cap, optional `cwd` and `env`). |

## Requirements

- Node.js 26 (or compatible supported version; `@future-agi/omega-core` declares `>=22.18.0`)
- npm
- Git
- Installed `@future-agi/omega-core`, `@future-agi/omega-memory`, and `@future-agi/omega-sdk` (`1.5.0`)
- Tirion CLI (authenticated locally) for live Tirion runs and `npm run test:tirion`

## Installation

```bash
npm ci
```

## Workflow Execution

### Multi-Agent CLI (`src/multi-agent.mjs`)

Run safely with deterministic mock workers (no live AI credentials required):

```bash
npm run multi-agent -- start --mock --run-id my-run-1 --task "Inspect repository and recommend next step." --priority high
```

Resume a paused, interrupted, or drained run under the same durable run ID:

```bash
npm run multi-agent -- resume my-run-1 --mock
```

Approve the human approval gate (optionally recording a simulated mock publication receipt with `--publish-mock`):

```bash
npm run multi-agent -- approve my-run-1 --mock --approver "operator-name" --reason "Validated tests and checks." --publish-mock
```

Reject the human approval gate (requires `--reason`):

```bash
npm run multi-agent -- reject my-run-1 --mock --reason "Needs additional verification."
```

Omit `--mock` to delegate coding inspection to the local authenticated Tirion CLI and run real Node.js validation commands.

### Preserved Prototype Commands

```bash
npm start
npm run omega:smoke
```

## Recovery Behavior

NightOwl Phase 1 uses three complementary durability layers:

1. **Omega synchronous checkpoints**: `FileWorkflowRunStore` (`data/omega-multi-agent-runs.json`, encrypted with Omega's store key) with `createWorkflowCheckpointer({ durability: "sync" })`. Completed stages are skipped on resume via `checkpoint.nextNodeIds`.
2. **Omega durable tool journal**: `FileOmegaDurableTaskJournalStore` (`data/<runId>.tool-journal.jsonl`). Records `started`/`succeeded`/`failed` activity entries. Non-read-only stages (such as `coding-agent`) are refused automatic re-execution on indeterminate failure until inspected.
3. **Local task journal and idempotency receipts**: `data/task-journal.json` (atomic temp-file + `fsync` + rename) tracks task lifecycle, retry attempts, failure errors, and SHA-256 idempotency receipts.

Additional recovery guarantees:

- **Cross-process resumption**: Uses `claimWaitingWorkflowRun`, `continueWorkflowRunRecord`, and `saveClaimedWorkflowRun` under the original durable run ID.
- **Claim safety**: Failed resumes call `releaseWorkflowRunClaim` so runs do not remain stuck locked.
- **Graceful shutdown**: `SIGINT` and `SIGTERM` abort the `drain` `AbortSignal` passed to Omega, allowing the current superstep to finish and checkpoint before exiting as `waiting`.
- **No silent skips**: Failures throw and persist as `failed` with incremented attempt counts. Non-retryable validation, permission, safety, and review-rejection errors are never retried.

## Observability

Timestamped, secret-redacted JSONL events are written to:

`runs/<runId>/events.jsonl`

Required events emitted by Phase 1:

- `agent.started`
- `agent.completed`
- `agent.failed`
- `task.assigned`
- `task.skipped`
- `review.passed`
- `review.failed`
- `github.prepared`
- `workflow.resumed`

Supporting lifecycle events: `workflow.started`, `workflow.paused`, `workflow.shutdown`, `workflow.approval.waiting`, `workflow.approval.approved`, `workflow.approval.rejected`, `workflow.completed`, `workflow.failed`, and `agent.retrying`.

All event payloads pass through `redactSecrets()` before persistence. Sensitive keys and token/private-key patterns are replaced with `[REDACTED]`.

## Permissions and Safety Boundaries

- **Read-only first**: Coding Agent always executes a read-only inspection pass before any requested modification pass.
- **Explicit modification permission**: Requested edits fail closed with `PermissionDeniedError` unless `modificationPermission` explicitly specifies `granted: true`, `grantedBy`, and `reason`.
- **Isolated workspace**: Coding Agent runs inside `data/workspaces/<runId>/<taskId>` and refuses repo-root execution or path traversal.
- **Protected paths**: `.env`, `.env.*`, `.git/`, `.github/`, `sonar-project.properties`, `package.json`, `package-lock.json`, `node_modules/`, `*.bak`, `*.key`, `*.pem`, `*.crt`, `*.pfx`, `id_rsa*`, `credentials*`, `secrets*`, and `store.key` are blocked.
- **No unapproved external side effects**: GitHub Agent uses a mock adapter in Phase 1; `publish()` requires a verified human approval receipt, `autoMerge` is always `false`, and no remote GitHub mutations occur.
- **No secret logging or commits**: `data/`, `runs/`, and `.env*` remain excluded from Git.

## Tests

Run the multi-agent Phase 1 suite (uses deterministic mock workers and an ephemeral in-memory `OMEGA_STORE_KEY`; no live AI credentials required):

```bash
npm run test:multi-agent
```

Run the basic interruption and recovery test:

```bash
npm test
```

Run the Omega cross-process checkpoint recovery test:

```bash
node tests/omega-recovery.test.mjs
```

Run the live Tirion integration smoke test (requires local authenticated Tirion CLI):

```bash
npm run test:tirion
```

On Windows PowerShell, if `tirion` is not on `PATH`:

```powershell
$env:TIRION_EXE = (Get-Command tirion -ErrorAction Stop).Source
npm run test:tirion
```

## SonarQube Cloud

GitHub Actions workflow (`.github/workflows/quality.yml`) and `sonar-project.properties` are preserved intact. The CI workflow runs `npm test`, `npm run test:multi-agent`, `node tests/omega-recovery.test.mjs`, and SonarQube Cloud OIDC analysis with `-Dsonar.qualitygate.wait=true`.

## Known Limitations

- **Mock GitHub integration only**: Phase 1 prepares branch and draft PR metadata locally through `createMockGitHubAdapter()`; live GitHub API integration and remote branch creation are not implemented yet.
- **Single active task per workflow execution**: Planner sorts and deduplicates the full task queue, then executes the highest-priority pending task (`activeTask`) through the downstream stages.
- **Workspace snapshot vs. Git worktrees**: Isolation currently uses dedicated directories under `data/workspaces/<runId>/<taskId>` and prepared branch names rather than creating live Git worktrees or switching branches.
- **Local JSON persistence**: `data/task-journal.json` and `data/omega-multi-agent-runs.json` are single-host files meant for local development rather than distributed multi-worker deployment.
- **Not yet validated for long unattended runs**: Six-hour overnight execution, hard power-loss testing, and a morning dashboard remain future phases.
