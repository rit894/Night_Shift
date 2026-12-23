import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { validateCommitRef } from "./git-inspector.js";
import { hashRawBytes, verifyWorkingTreeTestHash } from "./sample-repo.js";
import { validateSafeRelativeImplPath, SHA40_REGEX } from "./phase3-contracts.js";
import { PROTECTED_TEST_PATTERN } from "./phase2.js";

const execFileAsync = promisify(execFile);

export interface WorkspaceInfo {
  repairBranch: string;
  workspacePath: string;
  originalRevision: string;
  protectedTestHash: string;
}

export function buildRepairBranchName(runId: string): string {
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(runId)) {
    throw new Error(`Invalid runId format: ${runId}`);
  }
  return `repair/${runId}`;
}

export async function execGit(
  cwd: string,
  args: string[],
  envExtra?: NodeJS.ProcessEnv
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    shell: false,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 10 * 1024 * 1024,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Night Shift Repair",
      GIT_AUTHOR_EMAIL: "repair@example.com",
      GIT_COMMITTER_NAME: "Night Shift Repair",
      GIT_COMMITTER_EMAIL: "repair@example.com",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      ...envExtra,
    },
  });
  return stdout;
}

export async function execGitBuffer(
  cwd: string,
  args: string[]
): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    shell: false,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 10 * 1024 * 1024,
    encoding: "buffer",
  });
  return stdout as unknown as Buffer;
}

export async function assertNoSymlinkEscape(
  rootDir: string,
  relPath: string
): Promise<string> {
  if (
    relPath.includes("\0") ||
    relPath.includes("..") ||
    relPath.includes("\\") ||
    relPath.startsWith("/") ||
    /^[a-zA-Z]:/.test(relPath)
  ) {
    throw new Error(`Invalid relative path: ${relPath}`);
  }

  const absRoot = await fs.realpath(rootDir);
  const segments = relPath.split("/").filter(Boolean);
  let current = absRoot;

  for (const seg of segments) {
    current = path.join(current, seg);
    const lstat = await fs.lstat(current);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Symlink traversal detected at segment: ${current}`);
    }
  }

  const realTarget = await fs.realpath(current);
  const relToRoot = path.relative(absRoot, realTarget);
  if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
    throw new Error(`Path escapes root: ${relPath}`);
  }

  return realTarget;
}

export async function createIsolatedRepairWorkspace(options: {
  repoDir: string;
  sampleRoot: string;
  runId: string;
  originalRevision: string;
  expectedTestHash: string;
  testFile?: string;
}): Promise<WorkspaceInfo> {
  if (!SHA40_REGEX.test(options.originalRevision)) {
    throw new Error(`Invalid originalRevision SHA: ${options.originalRevision}`);
  }

  const verifiedSha = (
    await execGit(options.repoDir, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${options.originalRevision}^{commit}`,
    ])
  )
    .trim()
    .toLowerCase();

  if (verifiedSha !== options.originalRevision.toLowerCase()) {
    throw new Error(
      `Original revision SHA mismatch: expected ${options.originalRevision}, got ${verifiedSha}`
    );
  }

  const repairBranch = buildRepairBranchName(options.runId);
  const worktreesBase = path.resolve(options.sampleRoot, "worktrees");
  const workspacePath = path.resolve(worktreesBase, options.runId);

  const relWorktree = path.relative(worktreesBase, workspacePath);
  if (relWorktree.startsWith("..") || path.isAbsolute(relWorktree)) {
    throw new Error(`Workspace path escapes worktreesBase: ${workspacePath}`);
  }

  // Before creating the worktree, if the worktree folder or the branch repair/<runId> already exists,
  // remove only those and then create them fresh. Never touch any other branch or folder.
  try {
    await execGit(options.repoDir, ["worktree", "remove", "--force", workspacePath]);
  } catch {
    // ignore
  }
  try {
    await fs.rm(workspacePath, { recursive: true, force: true });
  } catch {
    // ignore
  }
  try {
    await execGit(options.repoDir, ["worktree", "prune"]);
  } catch {
    // ignore
  }
  try {
    await execGit(options.repoDir, ["branch", "-D", repairBranch]);
  } catch {
    // ignore
  }

  await fs.mkdir(worktreesBase, { recursive: true });

  await execGit(options.repoDir, [
    "-c",
    "core.autocrlf=false",
    "worktree",
    "add",
    "-b",
    repairBranch,
    workspacePath,
    options.originalRevision,
  ]);

  await execGit(workspacePath, ["config", "core.autocrlf", "false"]);

  const testFileName = options.testFile ?? "coupon.test.ts";
  const testCheck = await verifyWorkingTreeTestHash(
    workspacePath,
    options.expectedTestHash,
    testFileName
  );

  if (!testCheck.matches) {
    try {
      await execGit(options.repoDir, ["worktree", "remove", "--force", workspacePath]);
    } catch {
      // ignore cleanup error
    }
    try {
      await execGit(options.repoDir, ["branch", "-D", repairBranch]);
    } catch {
      // ignore cleanup error
    }
    throw new Error(`Working tree test file hash verification failed for ${testFileName}`);
  }

  return {
    repairBranch,
    workspacePath,
    originalRevision: options.originalRevision,
    protectedTestHash: options.expectedTestHash,
  };
}

