import path from "node:path";
export const SCHEMA_VERSION = "1.0.0";

export const DEFAULT_ALLOWED_FILES = ["README.md", "package.json", ".env.example"] as const;

export type WorkerStatus = "completed" | "failed" | "blocked";

export interface PlannerDraft {
  instruction: string;
  inputFiles: string[];
  acceptanceCheck: string;
  constraints: string[];
}

export interface PlannerTask {
  schemaVersion: "1.0.0";
  runId: string;
  taskId: string;
  createdAt: string;
  sourceAgent: string;
  targetAgent: string;
  instruction: string;
  inputFiles: string[];
  acceptanceCheck: string;
  constraints: string[];
}

export interface FindingItem {
  severity: "info" | "warning" | "error";
  summary: string;
  detail: string;
  file?: string;
}

export interface EvidenceItem {
  file: string;
  claim: string;
  detail: string;
}

export interface WorkerDraft {
  status: WorkerStatus;
  filesInspected: string[];
  filesChanged: string[];
  findings: FindingItem[];
  evidence: EvidenceItem[];
  acceptanceCheckPassed: boolean;
  errors: string[];
}

export interface WorkerResult {
  schemaVersion: "1.0.0";
  runId: string;
  taskId: string;
  agentName: string;
  status: WorkerStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  filesInspected: string[];
  filesChanged: string[];
  findings: FindingItem[];
  evidence: EvidenceItem[];
  acceptanceCheckPassed: boolean;
  errors: string[];
}

export type EventType =
  | "run.started"
  | "task.created"
  | "handoff.started"
  | "handoff.completed"
  | "result.saved"
  | "run.completed"
  | "run.failed"
  | "agent.model_call"
  | "agent.retry";

export type EventStatus = "started" | "completed" | "failed" | "blocked" | "info";

export interface RunEvent {
  schemaVersion: "1.0.0";
  eventId: string;
  timestamp: string;
  runId: string;
  taskId: string;
  agent: string;
  eventType: EventType;
  status: EventStatus;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

export interface RunState {
  schemaVersion: "1.0.0";
  runId: string;
  taskId: string;
  lastCompletedStep: string;
  status: "running" | "completed" | "failed" | "blocked";
  updatedAt: string;
  model: string;
  error?: string;
}

export function isIsoUtcTimestamp(value: string): boolean {
  if (typeof value !== "string") return false;
  const isoRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  if (!isoRegex.test(value)) return false;
  const date = new Date(value);
  return !isNaN(date.getTime());
}

export function resolveAllowedPath(
  repoRoot: string,
  relPath: string,
  allowlist: readonly string[] = DEFAULT_ALLOWED_FILES
): string {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new Error("Invalid path: empty path");
  }
  if (relPath.includes("\0")) {
    throw new Error("Invalid path: null byte");
  }
  if (path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) {
    throw new Error("Invalid path: absolute path or drive letter");
  }
  if (relPath.includes("\\")) {
    throw new Error("Invalid path: backslash traversal");
  }
  const segments = relPath.split("/");
  if (segments.includes("..")) {
    throw new Error("Invalid path: parent directory traversal");
  }
  const resolved = path.resolve(repoRoot, relPath);
  const normalizedRepoRoot = path.resolve(repoRoot);
  const relativeToRoot = path.relative(normalizedRepoRoot, resolved);
  if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
    throw new Error("Invalid path: escapes repo root");
  }
  if (!allowlist.includes(relPath)) {
    throw new Error(`Invalid path: not in allowlist (${relPath})`);
  }
  return resolved;
}

export function sanitizeMetadata(value: unknown): unknown {
  if (value === null || typeof value !== "string") {
    if (typeof value === "object" && value !== null) {
      if (Array.isArray(value)) {
        return value.map(sanitizeMetadata);
      }
      const sanitizedObj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (/api[-_]?key|token|secret|password|cookie|authorization|credential/i.test(k)) {
          if (
            typeof v === "number" &&
            /^(?:input|output|reasoning|total|prompt|completion|cache(?:Read|Write)?(?:Input)?)[_-]?tokens$/i.test(k)
          ) {
            sanitizedObj[k] = sanitizeMetadata(v);
          } else {
            sanitizedObj[k] = "[REDACTED]";
          }
        } else {
          sanitizedObj[k] = sanitizeMetadata(v);
        }
      }
      return sanitizedObj;
    }
    return value;
  }

  // Redact strings matching common API key patterns
  let str = value;
  const patterns = [
    /AIza[0-9A-Za-z-_]{35}/g,
    /sk-[0-9A-Za-z]{20,}/g,
    /ghp_[0-9A-Za-z]{36}/g,
    /bearer\s+[0-9A-Za-z-_.~+/=]+/gi
  ];
  for (const pat of patterns) {
    str = str.replace(pat, "[REDACTED]");
  }
  return str;
}

