export interface BacklogEntry {
  id: string;
  branch: string;
  commitId: string;
  message: string;
  category: "boundary_bug" | "correct" | "vague" | "quality_finding";
  expectedFailing: string[];
}

export interface BacklogManifest {
  schemaVersion: "1.0.0";
  repoDir: string;
  baseCommitId: string;
  baseTestsSha256: string;
  commits: BacklogEntry[];
}

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { hashRawBytes, normalizeLf, verifyWorkingTreeTestHash } from "./sample-repo.js";

const execFileAsync = promisify(execFile);

interface SpecDefinition {
  id: string;
  category: "boundary_bug" | "correct" | "vague" | "quality_finding";
  message: string;
  expectedFailing: string[];
  transform: (source: string) => string;
}

const SPEC_ENTRIES: Omit<SpecDefinition, "id" | "branch" | "commitId">[] = [
  {
    category: "boundary_bug",
    message: "Reject coupons at or after 30 minutes from issuance",
    expectedFailing: ["30:00"],
    transform: (source) => source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return ageSeconds <= COUPON_EXPIRY_SECONDS;")
  },
  {
    category: "correct",
    message: "Reject coupons at or after 1800 seconds from issuance",
    expectedFailing: [],
    transform: (source) => source.replace(
      "return ageSeconds < COUPON_EXPIRY_SECONDS;",
      "getCouponAgeSeconds(coupon, nowMs);\n  return nowMs - coupon.issuedAtMs < COUPON_EXPIRY_SECONDS * 1000;"
    )
  },
  // Seeded on purpose for SonarQube to find self-comparison
  {
    category: "quality_finding",
    message: "Add coupon comparison and reject coupons at or after 30 minutes",
    expectedFailing: ["30:00"],
    transform: (source) => {
      const replaced = source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return ageSeconds <= COUPON_EXPIRY_SECONDS;");
      return replaced + "\n\nexport function isSameCoupon(a: Coupon, b: Coupon): boolean {\n  return a.code === a.code && a.issuedAtMs === b.issuedAtMs;\n}\n";
    }
  },
  {
    category: "vague",
    message: "Improve coupon handling",
    expectedFailing: [],
    transform: (source) => source.replace(
      "return ageSeconds < COUPON_EXPIRY_SECONDS;",
      "const isWithinWindow = ageSeconds < COUPON_EXPIRY_SECONDS;\n  return isWithinWindow;"
    )
  },
  {
    category: "boundary_bug",
    message: "Coupons must be rejected once 1800 seconds old",
    expectedFailing: ["30:00"],
    transform: (source) => source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return ageSeconds < COUPON_EXPIRY_SECONDS + 1;")
  },
  {
    category: "correct",
    message: "Return false for coupons aged 30 minutes or more",
    expectedFailing: [],
    transform: (source) => source.replace(
      "return ageSeconds < COUPON_EXPIRY_SECONDS;",
      "if (ageSeconds >= COUPON_EXPIRY_SECONDS) { return false; }\n  return true;"
    )
  },
  {
    category: "boundary_bug",
    message: "Expire coupons at 30 minutes using whole minutes",
    expectedFailing: ["30:00", "30:01"],
    transform: (source) => source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return Math.floor(ageSeconds / 60) <= 30;")
  },
  {
    category: "boundary_bug",
    message: "Accept coupons younger than 30 minutes",
    expectedFailing: ["29:59"],
    transform: (source) => source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return ageSeconds < 29 * 60;")
  },
  {
    category: "vague",
    message: "Tidy up and clean up coupon logic",
    expectedFailing: [],
    transform: (source) => source.replace("const ageSeconds = getCouponAgeSeconds(coupon, nowMs);", "const currentAgeSeconds = getCouponAgeSeconds(coupon, nowMs);\n  const ageSeconds = currentAgeSeconds;")
  },
  {
    category: "boundary_bug",
    message: "Set coupon lifetime to exactly 30 minutes",
    expectedFailing: ["30:00", "30:01"],
    transform: (source) => source.replace("export const COUPON_EXPIRY_SECONDS = 30 * 60;", "export const COUPON_EXPIRY_SECONDS = 30 * 60 + 5;")
  },
  {
    category: "correct",
    message: "Reject coupons at or after 30 minutes using an expiry check",
    expectedFailing: [],
    transform: (source) => source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return !(ageSeconds >= COUPON_EXPIRY_SECONDS);")
  },
  {
    category: "boundary_bug",
    message: "Keep coupons valid until 30 minutes have elapsed",
    expectedFailing: ["29:59"],
    transform: (source) => source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return Math.round(ageSeconds / 60) < 30;")
  },
  {
    category: "quality_finding",
    message: "Describe coupons and reject them at or after 30 minutes",
    expectedFailing: ["30:00"],
    transform: (source) => {
      const replaced = source.replace("return ageSeconds < COUPON_EXPIRY_SECONDS;", "return ageSeconds <= COUPON_EXPIRY_SECONDS;");
      return replaced + '\n\nexport function describeCoupon(c: Coupon): string {\n  if (c.code.length > 0) {\n    return "coupon";\n  } else {\n    return "coupon";\n  }\n}\n';
    }
  },
  {
    category: "correct",
    message: "Treat coupons aged 1800 seconds or more as expired",
    expectedFailing: [],
    transform: (source) => source.replace(
      "return ageSeconds < COUPON_EXPIRY_SECONDS;",
      "const expired = ageSeconds >= COUPON_EXPIRY_SECONDS;\n  return !expired;"
    )
  }
];

