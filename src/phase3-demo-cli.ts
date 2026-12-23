import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { setupSampleRepo, runCouponTestsForRevision } from "./sample-repo.js";
import { evaluateRepairEligibility, type Phase2DemoReport } from "./phase2.js";
import { loadInvestigatorConfig, runCommitInvestigation } from "./investigator.js";
import { runRepairWorkflow, resumeRepairWorkflow } from "./phase3.js";
import { writeJsonAtomic } from "./persistence.js";
import fs from "node:fs";

function utcNow(): string {
  return new Date().toISOString();
}

function ensureNewRunDir(runsBaseDir: string, runId: string): string {
  const dir = path.join(runsBaseDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}



function saveSummary(demoDir: string, md: string): void {
  fs.writeFileSync(path.join(demoDir, "summary.md"), md, "utf8");
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let fresh = false;
  for (const arg of args) {
    if (arg === "--fresh") {
      fresh = true;
    } else {
      console.error(`Unknown flag: ${arg}`);
      process.exit(2);
    }
  }

  const projectRoot = process.cwd();
  const runsBaseDir = path.join(projectRoot, "runs");

  console.log("Setting up sample repo...");
  const manifest = await setupSampleRepo({ projectRoot });
  const sampleRoot = path.join(projectRoot, ".sample-repo");
  const repoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(projectRoot, manifest.repoDir);

  const stamp = utcNow().replace(/[-:.]/g, "").replace("T", "_").replace("Z", "");
  const demoRunId = "phase3_demo_" + stamp + "_" + crypto.randomBytes(4).toString("hex");
  const demoDir = ensureNewRunDir(runsBaseDir, demoRunId);

  async function getInput(kind: "faulty" | "correct" | "vague") {
    const targetCommit = manifest.scenarios[kind];
    if (!fresh) {
      try {
        const entries = fs.readdirSync(runsBaseDir, { withFileTypes: true });
        const phase2Dirs = entries
          .filter((e) => e.isDirectory() && e.name.startsWith("phase2_"))
          .map((e) => e.name)
          .sort()
          .reverse();

        for (const p2Name of phase2Dirs) {
          const reportPath = path.join(runsBaseDir, p2Name, "phase2-report.json");
          if (fs.existsSync(reportPath)) {
            const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as Phase2DemoReport;
            if (report.allScenariosMatched === true && Array.isArray(report.scenarios)) {
              const matchedScenario = report.scenarios.find((s) => s.scenario === kind);
              if (matchedScenario && matchedScenario.phase3Input && matchedScenario.commitId === targetCommit.commitId) {
                const p3Input = matchedScenario.phase3Input;
                if (p3Input.originalRevision === targetCommit.commitId) {
                  console.log(`Reusing phase2 cached input from ${p2Name} for scenario ${kind}`);
                  const freshTests = await runCouponTestsForRevision({
                    repoDir,
                    ref: targetCommit.commitId,
                    baseCommitId: manifest.baseCommitId,
                    projectRoot,
                  });
                  return {
                    ...p3Input,
                    testResults: freshTests,
                  };
                }
              }
            }
          }
        }
      } catch (err) {
        // ignore
      }
    }

    console.log(`Running live investigation for scenario ${kind} (${targetCommit.commitId})...`);
    const cfg = loadInvestigatorConfig();
    const invRes = await runCommitInvestigation({
      ref: targetCommit.commitId,
      config: { ...cfg, repoRoot: repoDir, runsBaseDir },
    });
    if (invRes.status !== "completed" || !invRes.investigation) {
      throw new Error(`Live investigation failed for ${kind}: ${invRes.status}`);
    }
    const testResults = await runCouponTestsForRevision({
      repoDir,
      ref: targetCommit.commitId,
      baseCommitId: manifest.baseCommitId,
      projectRoot,
    });
    const evalInput = evaluateRepairEligibility({
      investigation: invRes.investigation,
      testResults,
      scenario: kind,
    });
    return evalInput;
  }

  const checks: { name: string; passed: boolean; details?: string }[] = [];

  console.log("Running correct control workflow...");
  const correctRawInput = await getInput("correct");
  const correctOutcome = await runRepairWorkflow({
    rawInput: correctRawInput,
    repoDir,
    sampleRoot,
    baseCommitId: manifest.baseCommitId,
    projectRoot,
    runsBaseDir,
  });

  const correctPassed =
    correctOutcome.status === "blocked" &&
    correctOutcome.checkpoint.attemptCount === 0 &&
    correctOutcome.tirionResult?.invoked !== true &&
    correctOutcome.checkpoint.candidateRevision === null;
  checks.push({
    name: "Correct control workflow blocked correctly",
    passed: correctPassed,
    details: `status=${correctOutcome.status}, attempts=${correctOutcome.checkpoint.attemptCount}`,
  });

  console.log("Running vague control workflow...");
  const vagueRawInput = await getInput("vague");
  const vagueOutcome = await runRepairWorkflow({
    rawInput: vagueRawInput,
    repoDir,
    sampleRoot,
    baseCommitId: manifest.baseCommitId,
    projectRoot,
    runsBaseDir,
  });

  const vaguePassed =
    vagueOutcome.status === "blocked" &&
    vagueOutcome.checkpoint.attemptCount === 0 &&
    vagueOutcome.tirionResult?.invoked !== true &&
    vagueOutcome.auditorInput?.reviewRequired === true &&
    vagueOutcome.checkpoint.candidateRevision === null;
  checks.push({
    name: "Vague control workflow blocked correctly",
    passed: vaguePassed,
    details: `status=${vagueOutcome.status}, reviewRequired=${vagueOutcome.auditorInput?.reviewRequired}`,
  });

  console.log("Running faulty workflow (stopAfter: patch-saved)...");
  const faultyRawInput = await getInput("faulty");
  const faultyOutcome = await runRepairWorkflow({
    rawInput: faultyRawInput,
    repoDir,
    sampleRoot,
    baseCommitId: manifest.baseCommitId,
    projectRoot,
    runsBaseDir,
    stopAfter: "patch-saved",
  });

  const faultyPassed =
    faultyOutcome.status === "stopped" &&
    faultyOutcome.lastCompletedStep === "PATCH_SAVED" &&
    faultyOutcome.checkpoint.attemptCount === 1 &&
    faultyOutcome.checkpoint.candidateRevision !== null &&
    faultyOutcome.checkpoint.patchHash !== null &&
    faultyOutcome.tirionResult?.invoked === true &&
    faultyOutcome.auditorInput === null;
  checks.push({
    name: "Faulty workflow stopped at patch-saved",
    passed: faultyPassed,
    details: `status=${faultyOutcome.status}, lastCompletedStep=${faultyOutcome.lastCompletedStep}, attempts=${faultyOutcome.checkpoint.attemptCount}`,
  });

  console.log("Resuming faulty workflow...");
  const resumed = await resumeRepairWorkflow({
    runId: faultyOutcome.runId,
    repoDir,
    sampleRoot,
    baseCommitId: manifest.baseCommitId,
    projectRoot,
    runsBaseDir,
  });

  const eventsPath = path.join(resumed.runDir, "events.jsonl");
  let tirionCompletedEventsCount = 0;
  if (fs.existsSync(eventsPath)) {
    const lines = fs.readFileSync(eventsPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.eventType === "repair.tirion.completed") {
          tirionCompletedEventsCount++;
        }
      } catch {}
    }
  }

  const resumePassed =
    resumed.runId === faultyOutcome.runId &&
    resumed.checkpoint.candidateRevision === faultyOutcome.checkpoint.candidateRevision &&
    resumed.checkpoint.patchHash === faultyOutcome.checkpoint.patchHash &&
    resumed.checkpoint.attemptCount === 1 &&
    resumed.status === "awaiting_auditor" &&
    resumed.auditorInput !== null &&
    resumed.auditorInput.testsUnchanged === true &&
    resumed.auditorInput.originalTestResults?.failedCount === 1 &&
    resumed.auditorInput.candidateTestResults?.failedCount === 0 &&
    resumed.auditorInput.candidateTestResults?.passedCount === 3 &&
    resumed.auditorInput.repairAttempts === 1 &&
    tirionCompletedEventsCount === 1;

  checks.push({
    name: "Resumed faulty workflow successfully awaiting auditor with exactly 1 tirion.completed event",
    passed: resumePassed,
    details: `runIdMatch=${resumed.runId === faultyOutcome.runId}, status=${resumed.status}, tirionCompletedCount=${tirionCompletedEventsCount}`,
  });

  const allPassed = checks.every((c) => c.passed);

  const report = {
    demoRunId,
    timestamp: utcNow(),
    allChecksPassed: allPassed,
    checks,
    correctRunId: correctOutcome.runId,
    vagueRunId: vagueOutcome.runId,
    faultyRunId: resumed.runId,
    originalRevision: resumed.checkpoint.originalRevision,
    candidateRevision: resumed.checkpoint.candidateRevision,
    patchHash: resumed.checkpoint.patchHash,
    protectedTestHash: resumed.checkpoint.protectedTestHash,
    tirionSessionId: resumed.repairResult.tirionSessionId,
    omegaRunId: resumed.repairResult.omegaRunId,
    tirionCompletedEventsCount,
  };

  await writeJsonAtomic(path.join(demoDir, "phase3-demo-report.json"), report);

  const reportMd = `# Phase 3 Demo Report

- **Demo Run ID**: \`${demoRunId}\`
- **Timestamp**: \`${report.timestamp}\`
- **All Checks Passed**: \`${allPassed}\`

## Check Results

${checks.map((c) => `- [${c.passed ? "x" : " "}] **${c.name}**: ${c.passed ? "PASSED" : "FAILED"}${c.details ? ` (${c.details})` : ""}`).join("\n")}
`;

  fs.writeFileSync(path.join(demoDir, "phase3-demo-report.md"), reportMd, "utf8");

  const summaryMd = `# Phase 3 Demo Summary

Overall status: **${allPassed ? "SUCCESS" : "FAILURE"}**

Executed ${checks.length} verification checks.
`;
  saveSummary(demoDir, summaryMd);

  console.log("\n--- Phase 3 Demo Summary ---");
  for (const c of checks) {
    console.log(`[${c.passed ? "PASS" : "FAIL"}] ${c.name}${c.details ? ` -> ${c.details}` : ""}`);
  }
  console.log(`\nArtifacts saved in: ${demoDir}`);
  console.log(`ALL_CHECKS_PASSED=${allPassed}`);

  if (!allPassed) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  main().catch((err) => {
    console.error("Unhandled error in phase3-demo-cli:", err);
    process.exit(1);
  });
}
