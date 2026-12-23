# Night Shift_1

## Project Overview
Night Shift 2026 (CommitCheck NightOps) Phases 1–3: a TypeScript multi-agent workflow built with Tirion and executed on Omega (`@future-agi/omega-*`). Phase 1 implements the `Planner -> Worker` README audit and the read-only Omega Commit Investigator (`npm run investigate`). Phase 2 adds deterministic coupon expiry boundary scenarios (`29:59`, `30:00`, `30:01`), fixed-clock tests, and the `Phase3RepairInput` contract. Phase 3 adds strict repair eligibility checks, raw-byte test integrity verification, isolated `repair/<runId>` worktrees, real Omega-to-Tirion repair delegation, atomic checkpointing and crash recovery, portable Git bundles, and validated `Phase4AuditInput` handoff records awaiting independent Phase 4 Auditor and SonarQube verification.

## Setup
- Node.js >=22.18.0
- `npm install`
- Tirion & Omega CLIs
- On Windows, tool binaries and caches (Tirion, Omega, npm cache) can be kept in a separate directory via TIRION_HOME and OMEGA_HOME environment variables.

## Model Configuration & Environment Variables
- `GEMINI_API_KEY` (or `GOOGLE_API_KEY` fallback accepted by `loadInvestigatorConfig`)
- `OMEGA_MODEL` (defaulting to `google:gemini-3.5-flash-lite`)
- `OMEGA_TIMEOUT_MS`
- `OMEGA_MAX_RETRIES` (clamped `0..1`)
- `NIGHTSHIFT_RUNS_DIR`
- `TIRION_EXE` (optional path override for the host-side Tirion repair adapter)
- `TIRION_PROVIDER_PROFILE` (default `google`)
- `TIRION_MODEL` (default `gemini-3.5-flash-lite`)

Note: Do not commit `.env`. Omega runtime agents have read-only allowlisted file tools (Phase 1 audit) or zero tools (Investigator and Phase 3 Repair Worker) — no shell and no browser.

## Phase 3 Repair Architecture & Safety Flow
```text
Grounded claim + failing fixed-clock boundary test (Phase 2)
  -> validateRepairEligibilityStrict (SHA existence, raw-byte test hash, allowlist)
  -> Independent failure reproduction (before-tests.json)
  -> Isolated git worktree on repair/<runId> (from originalRevision; never edits main)
  -> Omega Repair Worker (tools: [], app.runJson) emits validated RepairDirective
  -> Host-side Tirion Repair Adapter (execFile, shell: false, -C <worktree>, --deny-tool shell)
  -> Post-edit scope inspection (porcelain -z, symlink/traversal checks, raw test hash)
  -> patch.diff + candidate commit on repair/<runId> + portable candidate.bundle
  -> Atomic checkpoint PATCH_SAVED (resumable via same runId without repeating repair)
  -> Independent verification against unchanged raw-byte tests (after-tests.json)
  -> Validated auditor-input.json (verificationStatus: "awaiting_auditor", reviewRequired: true)
```

- **Eligibility guard (`src/phase3-contracts.ts`):** rejects invalid contracts, vague or null claims, `reviewRequired: true`, `repairEligible: false`, already-passing commits, fabricated/missing SHAs, tampered tests (including whitespace-only changes), and out-of-scope paths. Failure is independently reproduced before any edit.
- **Isolated workspace (`src/phase3-workspace.ts`):** creates `repair/<runId>` from `originalRevision` with `core.autocrlf=false`, guards against path traversal and symlink escapes, inspects modified/staged/untracked/deleted/renamed files, and never merges into `main`.
- **Protected test integrity (`src/sample-repo.ts`):** hashes exact raw Git blob bytes and working-copy bytes (no `.trim()`). Base, original, working-copy, and candidate `coupon.test.ts` all hash to `e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`.
- **Checkpointing & recovery (`src/phase3.ts`):** persists atomic `checkpoint.json` across `INPUT_VALIDATED`, `FAILURE_REPRODUCED`, `WORKSPACE_CREATED`, `REPAIR_STARTED`, `PATCH_SAVED`, `TESTS_VERIFIED`, `AWAITING_AUDITOR`, `BLOCKED`, and `FAILED`, enforces an exclusive `resume.lock`, caps attempts at `1`, and resumes `PATCH_SAVED` (or reconciles interrupted `REPAIR_STARTED` patches) without calling Omega or Tirion again.

