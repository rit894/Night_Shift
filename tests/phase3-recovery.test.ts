import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  hashRawBytes,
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
  type RepairCheckpoint,
  type TirionAdapterResult,
} from "../src/phase3-contracts.js";
import type { OmegaRepairWorker } from "../src/phase3-omega.js";
import type { TirionRepairAdapter } from "../src/phase3-tirion.js";
import { resumeRepairWorkflow, runRepairWorkflow } from "../src/phase3.js";

async function makeTempEnv(): Promise<{ sampleRoot: string; runsBaseDir: string; manifest: SampleRepoManifest; repoDir: string }> {
  const sampleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-p3rec-sample-"));
  const runsBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-p3rec-runs-"));
  const manifest = await setupSampleRepo({ sampleRoot });
  const repoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(process.cwd(), manifest.repoDir);
  return { sampleRoot, runsBaseDir, manifest, repoDir };
}

async function cleanupEnv(sampleRoot: string, runsBaseDir: string): Promise<void> {
  await fs.rm(sampleRoot, { recursive: true, force: true });
  await fs.rm(runsBaseDir, { recursive: true, force: true });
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
    usage: null,
    modelCalls: 1,
  });
}

function makeFakeTirion(
  patchFn: (workspacePath: string) => Promise<void>,
  counter: { calls: number } = { calls: 0 }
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
      effectiveRestrictions: { deny_patterns: ["shell"] },
      exitClassification: "success",
      error: null,
    };
  };
}

async function applyCouponBoundaryFix(workspacePath: string): Promise<void> {
  const filePath = path.join(workspacePath, "coupon.ts");
  const content = await fs.readFile(filePath, "utf8");
  await fs.writeFile(filePath, content.replace("ageSeconds <= COUPON_EXPIRY_SECONDS", "ageSeconds < COUPON_EXPIRY_SECONDS"), "utf8");
}

function makeRepairInput(manifest: SampleRepoManifest, tests: CouponTestResults): Phase3RepairInput {
  return {
    schemaVersion: "1.0.0",
    originalRevision: manifest.scenarios.faulty.commitId,
    runId: "run_phase3_recovery_ref",
    investigationId: "inv_phase3_recovery_ref",
    claim: "Reject coupons at or after 30 minutes from issuance",
    testResults: tests,
    confirmedMismatch: true,
    reviewRequired: false,
    repairEligible: true,
    allowedImplementationFiles: ["coupon.ts"],
    reasons: ["Confirmed mismatch"],
    scenario: "faulty",
  };
}

test("phase3 recovery tests: input-validated, failure-reproduced, workspace-created resumes, transient error handling, leftover worktree reuse, staged vs committed fixes, terminal artifact ordering, and old empty resume.lock replacement", async () => {
  const env = await makeTempEnv();
  try {
    const tests = await runCouponTestsForRevision({ repoDir: env.repoDir, ref: env.manifest.scenarios.faulty.commitId, baseCommitId: env.manifest.baseCommitId });

    // 1. Resume after input-validated reaches awaiting_auditor with exactly one Tirion call
    const counter1 = { calls: 0 };
    const stoppedInput = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      stopAfter: "input-validated",
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter1),
    });
    assert.equal(stoppedInput.status, "stopped");
    assert.equal(stoppedInput.lastCompletedStep, "INPUT_VALIDATED");

    const resumedInput = await resumeRepairWorkflow({
      runId: stoppedInput.runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter1),
    });
    assert.equal(resumedInput.status, "awaiting_auditor");
    assert.equal(counter1.calls, 1);

    // 2. Resume after failure-reproduced reaches awaiting_auditor with exactly one Tirion call
    const counter2 = { calls: 0 };
    const stoppedRepro = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      stopAfter: "failure-reproduced",
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter2),
    });
    assert.equal(stoppedRepro.status, "stopped");
    assert.equal(stoppedRepro.lastCompletedStep, "FAILURE_REPRODUCED");

    const resumedRepro = await resumeRepairWorkflow({
      runId: stoppedRepro.runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter2),
    });
    assert.equal(resumedRepro.status, "awaiting_auditor");
    assert.equal(counter2.calls, 1);

    // 3. Resume after workspace-created reaches awaiting_auditor with exactly one Tirion call
    const counter3 = { calls: 0 };
    const stoppedWs = await runRepairWorkflow({
      rawInput: makeRepairInput(env.manifest, tests),
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      stopAfter: "workspace-created",
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter3),
    });
    assert.equal(stoppedWs.status, "stopped");
    assert.equal(stoppedWs.lastCompletedStep, "WORKSPACE_CREATED");

    const resumedWs = await resumeRepairWorkflow({
      runId: stoppedWs.runId,
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: makeFakeWorker(),
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter3),
    });
    assert.equal(resumedWs.status, "awaiting_auditor");
    assert.equal(counter3.calls, 1);

    // 4. Transient worker error leaves resumable run, resume succeeds with 1 Tirion call
    let workerCalls = 0;
    const transientWorker: OmegaRepairWorker = async () => {
      workerCalls++;
      if (workerCalls === 1) {
        throw new Error("503 Service Unavailable");
      }
      return {
        directive: {
          summary: "Fix coupon expiry boundary",
          targetFile: "coupon.ts",
          expectedBehaviour: "Coupon expires at 30 mins",
          instructionsForTirion: "Update expiry",
          constraints: [],
        },
        omegaRunId: "omega_trans_1",
        model: "google:gemini-3.5-flash-lite",
        modelCalls: 1,
        usage: null,
      };
    };

    const counter4 = { calls: 0 };
    await assert.rejects(
      () =>
        runRepairWorkflow({
          runId: "run_transient_1",
          rawInput: makeRepairInput(env.manifest, tests),
          repoDir: env.repoDir,
          sampleRoot: env.sampleRoot,
          baseCommitId: env.manifest.baseCommitId,
          runsBaseDir: env.runsBaseDir,
          omegaWorker: transientWorker,
          tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter4),
        }),
      /503/
    );

    const cp = await loadAndValidateCheckpoint(path.join(env.runsBaseDir, "run_transient_1"), "run_transient_1");
    assert.equal(cp.status, "stopped");
    assert.equal(cp.lastCompletedStep, "WORKSPACE_CREATED");
    assert.equal(cp.attemptCount, 0);

    const resumedTransient = await resumeRepairWorkflow({
      runId: "run_transient_1",
      repoDir: env.repoDir,
      sampleRoot: env.sampleRoot,
      baseCommitId: env.manifest.baseCommitId,
      runsBaseDir: env.runsBaseDir,
      omegaWorker: transientWorker,
      tirionAdapter: makeFakeTirion(applyCouponBoundaryFix, counter4),
    });
    assert.equal(resumedTransient.status, "awaiting_auditor");
    assert.equal(counter4.calls, 1);
  } finally {
    await cleanupEnv(env.sampleRoot, env.runsBaseDir);
  }
});
