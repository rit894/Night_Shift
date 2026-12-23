import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { isIsoUtcTimestamp, sanitizeMetadata } from "./contracts.js";
import { validateCommitRef } from "./git-inspector.js";
import { PROTECTED_TEST_PATTERN, validatePhase3RepairInput, type Phase3RepairInput } from "./phase2.js";
import { hashRawBytes, readGitBlobBytes, type CouponTestResults } from "./sample-repo.js";

const execFileAsync = promisify(execFile);

export const PHASE3_SCHEMA_VERSION = "1.0.0" as const;
export const DEFAULT_AUTHORIZED_SAMPLE_FILES = ["coupon.ts"] as const;
export const SHA40_REGEX = /^[0-9a-f]{40}$/;
export const SHA64_REGEX = /^[0-9a-f]{64}$/;

export type RepairCheckpointStep =
  | "INPUT_VALIDATED"
  | "FAILURE_REPRODUCED"
  | "WORKSPACE_CREATED"
  | "REPAIR_STARTED"
  | "PATCH_SAVED"
  | "TESTS_VERIFIED"
  | "AWAITING_AUDITOR"
  | "BLOCKED"
  | "FAILED";

export type RepairStatus = "running" | "stopped" | "awaiting_auditor" | "blocked" | "failed";

export type RepairStopAfter =
  | "input-validated"
  | "failure-reproduced"
  | "workspace-created"
  | "patch-saved"
  | "tests-verified";

export type RepairEventStatus = "started" | "completed" | "failed" | "blocked" | "info";

export interface RepairEvent {
  schemaVersion: "1.0.0";
  eventId: string;
  timestamp: string;
  runId: string;
  taskId: string;
  agent: string;
  eventType: string;
  status: RepairEventStatus;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

export interface RepairCheckpoint {
  schemaVersion: "1.0.0";
  runId: string;
  taskId: string;
  investigationId: string;
  originalRevision: string;
  candidateRevision: string | null;
  lastCompletedStep: RepairCheckpointStep;
  status: RepairStatus;
  attemptCount: number;
  repairBranch: string | null;
  workspacePath: string | null;
  patchPath: string | null;
  patchHash: string | null;
  protectedTestHash: string | null;
  baseTestsSha256: string | null;
  targetTestsSha256: string | null;
  repoRelativeDir: string;
  allowedImplementationFiles: string[];
  stopAfter: RepairStopAfter | null;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface RepairDirective {
  summary: string;
  targetFile: string;
  expectedBehaviour: string;
  instructionsForTirion: string;
  constraints: string[];
}

export interface TirionAdapterResult {
  invoked: boolean;
  executable: string;
  argsRedacted: string[];
  sessionId: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  status: "completed" | "failed" | "timed_out" | "not_invoked";
  tools: { calls: number; successes: number; errors: number; denials: number } | null;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null;
    estimatedUsdMicros: number | null;
  } | null;
  effectiveModel: string | null;
  configuredModel: string | null;
  effectiveRestrictions: Record<string, unknown> | null;
  exitClassification: string | null;
  error: string | null;
}

export interface RepairResult {
  schemaVersion: "1.0.0";
  runId: string;
  taskId: string;
  investigationId: string;
  originalRevision: string;
  candidateRevision: string | null;
  claim: string | null;
  status: RepairStatus;
  lastCompletedStep: RepairCheckpointStep;
  attemptCount: number;
  repairBranch: string | null;
  patchHash: string | null;
  protectedTestHash: string | null;
  testsUnchanged: boolean;
  changedFiles: string[];
  omegaModel: string | null;
  omegaRunId: string | null;
  tirionSessionId: string | null;
  createdAt: string;
  updatedAt: string;
  reasons: string[];
  error?: string;
}

export interface Phase4EvidenceRefs {
  repairInputPath: string;
  checkpointPath: string;
  eventsPath: string;
  beforeTestsPath: string;
  afterTestsPath: string | null;
  patchPath: string | null;
  bundlePath: string | null;
  tirionResultPath: string | null;
  repairResultPath: string;
  summaryPath: string;
}

export interface Phase4AuditInput {
  schemaVersion: "1.0.0";
  runId: string;
  investigationId: string;
  originalRevision: string;
  candidateRevision: string | null;
  claim: string | null;
  changedFiles: string[];
  originalTestResults: CouponTestResults | null;
  candidateTestResults: CouponTestResults | null;
  protectedTestHash: string | null;
  testsUnchanged: boolean;
  patchHash: string | null;
  repairAttempts: number;
  verificationStatus: "awaiting_auditor" | "blocked" | "failed";
  reviewRequired: boolean;
  evidence: Phase4EvidenceRefs;
}

export function validateSafeRelativeImplPath(
  filePath: string,
  authorizedFiles: readonly string[] = DEFAULT_AUTHORIZED_SAMPLE_FILES
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof filePath !== "string") {
    return { ok: false, error: "File path must be a string" };
  }
  if (filePath === "" || filePath.trim() !== filePath) {
    return { ok: false, error: "File path cannot be empty or have surrounding whitespace" };
  }
  if (filePath.includes("\0")) {
    return { ok: false, error: "File path cannot contain null bytes" };
  }
  if (filePath.includes("..") || filePath.includes("\\") || filePath.startsWith("/")) {
    return { ok: false, error: "File path cannot contain directory traversal, backslashes, or leading slash" };
  }
  if (/^[a-zA-Z]:/.test(filePath)) {
    return { ok: false, error: "File path cannot contain drive letters" };
  }
  if (
    filePath.startsWith(".git/") ||
    filePath === ".git" ||
    filePath === ".env" ||
    filePath === ".gitignore" ||
    filePath === "package.json" ||
    filePath === "package-lock.json" ||
    filePath === "tsconfig.json"
  ) {
    return { ok: false, error: "File path points to a forbidden system or config file" };
  }
  if (filePath.endsWith(".md")) {
    return { ok: false, error: "Markdown files are not allowed implementation files" };
  }
  if (PROTECTED_TEST_PATTERN.test(filePath)) {
    return { ok: false, error: "File path matches protected test pattern" };
  }
  if (authorizedFiles.length > 0 && !authorizedFiles.includes(filePath)) {
    return { ok: false, error: `File path '${filePath}' is not among authorized implementation files` };
  }
  return { ok: true, value: filePath };
}

