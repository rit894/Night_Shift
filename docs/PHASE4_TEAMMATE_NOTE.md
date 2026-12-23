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


## Phase 3 Isolated Repair, Recovery & Phase 4 Auditor Handoff Contract

- **Schema version:** `"1.0.0"` (`PHASE3_SCHEMA_VERSION` in `src/phase3-contracts.ts`).
- **Raw-byte test hash integrity:** `src/sample-repo.ts` now hashes exact raw Git blob bytes and working-copy bytes (no `.trim()`). Historical Phase 2 artifacts remain unchanged, while Phase 3+ runs record identical SHA-256 across manifest, base, original, working-copy, and candidate `coupon.test.ts`: `e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`.
- **Execution & recovery commands:**
  - `npm run repair -- --scenario <faulty|correct|vague> [--stop-after <step>] [--json]`
  - `npm run repair -- --input <pathToPhase3RepairInputJson> [--stop-after <step>] [--json]`
  - `npm run repair:resume -- <runId> [--json]`
  - `npm run phase3:demo [--fresh]`
  - Valid `--stop-after` values: `input-validated`, `failure-reproduced`, `workspace-created`, `patch-saved`, `tests-verified`.
- **Authoritative live Phase 3 demonstration run:** `run_20261223_032619_05fcb66e` (stopped at `PATCH_SAVED`, resumed with the same `runId`, demo summary in `runs/phase3_demo_20261223_032616144_c565530b`).
  - `investigationId`: `inv_e4d39b2b`
  - `originalRevision`: `1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5` (`scenario/faulty`)
  - `candidateRevision`: `765ff42ff320ca6671f6430a38b8f72cbe2c271b` (`repair/run_20261223_032619_05fcb66e`, parent verified as `1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5`)
  - `patchHash`: `34f6799172856479b5056d2b4ebd2fc4c52c52e9f9a4ccc4aec7b6eed8c6170f`
  - `protectedTestHash`: `e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`
  - `omegaRunId`: `run_e9642d2d-c15b-4851-8f96-1f74587865bc` (`google:gemini-3.5-flash-lite`, `modelCalls=1`, `inputTokens=1187`, `outputTokens=157`, `totalTokens=1344`)
  - `tirionSessionId`: `sess_aa8766139f760837` (`exitCode=0`, `timedOut=false`, `durationMs=9974`, `tools=2/2`, `inputTokens=27687`, `outputTokens=151`, `cachedInputTokens=14152`, `deny_patterns: ["shell", "*bash*"]`)
  - `repairAttempts`: `1`, `tirionCompletedEvents`: `1`, `tirionReinvoked`: `false`
  - `verificationStatus`: `"awaiting_auditor"`, `reviewRequired`: `true`
- **Control runs (no edits, zero Tirion invocations):**
  - `correct`: `run_20261223_032617_ec11f91e` (`status: "blocked"`, `attemptCount: 0`, `candidateRevision: null`, `tirionInvoked: false`).
  - `vague`: `run_20261223_032618_ec14fdc1` (`status: "blocked"`, `attemptCount: 0`, `reviewRequired: true`, `candidateRevision: null`, `tirionInvoked: false`).

### `Phase4AuditInput` Contract (`1.0.0`)
Validated via `validatePhase4AuditInput(raw)` from `src/phase3-contracts.ts`:
- Required fields: `schemaVersion` (`"1.0.0"`), `runId`, `investigationId`, `originalRevision` (40-hex), `candidateRevision` (40-hex or `null`), `claim` (`string | null`), `changedFiles`, `originalTestResults`, `candidateTestResults`, `protectedTestHash` (64-hex or `null`), `testsUnchanged`, `patchHash` (64-hex or `null`), `repairAttempts` (`0` or `1`), `verificationStatus` (`"awaiting_auditor" | "blocked" | "failed"`), `reviewRequired` (always `true` until independent Auditor + SonarQube approval), and `evidence` (all relative filenames — zero machine-specific absolute paths).
- Cross-field invariants enforced for `"awaiting_auditor"`: `candidateRevision !== originalRevision`, `testsUnchanged === true`, `protectedTestHash !== null`, `patchHash !== null`, `repairAttempts === 1`, `claim !== null`, `originalTestResults.failedCount > 0`, `candidateTestResults.failedCount === 0`, `candidateTestResults.passedCount === originalTestResults.totalCount`, `changedFiles.length > 0`, and no protected test or Markdown files in `changedFiles`.

