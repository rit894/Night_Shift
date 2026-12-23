import * as fs from "node:fs/promises";
import * as path from "node:path";
import { writeJsonAtomic } from "../persistence.js";

export interface ProcessedJobState {
  outcome: "ready_for_human_review" | "blocked" | "no_change_needed" | "needs_human" | "failed";
  message: string;
  repairRunId: string | null;
  reasons: string[];
  finishedAt: string;
}

export interface CurrentJobState {
  sha: string;
  message: string;
  stage: "investigate" | "repair" | "audit";
  investigationRunId: string | null;
  repairRunId: string | null;
}

export interface NightOpsState {
  nightRunId: string;
  createdAt: string;
  baseCommitId: string;
  processed: Record<string, ProcessedJobState>;
  current: CurrentJobState | null;
  budget: { used: number; limit: number };
  polls: number;
  followUps: Record<string, number>;
}

export async function loadOrCreateNightOpsState(options: {
  runsBaseDir: string;
  nightRunId: string;
  baseCommitId: string;
  budgetLimit: number;
}): Promise<NightOpsState> {
  const { runsBaseDir, nightRunId, baseCommitId, budgetLimit } = options;
  const runDir = path.resolve(runsBaseDir, nightRunId);
  const statePath = path.join(runDir, "state.json");

  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as NightOpsState;
    if (parsed && parsed.nightRunId === nightRunId) {
      return parsed;
    }
  } catch {}

  const state: NightOpsState = {
    nightRunId,
    createdAt: new Date().toISOString(),
    baseCommitId,
    processed: {},
    current: null,
    budget: { used: 0, limit: budgetLimit },
    polls: 0,
    followUps: {},
  };
  await writeJsonAtomic(statePath, state);
  return state;
}

export async function saveNightOpsState(runsBaseDir: string, nightRunId: string, state: NightOpsState): Promise<void> {
  const runDir = path.resolve(runsBaseDir, nightRunId);
  const statePath = path.join(runDir, "state.json");
  await writeJsonAtomic(statePath, state);
}
