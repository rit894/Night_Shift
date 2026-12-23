import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateAuditRules,
  combineWithAgentReview,
  type AuditEvidence,
  type QualityCheck,
  type AgentReview,
} from "../src/auditor-rules.js";
import { type Phase4AuditInput } from "../src/phase3-contracts.js";
import { type CouponTestResults } from "../src/sample-repo.js";

function makeValidInput(overrides: Partial<Phase4AuditInput> = {}): Phase4AuditInput {
  return {
    schemaVersion: "1.0.0",
    runId: "run_20261222_123456_abcdef12",
    investigationId: "inv_12345678",
    originalRevision: "1111111111111111111111111111111111111111",
    candidateRevision: "2222222222222222222222222222222222222222",
    claim: "Reject coupons at or after 30 minutes from issuance",
    changedFiles: ["coupon.ts"],
    originalTestResults: null,
    candidateTestResults: null,
    protectedTestHash: "3333333333333333333333333333333333333333333333333333333333333333",
    testsUnchanged: true,
    patchHash: "4444444444444444444444444444444444444444444444444444444444444444",
    repairAttempts: 1,
    verificationStatus: "awaiting_auditor",
    reviewRequired: true,
    evidence: {
      repairInputPath: "repair-input.json",
      checkpointPath: "checkpoint.json",
      eventsPath: "events.jsonl",
      beforeTestsPath: "before-tests.json",
      afterTestsPath: "after-tests.json",
      patchPath: "patch.diff",
      bundlePath: "candidate.bundle",
      tirionResultPath: "tirion-result.json",
      repairResultPath: "repair-result.json",
      summaryPath: "summary.md",
    },
    ...overrides,
  };
}

function makeValidTestResults(overrides: Partial<CouponTestResults> = {}): CouponTestResults {
  return {
    commitId: "2222222222222222222222222222222222222222",
    baseCommitId: "1111111111111111111111111111111111111111",
    testsFile: "coupon.test.ts",
    testsFileSha256: "3333333333333333333333333333333333333333333333333333333333333333",
    baseTestsSha256: "3333333333333333333333333333333333333333333333333333333333333333",
    targetTestsSha256: "3333333333333333333333333333333333333333333333333333333333333333",
    testsUnchanged: true,
    passedCount: 3,
    failedCount: 0,
    totalCount: 3,
    exitCode: 0,
    cases: [
      { name: "29:59", boundary: "29:59", expected: "pass", actual: "pass", passed: true },
      { name: "30:00", boundary: "30:00", expected: "pass", actual: "pass", passed: true },
      { name: "30:01", boundary: "30:01", expected: "pass", actual: "pass", passed: true },
    ],
    ...overrides,
  };
}

function makeValidQualityCheck(overrides: Partial<QualityCheck> = {}): QualityCheck {
  return {
    runId: "run_20261222_123456_abcdef12",
    commitSha: "2222222222222222222222222222222222222222",
    sonarProjectKey: "night-shift",
    analysisId: "analysis_123",
    status: "OK",
    analyzedAt: "2026-12-22T12:00:00.000Z",
    baselineRevision: null,
    dashboardUrl: null,
    conditions: [],
    reason: null,
    ...overrides,
  };
}

function makePassingEvidence(overrides: Partial<AuditEvidence> = {}): AuditEvidence {
  const input = makeValidInput();
  const tests = makeValidTestResults();
  return {
    input,
    rerunOriginal: makeValidTestResults({ commitId: "1111111111111111111111111111111111111111", failedCount: 1, passedCount: 2, exitCode: 1 }),
    rerunCandidate: tests,
    qualityCheck: makeValidQualityCheck(),
    tirionCompletedEvents: 1,
    gitChangedFiles: ["coupon.ts"],
    missingEvidence: [],
    patchHashMatches: true,
    authorizedFiles: ["coupon.ts"],
    ...overrides,
  };
}

test("evaluateAuditRules passes with valid evidence", () => {
  const ev = makePassingEvidence();
  const result = evaluateAuditRules(ev);
  assert.equal(result.decision, "ready_for_human_review");
  assert.equal(result.blocks.length, 0);
  assert.equal(result.reviewRequired, true);
});

test("quality check MISSING or null blocks with pending_quality_check", () => {
  const evNull = makePassingEvidence({ qualityCheck: null });
  const resNull = evaluateAuditRules(evNull);
  assert.equal(resNull.decision, "blocked");
  assert.ok(resNull.blocks.some(b => b.code === "pending_quality_check"));

  const evMissing = makePassingEvidence({ qualityCheck: makeValidQualityCheck({ status: "MISSING" }) });
  const resMissing = evaluateAuditRules(evMissing);
  assert.equal(resMissing.decision, "blocked");
  assert.ok(resMissing.blocks.some(b => b.code === "pending_quality_check"));

  const evInvalidStatus = makePassingEvidence({ qualityCheck: makeValidQualityCheck({ status: "UNKNOWN" as any }) });
  const resInvalidStatus = evaluateAuditRules(evInvalidStatus);
  assert.equal(resInvalidStatus.decision, "blocked");
  assert.ok(resInvalidStatus.blocks.some(b => b.code === "pending_quality_check"));

  const evOkNullAnalysis = makePassingEvidence({ qualityCheck: makeValidQualityCheck({ status: "OK", analysisId: null }) });
  const resOkNullAnalysis = evaluateAuditRules(evOkNullAnalysis);
  assert.equal(resOkNullAnalysis.decision, "blocked");
  assert.ok(resOkNullAnalysis.blocks.some(b => b.code === "pending_quality_check"));
});

