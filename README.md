# Night Shift_1

## Project Overview
Night Shift 2026 (CommitCheck NightOps) Phases 1–6: a TypeScript multi-agent workflow built with Tirion and executed on Omega (`@future-agi/omega-*`). Phase 1 implements the `Planner -> Worker` README audit and the read-only Omega Commit Investigator (`npm run investigate`). Phase 2 adds deterministic coupon expiry boundary scenarios (`29:59`, `30:00`, `30:01`), fixed-clock tests, and the `Phase3RepairInput` contract. Phase 3 adds strict repair eligibility checks, raw-byte test integrity verification, isolated `repair/<runId>` worktrees, real Omega-to-Tirion repair delegation, atomic checkpointing and crash recovery, portable Git bundles, and validated `Phase4AuditInput` handoff records awaiting independent Phase 4 Auditor and SonarQube verification.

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

## Architecture
Investigator (Omega) -> fixed-clock boundary tests -> Omega repair worker -> Tirion repair in an isolated git worktree -> local re-test -> SonarQube Cloud scan -> deterministic Auditor rules + tool-less Omega Auditor -> morning report. Nothing is ever merged automatically.

## Run the Night Shift
For fresh-laptop setup, the recovery rehearsal, the six-hour run and log verification, see [HANDOVER.md](HANDOVER.md).

Run the following commands in order:
```powershell
npm ci
```
```powershell
npm run backlog:setup
```
```powershell
npm run nightops -- --run-id <id>
```
Environment variables (names only): `GEMINI_API_KEY`, `TIRION_EXE`, `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_CANDIDATE_PROJECT_KEY`, optional `SONAR_HOST_URL`. Flags: `--duration-minutes` (default 370), `--poll-minutes` (15), `--budget` (300), `--once`, `--stop-after patch-saved`.

## Qualifying Six-Hour Run (`qualifying_1`) — Verified Results

- **Status:** Completed cleanly (`exit code 0`, `pending: 0`, `failed: 0`, `duplicateRepairs: 0`)
- **Window (UTC):** `2026-12-23T11:28:26.976Z` → `2026-12-23T17:49:42.935Z` (`16:58:26 IST` → `23:19:42 IST`)
- **Continuous duration:** **`6.35 hours`** (`>= 6.00 h` required)
- **Heartbeats:** `24` (longest gap: **`18.0 minutes`**; `10` honest `idle` polls after backlog completed)
- **Budget used:** `124 / 300`
- **Public sanitised evidence:** [`public-evidence/qualifying_1/`](public-evidence/qualifying_1/) (`9` run directories, `27` files; verified `secrets checked: 2`, `files containing a secret: 0`, `0` regex hits; Windows username replaced with `<user>`)
- **Morning report:** [`public-evidence/qualifying_1/qualifying_1/report.md`](public-evidence/qualifying_1/qualifying_1/report.md)
- **Run event log:** [`public-evidence/qualifying_1/qualifying_1/events.jsonl`](public-evidence/qualifying_1/qualifying_1/events.jsonl)

| Outcome | Count | Notes |
| --- | --- | --- |
| `ready_for_human_review` | **7** | `tirionRuns=1`, `shaMatch=True`, `runIdMatch=True`, `gate=OK`, `gateShaMatch=True` |
| `blocked` | **1** | `e196bbf` (`run_20261223_144640_a388b893`): local tests passed `3/3`, **SonarQube Cloud returned `ERROR` (`new_reliability_rating`: actual `3`, threshold `1`)**, Auditor blocked honestly (`failed_quality_check`, `human_review_required`) |
| `no_change_needed` | **4** | Passing controls (`bcb979a`, `121dc1a`, `4da8cc5`, `7a57cfd`), `0` edits |
| `needs_human` | **2** | Vague claims (`471040d`, `95bcf2c`), `0` edits |
| `failed` | **0** | Zero runtime job failures |

| Commit | Outcome | Repair Run ID | Tirion Runs | Sonar Gate | `sha` / `runId` / `gateSha` Match |
| --- | --- | --- | --- | --- | --- |
| `1e55f0b` | `ready_for_human_review` | `run_20261223_112829_2c705291` | `1` | `OK` | `True / True / True` |
| `8fadf16` | `ready_for_human_review` | `run_20261223_120029_f98ab7a0` | `1` | `OK` | `True / True / True` |
| `ff99dbc` | `ready_for_human_review` | `run_20261223_123308_ae2c9e55` | `1` | `OK` | `True / True / True` |
| `a2b9421` | `ready_for_human_review` | `run_20261223_130548_146e6baf` | `1` | `OK` | `True / True / True` |
| `5aaaeb9` | `ready_for_human_review` | `run_20261223_132318_587382f1` | `1` | `OK` | `True / True / True` |
| `b9b72db` | `ready_for_human_review` | `run_20261223_135603_b157b460` | `1` | `OK` | `True / True / True` |
| `3ca5f0d` | `ready_for_human_review` | `run_20261223_142903_dd9ad642` | `1` | `OK` | `True / True / True` |
| `e196bbf` | **`blocked`** | `run_20261223_144640_a388b893` | `1` | **`ERROR`** | `True / True / True` |

