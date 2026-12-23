import fs from "node:fs/promises";
import path from "node:path";
import {
  createRunId,
  createTaskId,
  ensureNewRunDir,
  getRunDir,
  saveSummary,
  utcNow,
  writeJsonAtomic,
} from "./persistence.js";
import { runCouponTestsForRevision, type CouponTestResults } from "./sample-repo.js";
import {
  DEFAULT_AUTHORIZED_SAMPLE_FILES,
  PHASE3_SCHEMA_VERSION,
  SHA40_REGEX,
  acquireResumeLock,
  appendRepairEvent,
  loadAndValidateCheckpoint,
  releaseResumeLock,
  saveCheckpoint,
  validatePhase4AuditInput,
  validateRepairEligibilityStrict,
  type Phase4AuditInput,
  type RepairCheckpoint,
  type RepairCheckpointStep,
  type RepairResult,
  type RepairStatus,
  type RepairStopAfter,
  type TirionAdapterResult,
} from "./phase3-contracts.js";
import {
  capturePatchAndCommitCandidate,
  createIsolatedRepairWorkspace,
  inspectWorkspaceChanges,
  verifyCandidateRevisionIntegrity,
} from "./phase3-workspace.js";
import {
  createNotInvokedTirionResult,
  createTirionRepairAdapter,
  type TirionRepairAdapter,
} from "./phase3-tirion.js";
import { createOmegaRepairWorker, type OmegaRepairWorker } from "./phase3-omega.js";
import { isTransientWorkflowError } from "./retry.js";

export interface RunRepairOptions {
  rawInput: unknown;
  repoDir: string;
  sampleRoot: string;
  baseCommitId: string;
  projectRoot?: string;
  runsBaseDir?: string;
  runId?: string;
  authorizedFiles?: readonly string[];
  stopAfter?: RepairStopAfter;
  omegaModel?: string;
  omegaTimeoutMs?: number;
  omegaWorker?: OmegaRepairWorker;
  tirionAdapter?: TirionRepairAdapter;
  resuming?: boolean;
}

export interface ResumeRepairOptions {
  runId: string;
  repoDir: string;
  sampleRoot: string;
  baseCommitId: string;
  projectRoot?: string;
  runsBaseDir?: string;
  authorizedFiles?: readonly string[];
  omegaWorker?: OmegaRepairWorker;
  tirionAdapter?: TirionRepairAdapter;
  omegaModel?: string;
  omegaTimeoutMs?: number;
}

export interface RepairWorkflowOutcome {
  runId: string;
  taskId: string;
  runDir: string;
  status: RepairStatus;
  lastCompletedStep: RepairCheckpointStep;
  checkpoint: RepairCheckpoint;
  repairResult: RepairResult;
  auditorInput: Phase4AuditInput | null;
  tirionResult: TirionAdapterResult | null;
  exitCode: number;
}

function formatFailingSummary(tests: CouponTestResults): string {
  const failing = tests.cases.filter((c) => !c.passed);
  if (failing.length === 0) return "No failing test cases";
  return failing
    .map((c) => `${c.boundary} (${c.name}): expected ${c.expected}, actual ${c.actual}${c.failureDetail ? ` - ${c.failureDetail}` : ""}`)
    .join("; ");
}

function safeRepoRelativeDir(projectRoot: string, repoDir: string): string {
  const rel = path.relative(projectRoot, repoDir).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return ".sample-repo/repo";
  }
  return rel;
}

async function readJsonIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function renderRepairSummaryMarkdown(params: {
  checkpoint: RepairCheckpoint;
  repairResult: RepairResult;
  beforeTests: CouponTestResults | null;
  afterTests: CouponTestResults | null;
  tirionResult: TirionAdapterResult | null;
  auditorInput: Phase4AuditInput | null;
}): string {
  const { checkpoint, repairResult, beforeTests, afterTests, tirionResult, auditorInput } = params;
  const lines: string[] = [
    `# Phase 3 Repair Summary: ${checkpoint.runId}`,
    "",
    `- **Run ID:** \`${checkpoint.runId}\``,
    `- **Task ID:** \`${checkpoint.taskId}\``,
    `- **Investigation ID:** \`${checkpoint.investigationId}\``,
    `- **Status:** \`${checkpoint.status}\``,
    `- **Last Completed Step:** \`${checkpoint.lastCompletedStep}\``,
    `- **Original Revision:** \`${checkpoint.originalRevision}\``,
    `- **Candidate Revision:** \`${checkpoint.candidateRevision ?? "none"}\``,
    `- **Repair Branch:** \`${checkpoint.repairBranch ?? "none"}\``,
    `- **Attempt Count:** ${checkpoint.attemptCount}`,
    `- **Patch Hash:** \`${checkpoint.patchHash ?? "none"}\``,
    `- **Protected Test Hash:** \`${checkpoint.protectedTestHash ?? "none"}\``,
    `- **Tests Unchanged:** \`${repairResult.testsUnchanged}\``,
    `- **Changed Files:** ${JSON.stringify(repairResult.changedFiles)}`,
    `- **Omega Model:** \`${repairResult.omegaModel ?? "none"}\``,
    `- **Omega Run ID:** \`${repairResult.omegaRunId ?? "none"}\``,
    `- **Tirion Invoked:** \`${tirionResult?.invoked ?? false}\``,
    `- **Tirion Session ID:** \`${repairResult.tirionSessionId ?? "none"}\``,
    `- **Verification Status:** \`${auditorInput?.verificationStatus ?? "pending"}\``,
    `- **Updated At:** ${checkpoint.updatedAt}`,
    "",
  ];

  if (beforeTests || afterTests) {
    lines.push("## Boundary Test Comparison", "", "| Boundary | Before Repair | After Repair |", "| --- | --- | --- |");
    for (const b of ["29:59", "30:00", "30:01"] as const) {
      const before = beforeTests?.cases.find((c) => c.boundary === b);
      const after = afterTests?.cases.find((c) => c.boundary === b);
      lines.push(`| ${b} | ${before ? (before.passed ? "PASS" : "FAIL") : "N/A"} | ${after ? (after.passed ? "PASS" : "FAIL") : "N/A"} |`);
    }
    lines.push("");
  }

  lines.push("## Reasons");
  if (repairResult.reasons.length > 0) {
    for (const r of repairResult.reasons) {
      lines.push(`- ${r}`);
    }
  } else {
    lines.push("- None");
  }
  lines.push("");

  if (repairResult.error) {
    lines.push("## Error", `- ${repairResult.error}`, "");
  }

  lines.push(
    "## Auditor Status Note",
    "A passing local retest (`awaiting_auditor`) is NOT SonarQube approval or final acceptance. Independent Phase 4 auditing and human review are required before any merge.",
    ""
  );
  return lines.join("\n");
}

