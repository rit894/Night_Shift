import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  isEditEligible,
  validateCommitInvestigation,
  type CommitInvestigation
} from "./investigation.js";
import {
  runCommitInvestigation,
  loadInvestigatorConfig,
  type InvestigatorAgentRunner,
  type InvestigatorConfig
} from "./investigator.js";
import {
  ensureNewRunDir,
  writeJsonAtomic,
  saveSummary,
  utcNow
} from "./persistence.js";
import {
  setupSampleRepo,
  runCouponTestsForRevision,
  type Phase2ScenarioKind,
  type SampleRepoManifest,
  type CouponTestResults
} from "./sample-repo.js";

export const PHASE2_SCHEMA_VERSION = "1.0.0";

export const PROTECTED_TEST_PATTERN = /(?:^|\/)(?:tests?\/|__tests__\/|.*\.(?:test|spec)\.[cm]?[jt]sx?$)/i;

export interface Phase3RepairInput {
  schemaVersion: "1.0.0";
  originalRevision: string;
  runId: string;
  investigationId: string;
  claim: string | null;
  testResults: CouponTestResults;
  confirmedMismatch: boolean;
  reviewRequired: boolean;
  repairEligible: boolean;
  allowedImplementationFiles: string[];
  reasons: string[];
  scenario?: Phase2ScenarioKind;
}

export interface Phase2ScenarioReport {
  scenario: Phase2ScenarioKind;
  branch: string;
  commitId: string;
  shortId: string;
  commitMessage: string;
  changedFiles: string[];
  claim: string | null;
  claimGrounded: boolean;
  testable: boolean;
  expectedMismatch: boolean;
  confirmedMismatch: boolean;
  reviewRequired: boolean;
  repairEligible: boolean;
  investigationEditEligible: boolean;
  testResults: CouponTestResults;
  phase3Input: Phase3RepairInput;
  investigationRunDir: string;
  matchesExpectation: boolean;
  reasons: string[];
}

export interface Phase2DemoReport {
  schemaVersion: "1.0.0";
  phase2RunId: string;
  createdAt: string;
  model: string;
  baseCommitId: string;
  baseTestsSha256: string;
  allScenariosMatched: boolean;
  reportDir: string;
  scenarios: Phase2ScenarioReport[];
}

export function selectAllowedImplementationFiles(changedFiles: readonly string[]): string[] {
  const allowed: string[] = [];
  for (const rawPath of changedFiles) {
    if (!rawPath || typeof rawPath !== "string") {
      continue;
    }
    const trimmed = rawPath.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.includes("..") || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
      continue;
    }
    if (trimmed.toLowerCase() === "readme.md" || trimmed.toLowerCase().endsWith(".md")) {
      continue;
    }
    if (PROTECTED_TEST_PATTERN.test(trimmed)) {
      continue;
    }
    if (!allowed.includes(trimmed)) {
      allowed.push(trimmed);
    }
  }
  return allowed;
}

export function evaluateRepairEligibility(params: {
  investigation: CommitInvestigation;
  testResults: CouponTestResults;
  scenario?: Phase2ScenarioKind;
}): Phase3RepairInput {
  const allowedImplementationFiles = selectAllowedImplementationFiles(params.investigation.changedFiles);
  const claimTestableAndGrounded =
    params.investigation.testable &&
    params.investigation.claimGrounded &&
    params.investigation.claim !== null &&
    isEditEligible(params.investigation);

  const confirmedMismatch = claimTestableAndGrounded && params.testResults.testsUnchanged && params.testResults.failedCount > 0;
  const repairEligible = claimTestableAndGrounded && confirmedMismatch && allowedImplementationFiles.length > 0;
  const reviewRequired =
    !params.investigation.testable ||
    !params.investigation.claimGrounded ||
    params.investigation.reviewRequired ||
    !params.testResults.testsUnchanged;

  const reasons: string[] = [];
  if (!params.investigation.testable || !params.investigation.claimGrounded || params.investigation.claim === null) {
    reasons.push("Claim is not testable or grounded; human review required and automated edit prohibited.");
  }
  if (!params.testResults.testsUnchanged) {
    reasons.push("Protected test file changed; automated repair blocked.");
  }
  if (confirmedMismatch) {
    reasons.push("Grounded testable claim contradicted by failing fixed-clock boundary test(s); eligible for isolated Phase 3 repair.");
  } else if (params.investigation.testable && params.investigation.claimGrounded && params.testResults.failedCount === 0) {
    reasons.push("All fixed-clock boundary tests passed; no mismatch confirmed and repair not authorized.");
  } else {
    reasons.push("Mismatch not confirmed or review required.");
  }

  const result: Phase3RepairInput = {
    schemaVersion: "1.0.0",
    originalRevision: params.investigation.commitId,
    runId: params.investigation.runId,
    investigationId: params.investigation.investigationId,
    claim: params.investigation.claim,
    testResults: params.testResults,
    confirmedMismatch,
    reviewRequired,
    repairEligible,
    allowedImplementationFiles,
    reasons
  };

  if (params.scenario !== undefined) {
    result.scenario = params.scenario;
  }
  return result;
}

