import * as path from "node:path";
import { createRunId } from "./persistence.js";
import { runNight } from "./nightops/loop.js";

function parseArgs(): Record<string, string | boolean> {
  const args = process.argv.slice(2);
  const parsed: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        parsed[key] = next;
        i++;
      } else {
        parsed[key] = true;
      }
    }
  }
  return parsed;
}

export async function main(): Promise<void> {
  const flags = parseArgs();
  const missing: string[] = [];

  if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
    missing.push("GEMINI_API_KEY or GOOGLE_API_KEY");
  }
  if (!process.env.TIRION_EXE) {
    missing.push("TIRION_EXE");
  }

  const projectRoot = process.cwd();
  const sampleRoot = path.join(projectRoot, ".sample-backlog");
  const manifestPath = path.join(sampleRoot, "manifest.json");

  let backlogExists = true;
  try {
    const stat = await fsAccess(manifestPath);
  } catch {
    backlogExists = false;
  }

  if (!backlogExists) {
    missing.push("backlog manifest (.sample-backlog/manifest.json)");
  }

  if (missing.length > 0) {
    console.error(`Missing required environment variables / files: ${missing.join(", ")}`);
    process.exit(2);
  }

  // Warn if SONAR variables are missing
  if (!process.env.SONAR_TOKEN || !process.env.SONAR_ORGANIZATION || !process.env.SONAR_CANDIDATE_PROJECT_KEY) {
    console.warn("Warning: SONAR variables are missing (SONAR_TOKEN, SONAR_ORGANIZATION, SONAR_CANDIDATE_PROJECT_KEY). Audits will block as pending_quality_check.");
  }

  const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : createRunId();
  console.log(`Run ID: ${runId}`);

  const durationMinutes = typeof flags["duration-minutes"] === "string" ? Number.parseInt(flags["duration-minutes"], 10) : 370;
  const pollMinutes = typeof flags["poll-minutes"] === "string" ? Number.parseInt(flags["poll-minutes"], 10) : 15;
  const budget = typeof flags["budget"] === "string" ? Number.parseInt(flags["budget"], 10) : 300;
  const stopAfterFlag = flags["stop-after"] === "patch-saved" ? "patch-saved" : undefined;
  const once = Boolean(flags["once"]);

  const durationMs = durationMinutes * 60 * 1000;
  const pollMs = pollMinutes * 60 * 1000;

  await runNight({
    nightRunId: runId,
    projectRoot,
    durationMs,
    pollMs,
    budgetLimit: budget,
    stopAfter: stopAfterFlag,
    once,
  });
}

async function fsAccess(p: string): Promise<void> {
  const fs = await import("node:fs/promises");
  await fs.access(p);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
