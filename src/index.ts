import { runAuditHandoff } from "./workflow.js";

async function main() {
  try {
    const outcome = await runAuditHandoff();

    console.log("=== Audit Handoff Summary ===");
    console.log(`Run ID:        ${outcome.runId}`);
    console.log(`Task ID:       ${outcome.taskId}`);
    console.log(`Status:        ${outcome.state.status}`);
    console.log(`Model:         ${outcome.state.model}`);
    console.log(`Artifact Dir:  ${outcome.runDir}`);

    if (outcome.result) {
      console.log(`Files Inspected: ${outcome.result.filesInspected.join(", ") || "(none)"}`);
      console.log(`Acceptance:    ${outcome.result.acceptanceCheckPassed ? "PASSED" : "FAILED"}`);
      console.log(`Findings Count: ${outcome.result.findings.length}`);
      console.log(`Errors Count:   ${outcome.result.errors.length}`);
    }

    if (outcome.exitCode !== 0) {
      const errMessage = outcome.error || outcome.state.error || "Unknown error";
      console.error(`\n[ERROR] Audit run failed: ${errMessage}`);
      console.error("Actionable hints:");
      console.error("  - Verify GEMINI_API_KEY (or GOOGLE_API_KEY) is set in your environment.");
      console.error("  - Check rate limits, quotas, and model availability.");
      console.error(`  - Inspect detailed logs and artifacts in: ${outcome.runDir}`);
    }

    process.exitCode = outcome.exitCode;
  } catch (err) {
    process.exitCode = 1;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\n[FATAL] Startup or execution error: ${msg}`);
    console.error("Actionable hints:");
    console.error("  - Ensure GEMINI_API_KEY is correctly configured.");
    console.error("  - Check network connectivity and configuration parameters.");
  }
}

main();