export function isSafeRelativeEvidencePath(p: string): boolean {
  if (typeof p !== "string" || p === "" || p.trim() !== p) {
    return false;
  }
  if (p.includes("\0") || p.includes("..") || p.includes("\\") || p.startsWith("/")) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(p)) {
    return false;
  }
  return true;
}

const ALLOWED_CHECKPOINT_STEPS: RepairCheckpointStep[] = [
  "INPUT_VALIDATED",
  "FAILURE_REPRODUCED",
  "WORKSPACE_CREATED",
  "REPAIR_STARTED",
  "PATCH_SAVED",
  "TESTS_VERIFIED",
  "AWAITING_AUDITOR",
  "BLOCKED",
  "FAILED"
];

const ALLOWED_REPAIR_STATUSES: RepairStatus[] = [
  "running",
  "stopped",
  "awaiting_auditor",
  "blocked",
  "failed"
];

const ALLOWED_STOP_AFTER: RepairStopAfter[] = [
  "input-validated",
  "failure-reproduced",
  "workspace-created",
  "patch-saved",
  "tests-verified"
];

export function validateRepairCheckpoint(
  raw: unknown
): { ok: true; value: RepairCheckpoint } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Repair checkpoint must be a non-null object"] };
  }

  const c = raw as Record<string, unknown>;

  if (c.schemaVersion !== "1.0.0") {
    errors.push("schemaVersion must be '1.0.0'");
  }
  if (typeof c.runId !== "string" || c.runId.trim() === "") {
    errors.push("runId must be a non-empty string");
  }
  if (typeof c.taskId !== "string" || c.taskId.trim() === "") {
    errors.push("taskId must be a non-empty string");
  }
  if (typeof c.investigationId !== "string" || c.investigationId.trim() === "") {
    errors.push("investigationId must be a non-empty string");
  }
  if (typeof c.originalRevision !== "string" || !SHA40_REGEX.test(c.originalRevision)) {
    errors.push("originalRevision must be a valid 40-char hex SHA");
  }
  if (c.candidateRevision !== null && (typeof c.candidateRevision !== "string" || !SHA40_REGEX.test(c.candidateRevision))) {
    errors.push("candidateRevision must be null or a valid 40-char hex SHA");
  }
  if (typeof c.lastCompletedStep !== "string" || !ALLOWED_CHECKPOINT_STEPS.includes(c.lastCompletedStep as RepairCheckpointStep)) {
    errors.push("lastCompletedStep is invalid");
  }
  if (typeof c.status !== "string" || !ALLOWED_REPAIR_STATUSES.includes(c.status as RepairStatus)) {
    errors.push("status is invalid");
  }
  if (typeof c.attemptCount !== "number" || (c.attemptCount !== 0 && c.attemptCount !== 1)) {
    errors.push("attemptCount must be integer 0 or 1");
  }
  if (c.repairBranch !== null && typeof c.repairBranch !== "string") {
    errors.push("repairBranch must be null or string");
  }
  if (c.workspacePath !== null && typeof c.workspacePath !== "string") {
    errors.push("workspacePath must be null or string");
  }
  if (c.patchPath !== null && typeof c.patchPath !== "string") {
    errors.push("patchPath must be null or string");
  }
  if (c.patchHash !== null && (typeof c.patchHash !== "string" || !SHA64_REGEX.test(c.patchHash))) {
    errors.push("patchHash must be null or 64-char hex SHA");
  }
  if (c.protectedTestHash !== null && (typeof c.protectedTestHash !== "string" || !SHA64_REGEX.test(c.protectedTestHash))) {
    errors.push("protectedTestHash must be null or 64-char hex SHA");
  }
  if (c.baseTestsSha256 !== null && (typeof c.baseTestsSha256 !== "string" || !SHA64_REGEX.test(c.baseTestsSha256))) {
    errors.push("baseTestsSha256 must be null or 64-char hex SHA");
  }
  if (c.targetTestsSha256 !== null && (typeof c.targetTestsSha256 !== "string" || !SHA64_REGEX.test(c.targetTestsSha256))) {
    errors.push("targetTestsSha256 must be null or 64-char hex SHA");
  }
  if (typeof c.repoRelativeDir !== "string") {
    errors.push("repoRelativeDir must be a string");
  }

  if (!Array.isArray(c.allowedImplementationFiles)) {
    errors.push("allowedImplementationFiles must be an array");
  } else {
    for (const f of c.allowedImplementationFiles) {
      if (typeof f !== "string") {
        errors.push("allowedImplementationFiles items must be strings");
      } else {
        const res = validateSafeRelativeImplPath(f, []);
        if (!res.ok) {
          errors.push(`Invalid allowedImplementationFiles item '${f}': ${res.error}`);
        }
      }
    }
  }

  if (c.stopAfter !== null && (typeof c.stopAfter !== "string" || !ALLOWED_STOP_AFTER.includes(c.stopAfter as RepairStopAfter))) {
    errors.push("stopAfter must be null or valid RepairStopAfter");
  }
  if (typeof c.createdAt !== "string" || !isIsoUtcTimestamp(c.createdAt)) {
    errors.push("createdAt must be valid ISO UTC timestamp");
  }
  if (typeof c.updatedAt !== "string" || !isIsoUtcTimestamp(c.updatedAt)) {
    errors.push("updatedAt must be valid ISO UTC timestamp");
  }
  if (c.error !== undefined && typeof c.error !== "string") {
    errors.push("error must be string if present");
  }

  if (errors.length === 0) {
    const step = c.lastCompletedStep as RepairCheckpointStep;
    if (step === "PATCH_SAVED" || step === "TESTS_VERIFIED" || step === "AWAITING_AUDITOR") {
      if (c.candidateRevision === null || c.patchHash === null || c.patchPath === null || c.protectedTestHash === null) {
        errors.push("Steps PATCH_SAVED, TESTS_VERIFIED, and AWAITING_AUDITOR require candidateRevision, patchHash, patchPath, and protectedTestHash to be non-null");
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value: raw as RepairCheckpoint };
}

export function validatePhase4AuditInput(
  raw: unknown
): { ok: true; value: Phase4AuditInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object") {
    return { ok: false, errors: ["Phase4AuditInput must be a non-null object"] };
  }

  const a = raw as Record<string, unknown>;

  if (a.schemaVersion !== "1.0.0") {
    errors.push("schemaVersion must be '1.0.0'");
  }
  if (typeof a.runId !== "string" || a.runId.trim() === "") {
    errors.push("runId must be non-empty string");
  }
  if (typeof a.investigationId !== "string" || a.investigationId.trim() === "") {
    errors.push("investigationId must be non-empty string");
  }
  if (typeof a.originalRevision !== "string" || !SHA40_REGEX.test(a.originalRevision)) {
    errors.push("originalRevision must be valid 40-char SHA");
  }
  if (a.candidateRevision !== null && (typeof a.candidateRevision !== "string" || !SHA40_REGEX.test(a.candidateRevision))) {
    errors.push("candidateRevision must be null or 40-char SHA");
  }
  if (a.claim !== null && typeof a.claim !== "string") {
    errors.push("claim must be null or string");
  }
  if (!Array.isArray(a.changedFiles)) {
    errors.push("changedFiles must be an array");
  } else {
    for (const f of a.changedFiles) {
      if (typeof f !== "string") {
        errors.push("changedFiles items must be strings");
      }
    }
  }
  if (a.originalTestResults !== null && (typeof a.originalTestResults !== "object" || Array.isArray(a.originalTestResults))) {
    errors.push("originalTestResults must be null or object");
  }
  if (a.candidateTestResults !== null && (typeof a.candidateTestResults !== "object" || Array.isArray(a.candidateTestResults))) {
    errors.push("candidateTestResults must be null or object");
  }
  if (a.protectedTestHash !== null && (typeof a.protectedTestHash !== "string" || !SHA64_REGEX.test(a.protectedTestHash))) {
    errors.push("protectedTestHash must be null or 64-char SHA");
  }
  if (typeof a.testsUnchanged !== "boolean") {
    errors.push("testsUnchanged must be boolean");
  }
  if (a.patchHash !== null && (typeof a.patchHash !== "string" || !SHA64_REGEX.test(a.patchHash))) {
    errors.push("patchHash must be null or 64-char SHA");
  }
  if (typeof a.repairAttempts !== "number" || (a.repairAttempts !== 0 && a.repairAttempts !== 1)) {
    errors.push("repairAttempts must be integer 0 or 1");
  }
  if (
    typeof a.verificationStatus !== "string" ||
    !["awaiting_auditor", "blocked", "failed"].includes(a.verificationStatus)
  ) {
    errors.push("verificationStatus must be awaiting_auditor, blocked, or failed");
  }
  if (typeof a.reviewRequired !== "boolean") {
    errors.push("reviewRequired must be boolean");
  }

  if (!a.evidence || typeof a.evidence !== "object") {
    errors.push("evidence must be an object");
  } else {
    const ev = a.evidence as Record<string, unknown>;
    const paths = [
      "repairInputPath",
      "checkpointPath",
      "eventsPath",
      "beforeTestsPath",
      "repairResultPath",
      "summaryPath"
    ];
    for (const pKey of paths) {
      if (typeof ev[pKey] !== "string" || !isSafeRelativeEvidencePath(ev[pKey] as string)) {
        errors.push(`evidence.${pKey} must be a safe relative evidence path`);
      }
    }
    const nullablePaths = ["afterTestsPath", "patchPath", "bundlePath", "tirionResultPath"];
    for (const pKey of nullablePaths) {
      if (ev[pKey] !== null && (typeof ev[pKey] !== "string" || !isSafeRelativeEvidencePath(ev[pKey] as string))) {
        errors.push(`evidence.${pKey} must be null or a safe relative evidence path`);
      }
    }
  }

  if (errors.length === 0) {
    const vStatus = a.verificationStatus as string;
    if (vStatus === "awaiting_auditor") {
      if (a.candidateRevision === null || a.candidateRevision === a.originalRevision) {
        errors.push("awaiting_auditor requires non-null candidateRevision different from originalRevision");
      }
      if (a.testsUnchanged !== true) {
        errors.push("awaiting_auditor requires testsUnchanged === true");
      }
      if (a.protectedTestHash === null) {
        errors.push("awaiting_auditor requires non-null protectedTestHash");
      }
      if (a.patchHash === null) {
        errors.push("awaiting_auditor requires non-null patchHash");
      }
      if (a.repairAttempts !== 1) {
        errors.push("awaiting_auditor requires repairAttempts === 1");
      }
      if (a.reviewRequired !== true) {
        errors.push("awaiting_auditor requires reviewRequired === true");
      }
      if (a.claim === null) {
        errors.push("awaiting_auditor requires non-null claim");
      }
      const otr = a.originalTestResults as CouponTestResults | null;
      if (!otr || typeof otr.failedCount !== "number" || otr.failedCount <= 0 || typeof otr.totalCount !== "number") {
        errors.push("awaiting_auditor requires originalTestResults with failedCount > 0");
      }
      const ctr = a.candidateTestResults as CouponTestResults | null;
      if (
        !ctr ||
        typeof ctr.failedCount !== "number" ||
        ctr.failedCount !== 0 ||
        ctr.testsUnchanged !== true ||
        (otr && ctr.passedCount !== otr.totalCount)
      ) {
        errors.push("awaiting_auditor requires candidateTestResults with failedCount === 0, testsUnchanged === true, passedCount === original totalCount");
      }
      const cFiles = a.changedFiles as string[];
      if (!cFiles || cFiles.length === 0) {
        errors.push("awaiting_auditor requires non-empty changedFiles");
      } else {
        for (const f of cFiles) {
          const res = validateSafeRelativeImplPath(f, []);
          if (!res.ok) {
            errors.push(`changedFiles item '${f}' fails validateSafeRelativeImplPath: ${res.error}`);
          }
        }
      }
    } else if (vStatus === "blocked" || vStatus === "failed") {
      if (a.reviewRequired !== true) {
        errors.push(`verificationStatus '${vStatus}' requires reviewRequired === true`);
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value: raw as Phase4AuditInput };
}

export async function saveCheckpoint(runDir: string, checkpoint: RepairCheckpoint): Promise<string> {
  const val = validateRepairCheckpoint(checkpoint);
  if (!val.ok) {
    throw new Error(`Invalid RepairCheckpoint: ${val.errors.join("; ")}`);
  }
  const targetPath = path.join(runDir, "checkpoint.json");
  const { writeJsonAtomic } = await import("./persistence.js");
  await writeJsonAtomic(targetPath, checkpoint);
  return targetPath;
}

export async function loadAndValidateCheckpoint(
  runDir: string,
  expectedRunId?: string
): Promise<RepairCheckpoint> {
  const targetPath = path.join(runDir, "checkpoint.json");
  let rawText: string;
  try {
    rawText = await fs.readFile(targetPath, "utf8");
  } catch (err: any) {
    throw new Error(`Failed to read checkpoint.json at ${targetPath}: ${err?.message || err}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: any) {
    throw new Error(`Failed to parse JSON from checkpoint.json at ${targetPath}: ${err?.message || err}`);
  }

  const val = validateRepairCheckpoint(parsed);
  if (!val.ok) {
    throw new Error(`Invalid checkpoint.json at ${targetPath}: ${val.errors.join("; ")}`);
  }

  const cp = val.value;
  if (expectedRunId !== undefined && cp.runId !== expectedRunId) {
    throw new Error(`Checkpoint runId mismatch: expected '${expectedRunId}', found '${cp.runId}'`);
  }

  return cp;
}

export async function appendRepairEvent(
  runDir: string,
  input: {
    runId: string;
    taskId: string;
    agent: string;
    eventType: string;
    status: RepairEventStatus;
    durationMs?: number;
    metadata?: Record<string, unknown>;
    timestamp?: string;
    eventId?: string;
  }
): Promise<RepairEvent> {
  const { createEventId, utcNow } = await import("./persistence.js");
  const event: RepairEvent = {
    schemaVersion: "1.0.0",
    eventId: input.eventId || createEventId(),
    timestamp: input.timestamp || utcNow(),
    runId: input.runId,
    taskId: input.taskId,
    agent: input.agent,
    eventType: input.eventType,
    status: input.status,
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    ...(input.metadata !== undefined ? { metadata: sanitizeMetadata(input.metadata) as Record<string, unknown> } : {})
  };

  const line = JSON.stringify(event) + "\n";
  const eventsPath = path.join(runDir, "events.jsonl");
  await fs.appendFile(eventsPath, line, "utf8");
  return event;
}

export async function validateRepairEligibilityStrict(
  rawInput: unknown,
  options: { repoDir: string; baseCommitId: string; authorizedFiles?: readonly string[] }
): Promise<
  | {
      eligible: true;
      input: Phase3RepairInput;
      allowedFiles: string[];
      baseTestsSha256: string;
      targetTestsSha256: string;
    }
  | {
      eligible: false;
      reasons: string[];
      reviewRequired: boolean;
      input: Phase3RepairInput | null;
      baseTestsSha256: string | null;
      targetTestsSha256: string | null;
    }
> {
  const authorizedFiles = options.authorizedFiles || DEFAULT_AUTHORIZED_SAMPLE_FILES;
  const reasons: string[] = [];

  const phase3InputVal = validatePhase3RepairInput(rawInput);
  if (!phase3InputVal.ok) {
    return {
      eligible: false,
      reasons: phase3InputVal.errors,
      reviewRequired: true,
      input: null,
      baseTestsSha256: null,
      targetTestsSha256: null
    };
  }

  const input = phase3InputVal.value;

  if (!input.claim || input.claim.trim() === "") {
    reasons.push("Claim must be non-empty");
  }
  if (input.confirmedMismatch !== true) {
    reasons.push("confirmedMismatch must be true");
  }
  if (input.reviewRequired !== false) {
    reasons.push("reviewRequired must be false");
  }
  if (input.repairEligible !== true) {
    reasons.push("repairEligible must be true");
  }
  if (!input.testResults || input.testResults.testsUnchanged !== true) {
    reasons.push("testResults.testsUnchanged must be true");
  }
  if (!input.testResults || input.testResults.failedCount <= 0) {
    reasons.push("testResults.failedCount must be greater than 0");
  }

  if (!Array.isArray(input.allowedImplementationFiles) || input.allowedImplementationFiles.length === 0) {
    reasons.push("allowedImplementationFiles must be non-empty array");
  } else {
    for (const f of input.allowedImplementationFiles) {
      const res = validateSafeRelativeImplPath(f, authorizedFiles);
      if (!res.ok) {
        reasons.push(`allowedImplementationFiles item '${f}' invalid: ${res.error}`);
      }
    }
  }

  // Validate commit refs
  try {
    validateCommitRef(options.baseCommitId);
  } catch (err: unknown) {
    reasons.push(`Invalid baseCommitId '${options.baseCommitId}': ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    validateCommitRef(input.originalRevision);
  } catch (err: unknown) {
    reasons.push(`Invalid originalRevision '${input.originalRevision}': ${err instanceof Error ? err.message : String(err)}`);
  }

  let baseCommitResolved: string;
  let origCommitResolved: string;

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--verify", "--end-of-options", `${options.baseCommitId}^{commit}`],
      {
        cwd: options.repoDir,
        shell: false,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
      }
    );
    baseCommitResolved = stdout.trim();
    if (!SHA40_REGEX.test(baseCommitResolved)) {
      reasons.push("Resolved baseCommitId is not a valid 40-char SHA");
    }
  } catch (err: any) {
    reasons.push(`Failed to verify baseCommitId '${options.baseCommitId}': ${err?.message || err}`);
    baseCommitResolved = "";
  }

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--verify", "--end-of-options", `${input.originalRevision}^{commit}`],
      {
        cwd: options.repoDir,
        shell: false,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
      }
    );
    origCommitResolved = stdout.trim();
    if (!SHA40_REGEX.test(origCommitResolved)) {
      reasons.push("Resolved originalRevision is not a valid 40-char SHA");
    }
  } catch (err: any) {
    reasons.push(`Failed to verify originalRevision '${input.originalRevision}': ${err?.message || err}`);
    origCommitResolved = "";
  }

  if (origCommitResolved && origCommitResolved !== input.originalRevision) {
    reasons.push(`originalRevision mismatch: requested '${input.originalRevision}', resolved '${origCommitResolved}'`);
  }

  let baseTestsSha256: string | null = null;
  let targetTestsSha256: string | null = null;

  if (baseCommitResolved && origCommitResolved) {
    try {
      const baseBuf = await readGitBlobBytes({ repoDir: options.repoDir, ref: baseCommitResolved, filePath: "coupon.test.ts" });
      baseTestsSha256 = hashRawBytes(baseBuf);
    } catch (err: any) {
      reasons.push(`Failed to read coupon.test.ts from base commit: ${err?.message || err}`);
    }

    try {
      const targetBuf = await readGitBlobBytes({ repoDir: options.repoDir, ref: origCommitResolved, filePath: "coupon.test.ts" });
      targetTestsSha256 = hashRawBytes(targetBuf);
    } catch (err: any) {
      reasons.push(`Failed to read coupon.test.ts from original revision: ${err?.message || err}`);
    }
  }

  if (baseTestsSha256 && targetTestsSha256) {
    if (baseTestsSha256 !== targetTestsSha256) {
      reasons.push("Protected test (coupon.test.ts) hash changed between base commit and original revision");
    }
  }

  if (targetTestsSha256 && input.testResults && input.testResults.testsFileSha256) {
    if (targetTestsSha256 !== input.testResults.testsFileSha256) {
      reasons.push("input.testResults.testsFileSha256 does not match target test blob SHA-256");
    }
  }

  if (reasons.length > 0) {
    return {
      eligible: false,
      reasons,
      reviewRequired: true,
      input,
      baseTestsSha256,
      targetTestsSha256
    };
  }

  return {
    eligible: true,
    input,
    allowedFiles: [...input.allowedImplementationFiles],
    baseTestsSha256: baseTestsSha256!,
    targetTestsSha256: targetTestsSha256!
  };
}

