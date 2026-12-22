# Night Shift

## Project Overview
Night Shift 2026 Phase 1 & Phase 2: minimal TypeScript app using two real Omega agents (Planner -> Worker), read-only README vs package.json audit, Omega Commit Investigator (`npm run investigate`), reproducible coupon boundary scenarios, fixed-clock tests, claim verification, and `Phase3RepairInput` contract generation, with persisted run evidence.

## Setup
- Node.js >=22.18.0
- `npm install`
- Tirion & Omega CLIs
- On Windows, tool binaries and caches (Tirion, Omega, npm cache) can be kept in a separate directory via TIRION_HOME and OMEGA_HOME environment variables.

## Model Configuration & Environment Variables
- `GEMINI_API_KEY`
- `OMEGA_MODEL` (defaulting to `google:gemini-3.5-flash-lite`)
- `OMEGA_TIMEOUT_MS`
- `OMEGA_MAX_RETRIES` (clamped `0..1`)
- `NIGHTSHIFT_RUNS_DIR`

Note: Do not commit `.env`. Omega runtime agents have read-only allowlisted file tools only (no shell, no browser).

## Run and Test Commands
- `npm run typecheck`
- `npm run build`
- `npm test`
- `npm run handoff`
- `npm run investigate -- [--json] [commitRef]` (default `HEAD`; exits `0` for valid investigations including `testable: false`, `2` for bad CLI flags, `1` on git/model/validation errors)
- `npm run sample:setup` (deterministically generate `.sample-repo/repo` with `faulty`, `correct`, and `vague` branches)
- `npm run sample:test` (run fixed-clock coupon tests on reference app; or `npm run sample:test -- [--json] [faulty|correct|vague|<ref>]`)
- `npm run sample:investigate -- [--json] [faulty|correct|vague|<ref>]` (run real Omega Investigator against a sample revision)
- `npm run phase2:demo` (regenerate sample repo, investigate all 3 scenarios, run fixed-clock boundary tests, write `phase2-report.json` and `phase2-report.md` under `runs/phase2_<stamp>_<hex>/`)

## Output Artifacts
- `runs/<runId>/`: `task.json`, `result.json`, `events.jsonl`, `state.json`, `summary.md`, schema version `1.0.0`, local-only via `.gitignore`.
- Investigation runs write `runs/<runId>/` containing `investigation.json`, `events.jsonl`, `state.json`, and `summary.md` (`CommitInvestigation` schema v`1.0.0`, no raw diff in `summary.md`, local-only via `.gitignore`).
- `runs/phase2_<stamp>_<hex>/`: `phase2-report.json`, `phase2-report.md`, `summary.md` (local-only via `.gitignore`).
- `.sample-repo/`: gitignored and recreated deterministically via `npm run sample:setup`.

## Security & Safety Boundaries
- Read-only Git inspection via `execFile` (`shell: false`, strict ref validation rejecting leading `-` / ranges / traversal, `--end-of-options`, `--no-ext-diff`, `--no-textconv`, `-z` filename parsing, UTF-8 boundary byte capping + SHA-256 hash).
- Commit messages and diffs are JSON-encoded as `untrustedCommitData`; the Investigator Omega agent has **zero tools** (`tools: []`), uses native structured output (`app.runJson`), and cannot execute commands or edit files.
- Deterministic guards verify quote grounding (`isQuoteGrounded`), reject vague wording (`detectVagueness`), drop evidence for files absent from `changedFiles`, and enforce `editEligible === false` for vague or ungrounded claims.

## Known Limitations
- Omega documents partial Windows support (local shell sandbox cannot block network access on Windows, so runtime agents use read-only allowlisted file tools with no shell).
- No crash-recovery resume yet (Phase 3+). Automated repair (Phase 3) is not implemented yet.
- Free-tier Gemini API rate limits are shared between Tirion and Omega.
- Tirion stores small runtime edit locks under `%LOCALAPPDATA%\Tirion\runtime\` on Windows.
- Note on test file hashes: `manifest.baseTestsSha256` (`e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d`) hashes the raw LF `coupon.test.ts`, whereas `testResults.testsFileSha256` (`79d6ef2d0a319ca495a0ca7650a3efbb4304ace5e144e957d45a4ee084248b8c`) hashes the trimmed `git show` output for both base and target commits identically (`testsUnchanged: true` compares trimmed base vs trimmed target).
- `events.jsonl` from run `run_20261222_151749_5aa8c671` redacted numeric token counts prior to the `sanitizeMetadata` fix (exact totals are in `summary.md`: `inputTokens=4108, outputTokens=519, reasoningTokens=0`). `run.completed` / `events.jsonl` for `run_20261222_151749_5aa8c671` predate the token-count preservation fix (newer runs such as `run_20261222_171850_751a3c04`, `run_20261222_180111_f060802f`, and `run_20261222_180121_8cf716f0` preserve numeric token counts in `events.jsonl`). Also note that transient Gemini `503 high demand` / truncated-stream errors occur occasionally; `retry.ts` allows at most one retry and never retries after a completed Planner step.

## Tools Used (Disclosure)
- **Tirion** (by Sonar, CLI `0.6.0.998+810b44006d6a`): primary coding agent — wrote all project source, tests, config, `.gitignore`, `.env.example`, and documentation.
- **Omega** (by Future AGI, CLI `1.9.0` & `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `1.9.0`): multi-agent team (`defineTeam`) and runtime framework.
- **Runtime model and provider:** Google Gemini API (`google:gemini-3.5-flash-lite` for both Omega runtime inference and Tirion code generation; an initial attempt on `gemini-3.8-flash` hit a quota/rate limit and was stopped).
- **Other AI tools used:** Antigravity (Gemini Helium) acted as coordinator, reviewer, command runner, and prompt author; Claude authored the Phase 1 specification prompt.
- **ChatGPT/Codex:** project analysis, architecture review, progress verification, and guidance.

## License
Licensed under the [MIT License](LICENSE).

## Phase 4 Handoff Reference
See [docs/PHASE4_TEAMMATE_NOTE.md](docs/PHASE4_TEAMMATE_NOTE.md) for schemas, statuses, validation instructions, and a sanitised real example.
