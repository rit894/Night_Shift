import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CandidateCommit {
  commitId: string;
  subject: string;
}

export async function listCandidateCommits(repoDir: string): Promise<CandidateCommit[]> {
  let stdout = "";
  try {
    const res = await execFileAsync(
      "git",
      ["for-each-ref", "--sort=committerdate", "--format=%(objectname)%09%(subject)", "refs/heads/backlog"],
      {
        cwd: repoDir,
        shell: false,
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 2 * 1024 * 1024,
      }
    );
    stdout = res.stdout;
  } catch {
    return [];
  }

  const lines = stdout.split(/\r?\n/);
  const commits: CandidateCommit[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tabIdx = trimmed.indexOf("\t");
    if (tabIdx === -1) continue;
    const commitId = trimmed.slice(0, tabIdx).trim();
    const subject = trimmed.slice(tabIdx + 1).trim();
    if (commitId && /^[0-9a-f]{40}$/i.test(commitId)) {
      commits.push({ commitId, subject });
    }
  }
  return commits;
}
