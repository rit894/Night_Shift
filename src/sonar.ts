import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve as pathResolve } from "node:path";

const execFileAsync = promisify(execFile);

type QualityStatus = "OK" | "WARN" | "ERROR" | "MISSING";

interface QualityCondition {
  metric: string;
  status: string;
  actual: string | null;
  threshold: string | null;
}

interface QualityCheck {
  runId: string;
  commitSha: string;
  sonarProjectKey: string;
  analysisId: string | null;
  status: QualityStatus;
  analyzedAt: string | null;
  baselineRevision: string | null;
  dashboardUrl: string | null;
  conditions: QualityCondition[];
  reason: string | null;
}

interface SonarConfig {
  hostUrl: string;
  token: string;
  organization: string;
  projectKey: string;
}

export type { QualityStatus, QualityCondition, QualityCheck, SonarConfig };

export function loadSonarConfig(env = process.env): SonarConfig | null {
  const token = env.SONAR_TOKEN;
  const organization = env.SONAR_ORGANIZATION;
  const projectKey = env.SONAR_CANDIDATE_PROJECT_KEY;
  const hostUrl = env.SONAR_HOST_URL || "https://sonarcloud.io";

  if (!token || !organization || !projectKey) {
    return null;
  }
  return { hostUrl, token, organization, projectKey };
}

export function parseReportTask(text: string): { ceTaskId: string; serverUrl: string | null; projectKey: string | null; dashboardUrl: string | null } | null {
  if (!text || typeof text !== "string") {
    return null;
  }
  let ceTaskId: string | null = null;
  let serverUrl: string | null = null;
  let projectKey: string | null = null;
  let dashboardUrl: string | null = null;

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key === "ceTaskId") {
      ceTaskId = val;
    } else if (key === "serverUrl") {
      serverUrl = val;
    } else if (key === "projectKey") {
      projectKey = val;
    } else if (key === "dashboardUrl") {
      dashboardUrl = val;
    }
  }

  if (!ceTaskId) {
    return null;
  }
  return { ceTaskId, serverUrl, projectKey, dashboardUrl };
}

export type ScannerRunner = (args: { projectDir: string; config: SonarConfig }) => Promise<void>;

export async function defaultScannerRunner(args: { projectDir: string; config: SonarConfig }): Promise<void> {
  const pkgJsonPath = path.resolve(process.cwd(), "node_modules", "@sonar", "scan", "package.json");
  let pkgContent: string;
  try {
    pkgContent = await readFile(pkgJsonPath, "utf8");
  } catch {
    throw new Error("Missing @sonar/scan package in node_modules");
  }

  let pkg: unknown;
  try {
    pkg = JSON.parse(pkgContent);
  } catch {
    throw new Error("Invalid package.json in @sonar/scan");
  }

  const pkgObj = pkg as Record<string, unknown>;
  const binEntry = pkgObj.bin;
  let binPath: string;
  if (typeof binEntry === "string") {
    binPath = path.resolve(path.dirname(pkgJsonPath), binEntry);
  } else if (binEntry && typeof binEntry === "object") {
    const binRecord = binEntry as Record<string, unknown>;
    const firstKey = Object.keys(binRecord)[0];
    const firstVal = firstKey ? binRecord[firstKey] : undefined;
    if (!firstKey || typeof firstVal !== "string") {
      throw new Error("Could not resolve bin field in @sonar/scan package.json");
    }
    binPath = path.resolve(path.dirname(pkgJsonPath), firstVal);
  } else {
    throw new Error("Missing or invalid bin field in @sonar/scan package.json");
  }

  const sanitizedEnv = { ...process.env };
  delete sanitizedEnv.SONAR_TOKEN;
  delete sanitizedEnv.SONAR_HOST_URL;
  sanitizedEnv.SONAR_TOKEN = args.config.token;
  sanitizedEnv.SONAR_HOST_URL = args.config.hostUrl;

  try {
    await execFileAsync(process.execPath, [binPath], {
      cwd: args.projectDir,
      shell: false,
      windowsHide: true,
      timeout: 300000,
      maxBuffer: 10 * 1024 * 1024,
      env: sanitizedEnv,
    });
  } catch (err: unknown) {
    const errorObj = err as { code?: number; status?: number; message?: string };
    const code = errorObj && typeof errorObj.code === "number" ? errorObj.code : (errorObj && errorObj.status !== undefined ? errorObj.status : 1);
    throw new Error(`Scanner exited with code ${code}`);
  }
}

export async function materialiseRevision(repoDir: string, revision: string, destDir: string): Promise<void> {
  if (typeof revision !== "string" || !/^[0-9a-fA-F]{40}$/.test(revision)) {
    throw new Error("Revision must be a 40-hex SHA");
  }

  try {
    await execFileAsync("git", ["clone", "--quiet", "--no-checkout", repoDir, destDir], {
      shell: false,
      windowsHide: true,
    });
    await execFileAsync("git", ["-c", "core.autocrlf=false", "checkout", "--quiet", "--detach", revision], {
      cwd: destDir,
      shell: false,
      windowsHide: true,
    });
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: destDir,
      shell: false,
      windowsHide: true,
    });
    const head = stdout.trim();
    if (head.toLowerCase() !== revision.toLowerCase()) {
      throw new Error(`Rev-parse HEAD mismatch: expected ${revision}, got ${head}`);
    }
  } catch (err: unknown) {
    const errorObj = err as { message?: string };
    throw new Error(`Failed to materialise revision ${revision}: ${errorObj.message}`);
  }
}

