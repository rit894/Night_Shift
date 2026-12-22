import path from "node:path";
import { pathToFileURL } from "node:url";
import { runPhase2Comparison } from "./phase2.js";

export async function main(): Promise<void> {
  const report = await runPhase2Comparison();

  console.log("Phase 2 Comparison Report");
  console.log("=========================");
  console.log("scenario | shortId | testable | 29:59 | 30:00 | 30:01 | mismatch | reviewReq | repairEligible | matches");
  console.log("-----------------------------------------------------------------------------------------------------");
  for (const s of report.scenarios) {
    const statusFor = (boundary: "29:59" | "30:00" | "30:01"): string => {
      const match = s.testResults.cases.find((c) => c.boundary === boundary);
      if (!match) return "N/A";
      return match.passed ? "PASS" : "FAIL";
    };
    console.log(
      `${s.scenario.padEnd(8)} | ${s.shortId.padEnd(7)} | ${String(s.testable).padEnd(8)} | ${statusFor("29:59").padEnd(5)} | ${statusFor("30:00").padEnd(5)} | ${statusFor("30:01").padEnd(5)} | ${String(s.confirmedMismatch).padEnd(8)} | ${String(s.reviewRequired).padEnd(9)} | ${String(s.repairEligible).padEnd(14)} | ${s.matchesExpectation}`
    );
  }
  console.log("");
  console.log(`Report Dir: ${report.reportDir}`);
  console.log(`JSON Report: ${path.join(report.reportDir, "phase2-report.json")}`);
  console.log(`Markdown Report: ${path.join(report.reportDir, "phase2-report.md")}`);

  process.exitCode = report.allScenariosMatched ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  main().catch((err: unknown) => {
    console.error("Error:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
