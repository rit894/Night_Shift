import * as fs from "node:fs/promises";
import * as path from "node:path";
import os from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { runNight } from "../src/nightops/loop.js";
import { setupBacklogRepo } from "../src/backlog.js";
import type { OmegaRepairWorker } from "../src/phase3-omega.js";
import type { TirionRepairAdapter } from "../src/phase3-tirion.js";
import type { AuditorAgentRunner } from "../src/auditor-agent.js";

async function applyCouponBoundaryFix(workspacePath: string): Promise<void> {
  const filePath = path.join(workspacePath, "coupon.ts");
  const content = await fs.readFile(filePath, "utf8");
  await fs.writeFile(filePath, content.replace("ageSeconds <= COUPON_EXPIRY_SECONDS", "ageSeconds < COUPON_EXPIRY_SECONDS"), "utf8");
}

function makeFakeWorker(): OmegaRepairWorker {
  return async () => ({
    directive: {
      summary: "Fix coupon expiry boundary from <= to <",
      targetFile: "coupon.ts",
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
  counter: { calls: number }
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
    };
  };
}

test("nightops processes backlog commit, respects stopAfter, resumes, handles blocked outcome without sonar, and writes audit-result.json", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-nightops-"));
  const backlogRoot = path.join(tmpDir, ".sample-backlog");
  const runsBaseDir = path.join(tmpDir, "runs");

  const backlogManifest = await setupBacklogRepo({
    projectRoot: process.cwd(),
    backlogRoot,
  });

  const firstCommit = backlogManifest.commits[0];
  assert.ok(firstCommit, "Backlog should have at least one commit");

  const tirionCounter = { calls: 0 };
  const fakeWorker = makeFakeWorker();
  const fakeTirion = makeFakeTirion(applyCouponBoundaryFix, tirionCounter);

  const fakeAuditor: AuditorAgentRunner = async () => ({
    review: { verdict: "concur", explanation: "ok", concerns: [] },
    omegaRunId: null,
    modelCalls: 0,
  });

  const deps = {
    investigate: async ({ ref }: { ref: string }) => ({
      status: "completed",
      investigation: {
        runId: "inv_fake_1",
        investigationId: "i_fake_1",
        commitId: ref,
        claim: "Reject coupons at or after 30 minutes from issuance",
        claimGrounded: true,
        testable: true,
        changedFiles: ["coupon.ts"],
        reviewRequired: false,
      },
    }),
    omegaWorker: fakeWorker,
    tirionAdapter: fakeTirion,
    auditorAgent: fakeAuditor,
    sonarConfig: null,
    sleep: async () => {},
    now: () => new Date().toISOString(),
  };

  const nightRunId = "night_run_123";

  // Test 1: runNight with once: true and stopAfter "patch-saved"
  await runNight({
    nightRunId,
    projectRoot: process.cwd(),
    durationMs: 5000,
    pollMs: 10,
    budgetLimit: 1000,
    stopAfter: "patch-saved",
    once: true,
    backlogRoot,
    runsBaseDir,
    deps,
  });

  assert.strictEqual(tirionCounter.calls, 1, "Fake Tirion adapter should be called once");

  // Run runNight again with the same nightRunId and no stopAfter
  await runNight({
    nightRunId,
    projectRoot: process.cwd(),
    durationMs: 5000,
    pollMs: 10,
    budgetLimit: 1000,
    once: true,
    backlogRoot,
    runsBaseDir,
    deps,
  });

  assert.strictEqual(tirionCounter.calls, 1, "Fake Tirion adapter should still be called only once on resume");

  // Verify state.processed has that commit with outcome "blocked" (no Sonar configured)
  const statePath = path.join(runsBaseDir, nightRunId, "state.json");
  const stateRaw = await fs.readFile(statePath, "utf8");
  const state = JSON.parse(stateRaw);
  const commitEntry = state.processed[firstCommit.commitId];
  assert.ok(commitEntry, "Processed state should contain the first commit");
  assert.strictEqual(commitEntry.outcome, "blocked");

  // Verify audit-result.json exists
  const repairRunId = commitEntry.repairRunId;
  assert.ok(repairRunId, "Commit entry should have a repairRunId");
  const auditResultPath = path.join(runsBaseDir, repairRunId, "audit-result.json");
  const auditStat = await fs.stat(auditResultPath);
  assert.ok(auditStat.isFile(), "audit-result.json should exist");

  await fs.rm(tmpDir, { recursive: true, force: true });
});
