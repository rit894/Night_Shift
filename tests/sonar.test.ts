import test from "node:test";
import assert from "node:assert";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  loadSonarConfig,
  parseReportTask,
  defaultScannerRunner,
  materialiseRevision,
  analyseRevision,
  runQualityCheck,
  SonarConfig,
} from "../src/sonar.js";

test("loadSonarConfig returns null when variables missing", () => {
  const cfg = loadSonarConfig({});
  assert.strictEqual(cfg, null);

  const cfgPartial = loadSonarConfig({
    SONAR_TOKEN: "token123",
    SONAR_ORGANIZATION: "org1",
  });
  assert.strictEqual(cfgPartial, null);
});

test("loadSonarConfig returns config when required vars present", () => {
  const cfg = loadSonarConfig({
    SONAR_TOKEN: "token123",
    SONAR_ORGANIZATION: "org1",
    SONAR_CANDIDATE_PROJECT_KEY: "proj1",
    SONAR_HOST_URL: "https://sonarcloud.io",
  });
  assert.deepStrictEqual(cfg, {
    hostUrl: "https://sonarcloud.io",
    token: "token123",
    organization: "org1",
    projectKey: "proj1",
  });
});

test("parseReportTask parses report-task.txt correctly", () => {
  const text = `
# Some comment
projectKey=my-project
ceTaskId=AX_abc123
serverUrl=https://sonarcloud.io
dashboardUrl=https://sonarcloud.io/dashboard?id=my-project
`;
  const parsed = parseReportTask(text);
  assert.notStrictEqual(parsed, null);
  assert.strictEqual(parsed?.ceTaskId, "AX_abc123");
  assert.strictEqual(parsed?.serverUrl, "https://sonarcloud.io");
  assert.strictEqual(parsed?.projectKey, "my-project");
  assert.strictEqual(parsed?.dashboardUrl, "https://sonarcloud.io/dashboard?id=my-project");

  assert.strictEqual(parseReportTask(""), null);
  assert.strictEqual(parseReportTask("projectKey=foo"), null); // missing ceTaskId
});