function isStringArray(arr: unknown): arr is string[] {
  return Array.isArray(arr) && arr.every((item) => typeof item === "string");
}

export function validatePlannerDraft(
  raw: unknown,
  allowlist: readonly string[] = DEFAULT_ALLOWED_FILES
): { ok: true; value: PlannerDraft } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object") {
    return { ok: false, errors: ["PlannerDraft must be an object"] };
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj["instruction"] !== "string" || !obj["instruction"].trim()) {
    errors.push("instruction must be a non-empty string");
  }
  if (!isStringArray(obj["inputFiles"])) {
    errors.push("inputFiles must be an array of strings");
  } else {
    for (const f of obj["inputFiles"]) {
      try {
        resolveAllowedPath(process.cwd(), f, allowlist);
      } catch (e: any) {
        errors.push(`inputFiles invalid path '${f}': ${e.message}`);
      }
    }
  }
  if (typeof obj["acceptanceCheck"] !== "string" || !obj["acceptanceCheck"].trim()) {
    errors.push("acceptanceCheck must be a non-empty string");
  }
  if (!isStringArray(obj["constraints"])) {
    errors.push("constraints must be an array of strings");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      instruction: obj["instruction"] as string,
      inputFiles: obj["inputFiles"] as string[],
      acceptanceCheck: obj["acceptanceCheck"] as string,
      constraints: obj["constraints"] as string[]
    }
  };
}