test("quality check WARN or ERROR blocks with failed_quality_check", () => {
  const evWarn = makePassingEvidence({ qualityCheck: makeValidQualityCheck({ status: "WARN" }) });
  const resWarn = evaluateAuditRules(evWarn);
  assert.equal(resWarn.decision, "blocked");
  assert.ok(resWarn.blocks.some(b => b.code === "failed_quality_check"));

  const evError = makePassingEvidence({ qualityCheck: makeValidQualityCheck({ status: "ERROR" }) });
  const resError = evaluateAuditRules(evError);
  assert.equal(resError.decision, "blocked");
  assert.ok(resError.blocks.some(b => b.code === "failed_quality_check"));
});

test("stale quality check blocks with stale_quality_check", () => {
  const evStaleCommit = makePassingEvidence({
    qualityCheck: makeValidQualityCheck({ commitSha: "other_commit" }),
  });
  const resStaleCommit = evaluateAuditRules(evStaleCommit);
  assert.equal(resStaleCommit.decision, "blocked");
  assert.ok(resStaleCommit.blocks.some(b => b.code === "stale_quality_check"));

  const evStaleRun = makePassingEvidence({
    qualityCheck: makeValidQualityCheck({ runId: "other_run" }),
  });
  const resStaleRun = evaluateAuditRules(evStaleRun);
  assert.equal(resStaleRun.decision, "blocked");
  assert.ok(resStaleRun.blocks.some(b => b.code === "stale_quality_check"));
});

test("test integrity violation blocks", () => {
  const evTestsUnchanged = makePassingEvidence({
    input: makeValidInput({ testsUnchanged: false }),
  });
  const res1 = evaluateAuditRules(evTestsUnchanged);
  assert.equal(res1.decision, "blocked");
  assert.ok(res1.blocks.some(b => b.code === "test_integrity_violation"));

  const evNullHash = makePassingEvidence({
    input: makeValidInput({ protectedTestHash: null }),
  });
  const res2 = evaluateAuditRules(evNullHash);
  assert.equal(res2.decision, "blocked");
  assert.ok(res2.blocks.some(b => b.code === "test_integrity_violation"));

  const evHashMismatch = makePassingEvidence({
    rerunOriginal: makeValidTestResults({ baseTestsSha256: "different_hash" }),
  });
  const res3 = evaluateAuditRules(evHashMismatch);
  assert.equal(res3.decision, "blocked");
  assert.ok(res3.blocks.some(b => b.code === "test_integrity_violation"));
});

test("scope violation blocks for test file or README.md or git/input mismatch", () => {
  const evTestFile = makePassingEvidence({
    gitChangedFiles: ["coupon.test.ts"],
    input: makeValidInput({ changedFiles: ["coupon.test.ts"] }),
  });
  const res1 = evaluateAuditRules(evTestFile);
  assert.equal(res1.decision, "blocked");
  assert.ok(res1.blocks.some(b => b.code === "scope_violation"));

  const evReadme = makePassingEvidence({
    gitChangedFiles: ["README.md"],
    input: makeValidInput({ changedFiles: ["README.md"] }),
  });
  const res2 = evaluateAuditRules(evReadme);
  assert.equal(res2.decision, "blocked");
  assert.ok(res2.blocks.some(b => b.code === "scope_violation"));

  const evMismatch = makePassingEvidence({
    gitChangedFiles: ["coupon.ts"],
    input: makeValidInput({ changedFiles: ["coupon.ts", "other.ts"] }),
  });
  const res3 = evaluateAuditRules(evMismatch);
  assert.equal(res3.decision, "blocked");
  assert.ok(res3.blocks.some(b => b.code === "scope_violation"));
});

test("duplicate repair violation blocks", () => {
  const evAttempts = makePassingEvidence({
    input: makeValidInput({ repairAttempts: 2 }),
  });
  const res1 = evaluateAuditRules(evAttempts);
  assert.equal(res1.decision, "blocked");
  assert.ok(res1.blocks.some(b => b.code === "duplicate_repair_violation"));

  const evEvents = makePassingEvidence({
    tirionCompletedEvents: 2,
  });
  const res2 = evaluateAuditRules(evEvents);
  assert.equal(res2.decision, "blocked");
  assert.ok(res2.blocks.some(b => b.code === "duplicate_repair_violation"));
});

