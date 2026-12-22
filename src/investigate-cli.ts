import { runCommitInvestigation } from "./investigator.js";

async function main() {
  const args = process.argv.slice(2);
  let json = false;
  let commitRef: string | undefined = undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--") {
      const remaining = args.slice(i + 1);
      if (remaining.length > 1) {
        console.error("Usage: npm run investigate -- [--json] [commitRef]");
        process.exitCode = 2;
        return;
      }
      if (remaining.length === 1) {
        commitRef = remaining[0];
      }
      break;
    } else if (arg.startsWith("-")) {
      console.error("Usage: npm run investigate -- [--json] [commitRef]");
      process.exitCode = 2;
      return;
    } else {
      if (commitRef !== undefined) {
        console.error("Usage: npm run investigate -- [--json] [commitRef]");
        process.exitCode = 2;
        return;
      }
      commitRef = arg;
    }
  }

  const ref = commitRef ?? "HEAD";

  try {
    const outcome = await runCommitInvestigation({ ref });
    if (outcome.status === "completed" && outcome.investigation) {
      if (json) {
        console.log(JSON.stringify(outcome.investigation, null, 2));
      } else {
        const inv = outcome.investigation;
        console.log(`Run ID: ${inv.runId}`);
        console.log(`Investigation ID: ${inv.investigationId}`);
        console.log(`Commit ID: ${inv.commitId}`);
        console.log(`Short ID: ${inv.shortId}`);
        console.log(`Subject: ${inv.subject}`);
        console.log(`Changed Files: ${inv.changedFiles.join(", ") || "(none)"}`);
        console.log(`Claim: ${inv.claim ?? "(none)"}`);
        console.log(`Claim Grounded: ${inv.claimGrounded}`);
        console.log(`Testable: ${inv.testable}`);
        console.log(`Review Required: ${inv.reviewRequired}`);
        console.log(`Edit Eligible: ${inv.editEligible}`);
        console.log(`Ambiguity Reasons (${inv.ambiguityReasons.length}): ${inv.ambiguityReasons.join(", ") || "(none)"}`);
        console.log(`Evidence (${inv.evidence.length}): ${inv.evidence.map(e => `${e.file}: ${e.detail}`).join(", ") || "(none)"}`);
        console.log(`Artifact Dir: ${outcome.runDir}`);
      }
      process.exitCode = outcome.exitCode;
    } else {
      console.error(`Investigation failed or incomplete. Status: ${outcome.status}`);
      if (outcome.error) {
        console.error(`Error: ${outcome.error}`);
      }
      console.error(`Actionable hints: check commit ref, GEMINI_API_KEY, rate limits/quota, inspect events.jsonl and summary.md under ${outcome.runDir}`);
      process.exitCode = outcome.exitCode;
    }
  } catch (err: unknown) {
    console.error(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

main();
