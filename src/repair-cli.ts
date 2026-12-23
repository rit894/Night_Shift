import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  readSampleManifest,
  runCouponTestsForRevision,
  type Phase2ScenarioKind,
} from "./sample-repo.js";
import {
  evaluateRepairEligibility,
  type Phase2DemoReport,
  type Phase3RepairInput,
} from "./phase2.js";
import { loadInvestigatorConfig, runCommitInvestigation } from "./investigator.js";
import { resumeRepairWorkflow, runRepairWorkflow } from "./phase3.js";
import type { RepairStopAfter } from "./phase3-contracts.js";

const VALID_SCENARIOS: readonly Phase2ScenarioKind[] = ["faulty", "correct", "vague"];
const VALID_STOP_AFTER: readonly RepairStopAfter[] = [
  "input-validated",
  "failure-reproduced",
  "workspace-created",
  "patch-saved",
  "tests-verified",
];

function isValidScenario(val: string): val is Phase2ScenarioKind {
  return (VALID_SCENARIOS as readonly string[]).includes(val);
}

function isValidStopAfter(val: string): val is RepairStopAfter {
  return (VALID_STOP_AFTER as readonly string[]).includes(val);
}

export async function findLatestMatchingPhase2Report(
  runsBaseDir: string,
  expectedCommitIds: Record<Phase2ScenarioKind, string>
): Promise<Phase2DemoReport | null> {
  let entries: string[];
  try {
    entries = await fs.readdir(runsBaseDir);
  } catch {
    return null;
  }
  const candidates = entries
    .filter((name) => name.startsWith("phase2_") && !name.startsWith("phase2_demo_"))
    .sort()
    .reverse();

  for (const name of candidates) {
    const reportPath = path.join(runsBaseDir, name, "phase2-report.json");
    try {
      const raw = await fs.readFile(reportPath, "utf8");
      const parsed = JSON.parse(raw) as Phase2DemoReport;
      if (!parsed.allScenariosMatched || !Array.isArray(parsed.scenarios)) continue;
      const faulty = parsed.scenarios.find((s) => s.scenario === "faulty");
      const correct = parsed.scenarios.find((s) => s.scenario === "correct");
      const vague = parsed.scenarios.find((s) => s.scenario === "vague");
      if (
        faulty?.commitId === expectedCommitIds.faulty &&
        correct?.commitId === expectedCommitIds.correct &&
        vague?.commitId === expectedCommitIds.vague
      ) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export async function loadOrBuildScenarioInput(options: {
  scenario: Phase2ScenarioKind;
  projectRoot: string;
  runsBaseDir: string;
  repoDir: string;
  baseCommitId: string;
  commitIds: Record<Phase2ScenarioKind, string>;
}): Promise<Phase3RepairInput> {
  const { scenario, projectRoot, runsBaseDir, repoDir, baseCommitId, commitIds } = options;
  const freshTests = await runCouponTestsForRevision({
    repoDir,
    ref: commitIds[scenario],
    baseCommitId,
    projectRoot,
  });

  const cachedReport = await findLatestMatchingPhase2Report(runsBaseDir, commitIds);
  if (cachedReport) {
    const entry = cachedReport.scenarios.find((s) => s.scenario === scenario);
    if (entry) {
      return {
        ...entry.phase3Input,
        testResults: freshTests,
      };
    }
  }

  const baseCfg = loadInvestigatorConfig();
  const invOutcome = await runCommitInvestigation({
    ref: commitIds[scenario],
    config: { ...baseCfg, repoRoot: repoDir, runsBaseDir },
  });
  if (invOutcome.status !== "completed" || !invOutcome.investigation) {
    throw new Error(`Investigation failed for scenario '${scenario}': ${invOutcome.error ?? "unknown error"}`);
  }
  return evaluateRepairEligibility({
    investigation: invOutcome.investigation,
    testResults: freshTests,
    scenario,
  });
}

function printOutcome(outcome: Awaited<ReturnType<typeof runRepairWorkflow>>, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(outcome, null, 2));
    return;
  }
  console.log(`Run ID: ${outcome.runId}`);
  console.log(`Task ID: ${outcome.taskId}`);
  console.log(`Status: ${outcome.status}`);
  console.log(`Last Completed Step: ${outcome.lastCompletedStep}`);
  console.log(`Attempt Count: ${outcome.checkpoint.attemptCount}`);
  console.log(`Original Revision: ${outcome.checkpoint.originalRevision}`);
  console.log(`Candidate Revision: ${outcome.checkpoint.candidateRevision ?? "none"}`);
  console.log(`Repair Branch: ${outcome.checkpoint.repairBranch ?? "none"}`);
  console.log(`Patch Hash: ${outcome.checkpoint.patchHash ?? "none"}`);
  console.log(`Protected Test Hash: ${outcome.checkpoint.protectedTestHash ?? "none"}`);
  console.log(`Tirion Invoked: ${outcome.tirionResult?.invoked ?? false}`);
  console.log(`Tirion Session ID: ${outcome.repairResult.tirionSessionId ?? "none"}`);
  console.log(`Review Required: ${outcome.auditorInput?.reviewRequired ?? "pending"}`);
  console.log(`Run Dir: ${outcome.runDir}`);
  if (outcome.repairResult.reasons.length > 0) {
    console.log(`Reasons: ${outcome.repairResult.reasons.join(" | ")}`);
  }
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const projectRoot = process.cwd();
  const runsBaseDir = path.resolve(projectRoot, process.env.NIGHTSHIFT_RUNS_DIR || "runs");
  const sampleRoot = path.join(projectRoot, ".sample-repo");
  const asJson = args.includes("--json");

  if (args[0] === "resume") {
    const positional = args.slice(1).filter((a) => a !== "--json");
    for (const a of positional) {
      if (a.startsWith("-")) {
        console.error(`Unknown flag: ${a}`);
        process.exitCode = 2;
        return;
      }
    }
    const runId = positional[0];
    if (!runId) {
      console.error("Usage: npm run repair:resume -- <runId> [--json]");
      process.exitCode = 2;
      return;
    }
    const manifest = await readSampleManifest({ projectRoot });
    const repoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(projectRoot, manifest.repoDir);
    const outcome = await resumeRepairWorkflow({
      runId,
      repoDir,
      sampleRoot,
      baseCommitId: manifest.baseCommitId,
      projectRoot,
      runsBaseDir,
    });
    printOutcome(outcome, asJson);
    process.exitCode = outcome.exitCode;
    return;
  }

  let scenarioArg: string | undefined;
  let inputArg: string | undefined;
  let stopAfterArg: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json" || arg === "--") {
      continue;
    }
    if (arg === "--scenario") {
      scenarioArg = args[++i];
      continue;
    }
    if (arg === "--input") {
      inputArg = args[++i];
      continue;
    }
    if (arg === "--stop-after") {
      stopAfterArg = args[++i];
      continue;
    }
    console.error(`Unknown flag or argument: ${String(arg)}`);
    console.error("Usage: npm run repair -- (--scenario <faulty|correct|vague> | --input <file>) [--stop-after <step>] [--json]");
    process.exitCode = 2;
    return;
  }

  if ((scenarioArg && inputArg) || (!scenarioArg && !inputArg)) {
    console.error("Specify exactly one of --scenario or --input.");
    process.exitCode = 2;
    return;
  }

  let stopAfter: RepairStopAfter | undefined;
  if (stopAfterArg !== undefined) {
    if (!isValidStopAfter(stopAfterArg)) {
      console.error(`Invalid --stop-after value '${stopAfterArg}'. Allowed: ${VALID_STOP_AFTER.join(", ")}`);
      process.exitCode = 2;
      return;
    }
    stopAfter = stopAfterArg;
  }

  const manifest = await readSampleManifest({ projectRoot });
  const repoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(projectRoot, manifest.repoDir);
  const commitIds: Record<Phase2ScenarioKind, string> = {
    faulty: manifest.scenarios.faulty.commitId,
    correct: manifest.scenarios.correct.commitId,
    vague: manifest.scenarios.vague.commitId,
  };

  let rawInput: unknown;
  if (scenarioArg) {
    if (!isValidScenario(scenarioArg)) {
      console.error(`Invalid --scenario value '${scenarioArg}'. Allowed: ${VALID_SCENARIOS.join(", ")}`);
      process.exitCode = 2;
      return;
    }
    rawInput = await loadOrBuildScenarioInput({
      scenario: scenarioArg,
      projectRoot,
      runsBaseDir,
      repoDir,
      baseCommitId: manifest.baseCommitId,
      commitIds,
    });
  } else {
    const fileText = await fs.readFile(path.resolve(inputArg!), "utf8");
    rawInput = JSON.parse(fileText) as unknown;
  }

  const outcome = await runRepairWorkflow({
    rawInput,
    repoDir,
    sampleRoot,
    baseCommitId: manifest.baseCommitId,
    projectRoot,
    runsBaseDir,
    ...(stopAfter ? { stopAfter } : {}),
  });
  printOutcome(outcome, asJson);
  process.exitCode = outcome.exitCode;
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  main().catch((err: unknown) => {
    console.error("Error:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
