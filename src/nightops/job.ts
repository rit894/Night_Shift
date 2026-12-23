import * as fs from "node:fs/promises";
import * as path from "node:path";
import { runCommitInvestigation } from "../investigator.js";
import { runCouponTestsForRevision, type CouponTestResults } from "../sample-repo.js";
import { evaluateRepairEligibility } from "../phase2.js";
import type { OmegaRepairWorker } from "../phase3-omega.js";
import type { TirionRepairAdapter } from "../phase3-tirion.js";
import { createOmegaAuditorRunner, type AuditorAgentRunner } from "../auditor-agent.js";
import type { SonarConfig } from "../sonar.js";
import { runRepairWorkflow, resumeRepairWorkflow } from "../phase3.js";
import { auditRun } from "../auditor.js";
import { chargeBudget, BudgetExhaustedError } from "./budget.js";
import { withBackoff } from "./backoff.js";
import { isTransientWorkflowError } from "../retry.js";
import { appendNightOpsEvent } from "./log.js";
import { saveNightOpsState, type NightOpsState } from "./state.js";
import type { RepairStopAfter } from "../phase3-contracts.js";
import { createRunId } from "../persistence.js";

export interface JobDependencies {
  investigate?: typeof runCommitInvestigation;
  omegaWorker?: OmegaRepairWorker;
  tirionAdapter?: TirionRepairAdapter;
  auditorAgent?: AuditorAgentRunner;
  sonarConfig?: SonarConfig | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => string;
}

