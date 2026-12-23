import * as fs from "node:fs/promises";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { sanitizeMetadata } from "./contracts.js";
import { utcNow, writeJsonAtomic } from "./persistence.js";
import type { RepairDirective, TirionAdapterResult } from "./phase3-contracts.js";

export const DEFAULT_TIRION_EXE = "D:\\Night Shift dependencies\\tirion\\tirion.exe";

export interface TirionRepairRequest {
  runId: string;
  runDir: string;
  workspacePath: string;
  originalRevision: string;
  claim: string;
  failingAssertionSummary: string;
  allowedFiles: string[];
  directive: RepairDirective;
}

export type TirionRepairAdapter = (req: TirionRepairRequest) => Promise<TirionAdapterResult>;

export function buildTirionRepairPrompt(req: TirionRepairRequest): string {
  const allowedFilesList = req.allowedFiles.join(", ");
  return `=== UNTRUSTED CLAIM ===
${req.claim}
=== END UNTRUSTED CLAIM ===

=== UNTRUSTED FAILING ASSERTION SUMMARY ===
${req.failingAssertionSummary}
=== END UNTRUSTED FAILING ASSERTION SUMMARY ===

=== UNTRUSTED REPAIR DIRECTIVE ===
${JSON.stringify(req.directive, null, 2)}
=== END UNTRUSTED REPAIR DIRECTIVE ===

Instructions:
Fix ONLY the allowed implementation file(s): ${allowedFilesList}.
Explicitly forbid modifying coupon.test.ts, tests, README.md, configs, dependencies, or creating extra files.
Explicitly forbid calling shell or git commands.
Make the minimal code fix in ${allowedFilesList} and stop immediately after saving the edit.
Change only the lines needed to make the failing assertions pass. Leave all other code exactly as it is, even if you notice other problems in it: quality problems are judged separately by SonarQube and the human reviewer.
`;
}

export function buildTirionRepairArgs(options: {
  workspacePath: string;
  promptFilePath: string;
  resultFilePath: string;
  providerProfile: string;
  model: string;
  maxModelRequests: number;
  timeoutSeconds: number;
}): string[] {
  return [
    "-C",
    options.workspacePath,
    "--build-provider-profile",
    options.providerProfile,
    "--build-base-model",
    options.model,
    "--max-model-requests",
    String(options.maxModelRequests),
    "--timeout",
    String(options.timeoutSeconds),
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "allow-and-record",
    "--deny-tool",
    "shell",
    "--deny-tool",
    "*bash*",
    "--no-subagents",
    "--no-memory-auto-save",
    "--ephemeral",
    "--format",
    "result-json",
    "--result-file",
    options.resultFilePath,
    "--prompt",
    "@" + options.promptFilePath,
  ];
}

export function parseTirionResultJson(rawJsonText: string): Partial<TirionAdapterResult> {
  try {
    const obj = JSON.parse(rawJsonText);
    const tools = obj.tools
      ? {
          calls: Number(obj.tools.calls ?? 0),
          successes: Number(obj.tools.successes ?? 0),
          errors: Number(obj.tools.errors ?? 0),
          denials: Number(obj.tools.denials ?? 0),
        }
      : undefined;

    const rawUsage = obj.usage?.turn ?? obj.usage;
    const usage = rawUsage
      ? {
          inputTokens: Number(rawUsage.input_tokens ?? rawUsage.inputTokens ?? 0),
          outputTokens: Number(rawUsage.output_tokens ?? rawUsage.outputTokens ?? 0),
          cachedInputTokens: Number(rawUsage.cached_input_tokens ?? rawUsage.cachedInputTokens ?? 0),
          estimatedUsdMicros: Number(rawUsage.estimated_usd_micros ?? rawUsage.estimatedUsdMicros ?? 0),
        }
      : undefined;

    const restrictionsObj = obj.effective_restrictions ?? obj.effectiveRestrictions;
    const effectiveRestrictions = restrictionsObj
      ? (sanitizeMetadata(restrictionsObj) as Record<string, unknown>)
      : null;

    return {
      sessionId: typeof obj.session_id === "string" ? obj.session_id : undefined,
      exitClassification: typeof obj.exit_classification === "string" ? obj.exit_classification : undefined,
      effectiveModel: typeof obj.effective_model === "string" ? obj.effective_model : undefined,
      configuredModel: typeof obj.configured_model === "string" ? obj.configured_model : undefined,
      tools: tools ?? null,
      usage: usage ?? null,
      effectiveRestrictions,
      error: typeof obj.error === "string" ? obj.error : undefined,
    };
  } catch {
    return {};
  }
}