function buildRepairResult(params: {
  checkpoint: RepairCheckpoint;
  claim: string | null;
  testsUnchanged: boolean;
  changedFiles: string[];
  omegaModel: string | null;
  omegaRunId: string | null;
  tirionSessionId: string | null;
  reasons: string[];
  error?: string;
}): RepairResult {
  return {
    schemaVersion: PHASE3_SCHEMA_VERSION,
    runId: params.checkpoint.runId,
    taskId: params.checkpoint.taskId,
    investigationId: params.checkpoint.investigationId,
    originalRevision: params.checkpoint.originalRevision,
    candidateRevision: params.checkpoint.candidateRevision,
    claim: params.claim,
    status: params.checkpoint.status,
    lastCompletedStep: params.checkpoint.lastCompletedStep,
    attemptCount: params.checkpoint.attemptCount,
    repairBranch: params.checkpoint.repairBranch,
    patchHash: params.checkpoint.patchHash,
    protectedTestHash: params.checkpoint.protectedTestHash,
    testsUnchanged: params.testsUnchanged,
    changedFiles: params.changedFiles,
    omegaModel: params.omegaModel,
    omegaRunId: params.omegaRunId,
    tirionSessionId: params.tirionSessionId,
    createdAt: params.checkpoint.createdAt,
    updatedAt: params.checkpoint.updatedAt,
    reasons: params.reasons,
    ...(params.error ? { error: params.error } : {}),
  };
}

async function persistTerminalArtifacts(params: {
  runDir: string;
  checkpoint: RepairCheckpoint;
  repairResult: RepairResult;
  beforeTests: CouponTestResults | null;
  afterTests: CouponTestResults | null;
  tirionResult: TirionAdapterResult | null;
  verificationStatus: "awaiting_auditor" | "blocked" | "failed";
}): Promise<Phase4AuditInput> {
  const { runDir, checkpoint, repairResult, beforeTests, afterTests, tirionResult, verificationStatus } = params;
  const hasAfterTests = await fileExists(path.join(runDir, "after-tests.json"));
  const hasPatch = await fileExists(path.join(runDir, "patch.diff"));
  const hasBundle = await fileExists(path.join(runDir, "candidate.bundle"));
  const hasTirion = await fileExists(path.join(runDir, "tirion-result.json"));

  const auditorInput: Phase4AuditInput = {
    schemaVersion: PHASE3_SCHEMA_VERSION,
    runId: checkpoint.runId,
    investigationId: checkpoint.investigationId,
    originalRevision: checkpoint.originalRevision,
    candidateRevision: checkpoint.candidateRevision,
    claim: repairResult.claim,
    changedFiles: repairResult.changedFiles,
    originalTestResults: beforeTests,
    candidateTestResults: afterTests,
    protectedTestHash: checkpoint.protectedTestHash,
    testsUnchanged: repairResult.testsUnchanged,
    patchHash: checkpoint.patchHash,
    repairAttempts: checkpoint.attemptCount,
    verificationStatus,
    reviewRequired: true,
    evidence: {
      repairInputPath: "repair-input.json",
      checkpointPath: "checkpoint.json",
      eventsPath: "events.jsonl",
      beforeTestsPath: "before-tests.json",
      afterTestsPath: hasAfterTests ? "after-tests.json" : null,
      patchPath: hasPatch ? "patch.diff" : null,
      bundlePath: hasBundle ? "candidate.bundle" : null,
      tirionResultPath: hasTirion ? "tirion-result.json" : null,
      repairResultPath: "repair-result.json",
      summaryPath: "summary.md",
    },
  };

  const check = validatePhase4AuditInput(auditorInput);
  if (!check.ok) {
    throw new Error(`Invalid Phase4AuditInput: ${check.errors.join("; ")}`);
  }

  await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
  await writeJsonAtomic(path.join(runDir, "auditor-input.json"), auditorInput);
  await saveSummary(
    runDir,
    renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests, afterTests, tirionResult, auditorInput })
  );
  return auditorInput;
}

