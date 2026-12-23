import * as fs from "node:fs/promises";
import * as path from "node:path";
import { utcNow, writeJsonAtomic } from "../persistence.js";

export async function appendNightOpsEvent(
  runsBaseDir: string,
  nightRunId: string,
  eventType: string,
  sha?: string,
  detail?: unknown
): Promise<void> {
  const runDir = path.resolve(runsBaseDir, nightRunId);
  const eventsPath = path.join(runDir, "events.jsonl");
  await fs.mkdir(runDir, { recursive: true });

  let needsNewline = false;
  try {
    const stat = await fs.stat(eventsPath);
    if (stat.size > 0) {
      const handle = await fs.open(eventsPath, "r");
      const buf = Buffer.alloc(1);
      await handle.read(buf, 0, 1, stat.size - 1);
      await handle.close();
      if (buf[0] !== 10 && buf[0] !== 13) {
        needsNewline = true;
      }
    }
  } catch {}

  const eventObj: Record<string, unknown> = {
    timestamp: utcNow(),
    nightRunId,
    eventType,
    ...(sha ? { sha } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
  let line = JSON.stringify(eventObj) + "\n";
  if (needsNewline) {
    line = "\n" + line;
  }
  await fs.appendFile(eventsPath, line, "utf8");
}