async function pollSonarTask(
  taskUrl: string,
  authHeader: string,
  timeoutMs: number,
  pollMs: number,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>
): Promise<string> {
  const startTime = Date.now();

  while (true) {
    if (Date.now() - startTime > timeoutMs) {
      throw new Error("SonarQube CE task polling timed out");
    }

    let res: Response;
    try {
      res = await fetchImpl(taskUrl, {
        method: "GET",
        headers: {
          Authorization: authHeader,
          ...({ signal: AbortSignal.timeout(30000) } as Record<string, unknown>),
        },
      });
    } catch (err: unknown) {
      const errorObj = err as { message?: string };
      throw new Error(`Failed to fetch CE task status: ${errorObj.message}`);
    }

    if (!res.ok) {
      throw new Error(`SonarQube CE task API HTTP error ${res.status}`);
    }

    let data: unknown;
    try {
      data = await res.json();
    } catch (err: unknown) {
      const errorObj = err as { message?: string };
      throw new Error(`Failed to parse CE task JSON response: ${errorObj.message}`);
    }

    const dataObj = data as Record<string, unknown>;
    const task = dataObj.task as Record<string, unknown> | undefined;
    if (!task || !task.status) {
      throw new Error("Invalid CE task response structure");
    }

    const status = task.status;
    if (status === "SUCCESS") {
      const analysisId = task.analysisId;
      if (!analysisId || typeof analysisId !== "string") {
        throw new Error("CE task succeeded but analysisId is missing");
      }
      return analysisId;
    } else if (status === "FAILED" || status === "CANCELED") {
      throw new Error(`SonarQube CE task failed with status ${status}`);
    } else if (status === "PENDING" || status === "IN_PROGRESS") {
      await sleep(pollMs);
    } else {
      throw new Error(`Unknown CE task status: ${status}`);
    }
  }
}

