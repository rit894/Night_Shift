import * as crypto from "node:crypto";
import * as path from "node:path";
import {
  agent,
  createOmega,
  createProviderFromModel,
  isRetryableModelError,
  type TraceEvent,
  type TraceSink,
  type RunOutput,
} from "@future-agi/omega-core";
import { SCHEMA_VERSION, sanitizeMetadata } from "./contracts.js";
import {
  createRunId,
  utcNow,
  ensureNewRunDir,
  saveState,
  writeJsonAtomic,
  appendEvent,
  saveSummary,
} from "./persistence.js";
import { inspectCommit, type CommitSnapshot } from "./git-inspector.js";
import { isTransientWorkflowError } from "./retry.js";
import {
  INVESTIGATION_SCHEMA_VERSION,
  INVESTIGATOR_INSTRUCTIONS,
  buildInvestigatorInput,
  validateInvestigationDraft,
  validateCommitInvestigation,
  reconcileClassification,
  isEditEligible,
  renderInvestigationSummary,
  type CommitInvestigation,
} from "./investigation.js";
import { extractJsonObject, extractStepText } from "./workflow.js";

export interface InvestigatorConfig {
  repoRoot: string;
  runsBaseDir: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  maxDiffBytes?: number;
}

export function loadInvestigatorConfig(): InvestigatorConfig {
  const runsBaseDir = process.env.NIGHTSHIFT_RUNS_DIR || "runs";
  const model = process.env.OMEGA_MODEL || "google:gemini-3.5-flash-lite";

  const timeoutEnv = process.env.OMEGA_TIMEOUT_MS;
  let timeoutMs = 60000;
  if (timeoutEnv) {
    const parsed = Number.parseInt(timeoutEnv, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      timeoutMs = parsed;
    }
  }

  const retriesEnv = process.env.OMEGA_MAX_RETRIES;
  let maxRetries = 1;
  if (retriesEnv) {
    const parsed = Number.parseInt(retriesEnv, 10);
    if (Number.isInteger(parsed)) {
      maxRetries = Math.max(0, Math.min(1, parsed));
    }
  }

  if (model.startsWith("google:") || model.startsWith("gemini:")) {
    if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
      throw new Error("Missing GEMINI_API_KEY or GOOGLE_API_KEY environment variable for Gemini model");
    }
  }

  return {
    repoRoot: process.cwd(),
    runsBaseDir,
    model,
    timeoutMs,
    maxRetries,
  };
}

export interface InvestigatorAgentRunnerResult {
  rawOutput: unknown;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
  };
  truncated?: boolean;
  model?: string;
  modelCalls: number;
}

export type InvestigatorAgentRunner = (
  input: string,
  context: {
    model: string;
    timeoutMs: number;
    onModelEvent: (evt: {
      agent: string;
      omegaRunId?: string;
      model?: string;
      usage?: Record<string, unknown>;
    }) => void;
  }
) => Promise<InvestigatorAgentRunnerResult>;

const INVESTIGATION_DRAFT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["claim", "claimQuote", "testable", "ambiguityReasons", "evidence"],
  properties: {
    claim: { type: ["string", "null"] },
    claimQuote: { type: ["string", "null"] },
    testable: { type: "boolean" },
    ambiguityReasons: { type: "array", items: { type: "string" } },
    evidence: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "detail"],
        properties: {
          file: { type: "string" },
          detail: { type: "string" },
        },
      },
    },
  },
};