async function verifyAndFinalizeCandidate(params: {
  runDir: string;
  checkpoint: RepairCheckpoint;
  beforeTests: CouponTestResults;
  repoDir: string;
  baseCommitId: string;
  projectRoot: string;
  authorizedFiles: readonly string[];
  omegaModel: string | null;
  omegaRunId: string | null;
  tirionResult: TirionAdapterResult | null;
  claim: string;
}): Promise<RepairWorkflowOutcome> {
  const { runDir, beforeTests, repoDir, baseCommitId, projectRoot, authorizedFiles, omegaModel, omegaRunId, tirionResult, claim } = params;
  const checkpoint = { ...params.checkpoint };

  if (!checkpoint.candidateRevision || !checkpoint.patchHash || !checkpoint.protectedTestHash || !checkpoint.repairBranch) {
    checkpoint.status = "failed";
    checkpoint.lastCompletedStep = "FAILED";
    checkpoint.updatedAt = utcNow();
    checkpoint.error = "Missing candidateRevision, patchHash, protectedTestHash, or repairBranch for verification";
    await saveCheckpoint(runDir, checkpoint);
    const repairResult = buildRepairResult({
      checkpoint,
      claim,
      testsUnchanged: false,
      changedFiles: [],
      omegaModel,
      omegaRunId,
      tirionSessionId: tirionResult?.sessionId ?? null,
      reasons: [checkpoint.error],
      error: checkpoint.error,
    });
    const auditorInput = await persistTerminalArtifacts({
      runDir,
      checkpoint,
      repairResult,
      beforeTests,
      afterTests: null,
      tirionResult,
      verificationStatus: "failed",
    });
    await appendRepairEvent(runDir, {
      runId: checkpoint.runId,
      taskId: checkpoint.taskId,
      agent: "orchestrator",
      eventType: "repair.failed",
      status: "failed",
      metadata: { reason: checkpoint.error },
    });
    return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: "failed", lastCompletedStep: "FAILED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 1 };
  }

  const integrity = await verifyCandidateRevisionIntegrity({
    repoDir,
    originalRevision: checkpoint.originalRevision,
    candidateRevision: checkpoint.candidateRevision,
    repairBranch: checkpoint.repairBranch,
    expectedPatchHash: checkpoint.patchHash,
    patchPath: path.join(runDir, checkpoint.patchPath ?? "patch.diff"),
    expectedTestHash: checkpoint.protectedTestHash,
    allowedFiles: authorizedFiles,
  });

  if (!integrity.ok) {
    const errMsg = `Candidate integrity verification failed: ${integrity.errors.join("; ")}`;
    checkpoint.status = "blocked";
    checkpoint.lastCompletedStep = "BLOCKED";
    checkpoint.updatedAt = utcNow();
    checkpoint.error = errMsg;
    const repairResult = buildRepairResult({
      checkpoint,
      claim,
      testsUnchanged: false,
      changedFiles: integrity.changedFiles,
      omegaModel,
      omegaRunId,
      tirionSessionId: tirionResult?.sessionId ?? null,
      reasons: integrity.errors,
      error: errMsg,
    });
    const auditorInput = await persistTerminalArtifacts({
      runDir,
      checkpoint,
      repairResult,
      beforeTests,
      afterTests: null,
      tirionResult,
      verificationStatus: "blocked",
    });
    await saveCheckpoint(runDir, checkpoint);
    await appendRepairEvent(runDir, {
      runId: checkpoint.runId,
      taskId: checkpoint.taskId,
      agent: "verifier",
      eventType: "repair.blocked",
      status: "blocked",
      metadata: { errors: integrity.errors },
    });
    return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: "blocked", lastCompletedStep: "BLOCKED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 1 };
  }

  const afterTests = await runCouponTestsForRevision({
    repoDir,
    ref: checkpoint.candidateRevision,
    baseCommitId,
    projectRoot,
  });
  await writeJsonAtomic(path.join(runDir, "after-tests.json"), afterTests);

  const hashesMatch =
    afterTests.testsUnchanged === true &&
    afterTests.baseTestsSha256 === checkpoint.protectedTestHash &&
    afterTests.targetTestsSha256 === checkpoint.protectedTestHash;

  const regressed = beforeTests.cases
    .filter((c) => c.passed)
    .some((prev) => {
      const match = afterTests.cases.find((a) => a.name === prev.name);
      return !match || !match.passed;
    });

  const verificationOk =
    hashesMatch &&
    afterTests.failedCount === 0 &&
    afterTests.passedCount === beforeTests.totalCount &&
    !regressed;

  if (!verificationOk) {
    const reasons: string[] = [];
    if (!hashesMatch) reasons.push("Protected test hash changed between base/original and candidate revision");
    if (afterTests.failedCount > 0) reasons.push(`Candidate revision still has ${afterTests.failedCount} failing test(s)`);
    if (afterTests.passedCount !== beforeTests.totalCount) reasons.push("Candidate test count mismatch against original test suite");
    if (regressed) reasons.push("One or more previously passing assertions regressed");
    const errMsg = reasons.join("; ");
    checkpoint.status = "failed";
    checkpoint.lastCompletedStep = "FAILED";
    checkpoint.updatedAt = utcNow();
    checkpoint.error = errMsg;
    const repairResult = buildRepairResult({
      checkpoint,
      claim,
      testsUnchanged: hashesMatch,
      changedFiles: integrity.changedFiles,
      omegaModel,
      omegaRunId,
      tirionSessionId: tirionResult?.sessionId ?? null,
      reasons,
      error: errMsg,
    });
    const auditorInput = await persistTerminalArtifacts({
      runDir,
      checkpoint,
      repairResult,
      beforeTests,
      afterTests,
      tirionResult,
      verificationStatus: "failed",
    });
    await saveCheckpoint(runDir, checkpoint);
    await appendRepairEvent(runDir, {
      runId: checkpoint.runId,
      taskId: checkpoint.taskId,
      agent: "verifier",
      eventType: "repair.failed",
      status: "failed",
      metadata: { reasons },
    });
    return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: "failed", lastCompletedStep: "FAILED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 1 };
  }

  checkpoint.lastCompletedStep = "TESTS_VERIFIED";
  checkpoint.status = "running";
  checkpoint.updatedAt = utcNow();
  await saveCheckpoint(runDir, checkpoint);
  await appendRepairEvent(runDir, {
    runId: checkpoint.runId,
    taskId: checkpoint.taskId,
    agent: "verifier",
    eventType: "repair.tests_verified",
    status: "completed",
    metadata: {
      candidateRevision: checkpoint.candidateRevision,
      passedCount: afterTests.passedCount,
      failedCount: afterTests.failedCount,
      protectedTestHash: checkpoint.protectedTestHash,
    },
  });

  checkpoint.lastCompletedStep = "AWAITING_AUDITOR";
  checkpoint.status = "awaiting_auditor";
  checkpoint.updatedAt = utcNow();

  const reasons = [
    "Confirmed boundary mismatch reproduced on original revision.",
    "Bounded Tirion repair applied strictly to allowlisted implementation file(s) on isolated branch.",
    "All unchanged fixed-clock assertions passed with identical raw-byte test hashes.",
    "Awaiting independent Phase 4 Auditor and SonarQube verification before any merge.",
  ];
  const repairResult = buildRepairResult({
    checkpoint,
    claim,
    testsUnchanged: true,
    changedFiles: integrity.changedFiles,
    omegaModel,
    omegaRunId,
    tirionSessionId: tirionResult?.sessionId ?? null,
    reasons,
  });
  const auditorInput = await persistTerminalArtifacts({
    runDir,
    checkpoint,
    repairResult,
    beforeTests,
    afterTests,
    tirionResult,
    verificationStatus: "awaiting_auditor",
  });
  await saveCheckpoint(runDir, checkpoint);
  await appendRepairEvent(runDir, {
    runId: checkpoint.runId,
    taskId: checkpoint.taskId,
    agent: "orchestrator",
    eventType: "repair.awaiting_auditor",
    status: "completed",
    metadata: {
      candidateRevision: checkpoint.candidateRevision,
      patchHash: checkpoint.patchHash,
      protectedTestHash: checkpoint.protectedTestHash,
      repairAttempts: checkpoint.attemptCount,
    },
  });

  return {
    runId: checkpoint.runId,
    taskId: checkpoint.taskId,
    runDir,
    status: "awaiting_auditor",
    lastCompletedStep: "AWAITING_AUDITOR",
    checkpoint,
    repairResult,
    auditorInput,
    tirionResult,
    exitCode: 0,
  };
}

