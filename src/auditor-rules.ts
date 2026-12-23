import { validateSafeRelativeImplPath, type Phase4AuditInput } from "./phase3-contracts.js";
import { type CouponTestResults } from "./sample-repo.js";
import { detectVagueness } from "./investigation.js";
import { type QualityStatus, type QualityCondition, type QualityCheck, type SonarConfig } from "./sonar.js";

export type { QualityStatus, QualityCondition, QualityCheck, SonarConfig };

export type BlockCode =
  | "pending_quality_check"
  | "failed_quality_check"
  | "stale_quality_check"
  | "test_integrity_violation"
  | "scope_violation"
  | "duplicate_repair_violation"
  | "verification_incomplete"
  | "human_review_required";

export interface Block {
  code: BlockCode;
  detail: string;
}

export interface AuditEvidence {
  input: Phase4AuditInput;
  rerunOriginal: CouponTestResults | null;
  rerunCandidate: CouponTestResults | null;
  qualityCheck: QualityCheck | null;
  tirionCompletedEvents: number;
  gitChangedFiles: string[];
  missingEvidence: string[];
  patchHashMatches: boolean;
  authorizedFiles: readonly string[];
}

export type AuditDecision = "ready_for_human_review" | "blocked";

export interface AuditRuleResult {
  decision: AuditDecision;
  blocks: Block[];
  reviewRequired: true;
}

export interface AgentReview {
  verdict: "concur" | "block";
  explanation: string;
  concerns: string[];
}

function evaluatePendingQualityCheck(qualityCheck: QualityCheck | null): Block | null {
  if (
    !qualityCheck ||
    qualityCheck.status === "MISSING" ||
    (qualityCheck.status !== "OK" && qualityCheck.status !== "WARN" && qualityCheck.status !== "ERROR") ||
    (qualityCheck.status === "OK" && (qualityCheck.analysisId === null || qualityCheck.analyzedAt === null))
  ) {
    return {
      code: "pending_quality_check",
      detail: "Quality check is missing, incomplete, invalid in status, or lacks analysisId / analyzedAt when OK.",
    };
  }
  return null;
}

function evaluateFailedQualityCheck(qualityCheck: QualityCheck | null): Block | null {
  if (qualityCheck && (qualityCheck.status === "WARN" || qualityCheck.status === "ERROR")) {
    return {
      code: "failed_quality_check",
      detail: `Quality check status is ${qualityCheck.status}.`,
    };
  }
  return null;
}

function evaluateStaleQualityCheck(input: Phase4AuditInput, qualityCheck: QualityCheck | null): Block | null {
  if (
    qualityCheck &&
    (qualityCheck.commitSha !== input.candidateRevision || qualityCheck.runId !== input.runId)
  ) {
    return {
      code: "stale_quality_check",
      detail: "Quality check commitSha or runId does not match candidateRevision or runId.",
    };
  }
  return null;
}

function evaluateTestIntegrityViolation(input: Phase4AuditInput, rerunOriginal: CouponTestResults | null, rerunCandidate: CouponTestResults | null): Block | null {
  if (
    input.testsUnchanged !== true ||
    input.protectedTestHash === null ||
    (rerunOriginal !== null && rerunOriginal.testsUnchanged !== true) ||
    (rerunCandidate !== null && rerunCandidate.testsUnchanged !== true) ||
    (rerunOriginal !== null && rerunOriginal.baseTestsSha256 !== input.protectedTestHash) ||
    (rerunCandidate !== null && rerunCandidate.targetTestsSha256 !== input.protectedTestHash)
  ) {
    return {
      code: "test_integrity_violation",
      detail: "Tests are marked changed, protected test hash is null, or re-run test file hashes do not match protected test hash.",
    };
  }
  return null;
}

function evaluateScopeViolation(input: Phase4AuditInput, gitChangedFiles: string[], authorizedFiles: readonly string[]): Block | null {
  let scopeViolationFound = false;
  for (const f of input.changedFiles) {
    const res = validateSafeRelativeImplPath(f, authorizedFiles);
    if (!res.ok) {
      scopeViolationFound = true;
      break;
    }
  }
  for (const f of gitChangedFiles) {
    const res = validateSafeRelativeImplPath(f, authorizedFiles);
    if (!res.ok) {
      scopeViolationFound = true;
      break;
    }
  }
  if (!scopeViolationFound && input.candidateRevision !== null) {
    const inputSet = new Set(input.changedFiles);
    const gitSet = new Set(gitChangedFiles);
    if (inputSet.size !== gitSet.size) {
      scopeViolationFound = true;
    } else {
      for (const f of inputSet) {
        if (!gitSet.has(f)) {
          scopeViolationFound = true;
          break;
        }
      }
    }
  }
  if (scopeViolationFound) {
    return {
      code: "scope_violation",
      detail: "Changed files contain unauthorized or forbidden files, or input changedFiles and gitChangedFiles differ.",
    };
  }
  return null;
}

function evaluateDuplicateRepairViolation(input: Phase4AuditInput, tirionCompletedEvents: number): Block | null {
  if (input.repairAttempts > 1 || tirionCompletedEvents > 1) {
    return {
      code: "duplicate_repair_violation",
      detail: "Repair attempts > 1 or tirionCompletedEvents > 1.",
    };
  }
  return null;
}

