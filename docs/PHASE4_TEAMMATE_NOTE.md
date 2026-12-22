# Phase 4 Teammate Integration Note

- **Schema version:** `"1.0.0"` (`SCHEMA_VERSION` in `src/contracts.ts`).
- **Run folder layout under `runs/<runId>/`** (gitignored except `runs/.gitkeep`): `task.json`, `result.json`, `events.jsonl` (append-only JSONL), `state.json`, `summary.md`.
- **Statuses:**
  - `WorkerResult.status` is `"completed" | "failed" | "blocked"`.
  - `RunState.status` is `"running" | "completed" | "failed" | "blocked"`.
  - `RunEvent.status` is `"started" | "completed" | "failed" | "blocked" | "info"`.
- **Failure behaviour:** bounded timeout (`OMEGA_TIMEOUT_MS`), at most 1 retry (`OMEGA_MAX_RETRIES`, clamped `0..1`) only for retryable model/network errors; keeps already-saved evidence, writes honest failed `result.json` (if missing), updates `state.json`, renders `summary.md`, appends sanitised `run.failed` event, exits `1`.
- **How to read and validate results:** import `validatePlannerTask`, `validateWorkerResult`, `validateRunEvent` from `src/contracts.js` (returns `{ ok: true, value } | { ok: false, errors: string[] }`). Always pass `expectedRunId` and `expectedTaskId` to `validateWorkerResult`. Verify `filesChanged` is `[]` for Phase 1 read-only audits.

## Example Real Run Artifacts (`run_20261222_151749_5aa8c671`)

### `task.json`
```json
{
  "schemaVersion": "1.0.0",
  "runId": "run_20261222_151749_5aa8c671",
  "taskId": "task_45aeba0c",
  "createdAt": "2026-12-22T15:18:26.888Z",
  "sourceAgent": "planner",
  "targetAgent": "worker",
  "instruction": "Verify whether README.md accurately documents the npm scripts defined in package.json and covers essential setup instructions (including dependency installation and environment variables from .env.example).",
  "inputFiles": [
    "README.md",
    "package.json",
    ".env.example"
  ],
  "acceptanceCheck": "Check that all scripts in package.json ('build', 'typecheck', 'test', 'handoff') are documented in README.md and that the setup steps accurately reference Node.js version requirements, npm install, and environment variables from .env.example.",
  "constraints": [
    "Do not modify any files",
    "Output only valid JSON with no markdown fences or extra text"
  ]
}
```

### `result.json`
```json
{
  "schemaVersion": "1.0.0",
  "runId": "run_20261222_151749_5aa8c671",
  "taskId": "task_45aeba0c",
  "agentName": "worker",
  "status": "completed",
  "startedAt": "2026-12-22T15:18:05.742Z",
  "finishedAt": "2026-12-22T15:18:26.876Z",
  "durationMs": 21134,
  "filesInspected": [
    "README.md",
    "package.json",
    ".env.example"
  ],
  "filesChanged": [],
  "findings": [],
  "evidence": [
    {
      "file": "README.md",
      "claim": "README.md documents all package.json scripts ('build', 'typecheck', 'test', 'handoff') and setup instructions including Node.js version requirements, npm install, and environment variables from .env.example.",
      "detail": "All four scripts from package.json are listed in README.md, Node.js version >=22.18.0 is documented, npm install is specified, and environment variables matching .env.example are covered."
    }
  ],
  "acceptanceCheckPassed": true,
  "errors": []
}
```

### Note on `state.json` & `events.jsonl`
- `state.json` had `lastCompletedStep: "run.completed"`, `status: "completed"`, `model: "google:gemini-3.5-flash-lite"`.
- `events.jsonl` recorded `run.started`, 6 `agent.model_call` events (3 `planner`, 3 `worker`), `task.created`, `handoff.started`, `handoff.completed` (`handoffInputMatched: true`), `result.saved`, and `run.completed`.
- Real aggregate usage reported in `summary.md`: `6 model call(s); inputTokens=4108, outputTokens=519, reasoningTokens=0`.
