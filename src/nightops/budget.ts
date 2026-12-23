import { loadOrCreateNightOpsState, saveNightOpsState, type NightOpsState } from "./state.js";
import { appendNightOpsEvent } from "./log.js";

export class BudgetExhaustedError extends Error {
  constructor(message = "Budget exhausted") {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

const COST_MAP: Record<string, number> = {
  investigate: 2,
  repairWorker: 2,
  tirion: 8,
  auditorAgent: 2,
};

export async function chargeBudget(options: {
  runsBaseDir: string;
  nightRunId: string;
  kind: "investigate" | "repairWorker" | "tirion" | "auditorAgent";
  state: NightOpsState;
}): Promise<void> {
  const { runsBaseDir, nightRunId, kind, state } = options;
  const cost = COST_MAP[kind] ?? 2;

  if (state.budget.used + cost > state.budget.limit) {
    await appendNightOpsEvent(runsBaseDir, nightRunId, "budget.exhausted", undefined, { kind, cost, used: state.budget.used, limit: state.budget.limit });
    throw new BudgetExhaustedError(`Budget exhausted for ${kind} (cost ${cost}, used ${state.budget.used}/${state.budget.limit})`);
  }

  state.budget.used += cost;
  await saveNightOpsState(runsBaseDir, nightRunId, state);
  await appendNightOpsEvent(runsBaseDir, nightRunId, "budget.charged", undefined, { kind, cost, used: state.budget.used, limit: state.budget.limit });
}