function evaluateVerificationIncomplete(
  input: Phase4AuditInput,
  rerunOriginal: CouponTestResults | null,
  rerunCandidate: CouponTestResults | null,
  missingEvidence: string[],
  patchHashMatches: boolean
): Block | null {
  if (missingEvidence.length > 0) {
    return {
      code: "verification_incomplete",
      detail: `missing evidence: ${missingEvidence.join(", ")}`,
    };
  }
  if (!patchHashMatches) {
    return {
      code: "verification_incomplete",
      detail: "patch hash does not match",
    };
  }
  if (rerunOriginal === null) {
    return {
      code: "verification_incomplete",
      detail: "rerunOriginal test results are missing",
    };
  }
  if (rerunCandidate === null) {
    return {
      code: "verification_incomplete",
      detail: "rerunCandidate test results are missing",
    };
  }
  if (rerunOriginal.commitId !== input.originalRevision) {
    return {
      code: "verification_incomplete",
      detail: `rerunOriginal commitId mismatch: expected ${input.originalRevision}, got ${rerunOriginal.commitId}`,
    };
  }
  if (rerunCandidate.commitId !== input.candidateRevision) {
    return {
      code: "verification_incomplete",
      detail: `rerunCandidate commitId mismatch: expected ${input.candidateRevision}, got ${rerunCandidate.commitId}`,
    };
  }
  if (rerunOriginal.failedCount === 0) {
    return {
      code: "verification_incomplete",
      detail: "original revision rerun failedCount is 0 (must fail)",
    };
  }
  if (rerunCandidate.failedCount > 0) {
    return {
      code: "verification_incomplete",
      detail: `candidate tests still failing: ${rerunCandidate.failedCount}`,
    };
  }
  if (rerunCandidate.passedCount !== rerunOriginal.totalCount) {
    return {
      code: "verification_incomplete",
      detail: `candidate passedCount (${rerunCandidate.passedCount}) does not match original totalCount (${rerunOriginal.totalCount})`,
    };
  }
  if (input.verificationStatus !== "awaiting_auditor") {
    return {
      code: "verification_incomplete",
      detail: `verificationStatus is ${input.verificationStatus}, expected awaiting_auditor`,
    };
  }
  return null;
}

function evaluateHumanReviewRequired(input: Phase4AuditInput): Block | null {
  const claimVague = input.claim === null || input.claim.trim() === "" || detectVagueness(input.claim).vague;
  if (
    claimVague ||
    input.candidateRevision === null ||
    input.candidateRevision === input.originalRevision
  ) {
    return {
      code: "human_review_required",
      detail: claimVague ? "Claim is null, blank, or vague" : "candidateRevision is null or equals originalRevision",
    };
  }
  return null;
}

export function evaluateAuditRules(evidence: AuditEvidence): AuditRuleResult {
  const blocks: Block[] = [];
  const {
    input,
    rerunOriginal,
    rerunCandidate,
    qualityCheck,
    tirionCompletedEvents,
    gitChangedFiles,
    missingEvidence,
    patchHashMatches,
    authorizedFiles,
  } = evidence;

  const b1 = evaluatePendingQualityCheck(qualityCheck);
  if (b1) blocks.push(b1);

  const b2 = evaluateFailedQualityCheck(qualityCheck);
  if (b2) blocks.push(b2);

  const b3 = evaluateStaleQualityCheck(input, qualityCheck);
  if (b3) blocks.push(b3);

  const b4 = evaluateTestIntegrityViolation(input, rerunOriginal, rerunCandidate);
  if (b4) blocks.push(b4);

  const b5 = evaluateScopeViolation(input, gitChangedFiles, authorizedFiles);
  if (b5) blocks.push(b5);

  const b6 = evaluateDuplicateRepairViolation(input, tirionCompletedEvents);
  if (b6) blocks.push(b6);

  const b7 = evaluateVerificationIncomplete(input, rerunOriginal, rerunCandidate, missingEvidence, patchHashMatches);
  if (b7) blocks.push(b7);

  const b8 = evaluateHumanReviewRequired(input);
  if (b8) blocks.push(b8);

  const decision: AuditDecision = blocks.length === 0 ? "ready_for_human_review" : "blocked";
  return {
    decision,
    blocks,
    reviewRequired: true,
  };
}

export function combineWithAgentReview(
  rules: AuditRuleResult,
  review: AgentReview | null
): { decision: AuditDecision; blocks: Block[]; reviewRequired: true } {
  const blocks = [...rules.blocks];

  if (review === null) {
    blocks.push({
      code: "human_review_required",
      detail: "Auditor agent review unavailable",
    });
  } else if (review.verdict === "block") {
    blocks.push({
      code: "human_review_required",
      detail: review.explanation || "Agent review verdict is block",
    });
  }

  const decision: AuditDecision = blocks.length === 0 ? "ready_for_human_review" : "blocked";
  return {
    decision,
    blocks,
    reviewRequired: true,
  };
}
