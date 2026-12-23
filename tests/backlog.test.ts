import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setupBacklogRepo } from "../src/backlog.js";
import { runCouponTestsForRevision, readGitBlobBytes, hashRawBytes } from "../src/sample-repo.js";

test("backlog generation, invariants, and test failures match expectation", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "backlog-test-"));
  const backlogRoot = path.join(tmpDir, "backlog-root");
  const projectRoot = process.cwd();

  try {
    const manifest1 = await setupBacklogRepo({ projectRoot, backlogRoot });

    assert.equal(manifest1.baseCommitId, "157708e044b3edb12e83a63d181d5e74410e59a2");
    assert.equal(manifest1.commits.length, 14);

    const commitIds = new Set(manifest1.commits.map(c => c.commitId));
    assert.equal(commitIds.size, 14);

    const sampleRepoDir = path.resolve(backlogRoot, "repo");

    for (const entry of manifest1.commits) {
      const testBlob = await readGitBlobBytes({
        repoDir: sampleRepoDir,
        ref: entry.commitId,
        filePath: "coupon.test.ts"
      });
      const hash = hashRawBytes(testBlob);
      assert.equal(hash, "e83395c9da052ee4720747d7dcd71f5a4c90096fe6a6094ead30ccb45575651d");

      const testResults = await runCouponTestsForRevision({
        repoDir: sampleRepoDir,
        ref: entry.commitId,
        baseCommitId: manifest1.baseCommitId,
        projectRoot
      });

      const actualFailing = testResults.cases.filter(c => !c.passed).map(c => c.boundary);
      assert.deepEqual(actualFailing.sort(), [...entry.expectedFailing].sort());
    }

    const backlogRoot2 = path.join(tmpDir, "backlog-root-2");
    const manifest2 = await setupBacklogRepo({ projectRoot, backlogRoot: backlogRoot2 });
    assert.equal(manifest2.baseCommitId, manifest1.baseCommitId);
    assert.equal(manifest2.commits.length, manifest1.commits.length);
    for (let i = 0; i < manifest1.commits.length; i++) {
      assert.equal(manifest2.commits[i]?.commitId, manifest1.commits[i]?.commitId);
    }

    await assert.rejects(async () => {
      await setupBacklogRepo({ projectRoot, backlogRoot });
    });

  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
