import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { validateCommitRef } from "./git-inspector.js";

const execFileAsync = promisify(execFile);

export const SAMPLE_REPO_RELATIVE_DIR = path.join(".sample-repo", "repo");
export const SAMPLE_MANIFEST_RELATIVE_PATH = path.join(".sample-repo", "manifest.json");

export type Phase2ScenarioKind = "faulty" | "correct" | "vague";

export interface SampleRepoManifest {
  schemaVersion: "1.0.0";
  repoDir: string;
  baseCommitId: string;
  baseTestsSha256: string;
  scenarios: Record<
    Phase2ScenarioKind,
    {
      branch: string;
      commitId: string;
      shortId: string;
      commitMessage: string;
      expectedMismatch: boolean;
    }
  >;
}

export interface TestCaseResult {
  name: string;
  boundary: "29:59" | "30:00" | "30:01" | "other";
  expected: string;
  actual: string;
  passed: boolean;
  failureDetail?: string;
}

export interface CouponTestResults {
  commitId: string;
  baseCommitId: string;
  testsFile: string;
  testsFileSha256: string;
  testsUnchanged: boolean;
  passedCount: number;
  failedCount: number;
  totalCount: number;
  exitCode: number;
  cases: TestCaseResult[];
}

export function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function parseTapCouponResults(tapOutput: string): TestCaseResult[] {
  const lines = normalizeLf(tapOutput).split("\n");
  const cases: TestCaseResult[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line === undefined) {
      i++;
      continue;
    }
    const match = line.match(/^(ok|not ok)\s+\d+\s+-\s+(.+)$/);
    if (match) {
      const status = match[1];
      const name = match[2]?.trim() ?? "";
      const passed = status === "ok";
      let boundary: "29:59" | "30:00" | "30:01" | "other" = "other";
      if (name.includes("29:59")) {
        boundary = "29:59";
      } else if (name.includes("30:00")) {
        boundary = "30:00";
      } else if (name.includes("30:01")) {
        boundary = "30:01";
      }

      let expected = "pass";
      let actual = passed ? "pass" : "fail";
      if (boundary === "29:59") {
        expected = "valid (true)";
        actual = passed ? "valid (true)" : "expired (false)";
      } else if (boundary === "30:00") {
        expected = "expired (false)";
        actual = passed ? "expired (false)" : "valid (true)";
      } else if (boundary === "30:01") {
        expected = "expired (false)";
        actual = passed ? "expired (false)" : "valid (true)";
      }

      let failureDetail: string | undefined = undefined;
      if (!passed) {
        // Look ahead for YAML block
        const detailLines: string[] = [];
        let j = i + 1;
        while (j < lines.length && detailLines.length < 6) {
          const nextLine = lines[j];
          if (nextLine === undefined) {
            break;
          }
          const trimmed = nextLine.trim();
          if (trimmed === "---" || trimmed === "...") {
            j++;
            continue;
          }
          if (/^(ok|not ok)\s+\d+/.test(trimmed)) {
            break;
          }
          if (trimmed.startsWith("error:") || trimmed.startsWith("actual:") || trimmed.startsWith("expected:") || trimmed.startsWith("message:") || trimmed.startsWith("operator:")) {
            detailLines.push(trimmed);
          } else if (detailLines.length > 0 && trimmed !== "") {
            detailLines.push(trimmed);
          }
          j++;
          if (detailLines.length >= 6) {
            break;
          }
        }
        if (detailLines.length > 0) {
          const combined = detailLines.join(" ");
          failureDetail = combined.length > 240 ? combined.substring(0, 237) + "..." : combined;
        }
      }

      cases.push({
        name,
        boundary,
        expected,
        actual,
        passed,
        ...(failureDetail ? { failureDetail } : {})
      });
    }
    i++;
  }
  return cases;
}

