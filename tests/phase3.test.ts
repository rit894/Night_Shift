import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  hashRawBytes,
  readGitBlobBytes,
  runCouponTestsForRevision,
  setupSampleRepo,
  type CouponTestResults,
  type SampleRepoManifest,
} from "../src/sample-repo.js";
import type { Phase3RepairInput } from "../src/phase2.js";
import {
  acquireResumeLock,
  releaseResumeLock,
  loadAndValidateCheckpoint,
  saveCheckpoint,
  validatePhase4AuditInput,
  validateRepairEligibilityStrict,
  type RepairCheckpoint,
  type TirionAdapterResult,
} from "../src/phase3-contracts.js";
import type { OmegaRepairWorker } from "../src/phase3-omega.js";
import type { TirionRepairAdapter } from "../src/phase3-tirion.js";
import { resumeRepairWorkflow, runRepairWorkflow } from "../src/phase3.js";

const execFileAsync = promisify(execFile);

async function makeTempEnv(): Promise<{ sampleRoot: string; runsBaseDir: string; manifest: SampleRepoManifest; repoDir: string }> {
  const sampleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-p3-sample-"));
  const runsBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-p3-runs-"));
  const manifest = await setupSampleRepo({ sampleRoot });
  const repoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(process.cwd(), manifest.repoDir);
  return { sampleRoot, runsBaseDir, manifest, repoDir };
}

async function cleanupEnv(sampleRoot: string, runsBaseDir: string): Promise<void> {
  await fs.rm(sampleRoot, { recursive: true, force: true });
  await fs.rm(runsBaseDir, { recursive: true, force: true });
}

async function execGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Night Shift Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Night Shift Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
  return stdout.trim();
}

function makeFakeWorker(targetFile: string = "coupon.ts"): OmegaRepairWorker {
  return async () => ({
    directive: {
      summary: "Fix coupon expiry boundary from <= to <",
      targetFile,
      expectedBehaviour: "Coupon expires at exactly 30 minutes (1800 seconds)",
      instructionsForTirion: "Update ageSeconds <= COUPON_EXPIRY_SECONDS to ageSeconds < COUPON_EXPIRY_SECONDS.",
      constraints: ["Do not modify coupon.test.ts"],
    },
    omegaRunId: "omega_fake_1",
    model: "google:gemini-3.5-flash-lite",
    usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    modelCalls: 1,
  });
}

function makeFakeTirion(
  patchFn: (workspacePath: string) => Promise<void>,
  counter: { calls: number } = { calls: 0 },
  overrideResult?: Partial<TirionAdapterResult>
): TirionRepairAdapter {
  return async (req) => {
    counter.calls++;
    await patchFn(req.workspacePath);
    const now = new Date().toISOString();
    return {
      invoked: true,
      executable: "fake-tirion",
      argsRedacted: ["--deny-tool", "shell"],
      sessionId: "sess_fake_1",
      startedAt: now,
      finishedAt: now,
      durationMs: 12,
      exitCode: 0,
      timedOut: false,
      status: "completed",
      tools: { calls: 1, successes: 1, errors: 0, denials: 0 },
      usage: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 0, estimatedUsdMicros: 100 },
      effectiveModel: "gemini-3.5-flash-lite",
      configuredModel: "gemini-3.5-flash-lite",
      effectiveRestrictions: { deny_patterns: ["shell", "*bash*"] },
      exitClassification: "success",
      error: null,
      ...overrideResult,
    };
  };
}

async function applyCouponBoundaryFix(workspacePath: string): Promise<void> {
  const filePath = path.join(workspacePath, "coupon.ts");
  const content = await fs.readFile(filePath, "utf8");
  await fs.writeFile(filePath, content.replace("ageSeconds <= COUPON_EXPIRY_SECONDS", "ageSeconds < COUPON_EXPIRY_SECONDS"), "utf8");
}

