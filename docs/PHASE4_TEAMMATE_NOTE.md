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

## Phase 2 Coupon Scenarios & Phase 3 Integration Contract
- Schema version: `"1.0.0"` (`PHASE2_SCHEMA_VERSION` in `src/phase2.ts`).
- Commands: `npm run sample:setup`, `npm run sample:test` (optional `faulty|correct|vague|<ref>`), `npm run sample:investigate` (optional `faulty|correct|vague|<ref>`), `npm run phase2:demo`.
- Generated local sample repo: `.sample-repo/repo` and `.sample-repo/manifest.json` (gitignored; regenerated deterministically via `npm run sample:setup`; fixed author and timestamps, LF line endings).
- Output artifacts under `runs/phase2_<stamp>_<hex>/` (gitignored): `phase2-report.json`, `phase2-report.md`, `summary.md`, plus one per-scenario investigation folder under `runs/<runId>/`.
- `Phase3RepairInput` contract fields: `schemaVersion` (`"1.0.0"`), `originalRevision` (40-hex commit SHA), `runId`, `investigationId`, `claim` (`string | null`), `testResults` (`CouponTestResults`), `confirmedMismatch`, `reviewRequired`, `repairEligible`, `allowedImplementationFiles`, `reasons`, optional `scenario`.
- Safety invariants (validated via `validatePhase3RepairInput(raw)` and computed via `evaluateRepairEligibility`):
  - An Investigator result of `editEligible: true` alone NEVER authorizes repair.
  - `repairEligible: true` requires `testable && claimGrounded && claim !== null && isEditEligible(inv) && confirmedMismatch && testsUnchanged && allowedImplementationFiles.length > 0`.
  - Protected test files (`coupon.test.ts`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*`) and `*.md` are excluded from `allowedImplementationFiles`; any test file modification sets `testsUnchanged: false` and `reviewRequired: true` and blocks repair.
  - Vague or ungrounded claims always have `confirmedMismatch: false`, `repairEligible: false`, `reviewRequired: true`.
- Note on test file hashes: `manifest.baseTestsSha256` (`e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`) hashes the raw LF `coupon.test.ts`, whereas `testResults.testsFileSha256` (`79d6ef2d0a319ca495a0ca7650a3efbb4304ace5e144e957d45a4ee084248b8c`) hashes the trimmed `git show` output for both base and target commits identically (`testsUnchanged: true` compares trimmed base vs trimmed target).
- Sanitised real Phase 2 demo results (`phase2_20261222_185658627_bd035942`, `createdAt`: `"2026-12-22T18:57:10.285Z"`, `model`: `"google:gemini-3.5-flash-lite"`, `baseCommitId`: `"157708e044b3edb12e83a63d181d5e74410e59a2"`, `allScenariosMatched`: `true`):
  - **faulty** (`scenario/faulty`, `commitId`: `1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5`, `runId`: `run_20261222_185658_d749cf44`, `investigationId`: `inv_e4d39b2b`): `claim`: `"Reject coupons at or after 30 minutes from issuance"`, `claimGrounded`: `true`, `testable`: `true`, `29:59`: PASS, `30:00`: FAIL (`true !== false`), `30:01`: PASS, `testsUnchanged`: `true`, `confirmedMismatch`: `true`, `reviewRequired`: `false`, `repairEligible`: `true`, `allowedImplementationFiles`: `["coupon.ts"]`, usage: `1 model call; inputTokens=370, outputTokens=106, totalTokens=476`.
  - **correct** (`scenario/correct`, `commitId`: `c077be3afa192ec8db906f8250a071817539e893`, `runId`: `run_20261222_185704_8e4c7313`, `investigationId`: `inv_0784c1fc`): `claim`: `"Reject coupons at or after 30 minutes from issuance"`, `claimGrounded`: `true`, `testable`: `true`, `29:59`/`30:00`/`30:01`: PASS, `testsUnchanged`: `true`, `investigationEditEligible`: `true`, `confirmedMismatch`: `false`, `reviewRequired`: `false`, `repairEligible`: `false`, usage: `1 model call; inputTokens=372, outputTokens=118, totalTokens=490`.
  - **vague** (`scenario/vague`, `commitId`: `7ddf26364207726b2ae646282f365c07d057c6cc`, `runId`: `run_20261222_185707_448c5237`, `investigationId`: `inv_6165b4cf`): `claim`: `"Improve coupon handling"`, `claimGrounded`: `true`, `testable`: `false`, `29:59`/`30:00`/`30:01`: PASS, `testsUnchanged`: `true`, `investigationEditEligible`: `false`, `confirmedMismatch`: `false`, `reviewRequired`: `true`, `repairEligible`: `false`, usage: `1 model call; inputTokens=382, outputTokens=111, totalTokens=493`.

### Sanitised `Phase3RepairInput` JSON Record (`faulty`)
```json
{
  "schemaVersion": "1.0.0",
  "originalRevision": "1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5",
  "runId": "run_20261222_185658_d749cf44",
  "investigationId": "inv_e4d39b2b",
  "claim": "Reject coupons at or after 30 minutes from issuance",
  "testResults": {
    "commitId": "1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5",
    "baseCommitId": "157708e044b3edb12e83a63d181d5e74410e59a2",
    "testsFile": "coupon.test.ts",
    "testsFileSha256": "79d6ef2d0a319ca495a0ca7650a3efbb4304ace5e144e957d45a4ee084248b8c",
    "testsUnchanged": true,
    "passedCount": 2,
    "failedCount": 1,
    "totalCount": 3,
    "exitCode": 1,
    "cases": [
      {
        "name": "29:59 (1799s) - valid",
        "boundary": "29:59",
        "expected": "valid (true)",
        "actual": "valid (true)",
        "passed": true
      },
      {
        "name": "30:00 (1800s) - expired",
        "boundary": "30:00",
        "expected": "expired (false)",
        "actual": "valid (true)",
        "passed": false,
        "failureDetail": "error: |- Expected values to be strictly equal: true !== false code: 'ERR_ASSERTION' name: 'AssertionError' expected: false"
      },
      {
        "name": "30:01 (1801s) - expired",
        "boundary": "30:01",
        "expected": "expired (false)",
        "actual": "expired (false)",
        "passed": true
      }
    ]
  },
  "confirmedMismatch": true,
  "reviewRequired": false,
  "repairEligible": true,
  "allowedImplementationFiles": [
    "coupon.ts"
  ],
  "reasons": [
    "Grounded testable claim contradicted by failing fixed-clock boundary test(s); eligible for isolated Phase 3 repair."
  ],
  "scenario": "faulty"
}
```