export function validatePlannerTask(
  raw: unknown,
  allowlist: readonly string[] = DEFAULT_ALLOWED_FILES
): { ok: true; value: PlannerTask } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object") {
    return { ok: false, errors: ["PlannerTask must be an object"] };
  }
  const obj = raw as Record<string, unknown>;

  if (obj["schemaVersion"] !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be '${SCHEMA_VERSION}'`);
  }
  if (typeof obj["runId"] !== "string" || !obj["runId"].trim()) {
    errors.push("runId must be a non-empty string");
  }
  if (typeof obj["taskId"] !== "string" || !obj["taskId"].trim()) {
    errors.push("taskId must be a non-empty string");
  }
  if (typeof obj["createdAt"] !== "string" || !isIsoUtcTimestamp(obj["createdAt"])) {
    errors.push("createdAt must be a valid ISO UTC timestamp string");
  }
  if (typeof obj["sourceAgent"] !== "string" || !obj["sourceAgent"].trim()) {
    errors.push("sourceAgent must be a non-empty string");
  }
  if (typeof obj["targetAgent"] !== "string" || !obj["targetAgent"].trim()) {
    errors.push("targetAgent must be a non-empty string");
  }
  if (typeof obj["instruction"] !== "string" || !obj["instruction"].trim()) {
    errors.push("instruction must be a non-empty string");
  }
  if (!isStringArray(obj["inputFiles"])) {
    errors.push("inputFiles must be an array of strings");
  } else {
    for (const f of obj["inputFiles"]) {
      try {
        resolveAllowedPath(process.cwd(), f, allowlist);
      } catch (e: any) {
        errors.push(`inputFiles invalid path '${f}': ${e.message}`);
      }
    }
  }
  if (typeof obj["acceptanceCheck"] !== "string" || !obj["acceptanceCheck"].trim()) {
    errors.push("acceptanceCheck must be a non-empty string");
  }
  if (!isStringArray(obj["constraints"])) {
    errors.push("constraints must be an array of strings");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: obj as unknown as PlannerTask
  };
}

export function validateWorkerDraft(
  raw: unknown,
  allowlist: readonly string[] = DEFAULT_ALLOWED_FILES
): { ok: true; value: WorkerDraft } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object") {
    return { ok: false, errors: ["WorkerDraft must be an object"] };
  }
  const obj = raw as Record<string, unknown>;

  const validStatuses: WorkerStatus[] = ["completed", "failed", "blocked"];
  if (!validStatuses.includes(obj["status"] as WorkerStatus)) {
    errors.push("status must be 'completed', 'failed', or 'blocked'");
  }

  if (!isStringArray(obj["filesInspected"])) {
    errors.push("filesInspected must be an array of strings");
  } else {
    for (const f of obj["filesInspected"]) {
      try {
        resolveAllowedPath(process.cwd(), f, allowlist);
      } catch (e: any) {
        errors.push(`filesInspected invalid path '${f}': ${e.message}`);
      }
    }
  }

  if (!isStringArray(obj["filesChanged"])) {
    errors.push("filesChanged must be an array of strings");
  } else {
    if (obj["filesChanged"].length > 0) {
      errors.push("filesChanged must be empty (Phase 1 is read-only)");
    }
  }

  if (!Array.isArray(obj["findings"])) {
    errors.push("findings must be an array");
  } else {
    for (const f of obj["findings"]) {
      if (f === null || typeof f !== "object") {
        errors.push("finding item must be an object");
        continue;
      }
      const item = f as Record<string, unknown>;
      const validSeverities = ["info", "warning", "error"];
      if (!validSeverities.includes(item["severity"] as string)) {
        errors.push("finding severity must be 'info', 'warning', or 'error'");
      }
      if (typeof item["summary"] !== "string" || !item["summary"].trim()) {
        errors.push("finding summary must be a non-empty string");
      }
      if (typeof item["detail"] !== "string" || !item["detail"].trim()) {
        errors.push("finding detail must be a non-empty string");
      }
      if (item["file"] !== undefined) {
        if (typeof item["file"] !== "string") {
          errors.push("finding file must be a string");
        } else {
          try {
            resolveAllowedPath(process.cwd(), item["file"], allowlist);
          } catch (e: any) {
            errors.push(`finding file invalid path '${item["file"]}': ${e.message}`);
          }
        }
      }
    }
  }

  if (!Array.isArray(obj["evidence"])) {
    errors.push("evidence must be an array");
  } else {
    for (const ev of obj["evidence"]) {
      if (ev === null || typeof ev !== "object") {
        errors.push("evidence item must be an object");
        continue;
      }
      const item = ev as Record<string, unknown>;
      if (typeof item["file"] !== "string") {
        errors.push("evidence file must be a string");
      } else {
        try {
          resolveAllowedPath(process.cwd(), item["file"], allowlist);
        } catch (e: any) {
          errors.push(`evidence file invalid path '${item["file"]}': ${e.message}`);
        }
      }
      if (typeof item["claim"] !== "string" || !item["claim"].trim()) {
        errors.push("evidence claim must be a non-empty string");
      }
      if (typeof item["detail"] !== "string" || !item["detail"].trim()) {
        errors.push("evidence detail must be a non-empty string");
      }
    }
  }

  if (typeof obj["acceptanceCheckPassed"] !== "boolean") {
    errors.push("acceptanceCheckPassed must be a boolean");
  }

  if (!isStringArray(obj["errors"])) {
    errors.push("errors must be an array of strings");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: obj as unknown as WorkerDraft
  };
}

export function validateWorkerResult(
  raw: unknown,
  expectedRunId?: string,
  expectedTaskId?: string,
  allowlist: readonly string[] = DEFAULT_ALLOWED_FILES
): { ok: true; value: WorkerResult } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object") {
    return { ok: false, errors: ["WorkerResult must be an object"] };
  }
  const obj = raw as Record<string, unknown>;

  if (obj["schemaVersion"] !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be '${SCHEMA_VERSION}'`);
  }
  if (typeof obj["runId"] !== "string" || !obj["runId"].trim()) {
    errors.push("runId must be a non-empty string");
  } else if (expectedRunId !== undefined && obj["runId"] !== expectedRunId) {
    errors.push(`runId mismatch: expected '${expectedRunId}', got '${obj["runId"]}'`);
  }

  if (typeof obj["taskId"] !== "string" || !obj["taskId"].trim()) {
    errors.push("taskId must be a non-empty string");
  } else if (expectedTaskId !== undefined && obj["taskId"] !== expectedTaskId) {
    errors.push(`taskId mismatch: expected '${expectedTaskId}', got '${obj["taskId"]}'`);
  }

  if (typeof obj["agentName"] !== "string" || !obj["agentName"].trim()) {
    errors.push("agentName must be a non-empty string");
  }

  const validStatuses: WorkerStatus[] = ["completed", "failed", "blocked"];
  if (!validStatuses.includes(obj["status"] as WorkerStatus)) {
    errors.push("status must be 'completed', 'failed', or 'blocked'");
  }

  if (typeof obj["startedAt"] !== "string" || !isIsoUtcTimestamp(obj["startedAt"])) {
    errors.push("startedAt must be a valid ISO UTC timestamp string");
  }
  if (typeof obj["finishedAt"] !== "string" || !isIsoUtcTimestamp(obj["finishedAt"])) {
    errors.push("finishedAt must be a valid ISO UTC timestamp string");
  }
  if (typeof obj["durationMs"] !== "number" || !Number.isFinite(obj["durationMs"]) || obj["durationMs"] < 0) {
    errors.push("durationMs must be a non-negative number");
  }

  if (!isStringArray(obj["filesInspected"])) {
    errors.push("filesInspected must be an array of strings");
  } else {
    for (const f of obj["filesInspected"]) {
      try {
        resolveAllowedPath(process.cwd(), f, allowlist);
      } catch (e: any) {
        errors.push(`filesInspected invalid path '${f}': ${e.message}`);
      }
    }
  }

  if (!isStringArray(obj["filesChanged"])) {
    errors.push("filesChanged must be an array of strings");
  } else {
    if (obj["filesChanged"].length > 0) {
      errors.push("filesChanged must be empty (Phase 1 is read-only)");
    }
  }

  if (!Array.isArray(obj["findings"])) {
    errors.push("findings must be an array");
  } else {
    for (const f of obj["findings"]) {
      if (f === null || typeof f !== "object") {
        errors.push("finding item must be an object");
        continue;
      }
      const item = f as Record<string, unknown>;
      const validSeverities = ["info", "warning", "error"];
      if (!validSeverities.includes(item["severity"] as string)) {
        errors.push("finding severity must be 'info', 'warning', or 'error'");
      }
      if (typeof item["summary"] !== "string" || !item["summary"].trim()) {
        errors.push("finding summary must be a non-empty string");
      }
      if (typeof item["detail"] !== "string" || !item["detail"].trim()) {
        errors.push("finding detail must be a non-empty string");
      }
      if (item["file"] !== undefined) {
        if (typeof item["file"] !== "string") {
          errors.push("finding file must be a string");
        } else {
          try {
            resolveAllowedPath(process.cwd(), item["file"], allowlist);
          } catch (e: any) {
            errors.push(`finding file invalid path '${item["file"]}': ${e.message}`);
          }
        }
      }
    }
  }

  if (!Array.isArray(obj["evidence"])) {
    errors.push("evidence must be an array");
  } else {
    for (const ev of obj["evidence"]) {
      if (ev === null || typeof ev !== "object") {
        errors.push("evidence item must be an object");
        continue;
      }
      const item = ev as Record<string, unknown>;
      if (typeof item["file"] !== "string") {
        errors.push("evidence file must be a string");
      } else {
        try {
          resolveAllowedPath(process.cwd(), item["file"], allowlist);
        } catch (e: any) {
          errors.push(`evidence file invalid path '${item["file"]}': ${e.message}`);
        }
      }
      if (typeof item["claim"] !== "string" || !item["claim"].trim()) {
        errors.push("evidence claim must be a non-empty string");
      }
      if (typeof item["detail"] !== "string" || !item["detail"].trim()) {
        errors.push("evidence detail must be a non-empty string");
      }
    }
  }

  if (typeof obj["acceptanceCheckPassed"] !== "boolean") {
    errors.push("acceptanceCheckPassed must be a boolean");
  }

  if (!isStringArray(obj["errors"])) {
    errors.push("errors must be an array of strings");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: obj as unknown as WorkerResult
  };
}

