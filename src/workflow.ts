import path from "node:path";
import {
  SCHEMA_VERSION,
  DEFAULT_ALLOWED_FILES,
  sanitizeMetadata,
  validatePlannerDraft,
  validatePlannerTask,
  validateWorkerDraft,
  validateWorkerResult,
  type PlannerTask,
  type WorkerResult,
  type RunState,
} from "./contracts.js";
import {
  createRunId,
  createTaskId,
  utcNow,
  ensureNewRunDir,
  saveTask,
  saveResult,
  saveState,
  appendEvent,
  renderSummaryMarkdown,
  saveSummary,
} from "./persistence.js";
import { createAuditOmegaSetup } from "./agents.js";
import type { TraceEvent, TraceSink } from "@future-agi/omega-core";
import {
  WorkflowOutputLike,
  extractFailedStepError,
  isTransientWorkflowError,
  shouldRetryWorkflowResult,
  runWorkflowWithRetry,
} from "./retry.js";

export interface HandoffConfig {
  repoRoot: string;
  runsBaseDir: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  allowlist: readonly string[];
}

export function LoadConfig(): HandoffConfig {
  const repoRoot = process.cwd();
  const runsBaseDir = path.resolve(
    repoRoot,
    process.env.NIGHTSHIFT_RUNS_DIR || "runs"
  );
  const model = process.env.OMEGA_MODEL || "google:gemini-3.5-flash-lite";

  const rawTimeout = process.env.OMEGA_TIMEOUT_MS;
  let timeoutMs = 60000;
  if (rawTimeout) {
    const parsed = parseInt(rawTimeout, 10);
    if (!isNaN(parsed) && parsed > 0) {
      timeoutMs = parsed;
    }
  }

  const rawRetries = process.env.OMEGA_MAX_RETRIES;
  let maxRetries = 1;
  if (rawRetries) {
    const parsed = parseInt(rawRetries, 10);
    if (!isNaN(parsed)) {
      maxRetries = Math.max(0, Math.min(1, parsed));
    }
  }

  if (
    (model.startsWith("google:") || model.startsWith("gemini:")) &&
    !process.env.GEMINI_API_KEY &&
    !process.env.GOOGLE_API_KEY
  ) {
    throw new Error(
      "Missing GEMINI_API_KEY (or GOOGLE_API_KEY) environment variable required for Google/Gemini models."
    );
  }

  return {
    repoRoot,
    runsBaseDir,
    model,
    timeoutMs,
    maxRetries,
    allowlist: DEFAULT_ALLOWED_FILES,
  };
}

export function extractJsonObject(raw: unknown): unknown {
  let text = "";
  if (typeof raw === "string") {
    text = raw;
  } else if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj["content"] === "string") {
      text = obj["content"];
    } else if (typeof obj["text"] === "string") {
      text = obj["text"];
    } else {
      text = JSON.stringify(raw);
    }
  } else {
    text = String(raw ?? "");
  }

  text = text.trim();

  // Strip leading/trailing code fences if present
  if (text.startsWith("```")) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline !== -1) {
      text = text.slice(firstNewline + 1);
    }
    if (text.endsWith("```")) {
      text = text.slice(0, text.length - 3);
    }
    text = text.trim();
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON output: ${err instanceof Error ? err.message : String(err)}. Raw text was: ${text.slice(0, 200)}`
    );
  }
}

export interface HandoffVerificationResult {
  matched: boolean;
  method: "canonical-json" | "none";
  reason: string;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeJson(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) {
      continue;
    }
    parts.push(JSON.stringify(k) + ":" + canonicalizeJson(v));
  }
  return "{" + parts.join(",") + "}";
}

export function unwrapOmegaPayload(raw: unknown): unknown {
  let curr = raw;
  for (let hop = 0; hop < 5; hop++) {
    if (typeof curr === "string") {
      return curr;
    }
    if (Array.isArray(curr) && curr.length === 1) {
      const item = curr[0];
      if (item !== null && typeof item === "object") {
        const itemObj = item as Record<string, unknown>;
        if (itemObj["type"] === "text" && typeof itemObj["text"] === "string") {
          curr = itemObj["text"];
          continue;
        }
      }
      return curr;
    }
    if (curr !== null && typeof curr === "object" && !Array.isArray(curr)) {
      const obj = curr as Record<string, unknown>;
      if ("instruction" in obj && "inputFiles" in obj) {
        return obj;
      }
      const keys = Object.keys(obj);
      if (typeof obj["content"] === "string") {
        curr = obj["content"];
        continue;
      }
      if (obj["content"] !== undefined && obj["content"] !== null && keys.length <= 3) {
        curr = obj["content"];
        continue;
      }
      if (typeof obj["text"] === "string" && keys.length <= 3) {
        curr = obj["text"];
        continue;
      }
      if (obj["input"] !== undefined && obj["input"] !== null && keys.length === 1) {
        curr = obj["input"];
        continue;
      }
      if (obj["message"] !== null && typeof obj["message"] === "object" && keys.length === 1) {
        const msgObj = obj["message"] as Record<string, unknown>;
        if ("content" in msgObj) {
          curr = msgObj;
          continue;
        }
      }
      if (Array.isArray(obj["inputs"]) && obj["inputs"].length === 1 && keys.length === 1) {
        curr = obj["inputs"][0];
        continue;
      }
      return obj;
    }
    return curr;
  }
  return curr;
}

export function parseHandoffObject(
  raw: unknown,
  label: string
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: label + " is missing or null" };
  }
  const unwrapped = unwrapOmegaPayload(raw);
  if (typeof unwrapped === "string") {
    const trimmed = unwrapped.trim();
    if (trimmed === "") {
      return { ok: false, reason: label + " is empty" };
    }
    let text = trimmed;
    if (text.startsWith("```") && text.endsWith("```")) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline !== -1) {
        text = text.slice(firstNewline + 1);
      }
      if (text.endsWith("```")) {
        text = text.slice(0, text.length - 3);
      }
      text = text.trim();
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, reason: label + " is not a JSON object or string" };
      }
      return { ok: true, value: parsed as Record<string, unknown> };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: label + " is malformed or truncated JSON: " + msg };
    }
  }
  if (unwrapped !== null && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
    return { ok: true, value: unwrapped as Record<string, unknown> };
  }
  return { ok: false, reason: label + " is not a JSON object or string" };
}

