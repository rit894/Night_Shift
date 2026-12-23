import { type AuditResult } from "./auditor.js";

export interface ReportJob {
  sha: string;
  message: string;
  outcome:
    | "ready_for_human_review"
    | "blocked"
    | "no_change_needed"
    | "needs_human"
    | "failed";
  repairRunId: string | null;
  reasons: string[];
  audit: AuditResult | null;
}

export function renderMorningReport(data: {
  nightRunId: string;
  startedAt: string;
  generatedAt: string;
  jobs: ReportJob[];
  pendingCount: number;
  budget: { used: number; limit: number };
}): string {
  const lines: string[] = [];

  lines.push(`# Morning Report: Night Run ${data.nightRunId}`);
  lines.push(``);
  lines.push(`- **Started At:** ${data.startedAt}`);
  lines.push(`- **Generated At:** ${data.generatedAt}`);
  lines.push(`- **Pending Count:** ${data.pendingCount}`);
  lines.push(`- **Budget Used:** ${data.budget.used} / ${data.budget.limit}`);
  lines.push(``);

  const outcomeCounts: Record<string, number> = {
    ready_for_human_review: 0,
    blocked: 0,
    no_change_needed: 0,
    needs_human: 0,
    failed: 0,
  };
  for (const job of data.jobs) {
    outcomeCounts[job.outcome] = (outcomeCounts[job.outcome] ?? 0) + 1;
  }

  lines.push(`## Summary`);
  lines.push(``);
  lines.push(`| Outcome | Count |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Ready For Human Review | ${outcomeCounts["ready_for_human_review"]} |`);
  lines.push(`| Blocked | ${outcomeCounts["blocked"]} |`);
  lines.push(`| No Change Needed | ${outcomeCounts["no_change_needed"]} |`);
  lines.push(`| Needs Human | ${outcomeCounts["needs_human"]} |`);
  lines.push(`| Failed | ${outcomeCounts["failed"]} |`);
  lines.push(``);

  // Audited repairs tables & details
  lines.push(`## Audited Repairs`);
  lines.push(``);

  for (const job of data.jobs) {
    if (!job.audit) continue;
    const audit = job.audit;
    lines.push(`### Repair Run ${audit.runId}`);
    lines.push(``);
    lines.push(`- **Claim:** ${audit.claim || job.message}`);
    lines.push(`- **Decision:** ${audit.decision}`);
    lines.push(``);

    // Boundary | Before | After table (29:59, 30:00, 30:01)
    lines.push(`#### Test Results Boundary Comparison`);
    lines.push(``);
    lines.push(`| Boundary | Before | After |`);
    lines.push(`| --- | --- | --- |`);

    const boundaries = ["29:59", "30:00", "30:01"] as const;
    for (const b of boundaries) {
      const beforeTc = audit.originalTests?.cases.find((t) => t.boundary === b);
      const afterTc = audit.candidateTests?.cases.find((t) => t.boundary === b);
      const beforeStr = beforeTc ? (beforeTc.passed ? "✅ Pass" : `❌ Fail (${beforeTc.actual})`) : "N/A";
      const afterStr = afterTc ? (afterTc.passed ? "✅ Pass" : `❌ Fail (${afterTc.actual})`) : "N/A";
      lines.push(`| ${b} | ${beforeStr} | ${afterStr} |`);
    }
    lines.push(``);

    lines.push(`- **Original SHA:** \`${audit.originalRevision}\``);
    lines.push(`- **Candidate SHA:** \`${audit.candidateRevision || "N/A"}\``);
    lines.push(`- **Quality Gate Status:** ${audit.qualityCheck?.status || "N/A"}`);
    lines.push(`- **Analysis ID:** ${audit.qualityCheck?.analysisId || "N/A"}`);
    if (audit.qualityCheck?.dashboardUrl) {
      lines.push(`- **Dashboard Link:** [SonarQube Dashboard](${audit.qualityCheck.dashboardUrl})`);
    }

    if (audit.qualityCheck?.conditions && audit.qualityCheck.conditions.length > 0) {
      lines.push(``);
      lines.push(`#### Failing Quality Conditions`);
      lines.push(``);
      for (const cond of audit.qualityCheck.conditions) {
        if (cond.status === "ERROR") {
          lines.push(`- Metric \`${cond.metric}\`: actual \`${cond.actual}\`, threshold \`${cond.threshold}\` (ERROR)`);
        }
      }
    }

    if (audit.blocks.length > 0) {
      lines.push(``);
      lines.push(`#### Block Codes & Details`);
      lines.push(``);
      for (const block of audit.blocks) {
        lines.push(`- \`${block.code}\`: ${block.detail}`);
      }
    }

    if (audit.patchPath) {
      lines.push(``);
      lines.push(`- **Patch Path:** \`${audit.patchPath}\``);
    }
    lines.push(``);
    lines.push(`---`);
    lines.push(``);
  }

  // Blocked and unresolved
  lines.push(`## Blocked and Unresolved`);
  lines.push(``);
  const blockedJobs = data.jobs.filter(
    (j) => j.outcome === "blocked" || j.outcome === "failed" || (j.audit && j.audit.decision === "blocked")
  );
  if (blockedJobs.length === 0) {
    lines.push(`*None.*`);
  } else {
    for (const job of blockedJobs) {
      lines.push(`- **Job SHA \`${job.sha}\` (${job.message}):** Outcome \`${job.outcome}\``);
      if (job.reasons.length > 0) {
        for (const r of job.reasons) {
          lines.push(`  - Reason: ${r}`);
        }
      }
      if (job.audit && job.audit.blocks.length > 0) {
        for (const b of job.audit.blocks) {
          lines.push(`  - Block \`${b.code}\`: ${b.detail}`);
        }
      }
    }
  }
  lines.push(``);

  // Next action for the reviewer
  lines.push(`## Next action for the reviewer`);
  lines.push(``);

  let chosenAction = "";
  // Priority:
  // 1. a failed quality gate (inspect that finding, link it)
  // 2. a missing quality check (re-run it)
  // 3. a failed job
  // 4. a change ready for review (review its patch.diff; nothing is merged automatically)
  // 5. a needs_human claim (ask the author to clarify)
  // 6. nothing to do.

  const failedQcJob = data.jobs.find(
    (j) => j.audit?.qualityCheck && j.audit.qualityCheck.status === "ERROR"
  );
  const missingQcJob = data.jobs.find(
    (j) => j.audit?.candidateRevision && (!j.audit.qualityCheck || j.audit.qualityCheck.status === "MISSING")
  );
  const failedJob = data.jobs.find((j) => j.outcome === "failed");
  const readyJob = data.jobs.find(
    (j) => j.outcome === "ready_for_human_review" && j.audit?.patchPath
  );
  const needsHumanJob = data.jobs.find((j) => j.outcome === "needs_human");

  if (failedQcJob && failedQcJob.audit?.qualityCheck) {
    const qc = failedQcJob.audit.qualityCheck;
    const failingConds = qc.conditions.filter((c) => c.status === "ERROR");
    const condSummary = failingConds
      .map((c) => `${c.metric} (actual ${c.actual}, threshold ${c.threshold})`)
      .join(", ");
    const linkStr = qc.dashboardUrl ? ` [Dashboard](${qc.dashboardUrl})` : "";
    chosenAction = `Inspect the failed quality gate on job \`${failedQcJob.sha}\` (analysisId: \`${qc.analysisId || "N/A"}\`, failing metrics: ${condSummary}).${linkStr}`;
  } else if (missingQcJob) {
    chosenAction = `Re-run the missing quality check for job \`${missingQcJob.sha}\` (runId: \`${missingQcJob.repairRunId || "N/A"}\`).`;
  } else if (failedJob) {
    chosenAction = `Investigate failed job \`${failedJob.sha}\` (${failedJob.message}); reasons: ${failedJob.reasons.join("; ") || "Unknown failure"}.`;
  } else if (readyJob) {
    chosenAction = `Review candidate patch \`${readyJob.audit?.patchPath}\` for job \`${readyJob.sha}\`; nothing is merged automatically.`;
  } else if (needsHumanJob) {
    chosenAction = `Clarify claim with the author for job \`${needsHumanJob.sha}\` (${needsHumanJob.message}).`;
  } else {
    chosenAction = `Nothing to do. All runs complete successfully.`;
  }

  lines.push(chosenAction);
  lines.push(``);

  return lines.join("\n");
}