test("verification incomplete blocks", () => {
  const evMissingEvidence = makePassingEvidence({ missingEvidence: ["repair-result.json"] });
  assert.equal(evaluateAuditRules(evMissingEvidence).blocks.some(b => b.code === "verification_incomplete"), true);

  const evPatchMismatch = makePassingEvidence({ patchHashMatches: false });
  assert.equal(evaluateAuditRules(evPatchMismatch).blocks.some(b => b.code === "verification_incomplete"), true);

  const evNullRerunOrig = makePassingEvidence({ rerunOriginal: null });
  assert.equal(evaluateAuditRules(evNullRerunOrig).blocks.some(b => b.code === "verification_incomplete"), true);

  const evNullRerunCand = makePassingEvidence({ rerunCandidate: null });
  assert.equal(evaluateAuditRules(evNullRerunCand).blocks.some(b => b.code === "verification_incomplete"), true);

  const evOrigCommitMismatch = makePassingEvidence({
    rerunOriginal: makeValidTestResults({ commitId: "wrong_commit" }),
  });
  assert.equal(evaluateAuditRules(evOrigCommitMismatch).blocks.some(b => b.code === "verification_incomplete"), true);

  const evCandCommitMismatch = makePassingEvidence({
    rerunCandidate: makeValidTestResults({ commitId: "wrong_commit" }),
  });
  assert.equal(evaluateAuditRules(evCandCommitMismatch).blocks.some(b => b.code === "verification_incomplete"), true);

  const evOrigFailed = makePassingEvidence({
    rerunOriginal: makeValidTestResults({ failedCount: 1 }),
  });
  assert.equal(evaluateAuditRules(evOrigFailed).blocks.some(b => b.code === "verification_incomplete"), true);

  const evCandFailed = makePassingEvidence({
    rerunCandidate: makeValidTestResults({ failedCount: 1, passedCount: 2 }),
  });
  assert.equal(evaluateAuditRules(evCandFailed).blocks.some(b => b.code === "verification_incomplete"), true);

  const evCandCountMismatch = makePassingEvidence({
    rerunCandidate: makeValidTestResults({ passedCount: 2, totalCount: 2 }),
  });
  assert.equal(evaluateAuditRules(evCandCountMismatch).blocks.some(b => b.code === "verification_incomplete"), true);

  const evStatus = makePassingEvidence({
    input: makeValidInput({ verificationStatus: "failed" }),
  });
  assert.equal(evaluateAuditRules(evStatus).blocks.some(b => b.code === "verification_incomplete"), true);
});

test("human review required blocks for null/blank claim, vague claim, null candidateRevision, or candidate equals original", () => {
  const evNullClaim = makePassingEvidence({ input: makeValidInput({ claim: null }) });
  assert.equal(evaluateAuditRules(evNullClaim).blocks.some(b => b.code === "human_review_required"), true);

  const evVagueClaim = makePassingEvidence({ input: makeValidInput({ claim: "Improve coupon handling" }) });
  assert.equal(evaluateAuditRules(evVagueClaim).blocks.some(b => b.code === "human_review_required"), true);

  const evNullCandRev = makePassingEvidence({ input: makeValidInput({ candidateRevision: null }) });
  assert.equal(evaluateAuditRules(evNullCandRev).blocks.some(b => b.code === "human_review_required"), true);

  const evEqualsOrig = makePassingEvidence({
    input: makeValidInput({
      originalRevision: "1111111111111111111111111111111111111111",
      candidateRevision: "1111111111111111111111111111111111111111",
    }),
  });
  assert.equal(evaluateAuditRules(evEqualsOrig).blocks.some(b => b.code === "human_review_required"), true);
});

test("combineWithAgentReview handles agent reviews correctly", () => {
  const passingRules = evaluateAuditRules(makePassingEvidence());
  
  // (1) agent "concur" cannot unblock an ERROR gate
  const errorEv = makePassingEvidence({ qualityCheck: makeValidQualityCheck({ status: "ERROR" }) });
  const errorRules = evaluateAuditRules(errorEv);
  const combinedError = combineWithAgentReview(errorRules, { verdict: "concur", explanation: "Looks good", concerns: [] });
  assert.equal(combinedError.decision, "blocked");
  assert.ok(combinedError.blocks.some(b => b.code === "failed_quality_check"));

  // (2) agent "block" blocks a passing case
  const combinedBlock = combineWithAgentReview(passingRules, { verdict: "block", explanation: "Security concern", concerns: ["concern"] });
  assert.equal(combinedBlock.decision, "blocked");
  assert.ok(combinedBlock.blocks.some(b => b.code === "human_review_required"));

  // (3) null review blocks
  const combinedNull = combineWithAgentReview(passingRules, null);
  assert.equal(combinedNull.decision, "blocked");
  assert.ok(combinedNull.blocks.some(b => b.code === "human_review_required"));

  // (4) concur on passing case keeps it ready
  const combinedConcur = combineWithAgentReview(passingRules, { verdict: "concur", explanation: "Approved", concerns: [] });
  assert.equal(combinedConcur.decision, "ready_for_human_review");
  assert.equal(combinedConcur.blocks.length, 0);
});