function makeRepairInput(manifest: SampleRepoManifest, tests: CouponTestResults, overrides?: Partial<Phase3RepairInput>): Phase3RepairInput {
  return {
    schemaVersion: "1.0.0",
    originalRevision: manifest.scenarios.faulty.commitId,
    runId: "run_phase2_ref",
    investigationId: "inv_phase2_ref",
    claim: "Reject coupons at or after 30 minutes from issuance",
    testResults: tests,
    confirmedMismatch: true,
    reviewRequired: false,
    repairEligible: true,
    allowedImplementationFiles: ["coupon.ts"],
    reasons: ["Confirmed mismatch"],
    scenario: "faulty",
    ...overrides,
  };
}

test("1. raw-byte test hash consistency across manifest, git blob, and runCouponTestsForRevision", async () => {
  const env = await makeTempEnv();
  try {
    const baseBlob = await readGitBlobBytes({ repoDir: env.repoDir, ref: env.manifest.baseCommitId, filePath: "coupon.test.ts" });
    const faultyBlob = await readGitBlobBytes({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, filePath: "coupon.test.ts" });
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    assert.equal(env.manifest.baseTestsSha256, hashRawBytes(baseBlob));
    assert.equal(hashRawBytes(baseBlob), hashRawBytes(faultyBlob));
    assert.equal(tests.baseTestsSha256, env.manifest.baseTestsSha256);
    assert.equal(tests.targetTestsSha256, env.manifest.baseTestsSha256);
    assert.equal(tests.testsFileSha256, env.manifest.baseTestsSha256);
    assert.equal(tests.testsUnchanged, true);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("2. whitespace-only test tampering detected by raw-byte hash", async () => {
  const env = await makeTempEnv();
  try {
    await execGit(env.repoDir, ["checkout", "-b", "scenario/tampered-ws", env.manifest.scenarios.faulty.commitId]);
    const testPath = path.join(env.repoDir, "coupon.test.ts");
    const raw = await fs.readFile(testPath, "utf8");
    await fs.writeFile(testPath, raw + "   \n", "utf8");
    await execGit(env.repoDir, ["add", "coupon.test.ts"]);
    await execGit(env.repoDir, ["commit", "-m", "Add whitespace to test"]);
    const tamperedSha = await execGit(env.repoDir, ["rev-parse", "HEAD"]);
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: tamperedSha, baseCommitId: env.manifest.baseCommitId });
    assert.equal(tests.testsUnchanged, false);
    assert.notEqual(tests.targetTestsSha256, tests.baseTestsSha256);
    const check = await validateRepairEligibilityStrict(makeRepairInput(env.manifest, tests, { originalRevision: tamperedSha }), { repoDir: env.repoDir, baseCommitId: env.manifest.baseCommitId });
    assert.equal(check.eligible, false);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("3. valid repair input completes isolated repair and produces valid Phase4AuditInput", async () => {
  const env = await makeTempEnv();
  try {
    const mainBefore = await execGit(env.repoDir, ["rev-parse", "main"]);
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const counter = { calls: 0 };
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter),
    });
    assert.equal(outcome.status, "awaiting_auditor");
    assert.equal(outcome.lastCompletedStep, "AWAITING_AUDITOR");
    assert.equal(counter.calls, 1);
    assert.equal(outcome.auditorInput?.testsUnchanged, true);
    assert.equal(outcome.auditorInput?.originalTestResults?.failedCount, 1);
    assert.equal(outcome.auditorInput?.candidateTestResults?.failedCount, 0);
    assert.equal(outcome.auditorInput?.candidateTestResults?.passedCount, 3);
    assert.equal(outcome.auditorInput?.reviewRequired, true);
    assert.equal(validatePhase4AuditInput(outcome.auditorInput).ok, true);
    assert.equal(await execGit(env.repoDir, ["rev-parse", "main"]), mainBefore);
    for (const file of ["repair-input.json", "checkpoint.json", "events.jsonl", "before-tests.json", "after-tests.json", "patch.diff", "candidate.bundle", "tirion-result.json", "repair-result.json", "auditor-input.json", "summary.md"]) {
      await fs.access(path.join(outcome.runDir, file));
    }
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("4. invalid repair input rejected without invoking Tirion", async () => {
  const env = await makeTempEnv();
  try {
    const counter = { calls: 0 };
    const outcome = await runRepairWorkflow({
      rawInput: { bogus: true },
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter),
    });
    assert.equal(outcome.status, "blocked");
    assert.equal(counter.calls, 0);
    assert.equal(outcome.tirionResult?.invoked, false);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("5. passing control (correct) rejected with zero edits and zero Tirion calls", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.correct.commitId, baseCommitId: env.manifest.baseCommitId });
    const counter = { calls: 0 };
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests, { originalRevision: env.manifest.scenarios.correct.commitId, confirmedMismatch: false, repairEligible: false, scenario: "correct" }),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter),
    });
    assert.equal(outcome.status, "blocked");
    assert.equal(counter.calls, 0);
    assert.equal(outcome.checkpoint.candidateRevision, null);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("6. vague claim rejected with reviewRequired true and zero Tirion calls", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.vague.commitId, baseCommitId: env.manifest.baseCommitId });
    const counter = { calls: 0 };
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests, { originalRevision: env.manifest.scenarios.vague.commitId, claim: "Improve coupon handling", confirmedMismatch: false, reviewRequired: true, repairEligible: false, scenario: "vague" }),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter),
    });
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.auditorInput?.reviewRequired, true);
    assert.equal(counter.calls, 0);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("7. fabricated repair eligibility on passing commit rejected by independent reproduction", async () => {
  const env = await makeTempEnv();
  try {
    const faultyTests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const counter = { calls: 0 };
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, faultyTests, { originalRevision: env.manifest.scenarios.correct.commitId }),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter),
    });
    assert.equal(outcome.status, "blocked");
    assert.equal(counter.calls, 0);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("8. fabricated/missing original revision SHA rejected", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const counter = { calls: 0 };
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests, { originalRevision: "f".repeat(40) }),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter),
    });
    assert.equal(outcome.status, "blocked");
    assert.equal(counter.calls, 0);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("9. test-file tampering during repair rejected as BLOCKED", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(async (ws) => {
        await applyCouponBoundaryFix(ws);
        const tp = path.join(ws, "coupon.test.ts");
        await fs.writeFile(tp, (await fs.readFile(tp, "utf8")) + "\n", "utf8");
      }),
    });
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.repairResult.testsUnchanged, false);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("10. unauthorized implementation edit rejected as BLOCKED", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(async (ws) => {
        await applyCouponBoundaryFix(ws);
        await fs.writeFile(path.join(ws, "README.md"), "unauthorized edit\n", "utf8");
      }),
    });
    assert.equal(outcome.status, "blocked");
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("11. missing patch rejected as BLOCKED", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(async () => {}),
    });
    assert.equal(outcome.status, "blocked");
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("12. mismatched candidate SHA rejected during resume verification", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const stopped = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      stopAfter: "patch-saved",
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix),
    });
    const cp = await loadAndValidateCheckpoint(stopped.runDir, stopped.runId);
    await saveCheckpoint(stopped.runDir, { ...cp, candidateRevision: "e".repeat(40) });
    const resumed = await resumeRepairWorkflow({
      runId: stopped.runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
    });
    assert.equal(resumed.status, "blocked");
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("13. failed Tirion execution persisted honestly as FAILED", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(async () => {}, { calls: 0 }, { status: "failed", exitCode: 1, error: "Simulated failure" }),
    });
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.exitCode, 1);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("14. repair timeout persisted honestly as FAILED", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const outcome = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(async () => {}, { calls: 0 }, { status: "timed_out", timedOut: true, exitCode: 143, error: "Timed out" }),
    });
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.tirionResult?.timedOut, true);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("15. stop-after patch-saved and resume completes verification WITHOUT duplicate Tirion invocation", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const counter = { calls: 0 };
    const stopped = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      stopAfter: "patch-saved",
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter),
    });
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.lastCompletedStep, "PATCH_SAVED");
    assert.equal(counter.calls, 1);

    const resumed = await resumeRepairWorkflow({
      runId: stopped.runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
    });
    assert.equal(resumed.runId, stopped.runId);
    assert.equal(resumed.checkpoint.candidateRevision, stopped.checkpoint.candidateRevision);
    assert.equal(resumed.checkpoint.patchHash, stopped.checkpoint.patchHash);
    assert.equal(resumed.status, "awaiting_auditor");
    assert.equal(resumed.checkpoint.attemptCount, 1);
    assert.equal(counter.calls, 1);

    const evText = await fs.readFile(path.join(resumed.runDir, "events.jsonl"), "utf8");
    const tirionCompleted = evText.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as { eventType?: string }).filter((e) => e.eventType === "repair.tirion.completed");
    assert.equal(tirionCompleted.length, 1);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("16. interrupted REPAIR_STARTED with valid patch on disk recovers without repeating repair", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const stopped = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      stopAfter: "workspace-created",
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix),
    });
    await applyCouponBoundaryFix(stopped.checkpoint.workspacePath!);
    await saveCheckpoint(stopped.runDir, { ...stopped.checkpoint, status: "running", lastCompletedStep: "REPAIR_STARTED", attemptCount: 1 });
    const resumed = await resumeRepairWorkflow({
      runId: stopped.runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
    });
    assert.equal(resumed.status, "awaiting_auditor");
    assert.equal(resumed.checkpoint.attemptCount, 1);
    assert.equal(resumed.auditorInput?.candidateTestResults?.failedCount, 0);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("17. interrupted REPAIR_STARTED with no patch fails safely without repeating repair", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const stopped = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      stopAfter: "workspace-created",
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix),
    });
    await saveCheckpoint(stopped.runDir, { ...stopped.checkpoint, status: "running", lastCompletedStep: "REPAIR_STARTED", attemptCount: 1 });
    const resumed = await resumeRepairWorkflow({
      runId: stopped.runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
    });
    assert.equal(resumed.status, "failed");
    assert.equal(resumed.checkpoint.attemptCount, 1);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("18. corrupted checkpoint.json rejected cleanly on resume", async () => {
  const env = await makeTempEnv();
  try {
    const runDir = path.join(env.runsBaseDir, "run_corrupt_1");
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, "checkpoint.json"), "{not-valid-json", "utf8");
    await assert.rejects(() =>
      resumeRepairWorkflow({ runId: "run_corrupt_1", repoDir: env.repoDir, sampleRoot: env.sampleRoot, baseCommitId: env.manifest.baseCommitId, runsBaseDir: env.runsBaseDir })
    );
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("19. missing workspace on interrupted REPAIR_STARTED fails safely", async () => {
  const env = await makeTempEnv();
  try {
    const runDir = path.join(env.runsBaseDir, "run_missing_ws");
    await fs.mkdir(runDir, { recursive: true });
    const now = new Date().toISOString();
    const cp: RepairCheckpoint = {
      schemaVersion: "1.0.0",
      runId: "run_missing_ws",
      taskId: "task_1",
      investigationId: "inv_1",
      originalRevision: env.manifest.scenarios.faulty.commitId,
      candidateRevision: null,
      lastCompletedStep: "REPAIR_STARTED",
      status: "running",
      attemptCount: 1,
      repairBranch: "repair/run_missing_ws",
      workspacePath: path.join(env.sampleRoot, "worktrees", "does-not-exist"),
      patchPath: null,
      patchHash: null,
      protectedTestHash: env.manifest.baseTestsSha256,
      baseTestsSha256: env.manifest.baseTestsSha256,
      targetTestsSha256: env.manifest.baseTestsSha256,
      repoRelativeDir: ".sample-repo/repo",
      allowedImplementationFiles: ["coupon.ts"],
      stopAfter: null,
      createdAt: now,
      updatedAt: now,
    };
    await saveCheckpoint(runDir, cp);
    const resumed = await resumeRepairWorkflow({
      runId: "run_missing_ws",
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
    });
    assert.equal(resumed.status, "failed");
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("20. concurrent resume lock rejects second resume while first PID is alive", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-lock-"));
  try {
    const lockPath = await acquireResumeLock(dir, "run_lock_test");
    await assert.rejects(() => acquireResumeLock(dir, "run_lock_test"), /Concurrent resume/);
    await releaseResumeLock(lockPath);
    const lockPath2 = await acquireResumeLock(dir, "run_lock_test");
    await releaseResumeLock(lockPath2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("21. Phase4AuditInput validator rejects absolute paths and tampered tests", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const okOut = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix),
    });
    assert.ok(okOut.auditorInput);
    assert.equal(validatePhase4AuditInput({ ...okOut.auditorInput, evidence: { ...okOut.auditorInput.evidence, patchPath: "C:\\abs\\patch.diff" } }).ok, false);
    assert.equal(validatePhase4AuditInput({ ...okOut.auditorInput, testsUnchanged: false }).ok, false);
    assert.equal(validatePhase4AuditInput({ ...okOut.auditorInput, claim: null }).ok, false);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

test("22. genuine child-process SIGKILL mid-repair recovers cleanly without duplicate repair", async () => {
  const env = await makeTempEnv();
  const helperPath = path.join(env.runsBaseDir, "kill-child.mjs");
  const waitWithTimeout = async <T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms: ${label}`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const procState: {
    child: ReturnType<typeof spawn> | null;
    exited: boolean;
    exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null;
    exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null;
    spawnError: Error | null;
    stderrTail: string;
  } = {
    child: null,
    exited: false,
    exitInfo: null,
    exitPromise: null,
    spawnError: null,
    stderrTail: "",
  };

  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });
    const rawInput = makeRepairInput(env.manifest, tests);
    const runId = "run_sigkill_demo";
    const markerFile = path.join(env.runsBaseDir, "patch-written.flag");
    const helperCode = `
      import fs from "node:fs/promises";
      import path from "node:path";
      import { runRepairWorkflow } from ${JSON.stringify(pathToFileUrlString(path.resolve("src/phase3.ts")))};
      const rawInput = ${JSON.stringify(rawInput)};
      await runRepairWorkflow({
        rawInput,
        repoDir: ${JSON.stringify(env.repoDir)},
        sampleRoot: ${JSON.stringify(env.sampleRoot)},
        baseCommitId: ${JSON.stringify(env.manifest.baseCommitId)},
        runsBaseDir: ${JSON.stringify(env.runsBaseDir)},
        runId: ${JSON.stringify(runId)},
        omegaWorker: async () => ({
          directive: { summary: "fix", targetFile: "coupon.ts", expectedBehaviour: "< 1800", instructionsForTirion: "fix <= to <", constraints: [] },
          omegaRunId: "omega_sigkill",
          model: "fake",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          modelCalls: 1
        }),
        tirionAdapter: async (req) => {
          const p = path.join(req.workspacePath, "coupon.ts");
          const s = await fs.readFile(p, "utf8");
          await fs.writeFile(p, s.replace("ageSeconds <= COUPON_EXPIRY_SECONDS", "ageSeconds < COUPON_EXPIRY_SECONDS"), "utf8");
          await fs.writeFile(${JSON.stringify(markerFile)}, "ready", "utf8");
          const keepAlive = setInterval(() => {}, 1000);
          await new Promise((_resolve, reject) => {
            const safetyTimer = setTimeout(() => {
              clearInterval(keepAlive);
              reject(new Error("Child helper safety timeout elapsed before SIGKILL"));
            }, 45000);
            safetyTimer.unref?.();
          });
          clearInterval(keepAlive);
          throw new Error("unreachable");
        }
      });
    `;
    await fs.writeFile(helperPath, helperCode, "utf8");

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;

    let resolveExit!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
    procState.exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveExit = resolve;
    });

    procState.child = spawn(process.execPath, ["--import", "tsx", helperPath], {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ["ignore", "ignore", "pipe"],
    });
    procState.child.stderr?.setEncoding("utf8");
    procState.child.stderr?.on("data", (chunk: string) => {
      procState.stderrTail = (procState.stderrTail + chunk).slice(-2000);
    });
    procState.child.once("error", (err) => {
      procState.spawnError = err;
      if (!procState.exited) {
        procState.exited = true;
        procState.exitInfo = { code: null, signal: null };
        resolveExit(procState.exitInfo);
      }
    });
    procState.child.once("exit", (code, signal) => {
      if (!procState.exited) {
        procState.exited = true;
        procState.exitInfo = { code, signal };
        resolveExit(procState.exitInfo);
      }
    });

    const deadline = Date.now() + 25000;
    let markerSeen = false;
    while (Date.now() < deadline) {
      if (procState.spawnError) {
        throw new Error(`Child spawn failed before marker: ${procState.spawnError.message}`);
      }
      try {
        await fs.access(markerFile);
        markerSeen = true;
        break;
      } catch {
        if (procState.exited) {
          throw new Error(`Child exited early before writing marker (code=${procState.exitInfo?.code}, signal=${procState.exitInfo?.signal}): ${procState.stderrTail}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.equal(markerSeen, true, `Timed out waiting for marker file (childExited=${procState.exited}, stderr=${procState.stderrTail})`);
    assert.equal(procState.exited, false, `Child exited unexpectedly before SIGKILL (code=${procState.exitInfo?.code}, signal=${procState.exitInfo?.signal}, stderr=${procState.stderrTail})`);

    const killed = procState.child.kill("SIGKILL");
    assert.equal(killed, true, "Failed to deliver SIGKILL to child process");
    await waitWithTimeout(procState.exitPromise, 10000, "child exit after SIGKILL");

    const cp = await loadAndValidateCheckpoint(path.join(env.runsBaseDir, runId), runId);
    assert.equal(cp.lastCompletedStep, "REPAIR_STARTED");
    assert.equal(cp.attemptCount, 1);

    const resumed = await resumeRepairWorkflow({
      runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
    });
    assert.equal(resumed.status, "awaiting_auditor");
    assert.equal(resumed.checkpoint.attemptCount, 1);
    assert.equal(resumed.auditorInput?.testsUnchanged, true);
    assert.equal(resumed.auditorInput?.candidateTestResults?.failedCount, 0);
    assert.equal(resumed.auditorInput?.candidateTestResults?.passedCount, 3);

    const evText = await fs.readFile(path.join(resumed.runDir, "events.jsonl"), "utf8");
    const events = evText.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as { eventType?: string; metadata?: Record<string, unknown> });
    assert.equal(events.filter((e) => e.eventType === "repair.tirion.completed").length, 0);
    const resumeCompleted = events.filter((e) => e.eventType === "repair.resume.completed");
    assert.equal(resumeCompleted.length, 1);
    assert.equal(resumeCompleted[0]?.metadata?.["tirionReinvoked"], false);
  } finally {
    if (procState.child && !procState.exited && procState.child.exitCode === null && procState.child.signalCode === null && procState.exitPromise) {
      try {
        procState.child.kill("SIGKILL");
      } catch {}
      try {
        await waitWithTimeout(procState.exitPromise, 5000, "cleanup child exit");
      } catch {}
    }
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});

function pathToFileUrlString(p: string): string {
  return "file:///" + p.replace(/\\/g, "/");
}