export interface WorkspaceInspection {
  ok: boolean;
  modifiedFiles: string[];
  untrackedFiles: string[];
  deletedFiles: string[];
  renamedFiles: string[];
  outOfScopeFiles: string[];
  testFileChanged: boolean;
  actualTestHash: string | null;
  violations: string[];
}

export async function inspectWorkspaceChanges(options: {
  workspacePath: string;
  allowedFiles: readonly string[];
  expectedTestHash: string;
  testFile?: string;
}): Promise<WorkspaceInspection> {
  const violations: string[] = [];
  const modifiedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  const deletedFiles: string[] = [];
  const renamedFiles: string[] = [];
  const outOfScopeFiles: string[] = [];

  try {
    const st = await fs.lstat(options.workspacePath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      violations.push("Workspace path is not a valid directory or is a symlink");
      return {
        ok: false,
        modifiedFiles,
        untrackedFiles,
        deletedFiles,
        renamedFiles,
        outOfScopeFiles,
        testFileChanged: true,
        actualTestHash: null,
        violations,
      };
    }
  } catch (err: any) {
    violations.push(`Workspace path lstat failed: ${err?.message}`);
    return {
      ok: false,
      modifiedFiles,
      untrackedFiles,
      deletedFiles,
      renamedFiles,
      outOfScopeFiles,
      testFileChanged: true,
      actualTestHash: null,
      violations,
    };
  }

  const porcelainBuf = await execGitBuffer(options.workspacePath, [
    "status",
    "--porcelain=v1",
    "-uall",
    "-z",
  ]);

  let i = 0;
  while (i < porcelainBuf.length) {
    if (i >= porcelainBuf.length) break;
    const entryType = porcelainBuf[i];
    // Porcelain v1 entries are at least 3 bytes before path (e.g. "XY path\0")
    // Let's find the next NUL byte
    let nulIdx = porcelainBuf.indexOf(0, i);
    if (nulIdx === -1) break;
    const entryHeader = porcelainBuf.toString("utf8", i, nulIdx);
    i = nulIdx + 1;

    if (entryHeader.length < 2) continue;
    const x = entryHeader[0];
    const y = entryHeader[1];
    const filePath = entryHeader.slice(3);

    const isRenamed = x === "R" || y === "R" || x === "C" || y === "C";
    let secondPath: string | null = null;
    if (isRenamed) {
      let nextNul = porcelainBuf.indexOf(0, i);
      if (nextNul !== -1) {
        secondPath = porcelainBuf.toString("utf8", i, nextNul);
        i = nextNul + 1;
      }
    }

    const targetPath = secondPath ?? filePath;
    const isUntracked = x === "?" && y === "?";
    const isModified = (x === "M" || y === "M" || x === "A" || y === "A") && !isUntracked;
    const isDeleted = x === "D" || y === "D";

    if (isUntracked) {
      untrackedFiles.push(targetPath);
    } else if (isDeleted) {
      deletedFiles.push(targetPath);
    } else if (isRenamed) {
      renamedFiles.push(targetPath);
    } else if (isModified) {
      modifiedFiles.push(targetPath);
    }

    // Check scope and symlink escape for present files
    let scopeValid = true;
    try {
      if (!isDeleted) {
        await assertNoSymlinkEscape(options.workspacePath, targetPath);
      }
    } catch (err: any) {
      violations.push(`Symlink or escape violation in ${targetPath}: ${err?.message}`);
      scopeValid = false;
    }

    const matchesAllowed = validateSafeRelativeImplPath(targetPath, options.allowedFiles);
    const matchesProtected = PROTECTED_TEST_PATTERN.test(targetPath);

    if (
      !scopeValid ||
      !matchesAllowed.ok ||
      matchesProtected ||
      isDeleted ||
      isRenamed ||
      isUntracked
    ) {
      if (!outOfScopeFiles.includes(targetPath)) {
        outOfScopeFiles.push(targetPath);
      }
      if (!matchesAllowed.ok) {
        violations.push(matchesAllowed.error);
      }
    }
  }

  const testFileName = options.testFile ?? "coupon.test.ts";
  let testFileChanged = false;
  let actualTestHash: string | null = null;

  try {
    const testAbs = path.join(options.workspacePath, testFileName);
    const testStat = await fs.lstat(testAbs);
    if (testStat.isSymbolicLink()) {
      testFileChanged = true;
      violations.push("Test file is a symlink");
    } else {
      const testBuf = await fs.readFile(testAbs);
      actualTestHash = hashRawBytes(testBuf);
      if (actualTestHash !== options.expectedTestHash) {
        testFileChanged = true;
        violations.push("Test file content hash mismatch");
      }
    }
  } catch (err: any) {
    testFileChanged = true;
    violations.push(`Test file error: ${err?.message}`);
  }

  const ok =
    violations.length === 0 &&
    outOfScopeFiles.length === 0 &&
    deletedFiles.length === 0 &&
    renamedFiles.length === 0 &&
    untrackedFiles.length === 0 &&
    !testFileChanged;

  return {
    ok,
    modifiedFiles,
    untrackedFiles,
    deletedFiles,
    renamedFiles,
    outOfScopeFiles,
    testFileChanged,
    actualTestHash,
    violations,
  };
}

