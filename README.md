# Night Shift

## Project Overview
Night Shift 2026 Phase 1: minimal TypeScript app using two real Omega agents, Planner -> Worker, read-only README vs package.json audit, persisted run evidence.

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

## Output Artifacts
- `runs/<runId>/`: `task.json`, `result.json`, `events.jsonl`, `state.json`, `summary.md`, schema version `1.0.0`, local-only via `.gitignore`.

## Known Limitations
- Omega documents partial Windows support (local shell sandbox cannot block network access on Windows, so runtime agents use read-only allowlisted file tools with no shell).
- No crash-recovery resume yet (Phase 3+).
- Free-tier Gemini API rate limits are shared between Tirion and Omega.
- Tirion stores small runtime edit locks under `%LOCALAPPDATA%\Tirion\runtime\` on Windows.
- `events.jsonl` from run `run_20261222_151749_5aa8c671` redacted numeric token counts prior to the `sanitizeMetadata` fix (exact totals are in `summary.md`: `inputTokens=4108, outputTokens=519, reasoningTokens=0`).

## Tools Used (Disclosure)
- **Tirion** (by Sonar, CLI `0.6.0.998+810b44006d6a`): primary coding agent — wrote all project source, tests, config, `.gitignore`, `.env.example`, and documentation.
- **Omega** (by Future AGI, CLI `1.9.0` & `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `1.9.0`): multi-agent team (`defineTeam`) and runtime framework.
- **Runtime model and provider:** Google Gemini API (`google:gemini-3.5-flash-lite` for both Omega runtime inference and Tirion code generation; an initial attempt on `gemini-3.8-flash` hit a quota/rate limit and was stopped).
- **Other AI tools used:** Antigravity (Gemini Helium) acted as coordinator, reviewer, command runner, and prompt author; Claude authored the Phase 1 specification prompt.

## License Note
No `LICENSE` file has been added yet (`package.json` currently holds the `npm init` default `ISC`); pending repository owner decision.

## Phase 4 Handoff Reference
See [docs/PHASE4_TEAMMATE_NOTE.md](docs/PHASE4_TEAMMATE_NOTE.md) for schemas, statuses, validation instructions, and a sanitised real example.