export function verifyHandoffMatch(
  plannerOutput: unknown,
  workerInput: unknown
): HandoffVerificationResult {
  try {
    const pRes = parseHandoffObject(plannerOutput, "Planner output");
    if (!pRes.ok) {
      return { matched: false, method: "none", reason: pRes.reason };
    }
    const wRes = parseHandoffObject(workerInput, "Worker input");
    if (!wRes.ok) {
      return { matched: false, method: "none", reason: wRes.reason };
    }
    const plannerObj = pRes.value;
    const workerObj = wRes.value;

    const canonicalPlanner = canonicalizeJson(plannerObj);
    const canonicalWorker = canonicalizeJson(workerObj);

    if (canonicalPlanner === canonicalWorker) {
      return {
        matched: true,
        method: "canonical-json",
        reason: "Complete canonical JSON match between Planner output and Worker input.",
      };
    }

    const allKeys = Array.from(
      new Set([...Object.keys(plannerObj), ...Object.keys(workerObj)])
    ).sort();
    const diffKeys: string[] = [];
    for (const k of allKeys) {
      const pVal = Object.hasOwn(plannerObj, k) ? canonicalizeJson(plannerObj[k]) : "<missing>";
      const wVal = Object.hasOwn(workerObj, k) ? canonicalizeJson(workerObj[k]) : "<missing>";
      if (pVal !== wVal) {
        diffKeys.push(k);
      }
    }
    return {
      matched: false,
      method: "canonical-json",
      reason: "Handoff content mismatch on field(s): " + diffKeys.join(", "),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { matched: false, method: "none", reason: "Unexpected exception during handoff verification: " + msg };
  }
}
export function extractStepText(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj["content"] === "string") {
      return obj["content"];
    }
    if (typeof obj["text"] === "string") {
      return obj["text"];
    }
  }
  return JSON.stringify(raw ?? "");
}