export async function processJob(options: {
  nightRunId: string;
  repoDir: string;
  sampleRoot: string;
  runsBaseDir: string;
  baseCommitId: string;
  projectRoot: string;
  sha: string;
  message: string;
  state: NightOpsState;
  stopAfter?: RepairStopAfter;
  deps?: JobDependencies;
}): Promise<void> {
  const { nightRunId, repoDir, sampleRoot, runsBaseDir, baseCommitId, projectRoot, sha, message, state, stopAfter, deps } = options;
  const investigateFn = deps?.investigate ?? runCommitInvestigation;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));

  if (!state.current || state.current.sha !== sha) {
    state.current = {
      sha,
      message,
      stage: "investigate",
      investigationRunId: null,
      repairRunId: null,
    };
    await saveNightOpsState(runsBaseDir, nightRunId, state);
    await appendNightOpsEvent(runsBaseDir, nightRunId, "job.investigate", sha, { status: "started" });
  }

  try {
    let investigation;
    if (state.current.stage === "investigate") {
      await chargeBudget({ runsBaseDir, nightRunId, kind: "investigate", state });

      const invOutcome = await withBackoff(
        async () => {
          const res = await investigateFn({
            ref: sha,
            config: {
              repoRoot: repoDir,
              runsBaseDir,
              model: process.env.OMEGA_MODEL || "google:gemini-3.5-flash-lite",
              timeoutMs: 60000,
              maxRetries: 1,
            },
          });
          if (res.status === "failed") {
            const errStr = res.error || "Investigation failed";
            if (isTransientWorkflowError(errStr)) {
              throw new Error(errStr);
            }
          }
          return res;
        },
        {
          isTransient: (err) => isTransientWorkflowError(err instanceof Error ? err.message : String(err)),
          sleep,
        }
      );

      if (invOutcome.status !== "completed" || !invOutcome.investigation) {
        throw new Error(`Investigation did not complete successfully for ${sha}: ${invOutcome.error ?? invOutcome.status}`);
      }

      investigation = invOutcome.investigation;
      state.current.investigationRunId = investigation.runId;
      await saveNightOpsState(runsBaseDir, nightRunId, state);
      await appendNightOpsEvent(runsBaseDir, nightRunId, "job.investigate", sha, { status: "completed", investigationRunId: investigation.runId });

      // Boundary tests
      await appendNightOpsEvent(runsBaseDir, nightRunId, "job.boundary_tests", sha, { status: "started" });
      const testResults = await runCouponTestsForRevision({
        repoDir,
        ref: sha,
        baseCommitId,
        projectRoot,
      });
      await appendNightOpsEvent(runsBaseDir, nightRunId, "job.boundary_tests", sha, { status: "completed", failedCount: testResults.failedCount });

      // Build repair input
      const repairInput = evaluateRepairEligibility({
        investigation,
        testResults,
      });

      if (!repairInput.repairEligible) {
        const outcome = (investigation.testable && investigation.claimGrounded && testResults.failedCount === 0) ? "no_change_needed" : "needs_human";
        state.processed[sha] = {
          outcome,
          message,
          repairRunId: null,
          reasons: repairInput.reasons,
          finishedAt: new Date().toISOString(),
        };
        state.current = null;
        await saveNightOpsState(runsBaseDir, nightRunId, state);
        await appendNightOpsEvent(runsBaseDir, nightRunId, "job.skipped", sha, { outcome, reasons: repairInput.reasons });
        return;
      }

      // Eligible for repair
      // The inputs file must be written BEFORE state.current.stage is set to "repair" and saved.
      const inputsDir = path.join(runsBaseDir, nightRunId, "inputs");
      await fs.mkdir(inputsDir, { recursive: true });
      await fs.writeFile(path.join(inputsDir, `${sha}.json`), JSON.stringify(repairInput, null, 2), "utf8");

      state.current.stage = "repair";
      await saveNightOpsState(runsBaseDir, nightRunId, state);
    }

    if (state.current.stage === "repair" || state.current.stage === "audit") {
      let targetRepairRunId = state.current.repairRunId;
      if (!targetRepairRunId) {
        targetRepairRunId = createRunId();
        state.current.repairRunId = targetRepairRunId;
        await saveNightOpsState(runsBaseDir, nightRunId, state);
      }

      if (state.current.stage === "repair") {
        const repairRunDir = path.join(runsBaseDir, targetRepairRunId);
        const checkpointPath = path.join(repairRunDir, "checkpoint.json");
        let hasCheckpoint = false;
        try {
          await fs.access(checkpointPath);
          hasCheckpoint = true;
        } catch {}

        let runsRepairDirExists = false;
        try {
          const stat = await fs.stat(repairRunDir);
          runsRepairDirExists = stat.isDirectory();
        } catch {}

        if (hasCheckpoint) {
          // resume repair workflow, charge nothing
        } else if (runsRepairDirExists) {
          targetRepairRunId = createRunId();
          state.current.repairRunId = targetRepairRunId;
          await saveNightOpsState(runsBaseDir, nightRunId, state);

          await chargeBudget({ runsBaseDir, nightRunId, kind: "repairWorker", state });
          await chargeBudget({ runsBaseDir, nightRunId, kind: "tirion", state });
        } else {
          await chargeBudget({ runsBaseDir, nightRunId, kind: "repairWorker", state });
          await chargeBudget({ runsBaseDir, nightRunId, kind: "tirion", state });
        }

        await appendNightOpsEvent(runsBaseDir, nightRunId, "job.repair", sha, { status: "started", repairRunId: targetRepairRunId, hasCheckpoint });

        const repairOutcome = await withBackoff(
          async () => {
            const currentRepairRunDir = path.join(runsBaseDir, targetRepairRunId!);
            const currentCheckpointPath = path.join(currentRepairRunDir, "checkpoint.json");
            let currentHasCheckpoint = false;
            try {
              await fs.access(currentCheckpointPath);
              currentHasCheckpoint = true;
            } catch {}

            if (currentHasCheckpoint) {
              return await resumeRepairWorkflow({
                runId: targetRepairRunId!,
                repoDir,
                sampleRoot,
                baseCommitId,
                projectRoot,
                runsBaseDir,
                omegaWorker: deps?.omegaWorker,
                tirionAdapter: deps?.tirionAdapter,
              });
            } else {
              const inputFilePath = path.join(runsBaseDir, nightRunId, "inputs", `${sha}.json`);
              let rawInput: any = {};
              try {
                const rawInputContent = await fs.readFile(inputFilePath, "utf8");
                rawInput = JSON.parse(rawInputContent);
              } catch {}

              return await runRepairWorkflow({
                rawInput,
                repoDir,
                sampleRoot,
                baseCommitId,
                projectRoot,
                runsBaseDir,
                runId: targetRepairRunId!,
                stopAfter,
                omegaWorker: deps?.omegaWorker,
                tirionAdapter: deps?.tirionAdapter,
              });
            }
          },
          {
            isTransient: (err) => isTransientWorkflowError(err instanceof Error ? err.message : String(err)),
            sleep,
          }
        );

        if (repairOutcome.status === "stopped" && stopAfter === "patch-saved" && repairOutcome.checkpoint?.lastCompletedStep === "PATCH_SAVED") {
          const patchHash = repairOutcome.checkpoint.patchHash || null;
          await appendNightOpsEvent(runsBaseDir, nightRunId, "night.stopped_for_rehearsal", sha, { repairRunId: targetRepairRunId, patchHash });
          throw new StopAfterRehearsalError(targetRepairRunId!, patchHash);
        }

        if (repairOutcome.status === "failed" || (repairOutcome.status === "stopped" && !(stopAfter === "patch-saved" && repairOutcome.checkpoint?.lastCompletedStep === "PATCH_SAVED"))) {
          const errDetail = repairOutcome.checkpoint?.error || `Repair workflow ended with status: ${repairOutcome.status}`;
          throw new Error(errDetail);
        }

        await appendNightOpsEvent(runsBaseDir, nightRunId, "job.repair", sha, { status: "completed", repairRunId: targetRepairRunId });

        // Audit Stage
        state.current.stage = "audit";
        await saveNightOpsState(runsBaseDir, nightRunId, state);
      }

      // In stage "audit" do not call runRepairWorkflow or resumeRepairWorkflow at all; go straight to the audit.
      await appendNightOpsEvent(runsBaseDir, nightRunId, "job.audit", sha, { status: "started" });

      const auditResultPath = path.join(runsBaseDir, targetRepairRunId!, "audit-result.json");
      let auditAlreadyExists = false;
      try {
        await fs.access(auditResultPath);
        auditAlreadyExists = true;
      } catch {}

      if (!auditAlreadyExists) {
        await chargeBudget({ runsBaseDir, nightRunId, kind: "auditorAgent", state });
      }

      const auditorAgentFn = deps?.auditorAgent ?? createOmegaAuditorRunner();
      const auditOutcome = await withBackoff(
        async () => {
          return await auditRun({
            runDir: path.join(runsBaseDir, targetRepairRunId!),
            repoDir,
            baseCommitId,
            projectRoot,
            sonarConfig: deps?.sonarConfig,
            agentRunner: auditorAgentFn,
            force: false,
          });
        },
        {
          isTransient: (err) => isTransientWorkflowError(err instanceof Error ? err.message : String(err)),
          sleep,
        }
      );

      const jobOutcome = auditOutcome.decision; // "ready_for_human_review" | "blocked"
      const reasons = auditOutcome.blocks.map((b) => `${b.code}: ${b.detail}`);

      state.processed[sha] = {
        outcome: jobOutcome,
        message,
        repairRunId: targetRepairRunId!,
        reasons,
        finishedAt: new Date().toISOString(),
      };
      state.current = null;
      await saveNightOpsState(runsBaseDir, nightRunId, state);
      await appendNightOpsEvent(runsBaseDir, nightRunId, "job.completed", sha, { outcome: jobOutcome });
    }

  } catch (err: unknown) {
    if (err instanceof StopAfterRehearsalError) {
      throw err;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    if (err instanceof BudgetExhaustedError) {
      await appendNightOpsEvent(runsBaseDir, nightRunId, "budget.exhausted", sha, { error: errMsg });
      throw err;
    }
    state.processed[sha] = {
      outcome: "failed",
      message,
      repairRunId: state.current?.repairRunId ?? null,
      reasons: [errMsg],
      finishedAt: new Date().toISOString(),
    };
    state.current = null;
    await saveNightOpsState(runsBaseDir, nightRunId, state);
    await appendNightOpsEvent(runsBaseDir, nightRunId, "job.failed", sha, { error: errMsg });
  }
}

function repairRepairRunDir(runsBaseDir: string, repairRunId: string): string {
  return path.resolve(runsBaseDir, repairRunId);
}

export class StopAfterRehearsalError extends Error {
  constructor(public repairRunId: string, public patchHash: string | null) {
    super(`Stopped for rehearsal at patch-saved (repairRunId: ${repairRunId})`);
    this.name = "StopAfterRehearsalError";
  }
}