export async function runRepairWorkflow(options: RunRepairOptions): Promise<RepairWorkflowOutcome> {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const runsBaseDir = path.resolve(options.runsBaseDir ?? path.join(projectRoot, process.env.NIGHTSHIFT_RUNS_DIR || "runs"));
  const runId = options.runId ?? (options.resuming ? (() => { throw new Error("runId required when resuming"); })() : createRunId());
  const existingCheckpoint = options.resuming ? await loadAndValidateCheckpoint(getRunDir(runsBaseDir, runId), runId) : null;
  const taskId = options.resuming && existingCheckpoint ? existingCheckpoint.taskId : createTaskId();
  const runDir = options.resuming ? getRunDir(runsBaseDir, runId) : await ensureNewRunDir(runsBaseDir, runId);
  const createdAt = options.resuming && existingCheckpoint ? existingCheckpoint.createdAt : utcNow();
  const omegaModel = options.omegaModel ?? process.env.OMEGA_MODEL ?? "google:gemini-3.5-flash-lite";
  const omegaTimeoutMs = options.omegaTimeoutMs ?? 60000;
  const authorizedFiles = options.authorizedFiles ?? DEFAULT_AUTHORIZED_SAMPLE_FILES;
  const omegaWorker = options.omegaWorker ?? createOmegaRepairWorker();
  const tirionAdapter = options.tirionAdapter ?? createTirionRepairAdapter();
  const repoRelativeDir = safeRepoRelativeDir(projectRoot, options.repoDir);

  await writeJsonAtomic(path.join(runDir, "repair-input.json"), options.rawInput);
  await appendRepairEvent(runDir, {
    runId,
    taskId,
    agent: "orchestrator",
    eventType: "repair.run.started",
    status: "started",
    metadata: { stopAfter: options.stopAfter ?? null, omegaModel },
  });

  const eligibility = await validateRepairEligibilityStrict(options.rawInput, {
    repoDir: options.repoDir,
    baseCommitId: options.baseCommitId,
    authorizedFiles,
  });

  if (!eligibility.eligible) {
    const rawRev = eligibility.input?.originalRevision;
    const safeRev = rawRev && SHA40_REGEX.test(rawRev) ? rawRev : "0".repeat(40);
    const reasonText = eligibility.reasons.join("; ");
    const checkpoint: RepairCheckpoint = {
      schemaVersion: PHASE3_SCHEMA_VERSION,
      runId,
      taskId,
      investigationId: eligibility.input?.investigationId ?? "unknown",
      originalRevision: safeRev,
      candidateRevision: null,
      lastCompletedStep: "BLOCKED",
      status: "blocked",
      attemptCount: 0,
      repairBranch: null,
      workspacePath: null,
      patchPath: null,
      patchHash: null,
      protectedTestHash: eligibility.targetTestsSha256,
      baseTestsSha256: eligibility.baseTestsSha256,
      targetTestsSha256: eligibility.targetTestsSha256,
      repoRelativeDir,
      allowedImplementationFiles: [],
      stopAfter: options.stopAfter ?? null,
      createdAt,
      updatedAt: utcNow(),
      error: reasonText,
    };
    const tirionResult = createNotInvokedTirionResult(reasonText);
    await writeJsonAtomic(path.join(runDir, "tirion-result.json"), tirionResult);
    const beforeTests = eligibility.input?.testResults ?? null;
    await writeJsonAtomic(path.join(runDir, "before-tests.json"), beforeTests);
    await saveCheckpoint(runDir, checkpoint);
    const repairResult = buildRepairResult({
      checkpoint,
      claim: eligibility.input?.claim ?? null,
      testsUnchanged: Boolean(
        eligibility.baseTestsSha256 &&
        eligibility.targetTestsSha256 &&
        eligibility.baseTestsSha256 === eligibility.targetTestsSha256
      ),
      changedFiles: [],
      omegaModel: null,
      omegaRunId: null,
      tirionSessionId: null,
      reasons: eligibility.reasons,
      error: reasonText,
    });
    const auditorInput = await persistTerminalArtifacts({
      runDir,
      checkpoint,
      repairResult,
      beforeTests,
      afterTests: null,
      tirionResult,
      verificationStatus: "blocked",
    });
    await appendRepairEvent(runDir, {
      runId,
      taskId,
      agent: "guard",
      eventType: "repair.blocked",
      status: "blocked",
      metadata: { reasons: eligibility.reasons, attemptCount: 0 },
    });
    return { runId, taskId, runDir, status: "blocked", lastCompletedStep: "BLOCKED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 0 };
  }

  const { input, allowedFiles, baseTestsSha256, targetTestsSha256 } = eligibility;
  const claim = input.claim ?? "";
  let checkpoint: RepairCheckpoint = {
    schemaVersion: PHASE3_SCHEMA_VERSION,
    runId,
    taskId,
    investigationId: input.investigationId,
    originalRevision: input.originalRevision,
    candidateRevision: null,
    lastCompletedStep: "INPUT_VALIDATED",
    status: "running",
    attemptCount: 0,
    repairBranch: null,
    workspacePath: null,
    patchPath: null,
    patchHash: null,
    protectedTestHash: baseTestsSha256,
    baseTestsSha256,
    targetTestsSha256,
    repoRelativeDir,
    allowedImplementationFiles: allowedFiles,
    stopAfter: options.stopAfter ?? null,
    createdAt,
    updatedAt: utcNow(),
  };
  await saveCheckpoint(runDir, checkpoint);
  await appendRepairEvent(runDir, {
    runId,
    taskId,
    agent: "guard",
    eventType: "repair.input_validated",
    status: "completed",
    metadata: { originalRevision: input.originalRevision, allowedFiles },
  });

  if (options.stopAfter === "input-validated") {
    checkpoint = { ...checkpoint, status: "stopped", updatedAt: utcNow() };
    await saveCheckpoint(runDir, checkpoint);
    const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: [], omegaModel: null, omegaRunId: null, tirionSessionId: null, reasons: ["Stopped at checkpoint input-validated"] });
    await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
    await saveSummary(runDir, renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests: null, afterTests: null, tirionResult: null, auditorInput: null }));
    return { runId, taskId, runDir, status: "stopped", lastCompletedStep: "INPUT_VALIDATED", checkpoint, repairResult, auditorInput: null, tirionResult: null, exitCode: 0 };
  }

  const beforeTests = await runCouponTestsForRevision({
    repoDir: options.repoDir,
    ref: input.originalRevision,
    baseCommitId: options.baseCommitId,
    projectRoot,
  });
  await writeJsonAtomic(path.join(runDir, "before-tests.json"), beforeTests);

  const hasBoundaryFailure = beforeTests.cases.some(
    (c) => !c.passed && (c.boundary === "29:59" || c.boundary === "30:00" || c.boundary === "30:01")
  );
  const reproOk =
    beforeTests.testsUnchanged &&
    beforeTests.baseTestsSha256 === baseTestsSha256 &&
    beforeTests.targetTestsSha256 === targetTestsSha256 &&
    beforeTests.failedCount > 0 &&
    hasBoundaryFailure;

  if (!reproOk) {
    const errMsg = "Failed to independently reproduce boundary failure with intact test hash before editing";
    checkpoint = { ...checkpoint, status: "blocked", lastCompletedStep: "BLOCKED", updatedAt: utcNow(), error: errMsg };
    const tirionResult = createNotInvokedTirionResult(errMsg);
    await writeJsonAtomic(path.join(runDir, "tirion-result.json"), tirionResult);
    await saveCheckpoint(runDir, checkpoint);
    const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: beforeTests.testsUnchanged, changedFiles: [], omegaModel: null, omegaRunId: null, tirionSessionId: null, reasons: [errMsg], error: errMsg });
    const auditorInput = await persistTerminalArtifacts({ runDir, checkpoint, repairResult, beforeTests, afterTests: null, tirionResult, verificationStatus: "blocked" });
    await appendRepairEvent(runDir, { runId, taskId, agent: "verifier", eventType: "repair.blocked", status: "blocked", metadata: { reason: errMsg } });
    return { runId, taskId, runDir, status: "blocked", lastCompletedStep: "BLOCKED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 0 };
  }

  checkpoint = { ...checkpoint, lastCompletedStep: "FAILURE_REPRODUCED", updatedAt: utcNow() };
  await saveCheckpoint(runDir, checkpoint);
  await appendRepairEvent(runDir, {
    runId,
    taskId,
    agent: "verifier",
    eventType: "repair.failure_reproduced",
    status: "completed",
    metadata: { passedCount: beforeTests.passedCount, failedCount: beforeTests.failedCount, baseTestsSha256 },
  });

  if (options.stopAfter === "failure-reproduced") {
    checkpoint = { ...checkpoint, status: "stopped", updatedAt: utcNow() };
    await saveCheckpoint(runDir, checkpoint);
    const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: [], omegaModel: null, omegaRunId: null, tirionSessionId: null, reasons: ["Stopped at checkpoint failure-reproduced"] });
    await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
    await saveSummary(runDir, renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests, afterTests: null, tirionResult: null, auditorInput: null }));
    return { runId, taskId, runDir, status: "stopped", lastCompletedStep: "FAILURE_REPRODUCED", checkpoint, repairResult, auditorInput: null, tirionResult: null, exitCode: 0 };
  }

  let omegaRunId: string | null = null;
  let tirionResult: TirionAdapterResult | null = null;

  try {
    const ws = await createIsolatedRepairWorkspace({
      repoDir: options.repoDir,
      sampleRoot: options.sampleRoot,
      runId,
      originalRevision: input.originalRevision,
      expectedTestHash: baseTestsSha256,
    });
    checkpoint = {
      ...checkpoint,
      lastCompletedStep: "WORKSPACE_CREATED",
      repairBranch: ws.repairBranch,
      workspacePath: ws.workspacePath,
      updatedAt: utcNow(),
    };
    await saveCheckpoint(runDir, checkpoint);
    await appendRepairEvent(runDir, {
      runId,
      taskId,
      agent: "workspace",
      eventType: "repair.workspace_created",
      status: "completed",
      metadata: { repairBranch: ws.repairBranch },
    });

    if (options.stopAfter === "workspace-created") {
      checkpoint = { ...checkpoint, status: "stopped", updatedAt: utcNow() };
      await saveCheckpoint(runDir, checkpoint);
      const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: [], omegaModel: null, omegaRunId: null, tirionSessionId: null, reasons: ["Stopped at checkpoint workspace-created"] });
      await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
      await saveSummary(runDir, renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests, afterTests: null, tirionResult: null, auditorInput: null }));
      return { runId, taskId, runDir, status: "stopped", lastCompletedStep: "WORKSPACE_CREATED", checkpoint, repairResult, auditorInput: null, tirionResult: null, exitCode: 0 };
    }

    if (checkpoint.attemptCount >= 1) {
      throw new Error("Maximum repair attempt count already reached for this run");
    }

    const fileSnapshots: Record<string, string> = {};
    for (const f of allowedFiles) {
      fileSnapshots[f] = await fs.readFile(path.join(ws.workspacePath, f), "utf8");
    }

    const workerOut = await omegaWorker(
      { runId, originalRevision: input.originalRevision, claim, allowedFiles, beforeTests, fileSnapshots },
      { model: omegaModel, timeoutMs: omegaTimeoutMs }
    );
    omegaRunId = workerOut.omegaRunId;
    await appendRepairEvent(runDir, {
      runId,
      taskId,
      agent: "repair-worker",
      eventType: "repair.omega_worker.completed",
      status: "completed",
      metadata: {
        omegaRunId: workerOut.omegaRunId,
        model: workerOut.model,
        modelCalls: workerOut.modelCalls,
        targetFile: workerOut.directive.targetFile,
        ...(workerOut.usage ? { usage: workerOut.usage } : {}),
      },
    });

    checkpoint = {
      ...checkpoint,
      lastCompletedStep: "REPAIR_STARTED",
      status: "running",
      attemptCount: 1,
      updatedAt: utcNow(),
    };
    await saveCheckpoint(runDir, checkpoint);
    await appendRepairEvent(runDir, {
      runId,
      taskId,
      agent: "orchestrator",
      eventType: "repair.started",
      status: "started",
      metadata: { attemptCount: 1, allowedFiles },
    });

    tirionResult = await tirionAdapter({
      runId,
      runDir,
      workspacePath: ws.workspacePath,
      originalRevision: input.originalRevision,
      claim,
      failingAssertionSummary: formatFailingSummary(beforeTests),
      allowedFiles,
      directive: workerOut.directive,
    });
    if (!(await fileExists(path.join(runDir, "tirion-result.json")))) {
      await writeJsonAtomic(path.join(runDir, "tirion-result.json"), tirionResult);
    }
    await appendRepairEvent(runDir, {
      runId,
      taskId,
      agent: "tirion",
      eventType: "repair.tirion.completed",
      status: tirionResult.status === "completed" ? "completed" : "failed",
      durationMs: tirionResult.durationMs,
      metadata: {
        sessionId: tirionResult.sessionId,
        exitCode: tirionResult.exitCode,
        timedOut: tirionResult.timedOut,
        status: tirionResult.status,
        tools: tirionResult.tools,
        usage: tirionResult.usage,
      },
    });

    if (tirionResult.status !== "completed") {
      const errMsg = tirionResult.error ?? `Tirion exited with status ${tirionResult.status}`;
      checkpoint = { ...checkpoint, status: "failed", lastCompletedStep: "FAILED", updatedAt: utcNow(), error: errMsg };
      await saveCheckpoint(runDir, checkpoint);
      const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: [], omegaModel, omegaRunId, tirionSessionId: tirionResult.sessionId, reasons: [errMsg], error: errMsg });
      const auditorInput = await persistTerminalArtifacts({ runDir, checkpoint, repairResult, beforeTests, afterTests: null, tirionResult, verificationStatus: "failed" });
      await appendRepairEvent(runDir, { runId, taskId, agent: "orchestrator", eventType: "repair.failed", status: "failed", metadata: { error: errMsg } });
      return { runId, taskId, runDir, status: "failed", lastCompletedStep: "FAILED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 1 };
    }

    const inspection = await inspectWorkspaceChanges({
      workspacePath: ws.workspacePath,
      allowedFiles,
      expectedTestHash: baseTestsSha256,
    });

    if (!inspection.ok || inspection.modifiedFiles.length === 0) {
      const reasons = inspection.violations.length > 0
        ? inspection.violations
        : inspection.outOfScopeFiles.length > 0
          ? [`Out-of-scope edits detected: ${inspection.outOfScopeFiles.join(", ")}`]
          : ["Tirion completed without modifying any allowed implementation file"];
      const errMsg = reasons.join("; ");
      checkpoint = { ...checkpoint, status: "blocked", lastCompletedStep: "BLOCKED", updatedAt: utcNow(), error: errMsg };
      await saveCheckpoint(runDir, checkpoint);
      const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: !inspection.testFileChanged, changedFiles: inspection.modifiedFiles, omegaModel, omegaRunId, tirionSessionId: tirionResult.sessionId, reasons, error: errMsg });
      const auditorInput = await persistTerminalArtifacts({ runDir, checkpoint, repairResult, beforeTests, afterTests: null, tirionResult, verificationStatus: "blocked" });
      await appendRepairEvent(runDir, { runId, taskId, agent: "workspace", eventType: "repair.blocked", status: "blocked", metadata: { reasons } });
      return { runId, taskId, runDir, status: "blocked", lastCompletedStep: "BLOCKED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 1 };
    }

    const saved = await capturePatchAndCommitCandidate({
      workspacePath: ws.workspacePath,
      runDir,
      runId,
      originalRevision: input.originalRevision,
      repairBranch: ws.repairBranch,
      allowedFiles,
      changedFiles: inspection.modifiedFiles,
      expectedTestHash: baseTestsSha256,
    });

    checkpoint = {
      ...checkpoint,
      lastCompletedStep: "PATCH_SAVED",
      candidateRevision: saved.candidateRevision,
      patchPath: "patch.diff",
      patchHash: saved.patchHash,
      updatedAt: utcNow(),
    };
    await saveCheckpoint(runDir, checkpoint);
    await appendRepairEvent(runDir, {
      runId,
      taskId,
      agent: "workspace",
      eventType: "repair.patch_saved",
      status: "completed",
      metadata: { candidateRevision: saved.candidateRevision, patchHash: saved.patchHash, changedFiles: saved.changedFiles },
    });

    if (options.stopAfter === "patch-saved") {
      checkpoint = { ...checkpoint, status: "stopped", updatedAt: utcNow() };
      await saveCheckpoint(runDir, checkpoint);
      const repairResult = buildRepairResult({
        checkpoint,
        claim,
        testsUnchanged: true,
        changedFiles: saved.changedFiles,
        omegaModel,
        omegaRunId,
        tirionSessionId: tirionResult.sessionId,
        reasons: ["Stopped after PATCH_SAVED checkpoint; resume with same runId to verify without repeating repair."],
      });
      await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
      await saveSummary(runDir, renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests, afterTests: null, tirionResult, auditorInput: null }));
      return { runId, taskId, runDir, status: "stopped", lastCompletedStep: "PATCH_SAVED", checkpoint, repairResult, auditorInput: null, tirionResult, exitCode: 0 };
    }

    return await verifyAndFinalizeCandidate({
      runDir,
      checkpoint,
      beforeTests,
      repoDir: options.repoDir,
      baseCommitId: options.baseCommitId,
      projectRoot,
      authorizedFiles: allowedFiles,
      omegaModel,
      omegaRunId,
      tirionResult,
      claim,
    });
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (isTransientWorkflowError(errMsg) && checkpoint.attemptCount === 0) {
      checkpoint = { ...checkpoint, status: "stopped", updatedAt: utcNow() };
      await saveCheckpoint(runDir, checkpoint);
      await appendRepairEvent(runDir, {
        runId,
        taskId,
        agent: "orchestrator",
        eventType: "repair.deferred",
        status: "failed",
        metadata: { error: errMsg },
      });
      throw err;
    }
    checkpoint = { ...checkpoint, status: "failed", lastCompletedStep: "FAILED", updatedAt: utcNow(), error: errMsg };
    await saveCheckpoint(runDir, checkpoint);
    const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: [], omegaModel, omegaRunId, tirionSessionId: tirionResult?.sessionId ?? null, reasons: [errMsg], error: errMsg });
    await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
    await saveSummary(runDir, renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests, afterTests: null, tirionResult, auditorInput: null }));
    await appendRepairEvent(runDir, { runId, taskId, agent: "orchestrator", eventType: "repair.failed", status: "failed", metadata: { error: errMsg } });
    return { runId, taskId, runDir, status: "failed", lastCompletedStep: "FAILED", checkpoint, repairResult, auditorInput: null, tirionResult, exitCode: 1 };
  }
}