export function validateRunEvent(
  raw: unknown
): { ok: true; value: RunEvent } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object") {
    return { ok: false, errors: ["RunEvent must be an object"] };
  }
  const obj = raw as Record<string, unknown>;

  if (obj["schemaVersion"] !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be '${SCHEMA_VERSION}'`);
  }
  if (typeof obj["eventId"] !== "string" || !obj["eventId"].trim()) {
    errors.push("eventId must be a non-empty string");
  }
  if (typeof obj["timestamp"] !== "string" || !isIsoUtcTimestamp(obj["timestamp"])) {
    errors.push("timestamp must be a valid ISO UTC timestamp string");
  }
  if (typeof obj["runId"] !== "string" || !obj["runId"].trim()) {
    errors.push("runId must be a non-empty string");
  }
  if (typeof obj["taskId"] !== "string" || !obj["taskId"].trim()) {
    errors.push("taskId must be a non-empty string");
  }
  if (typeof obj["agent"] !== "string" || !obj["agent"].trim()) {
    errors.push("agent must be a non-empty string");
  }

  const validEventTypes: EventType[] = [
    "run.started",
    "task.created",
    "handoff.started",
    "handoff.completed",
    "result.saved",
    "run.completed",
    "run.failed",
    "agent.model_call",
    "agent.retry"
  ];
  if (!validEventTypes.includes(obj["eventType"] as EventType)) {
    errors.push("eventType must be a valid RunEvent eventType");
  }

  const validStatuses: EventStatus[] = ["started", "completed", "failed", "blocked", "info"];
  if (!validStatuses.includes(obj["status"] as EventStatus)) {
    errors.push("status must be a valid RunEvent status");
  }

  if (obj["durationMs"] !== undefined && (typeof obj["durationMs"] !== "number" || !Number.isFinite(obj["durationMs"]) || obj["durationMs"] < 0)) {
    errors.push("durationMs must be a non-negative number if provided");
  }

  if (obj["metadata"] !== undefined && (obj["metadata"] === null || typeof obj["metadata"] !== "object" || Array.isArray(obj["metadata"]))) {
    errors.push("metadata must be an object if provided");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: obj as unknown as RunEvent
  };
}