export async function setupSampleRepo(options?: { projectRoot?: string; sampleRoot?: string }): Promise<SampleRepoManifest> {
  const projectRoot = path.resolve(options?.projectRoot ?? process.cwd());
  const sampleRoot = path.resolve(options?.sampleRoot ?? path.join(projectRoot, ".sample-repo"));
  const repoDir = path.join(sampleRoot, "repo");
  const manifestPath = path.join(sampleRoot, "manifest.json");

  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.mkdir(repoDir, { recursive: true });

  const couponSourceRaw = await fs.readFile(path.join(projectRoot, "sample", "coupon", "coupon.ts"), "utf8");
  const couponTestRaw = await fs.readFile(path.join(projectRoot, "sample", "coupon", "coupon.test.ts"), "utf8");
  const couponReadmeRaw = await fs.readFile(path.join(projectRoot, "sample", "coupon", "README.md"), "utf8");

  const couponSource = normalizeLf(couponSourceRaw);
  const couponTest = normalizeLf(couponTestRaw);
  const couponReadme = normalizeLf(couponReadmeRaw);

  if (!couponSource.includes("return ageSeconds < COUPON_EXPIRY_SECONDS;")) {
    throw new Error("coupon.ts does not contain expected return ageSeconds < COUPON_EXPIRY_SECONDS;");
  }

  const git = async (args: string[], envExtra?: Record<string, string>) => {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "Night Shift Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_NAME: "Night Shift Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      ...envExtra
    };
    const { stdout } = await execFileAsync("git", args, {
      cwd: repoDir,
      shell: false,
      windowsHide: true,
      timeout: 15000,
      encoding: "utf8",
      env
    });
    return stdout.trim();
  };

  await git(["-c", "core.autocrlf=false", "init", "-b", "main"]);

  // 1. base
  const baseCouponContent = couponSource.replace(
    "return ageSeconds < COUPON_EXPIRY_SECONDS;",
    "return ageSeconds < 3600;"
  );
  await fs.writeFile(path.join(repoDir, "coupon.ts"), baseCouponContent, "utf8");
  await fs.writeFile(path.join(repoDir, "coupon.test.ts"), couponTest, "utf8");
  await fs.writeFile(path.join(repoDir, "README.md"), couponReadme, "utf8");

  await git(["add", "coupon.ts", "coupon.test.ts", "README.md"]);
  await git(["commit", "-m", "Initialize coupon expiry sample app and fixed-clock boundary tests"], {
    GIT_AUTHOR_DATE: "2026-12-22T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-22T00:00:00Z"
  });
  const baseCommitId = await git(["rev-parse", "HEAD"]);

  // 2. scenario/faulty
  await git(["checkout", "-b", "scenario/faulty"]);
  const faultyCouponContent = couponSource.replace(
    "return ageSeconds < COUPON_EXPIRY_SECONDS;",
    "return ageSeconds <= COUPON_EXPIRY_SECONDS;"
  );
  await fs.writeFile(path.join(repoDir, "coupon.ts"), faultyCouponContent, "utf8");
  await git(["add", "coupon.ts"]);
  await git(["commit", "-m", "Reject coupons at or after 30 minutes from issuance"], {
    GIT_AUTHOR_DATE: "2026-12-22T00:05:00Z",
    GIT_COMMITTER_DATE: "2026-12-22T00:05:00Z"
  });
  const faultyCommitId = await git(["rev-parse", "HEAD"]);
  const faultyShortId = await git(["rev-parse", "--short", "HEAD"]);

  // 3. scenario/correct
  await git(["checkout", baseCommitId]);
  await git(["checkout", "-b", "scenario/correct"]);
  await fs.writeFile(path.join(repoDir, "coupon.ts"), couponSource, "utf8");
  await git(["add", "coupon.ts"]);
  await git(["commit", "-m", "Reject coupons at or after 30 minutes from issuance"], {
    GIT_AUTHOR_DATE: "2026-12-22T00:10:00Z",
    GIT_COMMITTER_DATE: "2026-12-22T00:10:00Z"
  });
  const correctCommitId = await git(["rev-parse", "HEAD"]);
  const correctShortId = await git(["rev-parse", "--short", "HEAD"]);

  // 4. scenario/vague
  await git(["checkout", "-b", "scenario/vague"]);
  const vagueCouponContent = couponSource.replace(
    "return ageSeconds < COUPON_EXPIRY_SECONDS;",
    "const isWithinWindow = ageSeconds < COUPON_EXPIRY_SECONDS;\n  return isWithinWindow;"
  );
  await fs.writeFile(path.join(repoDir, "coupon.ts"), vagueCouponContent, "utf8");
  await git(["add", "coupon.ts"]);
  await git(["commit", "-m", "Improve coupon handling"], {
    GIT_AUTHOR_DATE: "2026-12-22T00:15:00Z",
    GIT_COMMITTER_DATE: "2026-12-22T00:15:00Z"
  });
  const vagueCommitId = await git(["rev-parse", "HEAD"]);
  const vagueShortId = await git(["rev-parse", "--short", "HEAD"]);

  await git(["checkout", "main"]);

  const repoDirRelOrAbs = sampleRoot.startsWith(projectRoot)
    ? path.relative(projectRoot, repoDir)
    : repoDir;

  const manifest: SampleRepoManifest = {
    schemaVersion: "1.0.0",
    repoDir: repoDirRelOrAbs,
    baseCommitId,
    baseTestsSha256: sha256Hex(couponTest),
    scenarios: {
      faulty: {
        branch: "scenario/faulty",
        commitId: faultyCommitId,
        shortId: faultyShortId,
        commitMessage: "Reject coupons at or after 30 minutes from issuance",
        expectedMismatch: true
      },
      correct: {
        branch: "scenario/correct",
        commitId: correctCommitId,
        shortId: correctShortId,
        commitMessage: "Reject coupons at or after 30 minutes from issuance",
        expectedMismatch: false
      },
      vague: {
        branch: "scenario/vague",
        commitId: vagueCommitId,
        shortId: vagueShortId,
        commitMessage: "Improve coupon handling",
        expectedMismatch: false
      }
    }
  };

  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  return manifest;
}