export function validatePhase3RepairInput(raw: unknown): { ok: true; value: Phase3RepairInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Invalid input: expected object"] };
  }
  const obj = raw as Record<string, unknown>;

  if (obj["schemaVersion"] !== "1.0.0") {
    errors.push("Invalid schemaVersion");
  }
  if (typeof obj["originalRevision"] !== "string" || !/^[0-9a-f]{40}$/.test(obj["originalRevision"])) {
    errors.push("Invalid originalRevision SHA");
  }
  if (typeof obj["runId"] !== "string" || !obj["runId"].trim()) {
    errors.push("Invalid runId");
  }
  if (typeof obj["investigationId"] !== "string" || !obj["investigationId"].trim()) {
    errors.push("Invalid investigationId");
  }
  if (obj["claim"] !== null && typeof obj["claim"] !== "string") {
    errors.push("Invalid claim");
  }

  const tr = obj["testResults"] as Record<string, unknown> | undefined;
  if (!tr || typeof tr !== "object") {
    errors.push("Missing testResults");
  } else {
    const passed = typeof tr["passedCount"] === "number" ? tr["passedCount"] : -1;
    const failed = typeof tr["failedCount"] === "number" ? tr["failedCount"] : -1;
    const total = typeof tr["totalCount"] === "number" ? tr["totalCount"] : -1;
    if (passed + failed !== total) {
      errors.push("testResults counts do not match totalCount");
    }
    if (typeof tr["testsUnchanged"] !== "boolean") {
      errors.push("Invalid testsUnchanged");
    }
    if (!Array.isArray(tr["cases"])) {
      errors.push("Invalid test cases array");
    }
  }

  if (typeof obj["confirmedMismatch"] !== "boolean") errors.push("Invalid confirmedMismatch");
  if (typeof obj["reviewRequired"] !== "boolean") errors.push("Invalid reviewRequired");
  if (typeof obj["repairEligible"] !== "boolean") errors.push("Invalid repairEligible");

  const allowedFiles = obj["allowedImplementationFiles"];
  if (!Array.isArray(allowedFiles)) {
    errors.push("Invalid allowedImplementationFiles array");
  } else {
    for (const f of allowedFiles) {
      if (typeof f !== "string" || PROTECTED_TEST_PATTERN.test(f) || f.includes("..") || f.startsWith("/") || f.includes("\\") || f.includes("\0")) {
        errors.push(`Invalid allowedImplementationFile: ${String(f)}`);
      }
    }
  }

  if (!Array.isArray(obj["reasons"])) {
    errors.push("Invalid reasons array");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const typed = obj as unknown as Phase3RepairInput;
  if (typed.repairEligible) {
    if (!typed.confirmedMismatch || typed.reviewRequired || !typed.testResults.testsUnchanged || typed.testResults.failedCount <= 0 || typed.claim === null || typed.allowedImplementationFiles.length <= 0) {
      errors.push("Repair eligible invariant violated");
    }
  }
  if (typed.confirmedMismatch) {
    if (typed.testResults.failedCount <= 0 || !typed.testResults.testsUnchanged) {
      errors.push("Confirmed mismatch invariant violated");
    }
  }
  if (typed.claim === null) {
    if (typed.confirmedMismatch || typed.repairEligible || !typed.reviewRequired) {
      errors.push("Null claim invariant violated");
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: typed };
}

export function renderPhase2ReportMarkdown(report: Phase2DemoReport): string {
  const lines: string[] = [];
  lines.push(`# Phase 2 Demo Report`);
  lines.push(``);
  lines.push(`- **Schema Version:** ${report.schemaVersion}`);
  lines.push(`- **Phase 2 Run ID:** ${report.phase2RunId}`);
  lines.push(`- **Created At:** ${report.createdAt}`);
  lines.push(`- **Model:** ${report.model}`);
  lines.push(`- **Base Commit ID:** ${report.baseCommitId}`);
  lines.push(`- **Base Tests SHA-256:** ${report.baseTestsSha256}`);
  lines.push(`- **All Scenarios Matched:** ${report.allScenariosMatched}`);
  lines.push(`- **Report Dir:** ${report.reportDir}`);
  lines.push(``);
  lines.push(`## Scenario Summary`);
  lines.push(``);
  lines.push(`| Scenario | Commit | Claim | Testable | 29:59 | 30:00 | 30:01 | Confirmed Mismatch | Review Required | Repair Eligible | Matches Expectation |`);
  lines.push(`| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`);

  for (const s of report.scenarios) {
    const c29 = s.testResults.cases.find(c => c.boundary === "29:59")?.passed ? "Pass" : "Fail";
    const c30 = s.testResults.cases.find(c => c.boundary === "30:00")?.passed ? "Pass" : "Fail";
    const c31 = s.testResults.cases.find(c => c.boundary === "30:01")?.passed ? "Pass" : "Fail";
    lines.push(
      `| ${s.scenario} | ${s.shortId} | ${s.claim ? "Yes" : "None"} | ${s.testable} | ${c29} | ${c30} | ${c31} | ${s.confirmedMismatch} | ${s.reviewRequired} | ${s.repairEligible} | ${s.matchesExpectation} |`
    );
  }

  lines.push(``);
  lines.push(`## Scenario Details`);
  lines.push(``);
  for (const s of report.scenarios) {
    lines.push(`### Scenario: ${s.scenario}`);
    lines.push(`- **Branch:** ${s.branch}`);
    lines.push(`- **Commit ID:** ${s.commitId}`);
    lines.push(`- **Commit Message:** ${s.commitMessage}`);
    lines.push(`- **Changed Files:** ${JSON.stringify(s.changedFiles)}`);
    lines.push(`- **Claim:** ${s.claim ?? "(null)"}`);
    lines.push(`- **Claim Grounded:** ${s.claimGrounded}`);
    lines.push(`- **Testable:** ${s.testable}`);
    lines.push(`- **Expected Mismatch:** ${s.expectedMismatch}`);
    lines.push(`- **Confirmed Mismatch:** ${s.confirmedMismatch}`);
    lines.push(`- **Review Required:** ${s.reviewRequired}`);
    lines.push(`- **Repair Eligible:** ${s.repairEligible}`);
    lines.push(`- **Investigation Edit Eligible:** ${s.investigationEditEligible}`);
    lines.push(`- **Tests File SHA-256:** ${s.testResults.testsFileSha256}`);
    lines.push(`- **Tests Unchanged:** ${s.testResults.testsUnchanged}`);
    lines.push(`- **Investigation Run Dir:** ${s.investigationRunDir}`);
    lines.push(`- **Matches Expectation:** ${s.matchesExpectation}`);
    lines.push(`- **Reasons:**`);
    for (const r of s.reasons) {
      lines.push(`  - ${r}`);
    }
    lines.push(``);
  }

  return lines.join("\n");
}

export async function runPhase2Comparison(options?: {
  projectRoot?: string;
  sampleRoot?: string;
  runsBaseDir?: string;
  config?: Omit<InvestigatorConfig, "repoRoot" | "runsBaseDir">;
  runner?: InvestigatorAgentRunner;
  sleep?: (ms: number) => Promise<void>;
}): Promise<Phase2DemoReport> {
  const projectRoot = path.resolve(options?.projectRoot ?? process.cwd());
  const runsBaseDir = path.resolve(options?.runsBaseDir ?? path.join(projectRoot, process.env.NIGHTSHIFT_RUNS_DIR || "runs"));

  const manifest: SampleRepoManifest = await setupSampleRepo({
    projectRoot,
    sampleRoot: options?.sampleRoot
  });

  const sampleRepoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(projectRoot, manifest.repoDir);

  const baseConfig = options?.config ?? loadInvestigatorConfig();
  if (options?.runner) {
    if (!baseConfig.model) {
      baseConfig.model = "google:gemini-3.5-flash-lite";
    }
  }

  const stamp = utcNow().replace(/[-:.]/g, "").replace("T", "_").replace("Z", "");
  const phase2RunId = "phase2_" + stamp + "_" + crypto.randomBytes(4).toString("hex");
  const reportDir = await ensureNewRunDir(runsBaseDir, phase2RunId);

  const scenarios: Phase2ScenarioReport[] = [];
  const scenarioKinds: Phase2ScenarioKind[] = ["faulty", "correct", "vague"];

  for (const kind of scenarioKinds) {
    const entry = manifest.scenarios[kind];
    const investigation = await runCommitInvestigation({
      ref: entry.commitId,
      config: {
        ...baseConfig,
        repoRoot: sampleRepoDir,
        runsBaseDir
      },
      runner: options?.runner,
      sleep: options?.sleep
    });

    if (investigation.status !== "completed" || !investigation.investigation) {
      throw new Error(`Investigation failed or not completed for scenario ${kind} at ${entry.commitId}`);
    }

    const testResults = await runCouponTestsForRevision({
      repoDir: sampleRepoDir,
      ref: entry.commitId,
      baseCommitId: manifest.baseCommitId,
      projectRoot
    });

    const phase3Input = evaluateRepairEligibility({
      investigation: investigation.investigation,
      testResults,
      scenario: kind
    });

    const validation = validatePhase3RepairInput(phase3Input);
    if (!validation.ok) {
      throw new Error(`Phase 3 repair input validation failed for scenario ${kind}: ${validation.errors.join(", ")}`);
    }

    let matchesExpectation = false;
    const confirmedMismatch = phase3Input.confirmedMismatch;
    const reviewRequired = phase3Input.reviewRequired;
    const repairEligible = phase3Input.repairEligible;
    const inv = investigation.investigation;

    if (kind === "faulty") {
      matchesExpectation =
        inv.testable &&
        inv.claimGrounded &&
        confirmedMismatch &&
        repairEligible &&
        testResults.failedCount === 1 &&
        testResults.cases.some(c => c.boundary === "30:00" && !c.passed);
    } else if (kind === "correct") {
      matchesExpectation =
        inv.testable &&
        inv.claimGrounded &&
        !confirmedMismatch &&
        !repairEligible &&
        !reviewRequired &&
        testResults.failedCount === 0;
    } else if (kind === "vague") {
      matchesExpectation =
        !inv.testable &&
        reviewRequired &&
        !confirmedMismatch &&
        !repairEligible;
    }

    scenarios.push({
      scenario: kind,
      branch: entry.branch,
      commitId: entry.commitId,
      shortId: entry.shortId,
      commitMessage: entry.commitMessage,
      changedFiles: inv.changedFiles,
      claim: inv.claim,
      claimGrounded: inv.claimGrounded,
      testable: inv.testable,
      expectedMismatch: kind === "faulty",
      confirmedMismatch,
      reviewRequired,
      repairEligible,
      investigationEditEligible: isEditEligible(inv),
      testResults,
      phase3Input,
      investigationRunDir: investigation.runDir,
      matchesExpectation,
      reasons: phase3Input.reasons
    });
  }

  const allScenariosMatched = scenarios.every(s => s.matchesExpectation);

  const report: Phase2DemoReport = {
    schemaVersion: "1.0.0",
    phase2RunId,
    createdAt: new Date().toISOString(),
    model: baseConfig.model,
    baseCommitId: manifest.baseCommitId,
    baseTestsSha256: manifest.baseTestsSha256,
    allScenariosMatched,
    reportDir,
    scenarios
  };

  const jsonPath = path.join(reportDir, "phase2-report.json");
  await writeJsonAtomic(jsonPath, report);

  const mdContent = renderPhase2ReportMarkdown(report);
  const mdPath = path.join(reportDir, "phase2-report.md");
  const tmpMdPath = mdPath + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  await fs.writeFile(tmpMdPath, mdContent, "utf8");
  await fs.rename(tmpMdPath, mdPath);

  await saveSummary(reportDir, mdContent);

  return report;
}
