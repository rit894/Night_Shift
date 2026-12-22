import { promisify } from "node:util";
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_DIFF_BYTES = 24000;

export interface CommitSnapshot {
  ref: string;
  commitId: string;
  shortId: string;
  subject: string;
  commitMessage: string;
  changedFiles: string[];
  diffText: string;
  diffBytes: number;
  diffTruncated: boolean;
  diffSha256: string;
}

export function validateCommitRef(ref: string): string {
  if (typeof ref !== "string") {
    throw new Error("Commit ref must be a string");
  }
  const trimmed = ref.trim();
  if (trimmed === "" || trimmed.length > 100) {
    throw new Error("Commit ref is empty or exceeds 100 characters");
  }
  if (trimmed.startsWith("-")) {
    throw new Error("Commit ref cannot start with '-'");
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.endsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes("@{") ||
    /\s/.test(trimmed) ||
    /[\x00-\x1f\x7f-\x9f]/.test(trimmed)
  ) {
    throw new Error("Commit ref contains invalid characters or sequences");
  }
  const regex = /^[0-9A-Za-z][0-9A-Za-z._\/~^-]{0,99}$/;
  if (!regex.test(trimmed)) {
    throw new Error("Commit ref does not match allowed format");
  }
  return trimmed;
}

export function parseNullSeparatedFiles(output: string): string[] {
  if (!output) {
    return [];
  }
  const segments = output.split("\0");
  const normalized: string[] = [];
  for (const seg of segments) {
    const trimmed = seg.replace(/\\/g, "/").trim();
    if (trimmed !== "") {
      normalized.push(trimmed);
    }
  }
  // De-duplicate preserving order
  return Array.from(new Set(normalized));
}

export async function inspectCommit(options: {
  repoRoot: string;
  ref: string;
  maxDiffBytes?: number;
}): Promise<CommitSnapshot> {
  const safeRef = validateCommitRef(options.ref);
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  if (!Number.isInteger(maxDiffBytes) || maxDiffBytes <= 0) {
    throw new Error("maxDiffBytes must be a positive integer");
  }

  const execGit = async (args: string[]): Promise<string> => {
    try {
      const { stdout } = await execFileAsync("git", args, {
        shell: false,
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024,
        encoding: "utf8",
        cwd: options.repoRoot,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      });
      return stdout;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Git command failed for ref '${safeRef}': ${message}`);
    }
  };

  // Step 1: rev-parse
  const revParseStdout = await execGit([
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${safeRef}^{commit}`,
  ]);
  const commitId = revParseStdout.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(commitId)) {
    throw new Error(`Resolved commit ID for ref '${safeRef}' is invalid: ${commitId}`);
  }
  const shortId = commitId.slice(0, 7);

  // Step 2: subject
  const subjectStdout = await execGit([
    "show",
    "-s",
    "--format=%s",
    "--end-of-options",
    commitId,
  ]);
  const subject = subjectStdout.trim();

  // Step 3: commit message
  const msgStdout = await execGit([
    "show",
    "-s",
    "--format=%B",
    "--end-of-options",
    commitId,
  ]);
  const commitMessage = msgStdout.trim();

  // Step 4: changed files
  const filesStdout = await execGit([
    "diff-tree",
    "--root",
    "-m",
    "--first-parent",
    "--no-commit-id",
    "--name-only",
    "-r",
    "-z",
    "--end-of-options",
    commitId,
  ]);
  const changedFiles = parseNullSeparatedFiles(filesStdout);

  // Step 5: diff
  // Note: execFileAsync with encoding 'utf8' returns a string, but we can also get buffer if needed or convert string to Buffer.
  // Wait, prompt specifies: "compute fullBuf = Buffer.from(stdout, 'utf8'), diffBytes = fullBuf.byteLength, diffSha256 = crypto.createHash('sha256').update(fullBuf).digest('hex'). If diffBytes > maxDiffBytes, truncate safely on UTF-8 boundary (slice buffer to maxDiffBytes and decode with toString('utf8'), setting diffTruncated = true); else diffText = stdout, diffTruncated = false."
  const diffStdout = await execGit([
    "show",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--first-parent",
    "--unified=3",
    "--format=",
    "--end-of-options",
    commitId,
  ]);

  const fullBuf = Buffer.from(diffStdout, "utf8");
  const diffBytes = fullBuf.byteLength;
  const diffSha256 = crypto
    .createHash("sha256")
    .update(fullBuf)
    .digest("hex");

  let diffText: string;
  let diffTruncated: boolean;

  if (diffBytes > maxDiffBytes) {
    let end = maxDiffBytes;
    while (end > 0 && ((fullBuf[end] ?? 0) & 0xc0) === 0x80) {
      end--;
    }
    diffText = fullBuf.subarray(0, end).toString("utf8");
    diffTruncated = true;
  } else {
    diffText = diffStdout;
    diffTruncated = false;
  }

  return {
    ref: safeRef,
    commitId,
    shortId,
    subject,
    commitMessage,
    changedFiles,
    diffText,
    diffBytes,
    diffTruncated,
    diffSha256,
  };
}
