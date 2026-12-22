import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  COUPON_EXPIRY_SECONDS,
  isCouponValid,
  isCouponExpired,
  getCouponAgeSeconds,
} from "../sample/coupon/coupon.js";
import {
  setupSampleRepo,
  runCouponTestsForRevision,
  parseTapCouponResults,
} from "../src/sample-repo.js";
import {
  evaluateRepairEligibility,
  validatePhase3RepairInput,
  selectAllowedImplementationFiles,
  runPhase2Comparison,
  renderPhase2ReportMarkdown,
} from "../src/phase2.js";
import type { CommitInvestigation } from "../src/investigation.js";
import type { InvestigatorAgentRunner } from "../src/investigator.js";

test("1. Reference coupon rule", () => {
  const ISSUED_AT_MS = Date.parse("2026-12-22T00:00:00.000Z");
  const coupon = { code: "NIGHTSHIFT30", issuedAtMs: ISSUED_AT_MS };

  assert.equal(isCouponExpired(coupon, ISSUED_AT_MS + 1799 * 1000), false);
  assert.equal(isCouponExpired(coupon, ISSUED_AT_MS + 1800 * 1000), true);
  assert.equal(isCouponExpired(coupon, ISSUED_AT_MS + 1801 * 1000), true);

  assert.throws(() => {
    getCouponAgeSeconds(coupon, ISSUED_AT_MS - 1000);
  });
});

test("2. setupSampleRepo determinism", async () => {
  const sampleRoot1 = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-sample1-"));
  const sampleRoot2 = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-sample2-"));
  try {
    const res1 = await setupSampleRepo({ sampleRoot: sampleRoot1 });
    const res2 = await setupSampleRepo({ sampleRoot: sampleRoot2 });

    assert.equal(res1.baseCommitId, res2.baseCommitId);
    assert.equal(res1.baseTestsSha256, res2.baseTestsSha256);
    assert.equal(res1.scenarios.faulty.commitId, res2.scenarios.faulty.commitId);
    assert.equal(res1.scenarios.correct.commitId, res2.scenarios.correct.commitId);
    assert.equal(res1.scenarios.vague.commitId, res2.scenarios.vague.commitId);
  } finally {
    await fs.rm(sampleRoot1, { recursive: true, force: true });
    await fs.rm(sampleRoot2, { recursive: true, force: true });
  }
});

test("3. Three real Git revision test outcomes", async () => {
  const sampleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-sample-rev-"));
  try {
    const manifest = await setupSampleRepo({ sampleRoot });
    const repoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(process.cwd(), manifest.repoDir);

    for (const kind of ["faulty", "correct", "vague"] as const) {
      const sc = manifest.scenarios[kind];
      const results = await runCouponTestsForRevision({
        repoDir,
        ref: sc.commitId,
        baseCommitId: manifest.baseCommitId,
      });

      assert.equal(results.testsUnchanged, true);
      if (kind === "faulty") {
        assert.equal(results.passedCount, 2);
        assert.equal(results.failedCount, 1);
        assert.equal(results.totalCount, 3);
        assert.notEqual(results.exitCode, 0);
      } else {
        assert.equal(results.passedCount, 3);
        assert.equal(results.failedCount, 0);
        assert.equal(results.totalCount, 3);
        assert.equal(results.exitCode, 0);
      }
    }
  } finally {
    await fs.rm(sampleRoot, { recursive: true, force: true });
  }
});

