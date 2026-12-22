import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import {
  setupSampleRepo,
  readSampleManifest,
  runCouponTestsForRevision,
  parseTapCouponResults,
  type Phase2ScenarioKind
} from "./sample-repo.js";
import { runCommitInvestigation, loadInvestigatorConfig } from "./investigator.js";

const execFileAsync = promisify(execFile);

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const subcommand = args[0];
  const isJson = args.includes("--json");
  const nonFlagArgs = args.filter(a => !a.startsWith("--"));
  const refArg = nonFlagArgs[1];

  for (const arg of args) {
    if (arg.startsWith("-") && arg !== "--json" && arg !== "--") {
      console.error(`Unknown flag: ${arg}`);
      console.error("Usage: tsx src/sample-cli.ts [setup|test|investigate] [--json] [ref]");
      process.exitCode = 2;
      return;
    }
  }

  const projectRoot = process.cwd();
  const tsxLoaderUrl = pathToFileURL(path.join(projectRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;

  if (subcommand === "setup") {
    const res = await setupSampleRepo();
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Base Commit SHA: ${res.baseCommitId}`);
      console.log(`Base Tests SHA-256: ${res.baseTestsSha256}`);
      console.log("Scenarios:");
      for (const [kind, sc] of Object.entries(res.scenarios)) {
        console.log(`  - ${kind}: branch=${sc.branch}, commitId=${sc.commitId}`);
      }
    }
    return;
  }

  if (subcommand === "test") {
    if (!refArg) {
      let stdout = "";
      let exitCode = 0;
      try {
        const childEnv: NodeJS.ProcessEnv = { ...process.env };
        delete childEnv.NODE_TEST_CONTEXT;
        const res = await execFileAsync(
          process.execPath,
          ["--import", tsxLoaderUrl, "--test", "--test-reporter=tap", "sample/coupon/coupon.test.ts"],
          { cwd: projectRoot, shell: false, windowsHide: true, encoding: "utf8", env: childEnv }
        );
        stdout = res.stdout;
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; message?: string };
        exitCode = typeof e.code === "number" ? e.code : 1;
        stdout = typeof e.stdout === "string" ? e.stdout : (e.message || "");
      }

      const cases = parseTapCouponResults(stdout);
      const passedCount = cases.filter(c => c.passed).length;
      const failedCount = cases.filter(c => !c.passed).length;
      const totalCount = cases.length;
      const finalExitCode = failedCount === 0 ? 0 : 1;

      if (isJson) {
        console.log(JSON.stringify({ cases, passedCount, failedCount, totalCount, exitCode: finalExitCode }, null, 2));
      } else {
        console.log(`Tests passed: ${passedCount}, failed: ${failedCount}, total: ${totalCount}`);
        for (const c of cases) {
          console.log(`  [${c.passed ? "PASS" : "FAIL"}] ${c.name}`);
        }
      }
      process.exitCode = finalExitCode;
      return;
    }

    const manifest = await readSampleManifest();
    const sampleRepoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(projectRoot, manifest.repoDir);
    let targetRef = refArg;
    if (["faulty", "correct", "vague"].includes(refArg)) {
      const sc = manifest.scenarios[refArg as Phase2ScenarioKind];
      if (sc) {
        targetRef = sc.commitId;
      }
    }

    const results = await runCouponTestsForRevision({
      repoDir: sampleRepoDir,
      ref: targetRef,
      baseCommitId: manifest.baseCommitId,
      projectRoot
    });

    if (isJson) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      console.log("boundary | expected | actual | pass/fail");
      console.log("-----------------------------------------");
      for (const c of results.cases) {
        console.log(`${c.boundary} | ${c.expected} | ${c.actual} | ${c.passed ? "PASS" : "FAIL"}`);
      }
      console.log(`testsUnchanged: ${results.testsUnchanged}`);
      console.log(`testsFileSha256: ${results.testsFileSha256}`);
    }
    process.exitCode = results.exitCode;
    return;
  }

  if (subcommand === "investigate") {
    const manifest = await readSampleManifest();
    const sampleRepoDir = path.isAbsolute(manifest.repoDir) ? manifest.repoDir : path.resolve(projectRoot, manifest.repoDir);
    const refKey = refArg || "faulty";
    let targetRef = refKey;
    if (["faulty", "correct", "vague"].includes(refKey)) {
      const sc = manifest.scenarios[refKey as Phase2ScenarioKind];
      if (sc) {
        targetRef = sc.commitId;
      }
    }

    const baseCfg = loadInvestigatorConfig();
    const outcome = await runCommitInvestigation({
      ref: targetRef,
      config: { ...baseCfg, repoRoot: sampleRepoDir }
    });

    if (isJson) {
      console.log(JSON.stringify(outcome, null, 2));
    } else {
      if (outcome.status === "completed" && outcome.investigation) {
        const inv = outcome.investigation;
        console.log(`Commit ID: ${inv.commitId}`);
        console.log(`Claim: ${inv.claim}`);
        console.log(`Changed Files: ${inv.changedFiles.join(", ")}`);
        console.log(`Testable: ${inv.testable}`);
        console.log(`Review Required: ${inv.reviewRequired}`);
        console.log(`Edit Eligible: ${inv.editEligible}`);
        console.log(`Run Dir: ${outcome.runDir}`);
      } else {
        const errorMsg = outcome.error ?? "Unknown error";
        console.error(`Error: ${errorMsg}`);
        console.error(`Run Dir: ${outcome.runDir}`);
      }
    }
    process.exitCode = outcome.exitCode;
    return;
  }

  console.error("Unknown subcommand or usage error.");
  console.error("Usage: tsx src/sample-cli.ts [setup|test|investigate] [--json] [ref]");
  process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("Error:", msg);
    process.exitCode = 1;
  });
}
