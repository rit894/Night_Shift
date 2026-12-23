import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadOrCreateNightOpsState, saveNightOpsState, type NightOpsState } from "./state.js";
import { appendNightOpsEvent } from "./log.js";
import { listCandidateCommits } from "./detect.js";
import { processJob, StopAfterRehearsalError } from "./job.js";
import { renderMorningReport, type ReportJob } from "../report.js";
import { auditRun } from "../auditor.js";
import { chargeBudget, BudgetExhaustedError } from "./budget.js";
import type { RepairStopAfter } from "../phase3-contracts.js";

export interface RunNightOptions {
  nightRunId: string;
  projectRoot: string;
  durationMs: number;
  pollMs: number;
  budgetLimit: number;
  stopAfter?: RepairStopAfter;
  once?: boolean;
  backlogRoot?: string;
  runsBaseDir?: string;
  deps?: any;
}

export async function runNight(options: RunNightOptions): Promise<void> {
  const { nightRunId, projectRoot, durationMs, pollMs, budgetLimit, stopAfter, once, backlogRoot: customBacklogRoot, runsBaseDir: customRunsBaseDir, deps } = options;
  const runsBaseDir = customRunsBaseDir ? path.resolve(customRunsBaseDir) : path.resolve(projectRoot, process.env.NIGHTSHIFT_RUNS_DIR || "runs");
  const sampleRoot = customBacklogRoot ? path.resolve(customBacklogRoot) : path.join(projectRoot, ".sample-backlog");
  const repoDir = path.join(sampleRoot, "repo");

  // Read backlog manifest or sample manifest to get baseCommitId (throw if missing)
  let baseCommitId: string;
  try {
    const manifestRaw = await fs.readFile(path.join(sampleRoot, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw);
    if (!manifest.baseCommitId) {
      throw new Error("Manifest missing baseCommitId");
    }
    baseCommitId = manifest.baseCommitId;
  } catch (err) {
    throw new Error(`Failed to read manifest from ${path.join(sampleRoot, "manifest.json")}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const state = await loadOrCreateNightOpsState({
    runsBaseDir,
    nightRunId,
    baseCommitId,
    budgetLimit,
  });

  const startTime = Date.now();
  const startedAt = state.createdAt;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  const now = deps?.now ?? (() => new Date().toISOString());

  const isResumed = state.polls > 0 || Object.keys(state.processed).length > 0 || state.current !== null;
  if (isResumed) {
    await appendNightOpsEvent(runsBaseDir, nightRunId, "night.resumed", undefined, { nightRunId });
  } else {
    await appendNightOpsEvent(runsBaseDir, nightRunId, "night.started", undefined, { nightRunId });
  }

  let lastPollTime = Date.now();

  while (true) {
    const elapsed = Date.now() - startTime;
    if (elapsed >= durationMs && !once) {
      break;
    }

    state.polls++;
    await saveNightOpsState(runsBaseDir, nightRunId, state);

    const secondsSinceLastPoll = Math.round((Date.now() - lastPollTime) / 1000);
    lastPollTime = Date.now();

    const candidateCommits = await listCandidateCommits(repoDir);
    const processedShas = new Set(Object.keys(state.processed));
    const pendingCommits = candidateCommits.filter((c) => !processedShas.has(c.commitId));

    await appendNightOpsEvent(runsBaseDir, nightRunId, "heartbeat", undefined, {
      poll: state.polls,
      processed: Object.keys(state.processed).length,
      pending: pendingCommits.length,
      budgetUsed: state.budget.used,
      secondsSinceLastPoll,
    });

    try {
      if (state.current) {
        // Resume current
        const sha = state.current.sha;
        const message = state.current.message;
        try {
          await processJob({
            nightRunId,
            repoDir,
            sampleRoot,
            runsBaseDir,
            baseCommitId,
            projectRoot,
            sha,
            message,
            state,
            stopAfter,
            deps,
          });
        } catch (err) {
          if (err instanceof StopAfterRehearsalError) {
            await writeMorningReport({ runsBaseDir, nightRunId, startedAt, state, repoDir });
            return;
          }
          if (err instanceof BudgetExhaustedError) {
            await appendNightOpsEvent(runsBaseDir, nightRunId, "budget.exhausted", undefined, { error: err.message });
          }
        }
      } else if (pendingCommits.length > 0) {
        if (state.budget.used >= state.budget.limit) {
          // Budget exhausted: stop taking model work, keep polling and logging heartbeats
        } else {
          const nextCommit = pendingCommits[0]!;
          try {
            await processJob({
              nightRunId,
              repoDir,
              sampleRoot,
              runsBaseDir,
              baseCommitId,
              projectRoot,
              sha: nextCommit.commitId,
              message: nextCommit.subject,
              state,
              stopAfter,
              deps,
            });
          } catch (err) {
            if (err instanceof StopAfterRehearsalError) {
              await writeMorningReport({ runsBaseDir, nightRunId, startedAt, state, repoDir });
              return;
            }
            if (err instanceof BudgetExhaustedError) {
              await appendNightOpsEvent(runsBaseDir, nightRunId, "budget.exhausted", undefined, { error: err.message });
            }
          }
        }
      } else {
        // Re-audit at most one job whose audit quality check is missing (max 3 follow-ups per sha), else log "idle"
        let reAudited = false;
        for (const [sha, pJob] of Object.entries(state.processed)) {
          const followUpsCount = state.followUps[sha] ?? 0;
          if (followUpsCount < 3 && pJob.repairRunId) {
            const auditPath = path.join(runsBaseDir, pJob.repairRunId, "audit-result.json");
            let needsFollowUp = false;
            try {
              const rawAudit = await fs.readFile(auditPath, "utf8");
              const parsedAudit = JSON.parse(rawAudit);
              if (!parsedAudit.qualityCheck || parsedAudit.qualityCheck.status === "MISSING") {
                needsFollowUp = true;
              }
            } catch {
              needsFollowUp = true;
            }

            if (needsFollowUp) {
              state.followUps[sha] = followUpsCount + 1;
              await saveNightOpsState(runsBaseDir, nightRunId, state);
              await appendNightOpsEvent(runsBaseDir, nightRunId, "job.follow_up", sha, { followUps: state.followUps[sha] });
              try {
                await chargeBudget({ runsBaseDir, nightRunId, kind: "auditorAgent", state });
                const auditorAgentFn = deps?.auditorAgent ?? undefined;
                await auditRun({
                  runDir: path.join(runsBaseDir, pJob.repairRunId),
                  repoDir,
                  baseCommitId,
                  projectRoot,
                  sonarConfig: deps?.sonarConfig,
                  agentRunner: auditorAgentFn,
                  force: true,
                });
              } catch (err) {
                if (err instanceof BudgetExhaustedError) {
                  await appendNightOpsEvent(runsBaseDir, nightRunId, "budget.exhausted", undefined, { error: err.message });
                } else {
                  const message = err instanceof Error ? err.message : String(err);
                  await appendNightOpsEvent(runsBaseDir, nightRunId, "job.follow_up_failed", sha, { error: message });
                }
              }
              reAudited = true;
              break;
            }
          }
        }

        if (!reAudited) {
          await appendNightOpsEvent(runsBaseDir, nightRunId, "idle", undefined, {});
        }
      }
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        await appendNightOpsEvent(runsBaseDir, nightRunId, "budget.exhausted", undefined, { error: err.message });
      }
    }

    await writeMorningReport({ runsBaseDir, nightRunId, startedAt, state, repoDir });

    if (once) {
      break;
    }

    const elapsedAfterPoll = Date.now() - startTime;
    if (elapsedAfterPoll >= durationMs) {
      break;
    }

    await sleep(pollMs);
  }

  await appendNightOpsEvent(runsBaseDir, nightRunId, "night.completed", undefined, { nightRunId });
  await writeMorningReport({ runsBaseDir, nightRunId, startedAt, state, repoDir });
}

async function writeMorningReport(options: {
  runsBaseDir: string;
  nightRunId: string;
  startedAt: string;
  state: NightOpsState;
  repoDir: string;
}): Promise<void> {
  const { runsBaseDir, nightRunId, startedAt, state } = options;
  const runDir = path.resolve(runsBaseDir, nightRunId);
  await fs.mkdir(runDir, { recursive: true });

  const jobs: ReportJob[] = [];
  for (const [sha, p] of Object.entries(state.processed)) {
    let audit: any = null;
    if (p.repairRunId) {
      try {
        const auditRaw = await fs.readFile(path.join(runsBaseDir, p.repairRunId, "audit-result.json"), "utf8");
        audit = JSON.parse(auditRaw);
      } catch {}
    }
    jobs.push({
      sha,
      message: p.message,
      outcome: p.outcome,
      repairRunId: p.repairRunId,
      reasons: p.reasons,
      audit,
    });
  }

  const candidateCommits = await listCandidateCommits(options.repoDir);
  const processedShas = new Set(Object.keys(state.processed));
  const pendingCount = candidateCommits.filter((c) => !processedShas.has(c.commitId)).length;

  const reportText = renderMorningReport({
    nightRunId,
    startedAt,
    generatedAt: new Date().toISOString(),
    jobs,
    pendingCount,
    budget: state.budget,
  });

  await fs.writeFile(path.join(runDir, "report.md"), reportText, "utf8");
}