test("4. evaluateRepairEligibility and validatePhase3RepairInput safety invariants", () => {
  const investigation: CommitInvestigation = {
    schemaVersion: "1.0.0",
    runId: "run_test_1",
    investigationId: "inv_00000001",
    createdAt: "2026-12-22T00:00:00.000Z",
    ref: "scenario/faulty",
    commitId: "a".repeat(40),
    shortId: "aaaaaaa",
    subject: "Reject coupons at or after 30 minutes from issuance",
    commitMessage: "Reject coupons at or after 30 minutes from issuance",
    changedFiles: ["coupon.ts"],
    diffBytes: 100,
    diffTruncated: false,
    diffSha256: "b".repeat(64),
    claim: "Reject coupons at or after 30 minutes from issuance",
    claimQuote: "Reject coupons at or after 30 minutes from issuance",
    claimGrounded: true,
    testable: true,
    ambiguityReasons: [],
    reviewRequired: false,
    editEligible: true,
    evidence: [],
    notes: [],
    classifiedBy: { model: "fake-model", deterministicGuardApplied: false },
  };

  const makeTestResults = (passedCount: number, failedCount: number, testsUnchanged: boolean) => ({
    commitId: "a".repeat(40),
    baseCommitId: "c".repeat(40),
    testsFile: "coupon.test.ts",
    testsFileSha256: "d".repeat(64),
    totalCount: passedCount + failedCount,
    passedCount,
    failedCount,
    exitCode: failedCount === 0 ? 0 : 1,
    testsUnchanged,
    cases: [],
  });

  // 1. editEligible: true + passing tests
  const evalPass = evaluateRepairEligibility({ investigation, testResults: makeTestResults(3, 0, true) });
  assert.equal(evalPass.confirmedMismatch, false);
  assert.equal(evalPass.repairEligible, false);
  assert.equal(evalPass.reviewRequired, false);

  // 2. editEligible: true + failing test + testsUnchanged: true
  const evalFaulty = evaluateRepairEligibility({ investigation, testResults: makeTestResults(2, 1, true) });
  assert.equal(evalFaulty.confirmedMismatch, true);
  assert.equal(evalFaulty.repairEligible, true);
  assert.deepEqual(evalFaulty.allowedImplementationFiles, ["coupon.ts"]);
  assert.equal(validatePhase3RepairInput(evalFaulty).ok, true);

  // 3. vague (testable: false, reviewRequired: true, editEligible: false) + failing test
  const investigationVague: CommitInvestigation = {
    ...investigation,
    testable: false,
    reviewRequired: true,
    editEligible: false,
    claim: "Improve coupon handling",
    claimQuote: "Improve coupon handling",
    ambiguityReasons: ["Vague wording"],
  };
  const evalVague = evaluateRepairEligibility({ investigation: investigationVague, testResults: makeTestResults(2, 1, true) });
  assert.equal(evalVague.confirmedMismatch, false);
  assert.equal(evalVague.repairEligible, false);
  assert.equal(evalVague.reviewRequired, true);

  // 4. tampered (testsUnchanged: false) + failing test
  const evalTampered = evaluateRepairEligibility({ investigation, testResults: makeTestResults(2, 1, false) });
  assert.equal(evalTampered.confirmedMismatch, false);
  assert.equal(evalTampered.repairEligible, false);
  assert.equal(evalTampered.reviewRequired, true);

  // 5. selectAllowedImplementationFiles
  const allowedFiles = selectAllowedImplementationFiles(["coupon.ts", "coupon.test.ts", "tests/a.test.ts", "README.md"]);
  assert.deepEqual(allowedFiles, ["coupon.ts"]);

  // 6. validatePhase3RepairInput rejections
  const invalidInput1 = { ...evalFaulty, confirmedMismatch: false };
  assert.equal(validatePhase3RepairInput(invalidInput1).ok, false);

  const invalidInput2 = { ...evalFaulty, allowedImplementationFiles: ["coupon.test.ts"] };
  assert.equal(validatePhase3RepairInput(invalidInput2).ok, false);

  const invalidInput3 = { ...evalFaulty, claim: null };
  assert.equal(validatePhase3RepairInput(invalidInput3).ok, false);
});

test("5. runPhase2Comparison offline end-to-end with fake runner", async () => {
  const sampleRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-sample-e2e-"));
  const runsBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-runs-e2e-"));
  try {
    const fakeRunner: InvestigatorAgentRunner = async (input: string) => {
      let claim = "Reject coupons at or after 30 minutes from issuance";
      let claimQuote = "Reject coupons at or after 30 minutes from issuance";
      let testable = true;
      let ambiguityReasons: string[] = [];

      if (input.includes("Improve coupon handling")) {
        claim = "Improve coupon handling";
        claimQuote = "Improve coupon handling";
        testable = false;
        ambiguityReasons = ["Vague wording"];
      }

      return {
        rawOutput: JSON.stringify({
          claim,
          claimQuote,
          testable,
          ambiguityReasons,
          evidence: [{ file: "coupon.ts", detail: "changed" }],
        }),
        modelCalls: 1,
      };
    };

    const report = await runPhase2Comparison({
      sampleRoot,
      runsBaseDir,
      runner: fakeRunner,
      config: {
        model: "google:gemini-3.5-flash-lite",
        timeoutMs: 10000,
        maxRetries: 1,
      },
    });

    assert.equal(report.allScenariosMatched, true);
    await fs.access(path.join(report.reportDir, "phase2-report.json"));
    const mdPath = path.join(report.reportDir, "phase2-report.md");
    await fs.access(mdPath);
    const mdContent = await fs.readFile(mdPath, "utf8");
    assert.ok(mdContent.includes("faulty"));
    assert.ok(mdContent.includes("correct"));
    assert.ok(mdContent.includes("vague"));
    const faulty = report.scenarios.find((s) => s.scenario === "faulty");
    const correct = report.scenarios.find((s) => s.scenario === "correct");
    const vague = report.scenarios.find((s) => s.scenario === "vague");
    assert.ok(faulty && mdContent.includes(faulty.shortId));
    assert.ok(correct && mdContent.includes(correct.shortId));
    assert.ok(vague && mdContent.includes(vague.shortId));
  } finally {
    await fs.rm(sampleRoot, { recursive: true, force: true });
    await fs.rm(runsBaseDir, { recursive: true, force: true });
  }
});

test("6. parseTapCouponResults", () => {
  const tap = `
ok 1 - coupon 29:59 should be valid
not ok 2 - coupon 30:00 should be expired
  ---
  message: 'Expected false but got true'
  severity: fail
  ...
ok 3 - coupon 30:01 should be expired
`;
  const cases = parseTapCouponResults(tap);
  assert.equal(cases.length, 3);
  assert.equal(cases[0]?.boundary, "29:59");
  assert.equal(cases[0]?.passed, true);
  assert.equal(cases[1]?.boundary, "30:00");
  assert.equal(cases[1]?.passed, false);
  assert.equal(cases[1]?.failureDetail?.includes("Expected false"), true);
  assert.equal(cases[2]?.boundary, "30:01");
  assert.equal(cases[2]?.passed, true);
});
