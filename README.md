# NightOwl AI

**An overnight developer-assistant prototype powered by Omega and Tirion.**

NightOwl AI explores how a small team of AI workers can handle recurring developer tasks, preserve execution progress, recover after interruption, and report work for human review.

## Project goals

- Coordinate developer-task workflows using Omega.
- Delegate coding and inspection work to Tirion.
- Persist workflow checkpoints and tool execution records.
- Resume interrupted workflows without repeating completed stages.
- Validate repository changes through automated tests and SonarQube Cloud.
- Keep human approval in control of changes and pull requests.

## Architecture

Current prototype workflow:

```text
Planner
   |
   v
Tirion Worker
   |
   v
Reviewer
   |
   v
Human approval required
```

### Main components

| Component | Responsibility |
|---|---|
| Omega | Workflow orchestration and checkpoint recovery |
| Tirion | Headless developer-task execution |
| Planner | Produces the task for the worker |
| Reviewer | Records review status and human approval requirement |
| Task journal | Records completed local tasks |
| Event logger | Writes timestamped JSONL execution events |
| SonarQube Cloud | CI-based code quality analysis |

## Requirements

- Node.js 26 or compatible supported version
- npm
- Git
- Tirion CLI for local Tirion integration tests
- Omega dependencies installed through npm

## Installation

```bash
npm ci
```

## Run the project

Start the local workflow:

```bash
npm start
```

Run the Omega workflow:

```bash
npm run omega:smoke
```

## Tests

Run the basic interruption and recovery test:

```bash
npm test
```

Run the Tirion integration smoke test:

```bash
npm run test:tirion
```

Run the Omega cross-process checkpoint recovery test:

```bash
node tests/omega-recovery.test.mjs
```

The cross-process recovery test starts separate Node.js processes, persists a workflow checkpoint, resumes the workflow, and verifies that completed stages are not repeated.

## Tirion configuration

Tirion must be installed and authenticated locally.

On Windows PowerShell, if Tirion is available on PATH:

```powershell
$env:TIRION_EXE = (Get-Command tirion -ErrorAction Stop).Source
npm run test:tirion
```

`TIRION_EXE` is optional when the executable is already available as `tirion` on PATH.

## Durable state and logs

Runtime state is stored locally under:

- `data/` — workflow checkpoints and task journals.
- `runs/` — timestamped execution event logs.

These directories are excluded from Git because they contain local runtime state. They are created as needed when the application runs.

## SonarQube Cloud

GitHub Actions workflow:

`.github/workflows/quality.yml`

The workflow:

1. Checks out the repository.
2. Installs Node.js dependencies.
3. Runs the recovery tests.
4. Runs the Omega cross-process recovery test.
5. Authenticates to SonarQube Cloud using GitHub OIDC.
6. Runs SonarQube analysis and waits for the Quality Gate.

The GitHub Actions workflow uses secretless authentication. A long-lived SonarQube token is not required.

## Safety principles

- No automatic pull-request merging.
- Human approval is required before accepting changes.
- Runtime journals and checkpoints are not committed.
- Do not commit API keys, tokens, credentials, or `.env` files.
- Test recovery behavior before relying on unattended execution.

## Current implementation status

Implemented and locally verified:

- Omega workflow execution.
- Tirion CLI integration.
- Basic task journaling.
- Encrypted workflow checkpoint persistence.
- Durable tool journal integration.
- Controlled cross-process recovery.
- Local recovery and Tirion integration tests.
- SonarQube Cloud GitHub Actions configuration.

Still under development:

- Full autonomous multi-agent coordination.
- GitHub issue and repository integration.
- Isolated branch and pull-request automation.
- Six-hour unattended execution.
- Real hard-crash and power-interruption validation.
- Morning summary and dashboard.
- Final hackathon demonstration.

**Important:** The current implementation is a working prototype, not yet a completed production-grade autonomous overnight system.