export function createOmegaInvestigatorRunner(): InvestigatorAgentRunner {
  return async (input, context) => {
    let modelCalls = 0;
    const provider = createProviderFromModel(context.model, {
      timeoutMs: context.timeoutMs,
      totalTimeoutMs: context.timeoutMs,
      retry: false,
    });

    const investigatorAgent = agent({
      id: "investigator",
      name: "Investigator",
      model: provider.id,
      tools: [],
      output: { schema: INVESTIGATION_DRAFT_SCHEMA },
      description:
        "Classifies untrusted commit message and diff into a grounded testable claim or flags ambiguity for review.",
      instructions: INVESTIGATOR_INSTRUCTIONS,
    });

    const traceSink: TraceSink = {
      record(event: TraceEvent) {
        if (event.kind === "model.responded") {
          modelCalls++;
          const data = event.data as Record<string, unknown> | undefined;
          const usageRaw = data?.["usage"];
          const usage = usageRaw && typeof usageRaw === "object" ? (usageRaw as Record<string, unknown>) : undefined;
          const modelVal = typeof data?.["model"] === "string" ? data["model"] : context.model;
          context.onModelEvent({
            agent: "investigator",
            omegaRunId: event.runId,
            model: modelVal,
            usage,
          });
        }
      },
    };

    const app = createOmega({
      providers: [provider],
      agents: [investigatorAgent],
      defaultAgent: "investigator",
      trace: traceSink,
      maxTurns: 2,
    });

    const structured = await app.runJson(input, {
      signal: AbortSignal.timeout(context.timeoutMs),
      output: INVESTIGATION_DRAFT_SCHEMA,
      maxRepairs: 1,
    });
    const output: RunOutput = structured.run;

    const effectiveModelCalls = modelCalls;

    return {
      rawOutput: JSON.stringify(structured.json),
      usage: output.usage
        ? {
            inputTokens: output.usage.inputTokens,
            outputTokens: output.usage.outputTokens,
            reasoningTokens: output.usage.reasoningTokens,
            totalTokens: output.usage.totalTokens,
          }
        : undefined,
      truncated: Boolean(output.truncated || output.outputTruncation),
      model: provider.id,
      modelCalls: effectiveModelCalls,
    };
  };
}

export interface InvestigateCommitOutcome {
  runId: string;
  investigationId: string;
  runDir: string;
  status: "completed" | "failed";
  investigation: CommitInvestigation | null;
  exitCode: number;
  error?: string;
}