### Current Verification Status & Boundary Results (`run_20261223_032619_05fcb66e`)
- **Status:** `awaiting_auditor` (`reviewRequired: true`) — passing local retests are **not** SonarQube approval or final merge acceptance.
- `originalRevision`: `1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5` (`scenario/faulty`)
- `candidateRevision`: `765ff42ff320ca6671f6430a38b8f72cbe2c271b` (`repair/run_20261223_032619_05fcb66e`, 1-line fix `<=` → `<` in `coupon.ts`)
- `patchHash`: `34f6799172856479b5056d2b4ebd2fc4c52c52e9f9a4ccc4aec7b6eed8c6170f`
- `protectedTestHash`: `e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`

| Boundary | Before (`1e55f0b`) | After (`765ff42`) |
| --- | --- | --- |
| `29:59` (1799s) | PASS | PASS |
| `30:00` (1800s) | **FAIL** (`true !== false`) | **PASS** |
| `30:01` (1801s) | PASS | PASS |

Controls `correct` (`run_20261223_032617_ec11f91e`) and `vague` (`run_20261223_032618_ec14fdc1`) were both `blocked` with `attemptCount: 0` and `tirionInvoked: false`.

## Run and Test Commands
- `npm run typecheck`
- `npm run build`
- `npm test` (69 offline tests, including Phase 3 safety guards and child-process `SIGKILL` recovery)
- `npm run handoff`
- `npm run investigate -- [--json] [commitRef]` (default `HEAD`; exits `0` for valid investigations including `testable: false`, `2` for bad CLI flags, `1` on git/model/validation errors)
- `npm run sample:setup` (deterministically generate `.sample-repo/repo` with `faulty`, `correct`, and `vague` branches)
- `npm run sample:test` (run fixed-clock coupon tests on reference app; or `npm run sample:test -- [--json] [faulty|correct|vague|<ref>]`)
- `npm run sample:investigate -- [--json] [faulty|correct|vague|<ref>]` (run real Omega Investigator against a sample revision)
- `npm run phase2:demo` (regenerate sample repo, investigate all 3 scenarios, run fixed-clock boundary tests, write `phase2-report.json` and `phase2-report.md` under `runs/phase2_<stamp>_<hex>/`)
- `npm run repair -- --scenario <faulty|correct|vague> [--stop-after <step>] [--json]`
- `npm run repair -- --input <pathToPhase3RepairInputJson> [--stop-after <step>] [--json]`
- `npm run repair:resume -- <runId> [--json]`
- `npm run phase3:demo [--fresh]` (runs `correct` and `vague` controls, `faulty` with `--stop-after patch-saved`, then resumes the same `runId` verifying zero duplicate Tirion invocations; reuses matching Phase 2 report unless `--fresh` is passed)

Valid `--stop-after` values: `input-validated`, `failure-reproduced`, `workspace-created`, `patch-saved`, `tests-verified`.

## Output Artifacts
- `runs/<runId>/` (Phase 1 audit): `task.json`, `result.json`, `events.jsonl`, `state.json`, `summary.md`, schema version `1.0.0`, local-only via `.gitignore`.
- Investigation runs write `runs/<runId>/` containing `investigation.json`, `events.jsonl`, `state.json`, and `summary.md` (`CommitInvestigation` schema v`1.0.0`, no raw diff in `summary.md`, local-only via `.gitignore`).
- `runs/phase2_<stamp>_<hex>/`: `phase2-report.json`, `phase2-report.md`, `summary.md` (local-only via `.gitignore`).
- `runs/<runId>/` (Phase 3 repair): `repair-input.json`, `checkpoint.json`, `events.jsonl`, `before-tests.json`, `after-tests.json`, `patch.diff`, `candidate.bundle`, `tirion-result.json`, `repair-result.json`, `auditor-input.json`, `summary.md` (schema v`1.0.0`, local-only via `.gitignore`).
- `runs/phase3_demo_<stamp>_<hex>/`: `phase3-demo-report.json` (in runs after the `await writeJsonAtomic` fix), `phase3-demo-report.md`, `summary.md` (local-only via `.gitignore`).
- `.sample-repo/`: gitignored and recreated deterministically via `npm run sample:setup`.