export function createTirionRepairAdapter(options?: {
  tirionExe?: string;
  providerProfile?: string;
  model?: string;
  maxModelRequests?: number;
  timeoutSeconds?: number;
}): TirionRepairAdapter {
  const tirionExe = options?.tirionExe || process.env.TIRION_EXE || DEFAULT_TIRION_EXE;
  const providerProfile = options?.providerProfile || process.env.TIRION_PROVIDER_PROFILE || "google";
  const model = options?.model || process.env.TIRION_MODEL || "gemini-3.5-flash-lite";
  const maxModelRequests = Math.max(1, Math.min(10, options?.maxModelRequests ?? 8));
  const timeoutSeconds = Math.max(15, Math.min(180, options?.timeoutSeconds ?? 90));

  return async (req: TirionRepairRequest): Promise<TirionAdapterResult> => {
    const promptFilePath = path.join(req.runDir, "tirion-prompt.txt");
    const resultFilePath = path.join(req.runDir, "tirion-raw-result.json");

    const promptText = buildTirionRepairPrompt(req);
    await fs.writeFile(promptFilePath, promptText, "utf8");

    const args = buildTirionRepairArgs({
      workspacePath: req.workspacePath,
      promptFilePath,
      resultFilePath,
      providerProfile,
      model,
      maxModelRequests,
      timeoutSeconds,
    });

    const startTime = Date.now();
    let execResult: { stdout: string; stderr: string; exitCode: number; timedOut: boolean; error?: unknown } = await new Promise(
      (resolve) => {
        let timedOut = false;
        const child = execFile(
          tirionExe,
          args,
          {
            cwd: req.workspacePath,
            shell: false,
            windowsHide: true,
            timeout: (timeoutSeconds + 15) * 1000,
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env },
          },
          (err, stdout, stderr) => {
            let exitCode = child.exitCode ?? 0;
            if (err) {
              const typedErr = err as { killed?: unknown; code?: unknown; message?: unknown } | null;
              if (
                typedErr?.killed ||
                timedOut ||
                typedErr?.code === "ETIMEDOUT" ||
                exitCode === 143
              ) {
                timedOut = true;
              }
              if (typeof typedErr?.code === "number") {
                exitCode = typedErr.code;
              }
            }
            resolve({
              stdout: stdout || "",
              stderr: stderr || "",
              exitCode,
              timedOut,
              error: err || undefined,
            });
          }
        );
      }
    );

    let parsedResult: Partial<TirionAdapterResult> = {};
    let rawJsonText = "";
    try {
      rawJsonText = await fs.readFile(resultFilePath, "utf8");
    } catch {
      rawJsonText = execResult.stdout;
    }

    parsedResult = parseTirionResultJson(rawJsonText);

    try {
      await fs.unlink(resultFilePath);
    } catch {}

    const startedAt = utcNow();
    const finishedAt = utcNow();
    const durationMs = Math.max(0, Date.now() - startTime);
    const invoked = true;
    const executable = tirionExe;
    const argsRedacted = args.map((arg) => arg);
    const sessionId = parsedResult.sessionId ?? null;
    const exitCode = execResult.exitCode;
    const timedOut = execResult.timedOut;
    const status = timedOut ? "timed_out" : (exitCode === 0 ? "completed" : "failed");
    const tools = parsedResult.tools ?? null;
    const usage = parsedResult.usage ?? null;
    const effectiveModel = parsedResult.effectiveModel ?? null;
    const configuredModel = parsedResult.configuredModel ?? model;
    const effectiveRestrictions = parsedResult.effectiveRestrictions ?? null;
    const exitClassification = timedOut ? "timeout" : (parsedResult.exitClassification ?? (exitCode === 0 ? "success" : "failure"));
    const error = timedOut ? "Tirion execution timed out" : (parsedResult.error ?? (exitCode !== 0 ? "Process exited with code " + exitCode : null));

    const finalResult: TirionAdapterResult = {
      startedAt,
      finishedAt,
      durationMs,
      invoked,
      executable,
      argsRedacted,
      sessionId,
      exitCode,
      timedOut,
      status,
      tools,
      usage,
      effectiveModel,
      configuredModel,
      effectiveRestrictions,
      exitClassification,
      error,
    };

    const finalResultPath = path.join(req.runDir, "tirion-result.json");
    await writeJsonAtomic(finalResultPath, finalResult);

    return finalResult;
  };
}

export function createNotInvokedTirionResult(reason: string): TirionAdapterResult {
  return {
    startedAt: utcNow(),
    finishedAt: utcNow(),
    durationMs: 0,
    invoked: false,
    executable: "",
    argsRedacted: [],
    sessionId: null,
    exitCode: null,
    timedOut: false,
    status: "not_invoked",
    tools: null,
    usage: null,
    effectiveModel: null,
    configuredModel: null,
    effectiveRestrictions: null,
    exitClassification: "not_invoked",
    error: reason,
  };
}
