# Night Shift

Night Shift is an AI agent system that takes care of development tasks overnight.

## Setup

Requires Node.js >=22.18.0.

Install dependencies:
```bash
npm install
```

Configure environment variables (see `.env.example`):
- `GEMINI_API_KEY`
- `OMEGA_MODEL`
- `OMEGA_TIMEOUT_MS`
- `OMEGA_MAX_RETRIES`
- `NIGHTSHIFT_RUNS_DIR`

## Scripts

- `npm run typecheck`: Type check with TypeScript compiler
- `npm run build`: Build project to `dist/`
- `npm test`: Run tests using `tsx --test`
- `npm run handoff`: Run handoff entrypoint
