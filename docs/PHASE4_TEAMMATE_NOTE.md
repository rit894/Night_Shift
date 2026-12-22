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

## Commit Investigator Contract (Phase 1 -> Phases 2-4)
- **Command:** `npm run investigate -- [--json] [commitRef]` (exits `0` even for `testable: false`, `2` on invalid CLI args, `1` on git/model/validation error).
- **Folder layout under `runs/<runId>/`:** `investigation.json`, `events.jsonl` (`taskId` equals `investigationId`), `state.json`, `summary.md` (no raw diff).
- **Schema version:** `"1.0.0"` (`INVESTIGATION_SCHEMA_VERSION` in `src/investigation.ts`). Validate with `validateCommitInvestigation(raw, { runId, commitId })` and check `isEditEligible(inv)` before allowing any Phase 3 repair (`vague`, `ungrounded`, or `claim === null` must ALWAYS route to human review, never automated edits).
- **Commit ID mapping:** Note `commitId` maps directly to `originalRevision` for Phases 3 and 4.
- **Exact live demo results:**
  - **Clear claim demo** (`run_20261222_180111_f060802f`, `inv_770d42ca`, temp demo repo, exit `0`): `commitId`: `9b9805fe2000e7a125c7b7b4b3506fff55c17147`, `changedFiles`: `["coupon.ts"]`, `claim`: `"Fix coupon expiry: reject coupons at exactly 30 minutes (1800 seconds)"`, `claimGrounded`: `true`, `testable`: `true`, `reviewRequired`: `false`, `editEligible`: `true`, `ambiguityReasons`: `[]`, `evidence`: `[{"file":"coupon.ts","detail":"Changed condition from ageSeconds <= 1800 to ageSeconds < 1800"}]`, usage: `1 model call(s); inputTokens=324, outputTokens=122, totalTokens=446`.
  - **Vague claim demo** (`run_20261222_180121_8cf716f0`, `inv_904ae629`, temp demo repo, exit `0`): `commitId`: `873ecee541af5a0c460ec93ea182c92a24d41f11`, `changedFiles`: `["coupon.ts"]`, `claim`: `"Improve coupon handling and clean up some code"`, `claimGrounded`: `true`, `testable`: `false`, `reviewRequired`: `true`, `editEligible`: `false`, `ambiguityReasons`: `["The claim is subjective and vague, using terms like 'Improve' and 'clean up'.", "Vague wording: \"improve\"", "Vague wording: \"clean up\"", "No concrete condition or expected outcome stated"]`, `evidence`: `[{"file":"coupon.ts","detail":"Refactored isCouponValid to use a constant limit variable instead of a magic number, maintaining the same logical condition (ageSeconds < 1800)."}]`, usage: `1 model call(s); inputTokens=321, outputTokens=138, totalTokens=459`.
- **Handoff verification note:** `run_20261222_171850_751a3c04` verified canonical-JSON `Planner -> Worker` handoff live (`handoffInputMatched: true`, `handoffVerificationMethod: "canonical-json"`, `6` model calls, `inputTokens=5596, outputTokens=598, reasoningTokens=0`).