export async function readSampleManifest(options?: { projectRoot?: string; sampleRoot?: string }): Promise<SampleRepoManifest> {
  const projectRoot = path.resolve(options?.projectRoot ?? process.cwd());
  const sampleRoot = path.resolve(options?.sampleRoot ?? path.join(projectRoot, ".sample-repo"));
  const manifestPath = path.join(sampleRoot, "manifest.json");

  try {
    const content = await fs.readFile(manifestPath, "utf8");
    return JSON.parse(content) as SampleRepoManifest;
  } catch (err) {
    throw new Error("Sample repository manifest not found. Please run npm run sample:setup first.");
  }
}

export async function runCouponTestsForRevision(options: {
  repoDir: string;
  ref: string;
  baseCommitId: string;
  projectRoot?: string;
}): Promise<CouponTestResults> {
  const safeRef = validateCommitRef(options.ref);
  const safeBase = validateCommitRef(options.baseCommitId);
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());

  const git = async (args: string[]) => {
    const { stdout } = await execFileAsync("git", args, {
      cwd: options.repoDir,
      shell: false,
      windowsHide: true,
      timeout: 15000,
      encoding: "utf8"
    });
    return stdout.trim();
  };

  const commitId = await git(["rev-parse", "--verify", "--end-of-options", `${safeRef}^{commit}`]);
  const baseCommitResolved = await git(["rev-parse", "--verify", "--end-of-options", `${safeBase}^{commit}`]);

  const targetTestContentRaw = await git(["show", "--end-of-options", `${commitId}:coupon.test.ts`]);
  const baseTestContentRaw = await git(["show", "--end-of-options", `${baseCommitResolved}:coupon.test.ts`]);

  const targetTestContent = normalizeLf(targetTestContentRaw);
  const baseTestContent = normalizeLf(baseTestContentRaw);

  const baseSha = sha256Hex(baseTestContent);
  const targetSha = sha256Hex(targetTestContent);
  const testsUnchanged = baseSha === targetSha;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-coupon-run-"));

  try {
    await fs.writeFile(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }) + "\n", "utf8");

    const couponTsRaw = await git(["show", "--end-of-options", `${commitId}:coupon.ts`]);
    await fs.writeFile(path.join(tmpDir, "coupon.ts"), normalizeLf(couponTsRaw), "utf8");
    await fs.writeFile(path.join(tmpDir, "coupon.test.ts"), baseTestContent, "utf8");

    const tsxLoaderUrl = pathToFileURL(path.resolve(projectRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;

    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    try {
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv.NODE_TEST_CONTEXT;
      const res = await execFileAsync(
        process.execPath,
        ["--import", tsxLoaderUrl, "--test", "--test-reporter=tap", "coupon.test.ts"],
        {
          cwd: tmpDir,
          shell: false,
          windowsHide: true,
          timeout: 30000,
          encoding: "utf8",
          env: childEnv
        }
      );
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err: unknown) {
      const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
      exitCode = typeof e.code === "number" ? e.code : 1;
      stdout = typeof e.stdout === "string" ? e.stdout : "";
      stderr = typeof e.stderr === "string" ? e.stderr : "";
      if (!stdout && !stderr && typeof e.message === "string") {
        stdout = e.message;
      }
    }

    const cases = parseTapCouponResults(stdout);
    if (cases.length === 0) {
      throw new Error(`No TAP test cases parsed from coupon test run: ${stdout.slice(0, 300)}${stderr ? `, stderr: ${stderr.slice(0, 300)}` : ""}`);
    }

    let passedCount = 0;
    let failedCount = 0;
    for (const c of cases) {
      if (c.passed) {
        passedCount++;
      } else {
        failedCount++;
      }
    }
    const totalCount = cases.length;

    return {
      commitId,
      baseCommitId: baseCommitResolved,
      testsFile: "coupon.test.ts",
      testsFileSha256: baseSha,
      testsUnchanged,
      passedCount,
      failedCount,
      totalCount,
      exitCode,
      cases
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}