Nothing was auto-merged. Every candidate branch remains isolated for human review.

### Pre-Run Crash Recovery Rehearsal (`video_recovery`)
- Repair run `run_20261223_111649_4ad6220a` (`8fadf16b` → `d98ea3ec`): stopped cleanly at `PATCH_SAVED` (`patchHash: 33208b4ad09304c0bc7eeb54f9fdbb8a6df432cac39e722363556aa2a2d6a18d`), resumed with `--once` to `AWAITING_AUDITOR` with **identical `patchHash`**, `tirionReinvoked: false`, and **`repair.tirion.completed` count = `1`**.
- Note: that rehearsal's first cold SonarCloud scan timed out (~`303 s` downloading OpenJDK 21 + engine) and blocked honestly as `MISSING`; pre-launch cache warmup resolved it before `qualifying_1`, where all `8/8` live candidate scans completed.

## Recovery
Restarting with the same `--run-id` skips finished commits and resumes the unfinished one; a repair is attempted once; if interrupted during the Tirion run with no usable patch it goes to manual review. Rehearsal commands:
- `npm run nightops -- --run-id <id> --once --stop-after patch-saved`
- `npm run nightops -- --run-id <id> --once`
- `npm run repair:resume -- <runId>`

## Seeded Sample Backlog
14 commits generated by `npm run backlog:setup` into `.sample-backlog/` (ignored by git). This is a seeded sample backlog with deliberate bugs, including deliberate quality defects (a self-comparison and identical if/else branches). It does not alter the original sample commits or `coupon.test.ts`.

## Limitations
Only one sample file (`coupon.ts`) can be repaired; request budget is an estimate, not a count of real API calls; all `8/8` candidate scans in `qualifying_1` completed against SonarQube Cloud (`7` `OK`, `1` `ERROR` blocking `e196bbf`); the main project (`rit894_Night_Shift`) passes its CI-based quality gate at `0b93329` (`phase6`, analysis `09156c27-c9f7-4a82-820f-4ed4bb9e67b8`, `new_coverage=85.5%`, `new_duplicated_lines_density=1.2%`, `A`/`A`/`A`, `100%` hotspots); without the SONAR variables every repair is blocked as `pending_quality_check`; recovery is tested by stopping at checkpoints, not at every possible instruction; Windows was the only platform tested.

