import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import {
  SCHEMA_VERSION,
  PlannerTask,
  WorkerResult,
  RunEvent,
  RunState,
  EventType,
  EventStatus,
  sanitizeMetadata,
  validateRunEvent,
} from "./contracts.js";

export function createRunId(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  const hours = String(now.getUTCHours()).padStart(2, "0");
  const minutes = String(now.getUTCMinutes()).padStart(2, "0");
  const seconds = String(now.getUTCSeconds()).padStart(2, "0");
  const timestamp = `${year}${month}${day}_${hours}${minutes}${seconds}`;
  const hex = crypto.randomBytes(4).toString("hex");
  return `run_${timestamp}_${hex}`;
}

export function createTaskId(): string {
  const hex = crypto.randomBytes(4).toString("hex");
  return `task_${hex}`;
}

export function createEventId(): string {
  const hex = crypto.randomBytes(4).toString("hex");
  return `evt_${hex}`;
}

export function utcNow(): string {
  return new Date().toISOString();
}

export function getRunDir(runsBaseDir: string, runId: string): string {
  if (
    !runId ||
    typeof runId !== "string" ||
    runId.includes("/") ||
    runId.includes("\\") ||
    runId.includes("..") ||
    runId.includes("\0")
  ) {
    throw new Error(`Invalid runId: ${runId}`);
  }
  const resolved = path.resolve(runsBaseDir, runId);
  const resolvedBase = path.resolve(runsBaseDir);
  const rel = path.relative(resolvedBase, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path traversal detected for runId: ${runId}`);
  }
  return resolved;
}

export async function ensureNewRunDir(runsBaseDir: string, runId: string): Promise<string> {
  await fs.mkdir(runsBaseDir, { recursive: true });
  const runDir = getRunDir(runsBaseDir, runId);
  try {
    await fs.mkdir(runDir, { recursive: false });
  } catch (err: any) {
    if (err && err.code === "EEXIST") {
      throw new Error(`Run directory already exists: ${runDir}`);
    }
    throw err;
  }
  return runDir;
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const jsonContent = JSON.stringify(data, null, 2) + "\n";
  
  let fileHandle;
  try {
    fileHandle = await fs.open(tmpPath, "w");
    await fileHandle.writeFile(jsonContent, "utf-8");
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = undefined;

    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (fileHandle) {
      try {
        await fileHandle.close();
      } catch {}
    }
    try {
      await fs.unlink(tmpPath);
    } catch {}
    throw err;
  }
}

export async function saveTask(runDir: string, task: PlannerTask): Promise<string> {
  const filePath = path.join(runDir, "task.json");
  await writeJsonAtomic(filePath, task);
  return filePath;
}

export async function saveResult(runDir: string, result: WorkerResult): Promise<string> {
  const filePath = path.join(runDir, "result.json");
  await writeJsonAtomic(filePath, result);
  return filePath;
}

export async function saveState(runDir: string, state: RunState): Promise<string> {
  const filePath = path.join(runDir, "state.json");
  await writeJsonAtomic(filePath, state);
  return filePath;
}

export async function appendEvent(
  runDir: string,
  input: {
    eventId?: string;
    timestamp?: string;
    runId: string;
    taskId: string;
    agent: string;
    eventType: EventType;
    status: EventStatus;
    durationMs?: number;
    metadata?: Record<string, unknown>;
  }
): Promise<RunEvent> {
  const eventId = input.eventId ?? createEventId();
  const timestamp = input.timestamp ?? utcNow();
  const sanitizedMeta = input.metadata ? (sanitizeMetadata(input.metadata) as Record<string, unknown>) : undefined;

  const event: RunEvent = {
    schemaVersion: SCHEMA_VERSION,
    eventId,
    timestamp,
    runId: input.runId,
    taskId: input.taskId,
    agent: input.agent,
    eventType: input.eventType,
    status: input.status,
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    ...(sanitizedMeta !== undefined ? { metadata: sanitizedMeta } : {}),
  };

  const check = validateRunEvent(event);
  if (!check.ok) throw new Error("Invalid RunEvent: " + check.errors.join("; "));

  const eventsPath = path.join(runDir, "events.jsonl");
  await fs.mkdir(runDir, { recursive: true });
  const line = JSON.stringify(event) + "\n";
  await fs.appendFile(eventsPath, line, "utf-8");

  return event;
}

export function renderSummaryMarkdown(params: {
  task: PlannerTask | null;
  result: WorkerResult | null;
  state: RunState;
  model: string;
  runDir: string;
  modelUsageNote?: string;
}): string {
  const { task, result, state, model, runDir, modelUsageNote } = params;

  const runId = state.runId;
  const taskId = task?.taskId ?? state.taskId ?? "N/A";
  const status = state.status;
  const timestamps = {
    updatedAt: state.updatedAt,
    lastCompletedStep: state.lastCompletedStep,
    error: state.error,
  };

  const filesInspected = result?.filesInspected ?? [];
  const filesChanged = result?.filesChanged ?? [];
  const acceptanceCheckPassed = result?.acceptanceCheckPassed ?? false;
  const findings = result?.findings ?? [];
  const evidence = result?.evidence ?? [];
  const errors = result?.errors ?? [];

  let markdown = `# Run Summary: ${runId}\n\n`;
  markdown += `## Overview\n`;
  markdown += `- **Run ID:** \`${runId}\`\n`;
  markdown += `- **Task ID:** \`${taskId}\`\n`;
  markdown += `- **Status:** \`${status}\`\n`;
  markdown += `- **Model:** \`${model}\`\n`;
  markdown += `- **Run Directory:** \`${runDir}\`\n`;
  if (modelUsageNote) {
    markdown += `- **Model Usage Note:** ${modelUsageNote}\n`;
  }
  markdown += `- **Updated At:** ${timestamps.updatedAt}\n`;
  markdown += `- **Last Completed Step:** ${timestamps.lastCompletedStep}\n`;
  if (timestamps.error) {
    markdown += `- **Error:** ${timestamps.error}\n`;
  }
  if (result?.startedAt) {
    markdown += `- **Started At:** ${result.startedAt}\n`;
  }
  if (result?.finishedAt) {
    markdown += `- **Finished At:** ${result.finishedAt}\n`;
  }
  if (result?.durationMs !== undefined) {
    markdown += `- **Duration (ms):** ${result.durationMs}\n`;
  }
  markdown += `\n`;

  markdown += `## Task Details\n`;
  if (task) {
    markdown += `- **Instruction:** ${task.instruction}\n`;
    if (task.inputFiles && task.inputFiles.length > 0) {
      markdown += `- **Input Files:** ${task.inputFiles.join(", ")}\n`;
    }
    if (task.acceptanceCheck) {
      markdown += `- **Acceptance Check:** ${task.acceptanceCheck}\n`;
    }
    if (task.constraints && task.constraints.length > 0) {
      markdown += `- **Constraints:** ${task.constraints.join("; ")}\n`;
    }
  } else {
    markdown += `*No task payload recorded.*\n`;
  }
  markdown += `\n`;

  markdown += `## Execution Results\n`;
  markdown += `- **Acceptance Check Passed:** \`${acceptanceCheckPassed}\`\n`;
  
  markdown += `### Files Inspected\n`;
  if (filesInspected.length > 0) {
    for (const f of filesInspected) {
      markdown += `- \`${f}\`\n`;
    }
  } else {
    markdown += `*None*\n`;
  }
  markdown += `\n`;

  markdown += `### Files Changed\n`;
  if (filesChanged.length > 0) {
    for (const f of filesChanged) {
      markdown += `- \`${f}\`\n`;
    }
  } else {
    markdown += `*None*\n`;
  }
  markdown += `\n`;

  markdown += `### Findings\n`;
  if (findings.length > 0) {
    for (const item of findings) {
      markdown += `- **[${item.severity}]** ${item.summary}${item.file ? " (`" + item.file + "`)" : ""}: ${item.detail}\n`;
    }
  } else {
    markdown += `*None*\n`;
  }
  markdown += `\n`;

  markdown += `### Evidence\n`;
  if (evidence.length > 0) {
    for (const ev of evidence) {
      markdown += `- **${ev.claim}** (\`${ev.file}\`): ${ev.detail}\n`;
    }
  } else {
    markdown += `*None*\n`;
  }
  markdown += `\n`;

  markdown += `### Errors\n`;
  if (errors.length > 0) {
    for (const err of errors) {
      markdown += `- \`${err}\`\n`;
    }
  } else {
    markdown += `*None*\n`;
  }
  markdown += `\n`;

  if (status === "failed" || status === "blocked") {
    markdown += `## Honest Note on Failure / Block\n`;
    markdown += `The run concluded with status **${status}**. Please review the errors and evidence above for details on what prevented successful completion.\n\n`;
  }

  return markdown;
}

export async function saveSummary(runDir: string, markdown: string): Promise<string> {
  const filePath = path.join(runDir, "summary.md");
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  
  let fileHandle;
  try {
    fileHandle = await fs.open(tmpPath, "w");
    await fileHandle.writeFile(markdown, "utf-8");
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = undefined;

    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (fileHandle) {
      try {
        await fileHandle.close();
      } catch {}
    }
    try {
      await fs.unlink(tmpPath);
    } catch {}
    throw err;
  }
  return filePath;
}