export async function runCommitInvestigation(options: {
  ref: string;
  config?: InvestigatorConfig;
  runner?: InvestigatorAgentRunner;
  inspect?: (opts: { repoRoot: string; ref: string; maxDiffBytes?: number }) => Promise<CommitSnapshot>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<InvestigateCommitOutcome> {
  function sanitizeText(s: string): string {
    const res = sanitizeMetadata(s);
    return typeof res === "string" ? res : String(res ?? "");
  }

  function createInvestigationId(): string {
    return "inv_" + crypto.randomBytes(4).toString("hex");
  }

  const cfg = options.config ?? loadInvestigatorConfig();
  const runId = createRunId();
  const investigationId = createInvestigationId();
  const runDir = await ensureNewRunDir(cfg.runsBaseDir, runId);
  const sleepFn = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const pendingWrites: Promise<unknown>[] = [];

  await saveState(runDir, {
    schemaVersion: SCHEMA_VERSION,
    runId,
    taskId: investigationId,
    updatedAt: utcNow(),
    model: cfg.model,
    status: "running",
    lastCompletedStep: "run.started",
  });

  pendingWrites.push(
    appendEvent(runDir, {
      runId,
      taskId: investigationId,
      agent: "orchestrator",
      eventType: "run.started",
      status: "started",
      timestamp: utcNow(),
      metadata: {
        ref: options.ref,
        model: cfg.model,
        mode: "commit-investigation",
      },
    })
  );

  try {
    const inspectFn = options.inspect ?? inspectCommit;
    const snapshot = await inspectFn({
      repoRoot: cfg.repoRoot,
      ref: options.ref,
      maxDiffBytes: cfg.maxDiffBytes,
    });

    const safeSubject = sanitizeText(snapshot.subject);
    const safeMessage = sanitizeText(snapshot.commitMessage);

    const promptInput = buildInvestigatorInput({
      ref: snapshot.ref,
      commitId: snapshot.commitId,
      commitMessage: snapshot.commitMessage,
      changedFiles: snapshot.changedFiles,
      diffText: snapshot.diffText,
      diffTruncated: snapshot.diffTruncated,
    });

    const runner = options.runner ?? createOmegaInvestigatorRunner();
    const maxRetriesAllowed = Math.max(0, Math.min(1, cfg.maxRetries));

    let attempts = 0;
    let runnerResult: InvestigatorAgentRunnerResult | null = null;
    let lastError: unknown = null;
    let sawUsage = false;
    let lastUsage: Record<string, unknown> | undefined;
    let modelCalls = 0;

    while (attempts <= maxRetriesAllowed) {
      attempts++;
      try {
        runnerResult = await runner(promptInput, {
          model: cfg.model,
          timeoutMs: cfg.timeoutMs,
          onModelEvent: (evt) => {
            modelCalls++;
            if (evt.usage) {
              sawUsage = true;
              lastUsage = evt.usage;
            }
            pendingWrites.push(
              appendEvent(runDir, {
                runId,
                taskId: investigationId,
                agent: evt.agent,
                eventType: "agent.model_call",
                status: "info",
                timestamp: utcNow(),
                metadata: {
                  omegaRunId: evt.omegaRunId,
                  model: evt.model,
                  usage: evt.usage,
                },
              })
            );
          },
        });
        break;
      } catch (err) {
        lastError = err;
        const errMessage = err instanceof Error ? err.message : String(err);
        const retryable = isRetryableModelError(err) || isTransientWorkflowError(errMessage);
        if (retryable && attempts <= maxRetriesAllowed) {
          pendingWrites.push(
            appendEvent(runDir, {
              runId,
              taskId: investigationId,
              agent: "orchestrator",
              eventType: "agent.retry",
              status: "info",
              timestamp: utcNow(),
              metadata: {
                attempt: attempts,
                reason: sanitizeText(errMessage),
              },
            })
          );
          await sleepFn(2000);
        } else {
          throw err;
        }
      }
    }

    if (!runnerResult) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "Unknown runner failure"));
    }

    await Promise.allSettled(pendingWrites);

    if (runnerResult.truncated) {
      throw new Error("Investigator model output was truncated and cannot be trusted");
    }

    const stepText = extractStepText(runnerResult.rawOutput);
    const jsonObj = extractJsonObject(stepText);
    const draftCheck = validateInvestigationDraft(jsonObj);

    if (!draftCheck.ok) {
      throw new Error("Invalid InvestigationDraft: " + draftCheck.errors.join("; "));
    }

    const reconciled = reconcileClassification({
      draft: draftCheck.value,
      changedFiles: snapshot.changedFiles,
      commitMessage: snapshot.commitMessage,
      diffText: snapshot.diffText,
    });

    const investigation: CommitInvestigation = {
      schemaVersion: INVESTIGATION_SCHEMA_VERSION,
      runId,
      investigationId,
      createdAt: utcNow(),
      ref: snapshot.ref,
      commitId: snapshot.commitId,
      shortId: snapshot.shortId,
      subject: safeSubject,
      commitMessage: safeMessage,
      changedFiles: snapshot.changedFiles,
      diffBytes: snapshot.diffBytes,
      diffTruncated: snapshot.diffTruncated,
      diffSha256: snapshot.diffSha256,
      claim: reconciled.claim,
      claimQuote: reconciled.claimQuote,
      claimGrounded: reconciled.claimGrounded,
      testable: reconciled.testable,
      ambiguityReasons: reconciled.ambiguityReasons,
      reviewRequired: !reconciled.testable,
      editEligible: reconciled.testable && reconciled.claimGrounded && reconciled.claim !== null,
      evidence: reconciled.evidence,
      notes: reconciled.notes,
      classifiedBy: {
        model: runnerResult.model ?? cfg.model,
        deterministicGuardApplied: reconciled.deterministicGuardApplied,
      },
    };

    if (investigation.editEligible !== isEditEligible(investigation)) {
      throw new Error("Consistency check failed: editEligible does not match isEditEligible");
    }

    const invCheck = validateCommitInvestigation(investigation, { runId, commitId: snapshot.commitId });
    if (!invCheck.ok) {
      throw new Error("Invalid CommitInvestigation: " + invCheck.errors.join("; "));
    }

    await writeJsonAtomic(path.join(runDir, "investigation.json"), investigation);

    await appendEvent(runDir, {
      runId,
      taskId: investigationId,
      agent: "investigator",
      eventType: "result.saved",
      status: "completed",
      timestamp: utcNow(),
      metadata: {
        commitId: investigation.commitId,
        testable: investigation.testable,
        reviewRequired: investigation.reviewRequired,
        editEligible: investigation.editEligible,
        claimGrounded: investigation.claimGrounded,
        deterministicGuardApplied: investigation.classifiedBy.deterministicGuardApplied,
      },
    });

    let modelUsageNote = "provider did not report token counts";
    const usageObj = runnerResult.usage;
    sawUsage = Boolean(usageObj && (usageObj.inputTokens !== undefined || usageObj.outputTokens !== undefined));
    const effectiveModelCalls = runnerResult.modelCalls || modelCalls;

    if (usageObj && (usageObj.inputTokens !== undefined || usageObj.outputTokens !== undefined)) {
      const parts: string[] = [];
      if (usageObj.inputTokens !== undefined) parts.push(`inputTokens=${usageObj.inputTokens}`);
      if (usageObj.outputTokens !== undefined) parts.push(`outputTokens=${usageObj.outputTokens}`);
      if (usageObj.reasoningTokens !== undefined) parts.push(`reasoningTokens=${usageObj.reasoningTokens}`);
      if (usageObj.totalTokens !== undefined) parts.push(`totalTokens=${usageObj.totalTokens}`);
      modelUsageNote = `${effectiveModelCalls} model call(s); ${parts.join(", ")}`;
    } else {
      modelUsageNote = `${effectiveModelCalls} model call(s); provider did not report token counts`;
    }

    await saveState(runDir, {
      schemaVersion: SCHEMA_VERSION,
      runId,
      taskId: investigationId,
      updatedAt: utcNow(),
      model: cfg.model,
      status: "completed",
      lastCompletedStep: "run.completed",
    });

    const summaryMd = renderInvestigationSummary(investigation, {
      runDir,
      modelUsageNote,
    });
    await saveSummary(runDir, summaryMd);

    const eventMeta: Record<string, unknown> = {
      attempts,
      modelCalls: effectiveModelCalls,
      sawUsage,
      commitId: investigation.commitId,
      testable: investigation.testable,
      reviewRequired: investigation.reviewRequired,
      editEligible: investigation.editEligible,
    };
    if (usageObj?.inputTokens !== undefined) eventMeta["inputTokens"] = usageObj.inputTokens;
    if (usageObj?.outputTokens !== undefined) eventMeta["outputTokens"] = usageObj.outputTokens;
    if (usageObj?.reasoningTokens !== undefined) eventMeta["reasoningTokens"] = usageObj.reasoningTokens;
    if (usageObj?.totalTokens !== undefined) eventMeta["totalTokens"] = usageObj.totalTokens;

    await appendEvent(runDir, {
      runId,
      taskId: investigationId,
      agent: "orchestrator",
      eventType: "run.completed",
      status: "completed",
      timestamp: utcNow(),
      metadata: eventMeta,
    });

    return {
      runId,
      investigationId,
      runDir,
      status: "completed",
      investigation,
      exitCode: 0,
    };
  } catch (err) {
    await Promise.allSettled(pendingWrites);
    const errMessage = err instanceof Error ? err.message : String(err);
    const sanitizedError = sanitizeText(errMessage);

    await saveState(runDir, {
      schemaVersion: SCHEMA_VERSION,
      runId,
      taskId: investigationId,
      updatedAt: utcNow(),
      model: cfg.model,
      status: "failed",
      lastCompletedStep: "run.failed",
      error: sanitizedError,
    });

    const failSummary = `# Investigation Failed\n\n- Run ID: \`${runId}\`\n- Investigation ID: \`${investigationId}\`\n- Status: failed\n- Error: ${sanitizedError}\n`;
    await saveSummary(runDir, failSummary);

    await appendEvent(runDir, {
      runId,
      taskId: investigationId,
      agent: "orchestrator",
      eventType: "run.failed",
      status: "failed",
      timestamp: utcNow(),
      metadata: {
        error: sanitizedError,
      },
    });

    return {
      runId,
      investigationId,
      runDir,
      status: "failed",
      investigation: null,
      exitCode: 1,
      error: sanitizedError,
    };
  }
}