## Security & Safety Boundaries
- Read-only Git inspection via `execFile` (`shell: false`, strict ref validation rejecting leading `-` / ranges / traversal, `--end-of-options`, `--no-ext-diff`, `--no-textconv`, `-z` filename parsing, UTF-8 boundary byte capping + SHA-256 hash).
- Commit messages and diffs are JSON-encoded as `untrustedCommitData`; the Investigator Omega agent has **zero tools** (`tools: []`), uses native structured output (`app.runJson`), and cannot execute commands or edit files.
- Deterministic guards verify quote grounding (`isQuoteGrounded`), reject vague wording (`detectVagueness`), drop evidence for files absent from `changedFiles`, and enforce `editEligible === false` for vague or ungrounded claims.

## Known Limitations
- Omega documents partial Windows support (local shell sandbox cannot block network access on Windows, so runtime agents use read-only allowlisted file tools or zero tools with no shell).
- Independent Phase 4 Auditor / SonarQube Cloud verification and Phases 5–6 overnight scheduling are not implemented yet. Do not start the qualifying six-hour run until integration is ready.
- Free-tier Google Gemini quota (`500` requests/day on `gemini-3.5-flash-lite`) is shared between Tirion and Omega; hitting the daily cap pauses live model calls until reset.
- Tirion stores small runtime edit locks under `%LOCALAPPDATA%\Tirion\runtime\` on Windows.
- Historical Phase 2 report `runs/phase2_20261222_185658627_bd035942/phase2-report.json` retains its original trimmed `testResults.testsFileSha256` (`79d6ef2d0a319ca495a0ca7650a3efbb4304ace5e144e957d45a4ee084248b8c`) vs `manifest.baseTestsSha256` (`e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`). Phase 3 resolves this for all new runs by hashing exact raw bytes with zero trimming; historical evidence was left untouched.
- `phase3-demo-report.json` was absent from the original live demo directory `runs/phase3_demo_20261223_032616144_c565530b` because `writeJsonAtomic` lacked `await` before `process.exit(0)`; `src/phase3-demo-cli.ts` now awaits `writeJsonAtomic` for future runs (the original demo directory was preserved unchanged).
- In `runs/run_20261223_032619_05fcb66e/tirion-result.json`, `startedAt` and `finishedAt` are identical (`2026-12-23T03:26:32.818Z`) because both were captured after `execFile` exited; `durationMs` (`9974`) records the actual elapsed execution duration.
- `sanitizeMetadata` in Phase 1 `src/contracts.ts` redacts `null` values on token-named keys (`reasoningTokens`, `cachedInputTokens`) inside `events.jsonl`; real integer token counts remain intact in `tirion-result.json` (`inputTokens=27687`, `outputTokens=151`, `cachedInputTokens=14152`) and `events.jsonl` (`inputTokens`, `outputTokens`, `totalTokens`).
- `events.jsonl` from run `run_20261222_151749_5aa8c671` redacted numeric token counts prior to the `sanitizeMetadata` fix (exact totals are in `summary.md`: `inputTokens=4108, outputTokens=519, reasoningTokens=0`). Newer runs preserve numeric token counts in `events.jsonl`. Transient Gemini `503 high demand` / truncated-stream errors occur occasionally; `retry.ts` allows at most one retry and never retries after a completed Planner step.

## Tools Used (Disclosure)
- **Tirion** (by Sonar, CLI `0.6.0.998+810b44006d6a`): primary coding agent — wrote all project source, tests, config, `.gitignore`, `.env.example`, and Phase 1–2 documentation, and executes bounded Phase 3 repairs via the host-side adapter.
- **Omega** (by Future AGI, CLI `1.9.0` & `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `1.9.0`): multi-agent team (`defineTeam`), Commit Investigator, and Phase 3 Repair Worker runtime framework.
- **Runtime model and provider:** Google Gemini API (`google:gemini-3.5-flash-lite` for both Omega runtime inference and Tirion code generation; an initial attempt on `gemini-3.8-flash` hit a quota/rate limit and was stopped).
- **Other AI tools used:** Antigravity (Gemini Helium) acted as coordinator, reviewer, command runner, and prompt author, and made two explicitly user-approved one-time direct edits: creating `LICENSE` (standard MIT text) and updating `README.md` and `docs/PHASE4_TEAMMATE_NOTE.md` for Phase 3 while Gemini daily quota was exhausted. Claude authored the Phase 1 specification prompt.
- **ChatGPT/Codex:** project analysis, architecture review, progress verification, and guidance.

## License
Licensed under the [MIT License](LICENSE).

## Phase 4 Handoff Reference
See [docs/PHASE4_TEAMMATE_NOTE.md](docs/PHASE4_TEAMMATE_NOTE.md) for schemas, statuses, validation instructions, and a sanitised real example.
