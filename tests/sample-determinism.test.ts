import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setupSampleRepo } from "../src/sample-repo.js";

test("sample repository determinism with CRLF source files", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "sample-determinism-"));
  const sampleRoot = path.join(tmpDir, "sample-repo-out");
  const projectRoot = path.join(tmpDir, "project");

  try {
    // Create temporary project root containing copies of the three sample/coupon files converted to CRLF
    const couponSrcDir = path.join(projectRoot, "sample", "coupon");
    await fs.mkdir(couponSrcDir, { recursive: true });

    const originalCouponTs = await fs.readFile(path.join("sample", "coupon", "coupon.ts"), "utf8");
    const originalCouponTest = await fs.readFile(path.join("sample", "coupon", "coupon.test.ts"), "utf8");
    const originalReadme = await fs.readFile(path.join("sample", "coupon", "README.md"), "utf8");

    const toCrlf = (str: string) => str.replace(/\r?\n/g, "\r\n");

    await fs.writeFile(path.join(couponSrcDir, "coupon.ts"), toCrlf(originalCouponTs), "utf8");
    await fs.writeFile(path.join(couponSrcDir, "coupon.test.ts"), toCrlf(originalCouponTest), "utf8");
    await fs.writeFile(path.join(couponSrcDir, "README.md"), toCrlf(originalReadme), "utf8");

    const manifest = await setupSampleRepo({ projectRoot, sampleRoot });

    assert.equal(manifest.baseCommitId, "157708e044b3edb12e83a63d181d5e74410e59a2");
    assert.equal(manifest.scenarios.faulty.commitId, "1e55f0ba0165ccf62c6fdef1f3403a7eadc71ed5");
    assert.equal(manifest.scenarios.correct.commitId, "c077be3afa192ec8db906f8250a071817539e893");
    assert.equal(manifest.scenarios.vague.commitId, "7ddf26364207726b2ae646282f365c07d057c6cc");
    assert.equal(manifest.baseTestsSha256, "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