export async function runAuditHandoff(config?: HandoffConfig): Promise<{
  runId: string;
  taskId: string;
  runDir: string;
  state: RunState;
  task: PlannerTask | null;
  result: WorkerResult | null;
  exitCode: number;
  error?: string;
}> {
  const cfg = config ?? LoadConfig();
  const runId = createRunId();
  const taskId = createTaskId();
  const runDir = await ensureNewRunDir(cfg.runsBaseDir, runId);

  let modelCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let sawUsage = false;
  const runtimeRunAgents = new Map<string, string>();
  const pendingTraceWrites: Promise<unknown>[] = [];

  const traceSink: TraceSink = {
    record: (event: TraceEvent) => {
      try {
        if (event.kind === "run.started" && event.runId) {
          const data = event.data as Record<string, unknown> | undefined;
          const agentId =
            (data?.["agentId"] as string) ||
            (data?.["agentName"] as string) ||
            "omega";
          runtimeRunAgents.set(event.runId, agentId);
        } else if (event.kind === "model.responded") {
          modelCalls++;
          const data = event.data as Record<string, unknown> | undefined;
          const usage = data?.["usage"] as Record<string, unknown> | undefined;
          if (usage && typeof usage === "object") {
            const inTok = Number(usage["inputTokens"] ?? usage["prompt_tokens"] ?? 0);
            const outTok = Number(usage["outputTokens"] ?? usage["completion_tokens"] ?? 0);
            const rsTok = Number(usage["reasoningTokens"] ?? 0);
            if (!isNaN(inTok) || !isNaN(outTok)) {
              inputTokens += isNaN(inTok) ? 0 : inTok;
              outputTokens += isNaN(outTok) ? 0 : outTok;
              reasoningTokens += isNaN(rsTok) ? 0 : rsTok;
              sawUsage = true;
            }
          }
          const eventRecord = {
            eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
            timestamp: utcNow(),
            runId,
            taskId,
            agent: runtimeRunAgents.get(event.runId) ?? "omega",
            eventType: "agent.model_call" as const,
            status: "info" as const,
            metadata: sanitizeMetadata({
              omegaKind: event.kind,
              omegaRunId: event.runId,
              usage: data?.["usage"],
              model: data?.["model"],
            }) as Record<string, unknown>,
          };
          const p = appendEvent(runDir, eventRecord);
          pendingTraceWrites.push(p);
        }
      } catch {
        // Never throw inside record
      }
    },
  };

  const runStartedAt = utcNow();
  const state: RunState = {
    schemaVersion: SCHEMA_VERSION,
    runId,
    taskId,
    lastCompletedStep: "run.started",
    status: "running",
    updatedAt: runStartedAt,
    model: cfg.model,
  };

  let savedResult: WorkerResult | null = null;
  let task: PlannerTask | null = null;

  try {
    await saveState(runDir, state);
    await appendEvent(runDir, {
      eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
      timestamp: runStartedAt,
      runId,
      taskId,
      agent: "orchestrator",
      eventType: "run.started",
      status: "started",
      metadata: sanitizeMetadata({
        model: cfg.model,
        allowlist: [...cfg.allowlist],
      }) as Record<string, unknown>,
    });

    const omegaSetup = createAuditOmegaSetup({
      model: cfg.model,
      repoRoot: cfg.repoRoot,
      allowlist: cfg.allowlist,
      timeoutMs: cfg.timeoutMs,
      traceSink,
      maxTurns: 6,
    });

    const initialPrompt =
      "Inspect the allowlisted files (README.md, package.json, .env.example) using list_allowlisted_files and read_allowlisted_file. Produce a structured JSON audit task for the Worker verifying whether README.md accurately documents package.json npm scripts and essential setup instructions.";

    const { output: workflowOutput, attempts: workflowAttempts } = await runWorkflowWithRetry(
      async () => {
        return (await omegaSetup.app.runWorkflow(
          omegaSetup.team,
          initialPrompt,
          {
            signal: AbortSignal.timeout(cfg.timeoutMs * 3),
          }
        )) as WorkflowOutputLike;
      },
      {
        maxRetries: cfg.maxRetries,
        isRetryableThrown: omegaSetup.isRetryableModelError,
        onRetry: async (info) => {
          await appendEvent(runDir, {
            eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
            timestamp: utcNow(),
            runId,
            taskId,
            agent: "orchestrator",
            eventType: "agent.retry",
            status: "info",
            metadata: sanitizeMetadata({ attempt: info.attempt, reason: info.reason }) as Record<string, unknown>,
          });
        },
      }
    );

    await Promise.allSettled(pendingTraceWrites);

    if (workflowOutput.status !== "succeeded") {
      const errText = String(
        sanitizeMetadata(extractFailedStepError(workflowOutput))
      );
      throw new Error("Workflow failed: " + errText);
    }

    const steps = workflowOutput.steps ?? [];
    const plannerStep = steps.find((s: any) => s.nodeId === "agent_1_planner");
    const workerStep = steps.find((s: any) => s.nodeId === "agent_2_worker");

    if (!plannerStep || plannerStep.status !== "succeeded" || !workerStep || workerStep.status !== "succeeded") {
      throw new Error("Planner or Worker step missing or did not succeed");
    }

    // Parse Planner output
    const plannerRawJson = extractJsonObject(plannerStep.output);
    const plannerDraftCheck = validatePlannerDraft(plannerRawJson, cfg.allowlist);
    if (!plannerDraftCheck.ok) throw new Error("Invalid PlannerDraft: " + plannerDraftCheck.errors.join("; "));
    const plannerDraft = plannerDraftCheck.value;

    task = {
      schemaVersion: SCHEMA_VERSION,
      runId,
      taskId,
      createdAt: utcNow(),
      sourceAgent: "planner",
      targetAgent: "worker",
      instruction: plannerDraft.instruction,
      inputFiles: plannerDraft.inputFiles,
      acceptanceCheck: plannerDraft.acceptanceCheck,
      constraints: plannerDraft.constraints,
    };

    const taskCheck = validatePlannerTask(task, cfg.allowlist);
    if (!taskCheck.ok) throw new Error("Invalid PlannerTask: " + taskCheck.errors.join("; "));
    await saveTask(runDir, task);

    const plannerEnded = plannerStep.endedAt ?? utcNow();
    const plannerStarted = plannerStep.startedAt ?? utcNow();
    const plannerDiff = new Date(plannerEnded).getTime() - new Date(plannerStarted).getTime();
    const plannerDurationMs = Number.isFinite(plannerDiff) ? Math.max(0, plannerDiff) : 0;

    await appendEvent(runDir, {
      eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
      timestamp: task.createdAt,
      runId,
      taskId,
      agent: "planner",
      eventType: "task.created",
      status: "completed",
      durationMs: plannerDurationMs,
      metadata: { targetAgent: "worker" },
    });

    state.lastCompletedStep = "task.created";
    state.updatedAt = utcNow();
    await saveState(runDir, state);

    // Check handoff proof
    const handoffVerification = verifyHandoffMatch(plannerStep.output, workerStep.input);

    await appendEvent(runDir, {
      eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
      timestamp: workerStep.startedAt ?? utcNow(),
      runId,
      taskId,
      agent: "planner",
      eventType: "handoff.started",
      status: "started",
      metadata: {
        targetAgent: "worker",
        handoffInputMatched: handoffVerification.matched,
        handoffVerificationMethod: handoffVerification.method,
      },
    });

    if (!handoffVerification.matched) {
      await appendEvent(runDir, {
        eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
        timestamp: workerStep.startedAt ?? utcNow(),
        runId,
        taskId,
        agent: "orchestrator",
        eventType: "handoff.completed",
        status: "failed",
        durationMs: 0,
        metadata: {
          handoffInputMatched: false,
          handoffVerificationMethod: handoffVerification.method,
          handoffVerificationReason: handoffVerification.reason,
        },
      });
      throw new Error("Handoff verification failed: " + handoffVerification.reason);
    }

    // Parse Worker output
    const workerRawJson = extractJsonObject(workerStep.output);
    const workerDraftCheck = validateWorkerDraft(workerRawJson, cfg.allowlist);
    if (!workerDraftCheck.ok) throw new Error("Invalid WorkerDraft: " + workerDraftCheck.errors.join("; "));
    const workerDraft = workerDraftCheck.value;

    const workerStartedAt = workerStep.startedAt ?? utcNow();
    const workerFinishedAt = workerStep.endedAt ?? utcNow();
    const workerDiff = new Date(workerFinishedAt).getTime() - new Date(workerStartedAt).getTime();
    const workerDurationMs = Number.isFinite(workerDiff) ? Math.max(0, workerDiff) : 0;

    savedResult = {
      schemaVersion: SCHEMA_VERSION,
      runId,
      taskId,
      agentName: "worker",
      status: workerDraft.status,
      startedAt: workerStartedAt,
      finishedAt: workerFinishedAt,
      durationMs: workerDurationMs,
      filesInspected: workerDraft.filesInspected,
      filesChanged: [],
      findings: workerDraft.findings,
      evidence: workerDraft.evidence,
      acceptanceCheckPassed: workerDraft.acceptanceCheckPassed,
      errors: workerDraft.errors,
    };

    const resultCheck = validateWorkerResult(savedResult, runId, taskId, cfg.allowlist);
    if (!resultCheck.ok) throw new Error("Invalid WorkerResult: " + resultCheck.errors.join("; "));

    await appendEvent(runDir, {
      eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
      timestamp: workerFinishedAt,
      runId,
      taskId,
      agent: "worker",
      eventType: "handoff.completed",
      status: savedResult.status,
      durationMs: workerDurationMs,
      metadata: {
        handoffInputMatched: handoffVerification.matched,
        handoffVerificationMethod: handoffVerification.method,
        handoffVerificationReason: handoffVerification.reason,
        acceptanceCheckPassed: savedResult.acceptanceCheckPassed,
        filesInspected: savedResult.filesInspected,
      },
    });

    await saveResult(runDir, savedResult);
    await appendEvent(runDir, {
      eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
      timestamp: utcNow(),
      runId,
      taskId,
      agent: "orchestrator",
      eventType: "result.saved",
      status: "completed",
      metadata: { resultStatus: savedResult.status },
    });

    state.lastCompletedStep = "result.saved";
    state.updatedAt = utcNow();
    await saveState(runDir, state);

    const finalEventType =
      savedResult.status === "completed" ? "run.completed" : "run.failed";
    const exitCode = savedResult.status === "completed" ? 0 : 1;

    state.status = savedResult.status;
    state.lastCompletedStep = finalEventType;
    state.updatedAt = utcNow();
    if (savedResult.status !== "completed") {
      state.error =
        savedResult.errors.join("; ") || `Worker ended with status ${savedResult.status}`;
    }
    await saveState(runDir, state);

    const modelUsageNote =
      modelCalls === 0
        ? "No model.responded trace events captured"
        : sawUsage
          ? `${modelCalls} model call(s); inputTokens=${inputTokens}, outputTokens=${outputTokens}, reasoningTokens=${reasoningTokens}`
          : `${modelCalls} model call(s); provider did not report token counts`;

    const summaryMd = renderSummaryMarkdown({
      task,
      result: savedResult,
      state,
      model: cfg.model,
      runDir,
      modelUsageNote,
    });
    await saveSummary(runDir, summaryMd);

    await appendEvent(runDir, {
      eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
      timestamp: utcNow(),
      runId,
      taskId,
      agent: "orchestrator",
      eventType: finalEventType,
      status: state.status,
      metadata: sanitizeMetadata({
        workflowAttempts,
        modelCalls,
        sawUsage,
        inputTokens: sawUsage ? inputTokens : undefined,
        outputTokens: sawUsage ? outputTokens : undefined,
        reasoningTokens: sawUsage ? reasoningTokens : undefined,
      }) as Record<string, unknown>,
    });

    await Promise.allSettled(pendingTraceWrites);

    return {
      runId,
      taskId,
      runDir,
      state,
      task,
      result: savedResult,
      exitCode,
    };
  } catch (err) {
    await Promise.allSettled(pendingTraceWrites);
    const sanitizedError = String(
      sanitizeMetadata(err instanceof Error ? err.message : String(err))
    );

    if (!savedResult) {
      const finishedAt = utcNow();
      const diff = new Date(finishedAt).getTime() - new Date(runStartedAt).getTime();
      const durationMs = Number.isFinite(diff) ? Math.max(0, diff) : 0;
      savedResult = {
        schemaVersion: SCHEMA_VERSION,
        runId,
        taskId,
        agentName: "worker",
        status: "failed",
        startedAt: runStartedAt,
        finishedAt,
        durationMs,
        filesInspected: [],
        filesChanged: [],
        findings: [],
        evidence: [],
        acceptanceCheckPassed: false,
        errors: [sanitizedError],
      };
      try {
        await saveResult(runDir, savedResult);
      } catch {
        // ignore
      }
    }

    state.status = "failed";
    state.lastCompletedStep = "run.failed";
    state.updatedAt = utcNow();
    state.error = sanitizedError;
    try {
      await saveState(runDir, state);
    } catch {
      // ignore
    }

    try {
      const modelUsageNote =
        modelCalls === 0
          ? "No model.responded trace events captured"
          : sawUsage
            ? `${modelCalls} model call(s); inputTokens=${inputTokens}, outputTokens=${outputTokens}, reasoningTokens=${reasoningTokens}`
            : `${modelCalls} model call(s); provider did not report token counts`;

      const summaryMd = renderSummaryMarkdown({
        task,
        result: savedResult,
        state,
        model: cfg.model,
        runDir,
        modelUsageNote,
      });
      await saveSummary(runDir, summaryMd);
    } catch {
      // ignore
    }

    try {
      await appendEvent(runDir, {
        eventId: `evt-${Math.random().toString(36).slice(2, 10)}`,
        timestamp: utcNow(),
        runId,
        taskId,
        agent: "orchestrator",
        eventType: "run.failed",
        status: "failed",
        metadata: sanitizeMetadata({ error: sanitizedError }) as Record<string, unknown>,
      });
    } catch {
      // ignore
    }

    await Promise.allSettled(pendingTraceWrites);

    return {
      runId,
      taskId,
      runDir,
      state,
      task,
      result: savedResult,
      exitCode: 1,
      error: sanitizedError,
    };
  }
}
