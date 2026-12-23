import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import {
  validatePhase4AuditInput,
  appendRepairEvent,
  type Phase4AuditInput,
} from "./phase3-contracts.js";
import {
  runCouponTestsForRevision,
  hashRawBytes,
  type CouponTestResults,
} from "./sample-repo.js";
import {
  evaluateAuditRules,
  combineWithAgentReview,
  type AuditDecision,
  type Block,
  type AgentReview,
  type AuditRuleResult,
} from "./auditor-rules.js";
import {
  runQualityCheck,
  loadSonarConfig,
  type QualityCheck,
  type SonarConfig,
} from "./sonar.js";
import {
  createOmegaAuditorRunner,
  type AuditorAgentRunner,
} from "./auditor-agent.js";
import { utcNow, writeJsonAtomic } from "./persistence.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AuditRunOptions {
  runDir: string;
  repoDir: string;
  baseCommitId: string;
  projectRoot?: string;
  sonarConfig?: SonarConfig | null;
  qualityCheckRunner?: typeof runQualityCheck;
  agentRunner?: AuditorAgentRunner;
  model?: string;
  timeoutMs?: number;
  force?: boolean;
}

export interface AuditResult {
  schemaVersion: "1.0.0";
  runId: string;
  originalRevision: string;
  candidateRevision: string | null;
  claim: string | null;
  decision: AuditDecision;
  blocks: Block[];
  reviewRequired: true;
  qualityCheck: QualityCheck | null;
  agentReview: AgentReview | null;
  agentOmegaRunId: string | null;
  originalTests: CouponTestResults | null;
  candidateTests: CouponTestResults | null;
  patchPath: string | null;
  auditedAt: string;
}

