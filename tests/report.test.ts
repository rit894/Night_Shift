import test from "node:test";
import assert from "node:assert";
import { renderMorningReport } from "../src/report.js";

test("renderMorningReport generates valid markdown and selects correct next action", () => {
  const report = renderMorningReport({
    nightRunId: "night_123",
    startedAt: "2023-01-01T00:00:00Z",
    generatedAt: "2023-01-01T01:00:00Z",
    pendingCount: 0,
    budget: { used: 10, limit: 100 },
    jobs: [
      {
        sha: "abc1234",
        message: "Fix coupon",
        outcome: "ready_for_human_review",
        repairRunId: "run_1",
        reasons: [],
        audit: {
          schemaVersion: "1.0.0",
          runId: "run_1",
          originalRevision: "orig123",
          candidateRevision: "cand123",
          claim: "Fix coupon",
          decision: "ready_for_human_review",
          blocks: [],
          reviewRequired: true,
          qualityCheck: {
            runId: "run_1",
            commitSha: "cand123",
            sonarProjectKey: "p",
            analysisId: "a1",
            status: "OK",
            analyzedAt: "2023-01-01T00:30:00Z",
            baselineRevision: "orig123",
            dashboardUrl: null,
            conditions: [],
            reason: null,
          },
          agentReview: {
            verdict: "concur",
            explanation: "OK",
            concerns: [],
          },
          agentOmegaRunId: "omega_1",
          originalTests: {
            commitId: "orig123",
            baseCommitId: "base123",
            testsFile: "tests.ts",
            testsFileSha256: "hash1",
            testsUnchanged: true,
            passedCount: 0,
            failedCount: 1,
            totalCount: 3,
            exitCode: 1,
            cases: [
              { name: "test 29:59", boundary: "29:59", expected: "A", actual: "B", passed: false },
            ],
          },
          candidateTests: {
            commitId: "cand123",
            baseCommitId: "base123",
            testsFile: "tests.ts",
            testsFileSha256: "hash1",
            testsUnchanged: true,
            passedCount: 3,
            failedCount: 0,
            totalCount: 3,
            exitCode: 0,
            cases: [
              { name: "test 29:59", boundary: "29:59", expected: "A", actual: "A", passed: true },
            ],
          },
          patchPath: "patch.diff",
          auditedAt: "2023-01-01T00:30:00Z",
        },
      },
    ],
  });

  assert.ok(report.includes("# Morning Report: Night Run night_123"));
  assert.ok(report.includes("Ready For Human Review"));
  assert.ok(report.includes("Review candidate patch"));
});