### Sanitised Validated `Phase4AuditInput` Example (`run_20261223_032619_05fcb66e`)
```json
{
  "schemaVersion": "1.0.0",
  "runId": "run_20261223_032619_05fcb66e",
  "investigationId": "inv_e4d39b2b",
  "originalRevision": "1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5",
  "candidateRevision": "765ff42ff320ca6671f6430a38b8f72cbe2c271b",
  "claim": "Reject coupons at or after 30 minutes from issuance",
  "changedFiles": [
    "coupon.ts"
  ],
  "originalTestResults": {
    "commitId": "1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5",
    "baseCommitId": "157708e044b3edb12e83a63d181d5e74410e59a2",
    "testsFile": "coupon.test.ts",
    "testsFileSha256": "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d",
    "baseTestsSha256": "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d",
    "targetTestsSha256": "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d",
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
  "candidateTestResults": {
    "commitId": "765ff42ff320ca6671f6430a38b8f72cbe2c271b",
    "baseCommitId": "157708e044b3edb12e83a63d181d5e74410e59a2",
    "testsFile": "coupon.test.ts",
    "testsFileSha256": "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d",
    "baseTestsSha256": "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d",
    "targetTestsSha256": "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d",
    "testsUnchanged": true,
    "passedCount": 3,
    "failedCount": 0,
    "totalCount": 3,
    "exitCode": 0,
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
        "actual": "expired (false)",
        "passed": true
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
  "protectedTestHash": "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d",
  "testsUnchanged": true,
  "patchHash": "34f6799172856479b5056d2b4ebd2fc4c52c52e9f9a4ccc4aec7b6eed8c6170f",
  "repairAttempts": 1,
  "verificationStatus": "awaiting_auditor",
  "reviewRequired": true,
  "evidence": {
    "repairInputPath": "repair-input.json",
    "checkpointPath": "checkpoint.json",
    "eventsPath": "events.jsonl",
    "beforeTestsPath": "before-tests.json",
    "afterTestsPath": "after-tests.json",
    "patchPath": "patch.diff",
    "bundlePath": "candidate.bundle",
    "tirionResultPath": "tirion-result.json",
    "repairResultPath": "repair-result.json",
    "summaryPath": "summary.md"
  }
}
```

### Evidence File Descriptions (Handoff Package)
- `candidate.bundle`: portable Git bundle containing the full commit chain (`157708e` → `1e55f0b` → `765ff42`) on branch `repair/run_20261223_032619_05fcb66e`.
- `auditor-input.json`: validated `Phase4AuditInput` record consumed by Phase 4 Auditor.
- `patch.diff`: exact unified diff (`coupon.ts`, `- return ageSeconds <= COUPON_EXPIRY_SECONDS;` → `+ return ageSeconds < COUPON_EXPIRY_SECONDS;`).
- `before-tests.json` / `after-tests.json`: fixed-clock TAP results for `1e55f0b` (2/3 pass, `30:00` fails) and `765ff42` (3/3 pass) with identical raw-byte SHA-256.
- `checkpoint.json`: durable atomic state ending at `AWAITING_AUDITOR` (`attemptCount: 1`; absolute local `workspacePath` redacted in portable handoff copy).
- `events.jsonl`: append-only sanitised event log showing `repair.patch_saved`, `repair.resume.started`, `repair.tests_verified`, `repair.awaiting_auditor`, and `repair.resume.completed` (`tirionReinvoked: false`, exactly 1 `repair.tirion.completed`).
- `tirion-result.json`: sanitised Tirion delegation metadata (session ID, exit code, duration, tool counts, token usage, restrictions; machine-specific paths redacted in portable handoff copy).
- `repair-result.json`: summary outcome record linking `omegaRunId`, `tirionSessionId`, `candidateRevision`, and hashes.
- `summary.md`: human-readable Markdown summary of the repair and before/after table.
- `PHASE4_TEAMMATE_NOTE.md`, `REPRODUCTION.md`, `SHA256SUMS.txt`: integration docs, clone/retest commands, and checksum manifest inside `CommitCheck_Phase3_Handoff.zip`.

### Portable Git Bundle & Independent Retest Instructions
Because `.sample-repo/` and `runs/` are gitignored, clone from `candidate.bundle` using `-b repair/run_20261223_032619_05fcb66e` (the bundle has no `HEAD` ref):
```powershell
git bundle verify candidate.bundle
git clone -c core.autocrlf=false -b repair/run_20261223_032619_05fcb66e candidate.bundle coupon-candidate
git -C coupon-candidate rev-parse HEAD   # 765ff42ff320ca6671f6430a38b8f72cbe2c271b
git -C coupon-candidate rev-parse HEAD^  # 1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5
```