test("runQualityCheck handles OK status", async () => {
  const config: SonarConfig = {
    hostUrl: "https://sonarcloud.io",
    token: "secret-token-123",
    organization: "org",
    projectKey: "proj",
  };

  const fakeScanner = async (args: { projectDir: string }) => {
    const swDir = path.join(args.projectDir, ".scannerwork");
    await fs.mkdir(swDir, { recursive: true });
    await fs.writeFile(
      path.join(swDir, "report-task.txt"),
      "ceTaskId=task_ok\nserverUrl=https://sonarcloud.io\nprojectKey=proj\ndashboardUrl=https://dash\n",
      "utf8"
    );
  };

  const fakeFetch = async (url: string, init?: any) => {
    if (url.includes("/api/ce/task")) {
      return new Response(
        JSON.stringify({
          task: {
            status: "SUCCESS",
            analysisId: "analysis_123",
            dashboardUrl: "https://dash",
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes("/api/qualitygates/project_status")) {
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: "OK",
            conditions: [],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 1;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const { stdout: sha1 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 2;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "update"], { cwd: repoDir });
    const { stdout: sha2 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    const result = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_test_1",
      auditId: "audit_1",
      config,
      runScanner: fakeScanner,
      fetchImpl: fakeFetch as any,
      sleep: async () => {},
    });

    assert.strictEqual(result.status, "OK");
    assert.strictEqual(result.analysisId, "analysis_123");
    assert.strictEqual(result.commitSha, sha2.trim());
    assert.strictEqual(result.baselineRevision, sha1.trim());
    assert.strictEqual(result.reason, null);
  } finally {
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("runQualityCheck handles ERROR with conditions", async () => {
  const config: SonarConfig = {
    hostUrl: "https://sonarcloud.io",
    token: "secret-token-123",
    organization: "org",
    projectKey: "proj",
  };

  const fakeScanner = async (args: { projectDir: string }) => {
    const swDir = path.join(args.projectDir, ".scannerwork");
    await fs.mkdir(swDir, { recursive: true });
    await fs.writeFile(
      path.join(swDir, "report-task.txt"),
      "ceTaskId=task_err\nserverUrl=https://sonarcloud.io\nprojectKey=proj\ndashboardUrl=https://dash\n",
      "utf8"
    );
  };

  const fakeFetch = async (url: string) => {
    if (url.includes("/api/ce/task")) {
      return new Response(
        JSON.stringify({
          task: {
            status: "SUCCESS",
            analysisId: "analysis_err",
            dashboardUrl: "https://dash",
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes("/api/qualitygates/project_status")) {
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: "ERROR",
            conditions: [
              {
                metricKey: "bugs",
                status: "ERROR",
                actualValue: "5",
                errorThreshold: "0",
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 1;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const { stdout: sha1 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 2;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "update"], { cwd: repoDir });
    const { stdout: sha2 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    const result = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_test_err",
      auditId: "audit_2",
      config,
      runScanner: fakeScanner,
      fetchImpl: fakeFetch as unknown as typeof fetch,
      sleep: async () => {},
    });

    assert.strictEqual(result.status, "ERROR");
    assert.strictEqual(result.conditions.length, 1);
    assert.strictEqual(result.conditions[0]!.metric, "bugs");
    assert.strictEqual(result.conditions[0]!.status, "ERROR");
    assert.strictEqual(result.conditions[0]!.actual, "5");
    assert.strictEqual(result.conditions[0]!.threshold, "0");
  } finally {
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("runQualityCheck handles WARN and NONE -> MISSING", async () => {
  const config: SonarConfig = {
    hostUrl: "https://sonarcloud.io",
    token: "secret-token-123",
    organization: "org",
    projectKey: "proj",
  };

  const fakeScanner = async (args: { projectDir: string }) => {
    const swDir = path.join(args.projectDir, ".scannerwork");
    await fs.mkdir(swDir, { recursive: true });
    await fs.writeFile(
      path.join(swDir, "report-task.txt"),
      "ceTaskId=task_warn\nserverUrl=https://sonarcloud.io\nprojectKey=proj\n",
      "utf8"
    );
  };

  let callCount = 0;
  const fakeFetch = async (url: string) => {
    if (url.includes("/api/ce/task")) {
      return new Response(
        JSON.stringify({
          task: {
            status: "SUCCESS",
            analysisId: "analysis_warn",
          },
        }),
        { status: 200 }
      );
    }
    if (url.includes("/api/qualitygates/project_status")) {
      callCount++;
      const st = callCount === 1 ? "WARN" : "NONE";
      return new Response(
        JSON.stringify({
          projectStatus: {
            status: st,
            conditions: [],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 1;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const { stdout: sha1 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 2;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "update"], { cwd: repoDir });
    const { stdout: sha2 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    // First check: WARN
    const resWarn = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_warn",
      auditId: "audit_w",
      config,
      runScanner: fakeScanner,
      fetchImpl: fakeFetch as any,
      sleep: async () => {},
    });
    assert.strictEqual(resWarn.status, "WARN");

    // Second check: NONE -> MISSING
    const resNone = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_none",
      auditId: "audit_n",
      config,
      runScanner: fakeScanner,
      fetchImpl: fakeFetch as any,
      sleep: async () => {},
    });
    assert.strictEqual(resNone.status, "MISSING");
    assert.notStrictEqual(resNone.reason, null);
  } finally {
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("runQualityCheck handles CE task FAILED -> MISSING", async () => {
  const config: SonarConfig = {
    hostUrl: "https://sonarcloud.io",
    token: "secret-token-123",
    organization: "org",
    projectKey: "proj",
  };

  const fakeScanner = async (args: { projectDir: string }) => {
    const swDir = path.join(args.projectDir, ".scannerwork");
    await fs.mkdir(swDir, { recursive: true });
    await fs.writeFile(
      path.join(swDir, "report-task.txt"),
      "ceTaskId=task_fail\nserverUrl=https://sonarcloud.io\nprojectKey=proj\n",
      "utf8"
    );
  };

  const fakeFetch = async (url: string) => {
    if (url.includes("/api/ce/task")) {
      return new Response(
        JSON.stringify({
          task: {
            status: "FAILED",
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 1;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const { stdout: sha1 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 2;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "update"], { cwd: repoDir });
    const { stdout: sha2 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    const result = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_fail",
      auditId: "audit_f",
      config,
      runScanner: fakeScanner,
      fetchImpl: fakeFetch as any,
      sleep: async () => {},
    });

    assert.strictEqual(result.status, "MISSING");
    assert.ok(result.reason?.includes("FAILED"));
  } finally {
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("runQualityCheck handles timeout -> MISSING", async () => {
  const config: SonarConfig = {
    hostUrl: "https://sonarcloud.io",
    token: "secret-token-123",
    organization: "org",
    projectKey: "proj",
  };

  const fakeScanner = async (args: { projectDir: string }) => {
    const swDir = path.join(args.projectDir, ".scannerwork");
    await fs.mkdir(swDir, { recursive: true });
    await fs.writeFile(
      path.join(swDir, "report-task.txt"),
      "ceTaskId=task_pending\nserverUrl=https://sonarcloud.io\nprojectKey=proj\n",
      "utf8"
    );
  };

  const fakeFetch = async (url: string) => {
    if (url.includes("/api/ce/task")) {
      return new Response(
        JSON.stringify({
          task: {
            status: "PENDING",
          },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 1;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const { stdout: sha1 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 2;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "update"], { cwd: repoDir });
    const { stdout: sha2 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    const result = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_timeout",
      auditId: "audit_t",
      config,
      runScanner: fakeScanner,
      fetchImpl: fakeFetch as unknown as typeof fetch,
      sleep: async () => {},
      timeoutMs: 1, // tiny timeout
      pollMs: 1,
    });

    assert.strictEqual(result.status, "MISSING");
    assert.ok(result.reason?.includes("timed out") || result.reason?.includes("timeout"));
  } finally {
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("runQualityCheck handles HTTP 401 -> MISSING", async () => {
  const config: SonarConfig = {
    hostUrl: "https://sonarcloud.io",
    token: "secret-token-123",
    organization: "org",
    projectKey: "proj",
  };

  const fakeScanner = async (args: { projectDir: string }) => {
    const swDir = path.join(args.projectDir, ".scannerwork");
    await fs.mkdir(swDir, { recursive: true });
    await fs.writeFile(
      path.join(swDir, "report-task.txt"),
      "ceTaskId=task_401\nserverUrl=https://sonarcloud.io\nprojectKey=proj\n",
      "utf8"
    );
  };

  const fakeFetch = async (url: string) => {
    if (url.includes("/api/ce/task")) {
      return new Response("Unauthorized", { status: 401 });
    }
    return new Response("Not Found", { status: 404 });
  };

  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 1;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const { stdout: sha1 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 2;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "update"], { cwd: repoDir });
    const { stdout: sha2 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    const result = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_401",
      auditId: "audit_401",
      config,
      runScanner: fakeScanner,
      fetchImpl: fakeFetch as unknown as typeof fetch,
      sleep: async () => {},
    });

    assert.strictEqual(result.status, "MISSING");
    assert.ok(result.reason?.includes("401"));
  } finally {
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("runQualityCheck handles null config -> MISSING", async () => {
  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const result = await runQualityCheck({
      repoDir,
      baselineRevision: "a".repeat(40),
      candidateRevision: "b".repeat(40),
      runId: "run_null",
      auditId: "audit_null",
      config: null,
    });

    assert.strictEqual(result.status, "MISSING");
    assert.notStrictEqual(result.reason, null);
  } finally {
    await rm(repoDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("token never appears in returned object even when scanner throws error containing it", async () => {
  const secretToken = "my-super-secret-token-xyz";
  const config: SonarConfig = {
    hostUrl: "https://sonarcloud.io",
    token: secretToken,
    organization: "org",
    projectKey: "proj",
  };

  const fakeScanner = async () => {
    throw new Error(`Scanner failed with token ${secretToken} and code 1`);
  };

  const repoDir = await mkdtemp(path.join(tmpdir(), "sonar-test-repo-"));
  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 1;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const { stdout: sha1 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    await fs.writeFile(path.join(repoDir, "file.ts"), "export const a = 2;", "utf8");
    await execFileAsync("git", ["add", "file.ts"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "update"], { cwd: repoDir });
    const { stdout: sha2 } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir });

    const result = await runQualityCheck({
      repoDir,
      baselineRevision: sha1.trim(),
      candidateRevision: sha2.trim(),
      runId: "run_token_leak",
      auditId: "audit_1",
      config,
      runScanner: fakeScanner,
    });

    assert.strictEqual(result.status, "MISSING");
    assert.notStrictEqual(result.reason, null);
    assert.strictEqual(result.reason?.includes(secretToken), false);
    assert.ok(result.reason?.includes("[REDACTED]"));
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});