export async function auditRun(options: AuditRunOptions): Promise<AuditResult> {
  const resultPath = path.join(options.runDir, "audit-result.json");
  if (!options.force) {
    try {
      const existingRaw = await fs.readFile(resultPath, "utf8");
      const existing = JSON.parse(existingRaw) as AuditResult;
      if (existing && existing.schemaVersion === "1.0.0" && existing.runId) {
        return existing;
      }
    } catch {}
  }

  // b. Read runDir/auditor-input.json and validate with validatePhase4AuditInput. Throw on invalid.
  let inputRaw: string;
  try {
    inputRaw = await fs.readFile(path.join(options.runDir, "auditor-input.json"), "utf8");
  } catch (err: unknown) {
    throw new Error(`Failed to read auditor-input.json: ${(err as Error).message}`);
  }

  let inputParsed: unknown;
  try {
    inputParsed = JSON.parse(inputRaw);
  } catch (err: unknown) {
    throw new Error(`Failed to parse auditor-input.json: ${(err as Error).message}`);
  }

  const validation = validatePhase4AuditInput(inputParsed);
  if (!validation.ok) {
    throw new Error(`Invalid auditor-input.json: ${validation.errors.join(", ")}`);
  }
  const input: Phase4AuditInput = validation.value;
  const runId = input.runId;

  // c. missingEvidence = names of non-null files in input.evidence that are absent from runDir; when candidateRevision is not null also require patch.diff, after-tests.json and candidate.bundle.
  const requiredFilesSet = new Set<string>();
  if (input.evidence) {
    for (const [k, v] of Object.entries(input.evidence)) {
      if (v !== null && v !== undefined) {
        const valStr = typeof v === "string" ? v : k;
        requiredFilesSet.add(valStr);
      }
    }
  }
  if (input.candidateRevision !== null) {
    requiredFilesSet.add("patch.diff");
    requiredFilesSet.add("after-tests.json");
    requiredFilesSet.add("candidate.bundle");
  }

  const missingEvidence: string[] = [];
  for (const f of requiredFilesSet) {
    try {
      await fs.access(path.join(options.runDir, f));
    } catch {
      missingEvidence.push(f);
    }
  }

  // d. patchHashMatches = sha256 of patch.diff bytes equals input.patchHash (true when both there is no candidate and patchHash is null).
  let patchHashMatches = true;
  if (input.candidateRevision === null || input.patchHash === null) {
    patchHashMatches = input.patchHash === null;
  } else {
    try {
      const patchBytes = await fs.readFile(path.join(options.runDir, "patch.diff"));
      const actualHash = crypto.createHash("sha256").update(patchBytes).digest("hex");
      patchHashMatches = actualHash === input.patchHash;
    } catch {
      patchHashMatches = false;
    }
  }

  // e. Re-run the unchanged tests yourself with runCouponTestsForRevision for originalRevision and candidateRevision (null on error or no candidate). Never trust the recorded results.
  let rerunOriginal: CouponTestResults | null = null;
  try {
    rerunOriginal = await runCouponTestsForRevision({ repoDir: options.repoDir, ref: input.originalRevision, baseCommitId: options.baseCommitId, projectRoot: options.projectRoot });
  } catch {}

  let rerunCandidate: CouponTestResults | null = null;
  if (input.candidateRevision !== null) {
    try {
      rerunCandidate = await runCouponTestsForRevision({ repoDir: options.repoDir, ref: input.candidateRevision, baseCommitId: options.baseCommitId, projectRoot: options.projectRoot });
    } catch {}
  }

  // f. tirionCompletedEvents = number of lines in events.jsonl with eventType "repair.tirion.completed" (skip lines that are not valid JSON).
  let tirionCompletedEvents = 0;
  try {
    const eventsRaw = await fs.readFile(path.join(options.runDir, "events.jsonl"), "utf8");
    const lines = eventsRaw.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && (obj as Record<string, unknown>)["eventType"] === "repair.tirion.completed") {
          tirionCompletedEvents++;
        }
      } catch {}
    }
  } catch {}

  // g. gitChangedFiles from `git diff-tree --no-commit-id --name-only -r -z original candidate` in repoDir (execFile, shell:false).
  let gitChangedFiles: string[] = [];
  if (input.candidateRevision !== null) {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", input.originalRevision, input.candidateRevision],
        { cwd: options.repoDir, encoding: "buffer", shell: false }
      );
      if (stdout && stdout.length > 0) {
        gitChangedFiles = stdout
          .toString("utf8")
          .split("\0")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } catch {}
  }

  // h. Quality check: only when candidateRevision is not null. Reuse runDir/quality-check.json if its commitSha and runId match and status is not "MISSING"; otherwise call qualityCheckRunner(...) and save it to quality-check.json atomically.
  let qualityCheck: QualityCheck | null = null;
  if (input.candidateRevision !== null) {
    const qcPath = path.join(options.runDir, "quality-check.json");
    let reusedQc = false;
    try {
      const qcRaw = await fs.readFile(qcPath, "utf8");
      const parsedQc = JSON.parse(qcRaw) as QualityCheck;
      if (
        parsedQc &&
        parsedQc.commitSha === input.candidateRevision &&
        parsedQc.runId === runId &&
        parsedQc.status !== "MISSING"
      ) {
        qualityCheck = parsedQc;
        reusedQc = true;
      }
    } catch {}

    if (!reusedQc) {
      const runner = options.qualityCheckRunner || runQualityCheck;
      try {
        qualityCheck = await runner({
          repoDir: options.repoDir,
          baselineRevision: options.baseCommitId,
          candidateRevision: input.candidateRevision,
          runId,
          auditId: runId,
          config: options.sonarConfig !== undefined ? options.sonarConfig : loadSonarConfig(),
        });
      } catch (err: unknown) {
        qualityCheck = {
          runId,
          commitSha: input.candidateRevision,
          sonarProjectKey: "",
          analysisId: null,
          status: "MISSING",
          analyzedAt: null,
          baselineRevision: options.baseCommitId,
          dashboardUrl: null,
          conditions: [],
          reason: (err as Error).message || "Quality check runner failed"
        };
      }

      try {
        await writeJsonAtomic(qcPath, qualityCheck);
      } catch {}
    }
  }

  // i. rules = evaluateAuditRules(..., authorizedFiles ["coupon.ts"]).
  const authorizedFiles = ["coupon.ts"];
  const ruleResult = evaluateAuditRules({
    input,
    rerunOriginal,
    rerunCandidate,
    qualityCheck,
    tirionCompletedEvents,
    gitChangedFiles,
    missingEvidence,
    patchHashMatches,
    authorizedFiles,
  });

  // j. If candidateRevision is not null call the agent with { claim, rules, patch text, test cases before/after, qualityCheck }; if the agent throws, review = null. Final = combineWithAgentReview(rules, review). If there is no candidate, use the rules result directly and do not call a model.
  let agentReview: AgentReview | null = null;
  let agentOmegaRunId: string | null = null;
  let finalDecision: AuditDecision = ruleResult.decision;
  let finalBlocks: Block[] = [...ruleResult.blocks];

  if (input.candidateRevision !== null) {
    let patchText = "";
    try {
      patchText = await fs.readFile(path.join(options.runDir, "patch.diff"), "utf8");
    } catch {}

    const evidenceForAgent = {
      claim: input.claim,
      rules: ruleResult,
      patch: patchText,
      beforeTests: rerunOriginal,
      afterTests: rerunCandidate,
      qualityCheck,
    };

    const agentRunner = options.agentRunner || createOmegaAuditorRunner();
    try {
      const agentOutput = await agentRunner(evidenceForAgent, {
        model: options.model || process.env.OMEGA_MODEL || "google:gemini-3.5-flash-lite",
        timeoutMs: options.timeoutMs || 60000,
      });
      agentReview = agentOutput.review;
      agentOmegaRunId = agentOutput.omegaRunId;
    } catch {
      agentReview = null;
    }

    const combined = combineWithAgentReview(ruleResult, agentReview);
    finalDecision = combined.decision;
    finalBlocks = combined.blocks;
  }

  const auditedAt = utcNow();
  const auditResult: AuditResult = {
    schemaVersion: "1.0.0",
    runId,
    originalRevision: input.originalRevision,
    candidateRevision: input.candidateRevision,
    claim: input.claim,
    decision: finalDecision,
    blocks: finalBlocks,
    reviewRequired: true,
    qualityCheck,
    agentReview,
    agentOmegaRunId,
    originalTests: rerunOriginal,
    candidateTests: rerunCandidate,
    patchPath: input.candidateRevision !== null ? "patch.diff" : null,
    auditedAt,
  };

  // k. Write audit-result.json atomically and append events "audit.started", "audit.quality_check" (metadata: commitSha, sonarProjectKey, analysisId, status, analyzedAt) and "audit.completed" (metadata: decision, block codes) with appendRepairEvent, taskId "audit_" + runId, agent "auditor".
  await writeJsonAtomic(resultPath, auditResult);

  const taskId = "audit_" + runId;
  const agentName = "auditor";

  await appendRepairEvent(options.runDir, {
    runId,
    taskId,
    agent: agentName,
    eventType: "audit.started",
    status: "started",
  });

  if (qualityCheck) {
    await appendRepairEvent(options.runDir, {
      runId,
      taskId,
      agent: agentName,
      eventType: "audit.quality_check",
      status: "completed",
      metadata: {
        commitSha: qualityCheck.commitSha,
        sonarProjectKey: qualityCheck.sonarProjectKey || null,
        analysisId: qualityCheck.analysisId || null,
        status: qualityCheck.status,
        analyzedAt: qualityCheck.analyzedAt,
      },
    });
  }

  await appendRepairEvent(options.runDir, {
    runId,
    taskId,
    agent: agentName,
    eventType: "audit.completed",
    status: "completed",
    metadata: {
      decision: finalDecision,
      blockCodes: finalBlocks.map((b) => b.code),
    },
  });

  return auditResult;
}