export async function capturePatchAndCommitCandidate(options: {
  workspacePath: string;
  runDir: string;
  runId: string;
  originalRevision: string;
  repairBranch: string;
  allowedFiles: readonly string[];
  changedFiles: readonly string[];
  expectedTestHash: string;
  testFile?: string;
}): Promise<{
  candidateRevision: string;
  patchPath: string;
  patchHash: string;
  changedFiles: string[];
  bundlePath: string;
}> {
  const testFileName = options.testFile ?? "coupon.test.ts";
  const testCheck = await verifyWorkingTreeTestHash(
    options.workspacePath,
    options.expectedTestHash,
    testFileName
  );
  if (!testCheck.matches) {
    throw new Error("Test file hash verification failed before capturing patch");
  }

  if (!options.changedFiles || options.changedFiles.length === 0) {
    throw new Error("No changed files provided for candidate repair");
  }

  for (const f of options.changedFiles) {
    const res = validateSafeRelativeImplPath(f, options.allowedFiles);
    if (!res.ok) {
      throw new Error(`Changed file not in allowed implementation paths: ${f} (${res.error})`);
    }
  }

  const headRev = (await execGit(options.workspacePath, ["rev-parse", "HEAD"]))
    .trim()
    .toLowerCase();
  if (headRev !== options.originalRevision.toLowerCase()) {
    throw new Error(`Workspace HEAD (${headRev}) does not match originalRevision (${options.originalRevision})`);
  }

  const currentBranch = (
    await execGit(options.workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"])
  ).trim();
  if (currentBranch !== options.repairBranch) {
    throw new Error(`Workspace branch (${currentBranch}) does not match repairBranch (${options.repairBranch})`);
  }

  const patchBuf = await execGitBuffer(options.workspacePath, [
    "diff",
    "HEAD",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--",
    ...options.changedFiles,
  ]);

  if (!patchBuf || patchBuf.byteLength === 0) {
    throw new Error("No diff bytes generated for candidate repair");
  }

  await fs.mkdir(options.runDir, { recursive: true });
  const patchPath = path.join(options.runDir, "patch.diff");
  await fs.writeFile(patchPath, patchBuf);
  const patchHash = hashRawBytes(patchBuf);

  await execGit(options.workspacePath, ["add", "--", ...options.changedFiles]);
  await execGit(options.workspacePath, [
    "commit",
    "-m",
    `fix(nightshift): propose repair for ${options.runId}`,
  ]);

  const candidateRevision = (
    await execGit(options.workspacePath, ["rev-parse", "HEAD"])
  )
    .trim()
    .toLowerCase();

  const candidateParent = (
    await execGit(options.workspacePath, ["rev-parse", "HEAD^"])
  )
    .trim()
    .toLowerCase();

  if (candidateParent !== options.originalRevision.toLowerCase()) {
    throw new Error(`Candidate commit parent (${candidateParent}) does not match originalRevision (${options.originalRevision})`);
  }

  const bundlePath = path.join(options.runDir, "candidate.bundle");
  await execGit(options.workspacePath, ["bundle", "create", bundlePath, options.repairBranch]);

  return {
    candidateRevision,
    patchPath,
    patchHash,
    changedFiles: [...options.changedFiles],
    bundlePath,
  };
}

export async function verifyCandidateRevisionIntegrity(options: {
  repoDir: string;
  originalRevision: string;
  candidateRevision: string;
  repairBranch: string;
  expectedPatchHash: string;
  patchPath: string;
  expectedTestHash: string;
  allowedFiles: readonly string[];
  testFile?: string;
}): Promise<{
  ok: boolean;
  changedFiles: string[];
  errors: string[]
}> {
  const errors: string[] = [];
  const changedFiles: string[] = [];

  if (!SHA40_REGEX.test(options.originalRevision)) {
    errors.push(`Invalid originalRevision: ${options.originalRevision}`);
  }
  if (!SHA40_REGEX.test(options.candidateRevision)) {
    errors.push(`Invalid candidateRevision: ${options.candidateRevision}`);
  }

  let candidateParsed = "";
  try {
    candidateParsed = (
      await execGit(options.repoDir, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${options.candidateRevision}^{commit}`,
      ])
    )
      .trim()
      .toLowerCase();
  } catch (err: any) {
    errors.push(`Candidate revision not found in repoDir: ${err?.message}`);
  }

  if (candidateParsed && candidateParsed !== options.candidateRevision.toLowerCase()) {
    errors.push("Candidate revision SHA mismatch");
  }

  try {
    const parentSha = (
      await execGit(options.repoDir, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${options.candidateRevision}^`,
      ])
    )
      .trim()
      .toLowerCase();
    if (parentSha !== options.originalRevision.toLowerCase()) {
      errors.push("Candidate revision parent does not equal originalRevision");
    }
  } catch (err: any) {
    errors.push(`Failed to verify candidate parent: ${err?.message}`);
  }

  try {
    const patchBytes = await fs.readFile(options.patchPath);
    const actualPatchHash = hashRawBytes(patchBytes);
    if (actualPatchHash !== options.expectedPatchHash) {
      errors.push("Patch hash mismatch");
    }
  } catch (err: any) {
    errors.push(`Failed to read patch file at ${options.patchPath}: ${err?.message}`);
  }

  try {
    const diffTreeOut = await execGit(options.repoDir, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "-z",
      options.originalRevision,
      options.candidateRevision,
    ]);

    const parts = diffTreeOut.split("\u0000").filter(Boolean);
    for (const f of parts) {
      changedFiles.push(f);
      const res = validateSafeRelativeImplPath(f, options.allowedFiles);
      if (!res.ok) {
        errors.push(`Changed file failed safety validation: ${f} (${res.error})`);
      }
    }

    if (changedFiles.length === 0) {
      errors.push("No changed files found between original and candidate revisions");
    }
  } catch (err: any) {
    errors.push(`Failed to run diff-tree: ${err?.message}`);
  }

  const testFileName = options.testFile ?? "coupon.test.ts";
  try {
    const testBlobBuf = await execGitBuffer(options.repoDir, [
      "show",
      "--end-of-options",
      `${options.candidateRevision}:${testFileName}`,
    ]);
    const testBlobHash = hashRawBytes(testBlobBuf);
    if (testBlobHash !== options.expectedTestHash) {
      errors.push("Test file content hash at candidate revision does not match expectedTestHash");
    }
  } catch (err: any) {
    errors.push(`Failed to inspect test file blob at candidate revision: ${err?.message}`);
  }

  return {
    ok: errors.length === 0,
    changedFiles,
    errors,
  };
}
