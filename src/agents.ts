import fs from "node:fs/promises";
import {
  createOmega,
  agent,
  tool,
  defineTeam,
  createProviderFromModel,
  isRetryableModelError,
  type TraceSink,
} from "@future-agi/omega-core";
import { DEFAULT_ALLOWED_FILES, resolveAllowedPath } from "./contracts.js";

export interface CreateAuditToolsOptions {
  repoRoot: string;
  allowlist?: readonly string[];
  maxFileBytes?: number;
}

export function createReadOnlyAuditTools(options: CreateAuditToolsOptions) {
  const allowlist = options.allowlist ?? DEFAULT_ALLOWED_FILES;
  const maxFileBytes = options.maxFileBytes ?? 65536;

  const listAllowlistedFilesTool = tool({
    name: "list_allowlisted_files",
    description: "List all allowlisted files available for audit inspection.",
    annotations: { readOnly: true },
    execute: async () => {
      return { files: [...allowlist] };
    },
  });

  const readAllowlistedFileTool = tool({
    name: "read_allowlisted_file",
    description: "Read the content of an allowlisted file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
      },
      required: ["file"],
    },
    annotations: { readOnly: true },
    execute: async (input: { file: string }) => {
      const filePath = resolveAllowedPath(options.repoRoot, input.file, allowlist);
      const stat = await fs.stat(filePath);
      if (stat.size > maxFileBytes) {
        throw new Error(`File exceeds maxFileBytes limit: ${stat.size} > ${maxFileBytes}`);
      }
      const content = await fs.readFile(filePath, "utf-8");
      return { file: input.file, content };
    },
  });

  return [listAllowlistedFilesTool, readAllowlistedFileTool];
}

export interface AuditTeamOptions {
  model: string;
  repoRoot: string;
  allowlist?: readonly string[];
  timeoutMs: number;
  traceSink?: TraceSink;
  maxTurns?: number;
}

export function createAuditOmegaSetup(options: AuditTeamOptions) {
  const provider = createProviderFromModel(options.model, {
    timeoutMs: options.timeoutMs,
    totalTimeoutMs: options.timeoutMs,
    retry: false,
  });

  const readOnlyTools = createReadOnlyAuditTools({
    repoRoot: options.repoRoot,
    allowlist: options.allowlist,
  });

  const planner = agent({
    id: "planner",
    name: "Planner",
    model: provider.id,
    tools: readOnlyTools,
    description: "Reads allowlisted files and produces a structured audit task for the Worker.",
    instructions: `Use list_allowlisted_files and read_allowlisted_file only to inspect scope; design a single concrete audit task asking the Worker to verify whether README.md accurately documents the npm scripts in package.json and essential setup instructions; do NOT perform the audit, do NOT invent findings, do NOT modify files; output ONLY a single raw JSON object with no markdown fences and no extra text matching: { "instruction": string, "inputFiles": string[] (subset of allowlist), "acceptanceCheck": string, "constraints": string[] }.`,
  });

  const worker = agent({
    id: "worker",
    name: "Worker",
    model: provider.id,
    tools: readOnlyTools,
    description: "Receives Planner task, reads allowlisted files, compares README.md scripts/setup against package.json, and returns structured findings and evidence.",
    instructions: `Parse and validate the Planner JSON task you received; inspect the listed allowlisted files using read_allowlisted_file; compare documented npm scripts and setup instructions in README.md against package.json scripts and engines; do NOT invent findings and do NOT modify any files (filesChanged must be []); if the Planner task is invalid or unreadable, return status "blocked" with errors explaining why; a completed audit may still report findings; output ONLY a single raw JSON object with no markdown fences and no extra text matching: { "status": "completed" | "failed" | "blocked", "filesInspected": string[] (subset of allowlist), "filesChanged": [], "findings": [{ "severity": "info" | "warning" | "error", "summary": string, "detail": string, "file"?: string }], "evidence": [{ "file": string, "claim": string, "detail": string }], "acceptanceCheckPassed": boolean, "errors": string[] }.`,
  });

  const team = defineTeam({
    id: "nightshift-audit-team",
    name: "NightShift Audit Team",
    agents: [planner, worker],
    handoff: "previous",
    protocol: false,
    description: "Planner creates an allowlisted README audit task and hands it off to Worker.",
  });

  const app = createOmega({
    providers: [provider],
    trace: options.traceSink,
    maxTurns: options.maxTurns ?? 6,
  });

  return {
    app,
    team,
    provider,
    model: provider.id,
    isRetryableModelError,
  };
}
