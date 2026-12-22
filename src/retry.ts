export interface WorkflowOutputLike {
  status: string;
  steps?: ReadonlyArray<{
    nodeId?: string;
    kind?: string;
    status?: string;
    error?: string;
    startedAt?: string;
    endedAt?: string;
    input?: unknown;
    output?: unknown;
  }>;
  output?: unknown;
}

export function extractFailedStepError(output: WorkflowOutputLike): string {
  if (output.steps && Array.isArray(output.steps)) {
    for (const step of output.steps) {
      if (step.status === "failed" && typeof step.error === "string" && step.error.trim() !== "") {
        const msg = step.error;
        return msg.length > 500 ? msg.slice(0, 500) : msg;
      }
    }
  }
  if (output.output !== null && typeof output.output === "object" && output.output !== undefined) {
    const outObj = output.output as Record<string, unknown>;
    if (typeof outObj["error"] === "string" && outObj["error"].trim() !== "") {
      const msg = outObj["error"];
      return msg.length > 500 ? msg.slice(0, 500) : msg;
    }
  }
  const fallback = "Workflow ended with status " + output.status + " (no step error reported)";
  return fallback.length > 500 ? fallback.slice(0, 500) : fallback;
}

export function isTransientWorkflowError(message: string): boolean {
  const lower = message.toLowerCase();
  const transientPatterns = [
    "stream ended before",
    "finish_reason",
    "[done]",
    "incomplete",
    "econnreset",
    "etimedout",
    "socket hang up",
    "fetch failed",
    "network",
    "timed out",
    "timeout",
    "429",
    "500",
    "502",
    "503",
    "504",
    "overloaded",
    "high demand",
    "unavailable",
    "rate limit",
  ];
  return transientPatterns.some((p) => lower.includes(p));
}

export function shouldRetryWorkflowResult(output: WorkflowOutputLike): boolean {
  if (output.status !== "failed") {
    return false;
  }
  const errText = extractFailedStepError(output);
  if (!isTransientWorkflowError(errText)) {
    return false;
  }
  if (output.steps && Array.isArray(output.steps)) {
    for (const step of output.steps) {
      if (step.kind === "agent" && step.status === "succeeded") {
        return false;
      }
    }
  }
  return true;
}

export interface RetryAttemptInfo {
  attempt: number;
  reason: string;
}

export async function runWorkflowWithRetry(
  run: () => Promise<WorkflowOutputLike>,
  options: {
    maxRetries: number;
    isRetryableThrown: (err: unknown) => boolean;
    onRetry: (info: RetryAttemptInfo) => Promise<void> | void;
    sleep?: (ms: number) => Promise<void>;
    delayMs?: number;
  }
): Promise<{ output: WorkflowOutputLike; attempts: number }> {
  const maxRetries = Math.max(0, Math.min(1, options.maxRetries));
  const sleep = options.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  const delayMs = options.delayMs ?? 2000;

  let attempts = 0;
  while (true) {
    attempts++;
    let result: WorkflowOutputLike;
    try {
      result = await run();
    } catch (err) {
      if (attempts <= maxRetries && options.isRetryableThrown(err)) {
        const reason = err instanceof Error ? err.message : String(err);
        await options.onRetry({ attempt: attempts, reason });
        await sleep(delayMs);
        continue;
      }
      throw err;
    }

    if (shouldRetryWorkflowResult(result) && attempts <= maxRetries) {
      const reason = extractFailedStepError(result);
      await options.onRetry({ attempt: attempts, reason });
      await sleep(delayMs);
      continue;
    }

    return { output: result, attempts };
  }
}