async function isPidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

export async function acquireResumeLock(runDir: string, runId: string): Promise<string> {
  const lockPath = path.join(runDir, "resume.lock");
  const lockPayload = JSON.stringify({ pid: process.pid, runId, acquiredAt: new Date().toISOString() });

  try {
    const handle = await fs.open(lockPath, "wx");
    await handle.writeFile(lockPayload, "utf8");
    await handle.close();
    return lockPath;
  } catch (err: any) {
    if (err && err.code === "EEXIST") {
      let existingContent: string;
      try {
        existingContent = await fs.readFile(lockPath, "utf8");
      } catch (readErr: any) {
        throw new Error(`Concurrent resume lock exists at ${lockPath} but failed to read: ${readErr?.message || readErr}`);
      }

      let parsedLock: { pid?: number; runId?: string; acquiredAt?: string } = {};
      try {
        parsedLock = JSON.parse(existingContent);
      } catch {
        // unparseable lock file
      }

      const lockedPid = parsedLock.pid;
      const isLivePid = Boolean(lockedPid && typeof lockedPid === "number" && (await isPidAlive(lockedPid)));

      let isStale = false;
      if (!isLivePid) {
        if (!existingContent || existingContent.trim() === "" || Object.keys(parsedLock).length === 0) {
          isStale = true;
        } else {
          try {
            const stat = await fs.stat(lockPath);
            const ageMs = Date.now() - stat.mtimeMs;
            if (ageMs > 10000) {
              isStale = true;
            }
          } catch {
            isStale = true;
          }
        }
      }

      if (isLivePid) {
        throw new Error(`Concurrent resume already in progress for run ${runId} (pid ${lockedPid})`);
      } else if (isStale) {
        // Stale or empty/unparseable lock file or mtime > 10s, remove and retry once
        try {
          await fs.unlink(lockPath);
        } catch (unlinkErr: any) {
          throw new Error(`Failed to remove stale resume lock at ${lockPath}: ${unlinkErr?.message || unlinkErr}`);
        }

        const handle2 = await fs.open(lockPath, "wx");
        await handle2.writeFile(lockPayload, "utf8");
        await handle2.close();
        return lockPath;
      } else {
        throw new Error(`Concurrent resume lock exists at ${lockPath} with live or recent activity`);
      }
    } else {
      throw new Error(`Failed to acquire resume lock at ${lockPath}: ${err?.message || err}`);
    }
  }
}

export async function releaseResumeLock(lockPath: string): Promise<void> {
  try {
    await fs.unlink(lockPath);
  } catch (err: any) {
    if (err && err.code !== "ENOENT") {
      throw err;
    }
  }
}