export async function resumeRepairWorkflow(options: ResumeRepairOptions): Promise<RepairWorkflowOutcome> {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const runsBaseDir = path.resolve(options.runsBaseDir ?? path.join(projectRoot, process.env.NIGHTSHIFT_RUNS_DIR || "runs"));
  const runDir = getRunDir(runsBaseDir, options.runId);
  const authorizedFiles = options.authorizedFiles ?? DEFAULT_AUTHORIZED_SAMPLE_FILES;

  const lockPath = await acquireResumeLock(runDir, options.runId);
  try {
    let checkpoint = await loadAndValidateCheckpoint(runDir, options.runId);
    const rawInput = await readJsonIfExists<{ claim?: string | null }>(path.join(runDir, "repair-input.json"));
    const beforeTests = await readJsonIfExists<CouponTestResults>(path.join(runDir, "before-tests.json"));
    const afterTests = await readJsonIfExists<CouponTestResults>(path.join(runDir, "after-tests.json"));
    const tirionResult = await readJsonIfExists<TirionAdapterResult>(path.join(runDir, "tirion-result.json"));
    const existingRepairResult = await readJsonIfExists<RepairResult>(path.join(runDir, "repair-result.json"));
    const existingAuditorInput = await readJsonIfExists<Phase4AuditInput>(path.join(runDir, "auditor-input.json"));
    const claim = rawInput?.claim ?? existingRepairResult?.claim ?? "";

    await appendRepairEvent(runDir, {
      runId: checkpoint.runId,
      taskId: checkpoint.taskId,
      agent: "orchestrator",
      eventType: "repair.resume.started",
      status: "started",
      metadata: { previousStep: checkpoint.lastCompletedStep, attemptCount: checkpoint.attemptCount },
    });

    if (checkpoint.lastCompletedStep === "AWAITING_AUDITOR") {
      const repairResult = existingRepairResult ?? buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: existingAuditorInput?.changedFiles ?? [], omegaModel: null, omegaRunId: null, tirionSessionId: tirionResult?.sessionId ?? null, reasons: ["Already awaiting auditor; no duplicate actions performed."] });
      return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: checkpoint.status, lastCompletedStep: checkpoint.lastCompletedStep, checkpoint, repairResult, auditorInput: existingAuditorInput, tirionResult, exitCode: 0 };
    }

    if (
      (checkpoint.lastCompletedStep === "INPUT_VALIDATED" ||
        checkpoint.lastCompletedStep === "FAILURE_REPRODUCED" ||
        checkpoint.lastCompletedStep === "WORKSPACE_CREATED") &&
      checkpoint.attemptCount === 0
    ) {
      return await runRepairWorkflow({
        rawInput: rawInput ?? {},
        repoDir: options.repoDir,
        sampleRoot: options.sampleRoot,
        baseCommitId: options.baseCommitId,
        projectRoot,
        runsBaseDir,
        runId: options.runId,
        authorizedFiles,
        resuming: true,
        omegaWorker: options.omegaWorker,
        tirionAdapter: options.tirionAdapter,
        omegaModel: options.omegaModel,
        omegaTimeoutMs: options.omegaTimeoutMs,
      });
    }

    if (checkpoint.lastCompletedStep === "PATCH_SAVED" || checkpoint.lastCompletedStep === "TESTS_VERIFIED") {
      if (!beforeTests) {
        throw new Error("Missing before-tests.json required to resume verification");
      }
      const outcome = await verifyAndFinalizeCandidate({
        runDir,
        checkpoint,
        beforeTests,
        repoDir: options.repoDir,
        baseCommitId: options.baseCommitId,
        projectRoot,
        authorizedFiles: checkpoint.allowedImplementationFiles.length > 0 ? checkpoint.allowedImplementationFiles : authorizedFiles,
        omegaModel: existingRepairResult?.omegaModel ?? null,
        omegaRunId: existingRepairResult?.omegaRunId ?? null,
        tirionResult,
        claim,
      });
      await appendRepairEvent(runDir, {
        runId: checkpoint.runId,
        taskId: checkpoint.taskId,
        agent: "orchestrator",
        eventType: "repair.resume.completed",
        status: outcome.status === "awaiting_auditor" ? "completed" : "failed",
        metadata: { tirionReinvoked: false, candidateRevision: outcome.checkpoint.candidateRevision, patchHash: outcome.checkpoint.patchHash },
      });
      return outcome;
    }

    if (checkpoint.lastCompletedStep === "REPAIR_STARTED") {
      if (!checkpoint.workspacePath || !(await fileExists(checkpoint.workspacePath)) || !checkpoint.protectedTestHash || !checkpoint.repairBranch || !beforeTests) {
        const errMsg = "Interrupted repair cannot be reconciled automatically (missing workspace or evidence)";
        checkpoint = { ...checkpoint, status: "failed", lastCompletedStep: "FAILED", updatedAt: utcNow(), error: errMsg };
        await saveCheckpoint(runDir, checkpoint);
        const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: false, changedFiles: [], omegaModel: null, omegaRunId: null, tirionSessionId: tirionResult?.sessionId ?? null, reasons: [errMsg], error: errMsg });
        await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
        await saveSummary(runDir, renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests, afterTests, tirionResult, auditorInput: null }));
        await appendRepairEvent(runDir, { runId: checkpoint.runId, taskId: checkpoint.taskId, agent: "orchestrator", eventType: "repair.failed", status: "failed", metadata: { error: errMsg } });
        return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: "failed", lastCompletedStep: "FAILED", checkpoint, repairResult, auditorInput: null, tirionResult, exitCode: 1 };
      }

      const activeAllowed = checkpoint.allowedImplementationFiles.length > 0 ? checkpoint.allowedImplementationFiles : authorizedFiles;
      const inspection = await inspectWorkspaceChanges({
        workspacePath: checkpoint.workspacePath,
        allowedFiles: activeAllowed,
        expectedTestHash: checkpoint.protectedTestHash,
      });

      if (!inspection.ok) {
        const reasons = inspection.violations.length > 0 ? inspection.violations : [`Out-of-scope edits detected: ${inspection.outOfScopeFiles.join(", ")}`];
        const errMsg = reasons.join("; ");
        checkpoint = { ...checkpoint, status: "blocked", lastCompletedStep: "BLOCKED", updatedAt: utcNow(), error: errMsg };
        await saveCheckpoint(runDir, checkpoint);
        const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: !inspection.testFileChanged, changedFiles: inspection.modifiedFiles, omegaModel: null, omegaRunId: null, tirionSessionId: tirionResult?.sessionId ?? null, reasons, error: errMsg });
        const auditorInput = await persistTerminalArtifacts({ runDir, checkpoint, repairResult, beforeTests, afterTests: null, tirionResult, verificationStatus: "blocked" });
        return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: "blocked", lastCompletedStep: "BLOCKED", checkpoint, repairResult, auditorInput, tirionResult, exitCode: 1 };
      }

      if (inspection.modifiedFiles.length > 0) {
        const saved = await capturePatchAndCommitCandidate({
          workspacePath: checkpoint.workspacePath,
          runDir,
          runId: checkpoint.runId,
          originalRevision: checkpoint.originalRevision,
          repairBranch: checkpoint.repairBranch,
          allowedFiles: activeAllowed,
          changedFiles: inspection.modifiedFiles,
          expectedTestHash: checkpoint.protectedTestHash,
        });
        checkpoint = {
          ...checkpoint,
          lastCompletedStep: "PATCH_SAVED",
          candidateRevision: saved.candidateRevision,
          patchPath: "patch.diff",
          patchHash: saved.patchHash,
          updatedAt: utcNow(),
        };
        await saveCheckpoint(runDir, checkpoint);
        await appendRepairEvent(runDir, {
          runId: checkpoint.runId,
          taskId: checkpoint.taskId,
          agent: "workspace",
          eventType: "repair.patch_saved",
          status: "completed",
          metadata: { recoveredFromInterruptedRepair: true, candidateRevision: saved.candidateRevision, patchHash: saved.patchHash },
        });
        const outcome = await verifyAndFinalizeCandidate({
          runDir,
          checkpoint,
          beforeTests,
          repoDir: options.repoDir,
          baseCommitId: options.baseCommitId,
          projectRoot,
          authorizedFiles: activeAllowed,
          omegaModel: null,
          omegaRunId: null,
          tirionResult,
          claim,
        });
        await appendRepairEvent(runDir, {
          runId: checkpoint.runId,
          taskId: checkpoint.taskId,
          agent: "orchestrator",
          eventType: "repair.resume.completed",
          status: outcome.status === "awaiting_auditor" ? "completed" : "failed",
          metadata: { tirionReinvoked: false, recoveredFrom: "REPAIR_STARTED" },
        });
        return outcome;
      }

      const errMsg = "Interrupted repair left no valid patch and attempt limit (1) is already recorded; manual review required.";
      checkpoint = { ...checkpoint, status: "failed", lastCompletedStep: "FAILED", updatedAt: utcNow(), error: errMsg };
      await saveCheckpoint(runDir, checkpoint);
      const repairResult = buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: [], omegaModel: null, omegaRunId: null, tirionSessionId: tirionResult?.sessionId ?? null, reasons: [errMsg], error: errMsg });
      await writeJsonAtomic(path.join(runDir, "repair-result.json"), repairResult);
      await saveSummary(runDir, renderRepairSummaryMarkdown({ checkpoint, repairResult, beforeTests, afterTests, tirionResult, auditorInput: null }));
      await appendRepairEvent(runDir, { runId: checkpoint.runId, taskId: checkpoint.taskId, agent: "orchestrator", eventType: "repair.failed", status: "failed", metadata: { error: errMsg } });
      return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: "failed", lastCompletedStep: "FAILED", checkpoint, repairResult, auditorInput: null, tirionResult, exitCode: 1 };
    }

    const repairResult = existingRepairResult ?? buildRepairResult({ checkpoint, claim, testsUnchanged: true, changedFiles: [], omegaModel: null, omegaRunId: null, tirionSessionId: tirionResult?.sessionId ?? null, reasons: [`Resume stopped at step ${checkpoint.lastCompletedStep}; no repair invoked.`] });
    return { runId: checkpoint.runId, taskId: checkpoint.taskId, runDir, status: checkpoint.status, lastCompletedStep: checkpoint.lastCompletedStep, checkpoint, repairResult, auditorInput: existingAuditorInput, tirionResult, exitCode: checkpoint.status === "failed" ? 1 : 0 };
  } finally {
    await releaseResumeLock(lockPath);
  }
}