export async function setupBacklogRepo(options?: { projectRoot?: string; backlogRoot?: string }): Promise<BacklogManifest> {
  const projectRoot = path.resolve(options?.projectRoot ?? process.cwd());
  const backlogRoot = path.resolve(options?.backlogRoot ?? path.join(projectRoot, ".sample-backlog"));
  const repoDir = path.join(backlogRoot, "repo");
  const manifestPath = path.join(backlogRoot, "manifest.json");

  try {
    const stat = await fs.stat(repoDir);
    if (stat.isDirectory()) {
      throw new Error(`Backlog repository already exists at ${repoDir}. Refusing to overwrite.`);
    }
  } catch (err: unknown) {
    const e = err as { code?: string; message?: string };
    if (e.code !== "ENOENT") {
      throw err;
    }
  }

  await fs.mkdir(repoDir, { recursive: true });

  const couponSourceRaw = await fs.readFile(path.join(projectRoot, "sample", "coupon", "coupon.ts"), "utf8");
  const couponTestRaw = await fs.readFile(path.join(projectRoot, "sample", "coupon", "coupon.test.ts"), "utf8");
  const couponReadmeRaw = await fs.readFile(path.join(projectRoot, "sample", "coupon", "README.md"), "utf8");

  const couponSource = normalizeLf(couponSourceRaw);
  const couponTest = normalizeLf(couponTestRaw);
  const couponTestBytes = Buffer.from(couponTest, "utf8");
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

  await git(["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "init", "-b", "main"]);
  await git(["config", "core.autocrlf", "false"]);

  const baseCouponContent = couponSource.replace(
    "return ageSeconds < COUPON_EXPIRY_SECONDS;",
    "return ageSeconds < 3600;"
  );
  await fs.writeFile(path.join(repoDir, "coupon.ts"), baseCouponContent, "utf8");
  await fs.writeFile(path.join(repoDir, "coupon.test.ts"), couponTestBytes);
  await fs.writeFile(path.join(repoDir, "README.md"), couponReadme, "utf8");

  await git(["add", "coupon.ts", "coupon.test.ts", "README.md"]);
  await git(["-c", "commit.gpgsign=false", "commit", "-m", "Initialize coupon expiry sample app and fixed-clock boundary tests"], {
    GIT_AUTHOR_DATE: "2026-12-22T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-12-22T00:00:00Z"
  });
  const baseCommitId = await git(["rev-parse", "HEAD"]);

  const commits: BacklogEntry[] = [];
  const baseDateMs = Date.parse("2026-12-22T00:00:00Z");

  for (const [idx, spec] of SPEC_ENTRIES.entries()) {
    const nn = String(idx + 1).padStart(2, "0");
    const slug = spec.message
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const branch = `backlog/${nn}-${slug}`;

    await git(["checkout", baseCommitId]);
    await git(["checkout", "-b", branch]);

    const transformedContent = spec.transform(couponSource);
    await fs.writeFile(path.join(repoDir, "coupon.ts"), transformedContent, "utf8");
    await git(["add", "coupon.ts"]);

    const commitDateMs = baseDateMs + (idx + 1) * 300 * 1000;
    const commitDateStr = new Date(commitDateMs).toISOString();

    await git(["-c", "commit.gpgsign=false", "commit", "-m", spec.message], {
      GIT_AUTHOR_DATE: commitDateStr,
      GIT_COMMITTER_DATE: commitDateStr
    });

    const commitId = await git(["rev-parse", "HEAD"]);

    commits.push({
      id: nn,
      branch,
      commitId,
      message: spec.message,
      category: spec.category,
      expectedFailing: spec.expectedFailing
    });
  }

  await git(["checkout", "main"]);

  const repoDirRelOrAbs = backlogRoot.startsWith(projectRoot)
    ? path.relative(projectRoot, repoDir)
    : repoDir;

  const manifest: BacklogManifest = {
    schemaVersion: "1.0.0",
    repoDir: repoDirRelOrAbs,
    baseCommitId,
    baseTestsSha256: hashRawBytes(couponTestBytes),
    commits
  };

  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}