Run the unchanged fixed-clock boundary tests against **both** revisions (from the main `Night_Shift` repo, or using `node --import tsx --test --test-reporter=tap coupon.test.ts` inside `coupon-candidate` with `{"type":"module"}` `package.json`):
```powershell
# Original faulty revision inside cloned bundle (expect 29:59 PASS, 30:00 FAIL, 30:01 PASS; exit 1)
git -C coupon-candidate checkout 1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5
Set-Content -Path coupon-candidate\package.json -Value '{"type":"module"}' -Encoding UTF8
node --import "file:///$(($PWD.Path -replace '\\','/'))/node_modules/tsx/dist/loader.mjs" --test --test-reporter=tap coupon-candidate/coupon.test.ts

# Candidate revision inside cloned bundle (expect 29:59 PASS, 30:00 PASS, 30:01 PASS; exit 0)
git -C coupon-candidate checkout 765ff42ff320ca6671f6430a38b8f72cbe2c271b
node --import "file:///$(($PWD.Path -replace '\\','/'))/node_modules/tsx/dist/loader.mjs" --test --test-reporter=tap coupon-candidate/coupon.test.ts
Remove-Item coupon-candidate\package.json
```
Alternative patch reproduction (without bundle): run `npm run sample:setup`, check out `1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5`, and apply `patch.diff` (`git apply --check patch.diff && git apply patch.diff`).

Expected boundary results:
| Boundary | Original (`1e55f0b`) | Candidate (`765ff42`) |
| --- | --- | --- |
| `29:59` (1799s) | PASS | PASS |
| `30:00` (1800s) | **FAIL** (`true !== false`) | **PASS** |
| `30:01` (1801s) | PASS | PASS |

### Independent SonarQube Cloud Verification Instructions
1. Scan the exact checked-out `candidateRevision` (`765ff42ff320ca6671f6430a38b8f72cbe2c271b`) from `coupon-candidate` (or the matching CI branch/PR). Never scan `main` or `1e55f0b` as a proxy for `765ff42`.
2. Record the SonarQube quality-gate result together with: `runId` (`run_20261223_032619_05fcb66e`), scanned `commitSha`, `sonarProjectKey`, `analysisId`, `status` (`OK | WARN | ERROR | MISSING`), and `analyzedAt` (UTC ISO-8601).
3. Pass SonarQube tokens strictly through environment variables (`SONAR_TOKEN`), never in files, CLI logs, or commits.
4. Confirm `commitSha === candidateRevision` before accepting any quality-gate status.

### Approval Blocking Conditions & Quality Check Handling
| Condition | Required Auditor Decision |
| --- | --- |
| `qualityCheck.status === "MISSING"` or absent | **BLOCK** (`pending_quality_check`, `reviewRequired: true`). Never treat missing check as pass. |
| `qualityCheck.status === "ERROR"` or `"WARN"` | **BLOCK** (`failed_quality_check`, `reviewRequired: true`). Leave branch unmerged. |
| `qualityCheck.commitSha !== candidateRevision` (stale scan) | **BLOCK** (`stale_quality_check`, `reviewRequired: true`). A result from another revision cannot approve `765ff42`. |
| `testsUnchanged !== true` or raw hash mismatch | **BLOCK** (`test_integrity_violation`, `reviewRequired: true`). |
| `changedFiles` includes test files, Markdown, config, or out-of-scope paths | **BLOCK** (`scope_violation`, `reviewRequired: true`). |
| `repairAttempts > 1` or duplicate `repair.tirion.completed` events | **BLOCK** (`duplicate_repair_violation`, `reviewRequired: true`). |
| `candidateTestResults.failedCount > 0` or missing `before`/`after` evidence | **BLOCK** (`verification_incomplete`, `reviewRequired: true`). |
| `claim === null`, vague, or `originalRevision === candidateRevision` | **BLOCK** (`human_review_required`, `reviewRequired: true`). |

### Historical Evidence & Known Timestamp Notes
- `runs/phase3_demo_20261223_032616144_c565530b` does not contain `phase3-demo-report.json` because the initial live demo ran before `await` was added to `writeJsonAtomic` in `src/phase3-demo-cli.ts`. Future `npm run phase3:demo` runs will write it; the historical directory was preserved unmodified.
- In `runs/run_20261223_032619_05fcb66e/tirion-result.json`, `startedAt` and `finishedAt` are identical (`2026-12-23T03:26:32.818Z`) because both were captured after `execFile` exited. `durationMs` (`9974`) reflects actual elapsed execution time.
- In `runs/run_20261223_032619_05fcb66e/events.jsonl`, `sanitizeMetadata` redacted `null` values on `reasoningTokens` and `cachedInputTokens`. Real integer counts are intact in `tirion-result.json` (`inputTokens=27687`, `outputTokens=151`, `cachedInputTokens=14152`) and `events.jsonl` (`inputTokens`, `outputTokens`, `totalTokens`).
