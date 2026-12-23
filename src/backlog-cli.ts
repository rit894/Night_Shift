import path from "node:path";
import { setupBacklogRepo } from "./backlog.js";

export async function main(): Promise<void> {
  const projectRoot = process.cwd();
  const manifest = await setupBacklogRepo({ projectRoot });

  console.log(`Base Commit SHA: ${manifest.baseCommitId}`);
  console.log(`Base Tests SHA-256: ${manifest.baseTestsSha256}`);
  console.log("Backlog Commits:");
  for (const entry of manifest.commits) {
    const shortId = entry.commitId.slice(0, 7);
    console.log(`[${entry.id}] category=${entry.category}, commitId=${shortId}, message="${entry.message}"`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