export async function analyseRevision(options: {
  repoDir: string;
  revision: string;
  projectVersion: string;
  config: SonarConfig;
  runScanner?: ScannerRunner;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<{ analysisId: string; dashboardUrl: string | null }> {
  const { repoDir, revision, projectVersion, config } = options;
  const runScanner = options.runScanner ?? defaultScannerRunner;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? 180000;
  const pollMs = options.pollMs ?? 3000;

  const tempRoot = await mkdtemp(pathResolve(tmpdir(), "sonar-analyse-"));
  try {
    await materialiseRevision(repoDir, revision, tempRoot);

    const propsContent = [
      `sonar.projectKey=${config.projectKey}`,
      `sonar.organization=${config.organization}`,
      `sonar.host.url=${config.hostUrl}`,
      `sonar.sources=.`,
      `sonar.tests=.`,
      `sonar.test.inclusions=**/*.test.ts`,
      `sonar.exclusions=**/*.test.ts`,
      `sonar.scm.disabled=true`,
      `sonar.scm.revision=${revision}`,
      `sonar.projectVersion=${projectVersion}`,
      ``,
    ].join("\n");

    await fsWriteFile(pathResolve(tempRoot, "sonar-project.properties"), propsContent, "utf8");

    await runScanner({ projectDir: tempRoot, config });

    const reportTaskPath = pathResolve(tempRoot, ".scannerwork", "report-task.txt");
    let reportText: string;
    try {
      reportText = await readFile(reportTaskPath, "utf8");
    } catch (err: unknown) {
      const errorObj = err as { message?: string };
      throw new Error(`Failed to read report-task.txt: ${errorObj.message}`);
    }

    const taskInfo = parseReportTask(reportText);
    if (!taskInfo) {
      throw new Error("Invalid or missing report-task.txt (missing ceTaskId)");
    }

    const taskUrl = `${config.hostUrl.replace(/\/+$/, "")}/api/ce/task?id=${taskInfo.ceTaskId}`;
    const authHeader = `Bearer ${config.token}`;

    const analysisId = await pollSonarTask(taskUrl, authHeader, timeoutMs, pollMs, fetchImpl, sleep);
    return {
      analysisId,
      dashboardUrl: taskInfo.dashboardUrl,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function stripToken(msg: string, token: string): string {
  if (!token) return msg;
  return msg.split(token).join("[REDACTED]");
}

interface QualityCheckResultBundle {
  analysisId: string | null;
  dashboardUrl: string | null;
  status: QualityStatus;
  conditions: QualityCondition[];
  reason: string | null;
}

async function fetchQualityGateStatus(
  analysisId: string,
  config: SonarConfig,
  fetchImpl: typeof fetch
): Promise<{ status: QualityStatus; conditions: QualityCondition[]; reason: string | null }> {
  const qgUrl = `${config.hostUrl.replace(/\/+$/, "")}/api/qualitygates/project_status?analysisId=${encodeURIComponent(analysisId)}`;
  let res: Response;
  try {
    res = await fetchImpl(qgUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...({ signal: AbortSignal.timeout(30000) } as Record<string, unknown>),
      },
    });
  } catch (err: unknown) {
    const errorObj = err as { message?: string };
    const msg = stripToken(errorObj.message || String(errorObj), config.token);
    return {
      status: "MISSING",
      conditions: [],
      reason: `Failed to fetch quality gate status: ${msg}`,
    };
  }

  if (!res.ok) {
    return {
      status: "MISSING",
      conditions: [],
      reason: `Quality gate API HTTP error ${res.status}`,
    };
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch (err: unknown) {
    const errorObj = err as { message?: string };
    const msg = stripToken(errorObj.message || String(errorObj), config.token);
    return {
      status: "MISSING",
      conditions: [],
      reason: `Failed to parse quality gate JSON: ${msg}`,
    };
  }

  const dataObj = data as Record<string, unknown>;
  const projectStatus = dataObj.projectStatus as Record<string, unknown> | undefined;
  if (!projectStatus) {
    return {
      status: "MISSING",
      conditions: [],
      reason: "Invalid quality gate response: missing projectStatus",
    };
  }

  const rawStatus = projectStatus.status;
  let mappedStatus: QualityStatus = "MISSING";
  if (rawStatus === "OK") {
    mappedStatus = "OK";
  } else if (rawStatus === "WARN") {
    mappedStatus = "WARN";
  } else if (rawStatus === "ERROR") {
    mappedStatus = "ERROR";
  } else {
    mappedStatus = "MISSING";
  }

  const conditions: QualityCondition[] = [];
  const rawConditions = projectStatus.conditions;
  if (Array.isArray(rawConditions)) {
    for (const cond of rawConditions) {
      const cObj = cond as Record<string, unknown>;
      conditions.push({
        metric: (cObj.metricKey ?? cObj.metric ?? "") as string,
        status: (cObj.status ?? "") as string,
        actual: cObj.actualValue !== undefined && cObj.actualValue !== null ? String(cObj.actualValue) : (cObj.actual !== undefined && cObj.actual !== null ? String(cObj.actual) : null),
        threshold: cObj.errorThreshold !== undefined && cObj.errorThreshold !== null ? String(cObj.errorThreshold) : (cObj.threshold !== undefined && cObj.threshold !== null ? String(cObj.threshold) : null),
      });
    }
  }

  return {
    status: mappedStatus,
    conditions,
    reason: mappedStatus === "MISSING" ? `Quality gate status was ${rawStatus}` : null,
  };
}

export async function runQualityCheck(options: {
  repoDir: string;
  baselineRevision: string;
  candidateRevision: string;
  runId: string;
  auditId: string;
  config?: SonarConfig | null;
  runScanner?: ScannerRunner;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<QualityCheck> {
  const {
    repoDir,
    baselineRevision,
    candidateRevision,
    runId,
    auditId,
    config,
    runScanner,
    fetchImpl = globalThis.fetch,
    sleep,
    timeoutMs,
    pollMs,
  } = options;

  const defaultCheck: QualityCheck = {
    runId,
    commitSha: candidateRevision,
    sonarProjectKey: config?.projectKey || "",
    analysisId: null,
    status: "MISSING",
    analyzedAt: null,
    baselineRevision: baselineRevision || null,
    dashboardUrl: null,
    conditions: [],
    reason: null,
  };

  if (!config || !config.token || !config.organization || !config.projectKey) {
    return {
      ...defaultCheck,
      reason: "Missing SonarConfig or required config fields",
    };
  }

  try {
    await analyseRevision({
      repoDir,
      revision: baselineRevision,
      projectVersion: `${auditId}-baseline`,
      config,
      runScanner,
      fetchImpl,
      sleep,
      timeoutMs,
      pollMs,
    });

    const candidateResult = await analyseRevision({
      repoDir,
      revision: candidateRevision,
      projectVersion: `${auditId}-candidate`,
      config,
      runScanner,
      fetchImpl,
      sleep,
      timeoutMs,
      pollMs,
    });

    const analysisId = candidateResult.analysisId;
    const qgResult = await fetchQualityGateStatus(analysisId, config, fetchImpl);

    return {
      runId,
      commitSha: candidateRevision,
      sonarProjectKey: config.projectKey,
      analysisId,
      status: qgResult.status,
      analyzedAt: new Date().toISOString(),
      baselineRevision,
      dashboardUrl: candidateResult.dashboardUrl,
      conditions: qgResult.conditions,
      reason: qgResult.reason,
    };
  } catch (err: unknown) {
    const errorObj = err as { message?: string };
    const msg = stripToken(errorObj.message || String(errorObj), config.token);
    return {
      ...defaultCheck,
      reason: msg,
    };
  }
}