## AI Tools Used
Tirion (`gemini-3.5-flash-lite`) wrote the Phase 4–6 code, tests and this README; Claude Code coordinated: it analysed the repository, wrote the task prompts (for some small fixes the prompt dictated the exact replacement text), ran Tirion, reviewed diffs, ran tests and made the commits; no source file was edited directly by Claude Code. Omega (`@future-agi` packages) runs the agents. Claude Code also supplied the PowerShell commands in HANDOVER.md, drafted some replacement wording for README.md, ran the live verification runs, and installed the `@sonar/scan` package with npm after the owner approved it. Apart from the package files that npm updated during that install, all wording and code added in Phases 4-6 was applied by Tirion.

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
- `npm test` (98 automated tests at `0b93329`, including Phase 3 safety guards, child-process `SIGKILL` recovery, Auditor, SonarQube, backlog, report, and NightOps tests)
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
- The Phase 4 Auditor, Phase 5 loop, and qualifying six-hour Phase 6 run (`qualifying_1`, `6.35 hours`, `14/14` commits, `0` failures, `0` duplicate repairs) are complete; sanitised run evidence is published under `public-evidence/qualifying_1/`.
- Free-tier Google Gemini quota (`500` requests/day on `gemini-3.5-flash-lite`) is shared between Tirion and Omega; hitting the daily cap pauses live model calls until reset.
- Tirion stores small runtime edit locks under `%LOCALAPPDATA%\Tirion\runtime\` on Windows.
- Historical Phase 2 report `runs/phase2_20261222_185658627_bd035942/phase2-report.json` retains its original trimmed `testResults.testsFileSha256` (`79d6ef2d0a319ca495a0ca7650a3efbb4304ace5e144e957d45a4ee084248b8c`) vs `manifest.baseTestsSha256` (`e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`). Phase 3 resolves this for all new runs by hashing exact raw bytes with zero trimming; historical evidence was left untouched.
- `phase3-demo-report.json` was absent from the original live demo directory `runs/phase3_demo_20261223_032616144_c565530b` because `writeJsonAtomic` lacked `await` before `process.exit(0)`; `src/phase3-demo-cli.ts` now awaits `writeJsonAtomic` for future runs (the original demo directory was preserved unchanged).
- In `runs/run_20261223_032619_05fcb66e/tirion-result.json`, `startedAt` and `finishedAt` are identical (`2026-12-23T03:26:32.818Z`) because both were captured after `execFile` exited; `durationMs` (`9974`) records the actual elapsed execution duration.
- `sanitizeMetadata` in Phase 1 `src/contracts.ts` redacts `null` values on token-named keys (`reasoningTokens`, `cachedInputTokens`) inside `events.jsonl`; real integer token counts remain intact in `tirion-result.json` (`inputTokens=27687`, `outputTokens=151`, `cachedInputTokens=14152`) and `events.jsonl` (`inputTokens`, `outputTokens`, `totalTokens`).
- `events.jsonl` from run `run_20261222_151749_5aa8c671` redacted numeric token counts prior to the `sanitizeMetadata` fix (exact totals are in `summary.md`: `inputTokens=4108, outputTokens=519, reasoningTokens=0`). Newer runs preserve numeric token counts in `events.jsonl`. Transient Gemini `503 high demand` / truncated-stream errors occur occasionally; `retry.ts` allows at most one retry and never retries after a completed Planner step.

## Tools Used (Disclosure)
- **Tirion** (by Sonar, CLI `0.6.0.998+810b44006d6a`, `gemini-3.5-flash-lite`): primary coding agent — wrote project source, tests, config, `.gitignore`, `.env.example`, and Phase 1–2 / 4–6 documentation, and executed bounded Phase 3–6 runtime repairs (`8/8` repairs in `qualifying_1`).
- **Claude Code** (Anthropic): coordinator and reviewer for Phases 4–6 (task prompts, diff review, test runs, `npm` install of `@sonar/scan`, commits); see "AI Tools Used" above. Claude authored the Phase 1 specification prompt.
- **Omega** (by Future AGI, CLI `1.9.0` & `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `1.9.0`): multi-agent team (`defineTeam`), Commit Investigator, Phase 3 Repair Worker, and Phase 4 Auditor runtime framework.
- **Runtime model and provider:** Google Gemini API (`google:gemini-3.5-flash-lite` for both Omega runtime inference and Tirion code generation; an initial attempt on `gemini-3.8-flash` hit a quota/rate limit and was stopped).
- **Other AI tools used:** Antigravity (Gemini Helium) acted as coordinator, reviewer, command runner, and prompt author for Phases 1–3 and Phase 6–7 (including `qualifying_1` launch, §6/§7 verification, final README update with owner approval, and demo video production scripts/offline media assembly), and made explicitly user-approved one-time direct edits for `LICENSE` (standard MIT text), Phase 3 `README.md`/`docs/PHASE4_TEAMMATE_NOTE.md` updates, and `tests/phase3.test.ts` #22 recovery race fix (`f032c1d`).
- **ChatGPT/Codex:** project analysis, architecture review, progress verification, and guidance.

## SonarQube Cloud
- Main project: [https://sonarcloud.io/dashboard?id=rit894_Night_Shift](https://sonarcloud.io/dashboard?id=rit894_Night_Shift) — **`PASSED` (`OK`)** via official CI-based analysis at `0b93329e82ede13f60b915bcba1731ffb40d4860` (`phase6`, analysis ID `09156c27-c9f7-4a82-820f-4ed4bb9e67b8`, `2026-12-23T18:01:05Z`): `new_duplicated_lines_density = 1.2%` (`<= 3%`), `new_coverage = 85.5%` (`>= 80%`), Reliability/Security/Maintainability = `A`/`A`/`A`, security hotspots reviewed = `100.0%`. *(The earlier `15.5%` `ERROR` came from Automatic Analysis prior to disabling it and running the CI scanner with `lcov.info`.)*
- Candidate scans: [https://sonarcloud.io/dashboard?id=rit894_night-shift-candidate](https://sonarcloud.io/dashboard?id=rit894_night-shift-candidate) — `32` analyses; latest (`run_20261223_144640_a388b893-candidate`, `5cc742b5`) shows **`ERROR`** (`new_reliability_rating`: `3` vs `1`), which live-blocked `e196bbf` inside `qualifying_1`.

## License
Licensed under the [MIT License](LICENSE).

## Phase 4 Handoff Reference
See [docs/PHASE4_TEAMMATE_NOTE.md](docs/PHASE4_TEAMMATE_NOTE.md) for schemas, statuses, validation instructions, and a sanitised real example.
