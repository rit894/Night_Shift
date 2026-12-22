import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensureNewRunDir,
  getRunDir,
  saveTask,
  saveResult,
  saveState,
  appendEvent,
  renderSummaryMarkdown,
  saveSummary,
} from "../src/persistence.js";
import {
  SCHEMA_VERSION,
  validatePlannerDraft,
  validatePlannerTask,
  validateWorkerResult,
  validateRunEvent,
  resolveAllowedPath,
  sanitizeMetadata,
  type PlannerTask,
  type WorkerResult,
  type RunState,
} from "../src/contracts.js";
import {
  canonicalizeJson,
  verifyHandoffMatch,
} from "../src/workflow.js";

test("1. Task validation", async () => {
  const validDraft = {
    instruction: "Perform audit task on allowlisted files.",
    inputFiles: ["README.md", "package.json", ".env.example"],
    acceptanceCheck: "Verify README",
    constraints: [],
  };

  const validTask: PlannerTask = {
    schemaVersion: SCHEMA_VERSION,
    runId: "run-test-1",
    taskId: "task-1",
    createdAt: new Date().toISOString(),
    sourceAgent: "planner",
    targetAgent: "worker",
    instruction: "Perform audit task on allowlisted files.",
    inputFiles: ["README.md", "package.json", ".env.example"],
    acceptanceCheck: "Verify README",
    constraints: [],
  };

  const draftRes = validatePlannerDraft(validDraft);
  assert.equal(draftRes.ok, true);

  const taskRes = validatePlannerTask(validTask);
  assert.equal(taskRes.ok, true);

  // Missing/blank instruction
  const blankInst = validatePlannerDraft({ ...validDraft, instruction: "" });
  assert.equal(blankInst.ok, false);
  const spaceInst = validatePlannerDraft({ ...validDraft, instruction: "   " });
  assert.equal(spaceInst.ok, false);

  // Wrong schemaVersion on task
  const wrongSchema = validatePlannerTask({ ...validTask, schemaVersion: "2.0.0" });
  assert.equal(wrongSchema.ok, false);

  // Non-UTC timestamp on task
  const nonUtc = validatePlannerTask({ ...validTask, createdAt: "2023-01-01T00:00:00+01:00" });
  assert.equal(nonUtc.ok, false);

  // Non-allowlisted inputFiles like .env and src/index.ts
  const envInput = validatePlannerDraft({ ...validDraft, inputFiles: ["README.md", ".env"] });
  assert.equal(envInput.ok, false);
  const srcInput = validatePlannerDraft({ ...validDraft, inputFiles: ["README.md", "src/index.ts"] });
  assert.equal(srcInput.ok, false);
});

test("2. Task ID mismatch and read-only enforcement", async () => {
  const validResult: WorkerResult = {
    schemaVersion: SCHEMA_VERSION,
    runId: "run-abc",
    taskId: "task-123",
    agentName: "worker",
    status: "completed",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 100,
    filesInspected: ["README.md"],
    filesChanged: [],
    findings: [],
    evidence: [],
    acceptanceCheckPassed: true,
    errors: [],
  };

  const resultRes = validateWorkerResult(validResult, "run-abc", "task-123");
  assert.equal(resultRes.ok, true);

  // Mismatched taskId
  const badTaskId = validateWorkerResult(validResult, "run-abc", "task-999");
  assert.equal(badTaskId.ok, false);

  // Mismatched runId
  const badRunId = validateWorkerResult(validResult, "run-xyz", "task-123");
  assert.equal(badRunId.ok, false);

  // Non-empty filesChanged
  const badFilesChanged = validateWorkerResult(
    { ...validResult, filesChanged: ["README.md"] },
    "run-abc",
    "task-123"
  );
  assert.equal(badFilesChanged.ok, false);
});

test("3. Persistence without overwriting earlier runs", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nightshift-test-"));
  try {
    const runADir = await ensureNewRunDir(tmpDir, "runA");
    const runBDir = await ensureNewRunDir(tmpDir, "runB");

    // ensureNewRunDir throws when called a second time with runA
    await assert.rejects(async () => {
      await ensureNewRunDir(tmpDir, "runA");
    });

    const now = new Date().toISOString();
    const taskObj: PlannerTask = {
      schemaVersion: SCHEMA_VERSION,
      runId: "runA",
      taskId: "t1",
      createdAt: now,
      sourceAgent: "planner",
      targetAgent: "worker",
      instruction: "Do something",
      inputFiles: ["README.md"],
      acceptanceCheck: "Check README",
      constraints: [],
    };
    const resultObj: WorkerResult = {
      schemaVersion: SCHEMA_VERSION,
      runId: "runA",
      taskId: "t1",
      agentName: "worker",
      status: "completed",
      startedAt: now,
      finishedAt: now,
      durationMs: 50,
      filesInspected: ["README.md"],
      filesChanged: [],
      findings: [
        {
          severity: "info",
          summary: "Found info",
          detail: "Detailed info",
          file: "README.md",
        },
      ],
      evidence: [
        {
          file: "README.md",
          claim: "Some claim",
          detail: "Some detail",
        },
      ],
      acceptanceCheckPassed: true,
      errors: [],
    };
    const stateObj: RunState = {
      schemaVersion: SCHEMA_VERSION,
      runId: "runA",
      taskId: "t1",
      lastCompletedStep: "audit",
      status: "running",
      updatedAt: now,
      model: "gpt-4",
    };

    await saveTask(runADir, taskObj);
    const taskBeforeJson = await fs.readFile(path.join(runADir, "task.json"), "utf-8");

    await saveResult(runADir, resultObj);
    await saveState(runADir, stateObj);

    const syntheticApiKey = "AIza" + "0".repeat(35);
    await appendEvent(runADir, {
      eventId: "evt-1",
      timestamp: now,
      runId: "runA",
      taskId: "t1",
      agent: "worker",
      eventType: "task.created",
      status: "started",
      metadata: { apiKey: syntheticApiKey },
    });

    const summaryText = renderSummaryMarkdown({
      task: taskObj,
      result: resultObj,
      state: stateObj,
      model: "gpt-4",
      runDir: runADir,
    });
    await saveSummary(runADir, summaryText);

    // Save runB as well
    const runBTask: PlannerTask = { ...taskObj, runId: "runB" };
    await saveTask(runBDir, runBTask);

    // Verify runA/task.json is unchanged
    const taskAfterJson = await fs.readFile(path.join(runADir, "task.json"), "utf-8");
    assert.equal(taskAfterJson, taskBeforeJson);

    // Verify events.jsonl parses and validates, and syntheticApiKey is redacted to [REDACTED]
    const eventsContent = await fs.readFile(path.join(runADir, "events.jsonl"), "utf-8");
    const lines = eventsContent.trim().split("\n");
    for (const line of lines) {
      const parsed = JSON.parse(line);
      const evCheck = validateRunEvent(parsed);
      assert.equal(evCheck.ok, true);
      const meta = parsed.metadata as Record<string, unknown>;
      assert.equal(meta.apiKey, "[REDACTED]");
    }

    // Verify renderSummaryMarkdown output
    assert.ok(summaryText.includes("runA"));
    assert.ok(summaryText.includes("t1"));
    assert.equal(summaryText.includes("[object Object]"), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("4. Out-of-scope file access", async () => {
  const repoRoot = process.cwd();

  // resolveAllowedPath accepts README.md, package.json, .env.example
  assert.equal(resolveAllowedPath(repoRoot, "README.md"), path.resolve(repoRoot, "README.md"));
  assert.equal(resolveAllowedPath(repoRoot, "package.json"), path.resolve(repoRoot, "package.json"));
  assert.equal(resolveAllowedPath(repoRoot, ".env.example"), path.resolve(repoRoot, ".env.example"));

  // resolveAllowedPath throws for escaping or disallowed paths
  const invalidPaths = [
    "../README.md",
    "..\\README.md",
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    "README.md\0.txt",
    ".env",
    "package-lock.json",
    "",
  ];

  for (const p of invalidPaths) {
    assert.throws(() => {
      resolveAllowedPath(repoRoot, p);
    });
  }

  // getRunDir throws for ../escape, a/b, a\\b, and ""
  const invalidRunDirs = ["../escape", "a/b", "a\\b", ""];
  for (const r of invalidRunDirs) {
    assert.throws(() => {
      getRunDir("runs", r);
    });
  }
});

test("5. Valid complete handoff", () => {
  const task = { instruction: "do work", inputFiles: ["README.md"] };

  // Direct strings
  const res1 = verifyHandoffMatch(JSON.stringify(task), JSON.stringify(task));
  assert.equal(res1.matched, true);
  assert.equal(res1.method, "canonical-json");

  // Omega wrappers
  const res2 = verifyHandoffMatch({ content: JSON.stringify(task) }, { content: JSON.stringify(task) });
  assert.equal(res2.matched, true);

  const res3 = verifyHandoffMatch({ content: task }, { content: task });
  assert.equal(res3.matched, true);

  const res4 = verifyHandoffMatch([{ type: "text", text: JSON.stringify(task) }], [{ type: "text", text: JSON.stringify(task) }]);
  assert.equal(res4.matched, true);

  const res5 = verifyHandoffMatch({ input: { content: JSON.stringify(task) } }, { input: { content: JSON.stringify(task) } });
  assert.equal(res5.matched, true);
});

test("6. Truncated handoff", () => {
  const truncatedJson = '{"instruction": "do work", "inputFiles": ["README';
  const truncatedFence = '```json\n{"instruction": "do work"\n';

  const r1 = verifyHandoffMatch(truncatedJson, truncatedJson);
  assert.equal(r1.matched, false);
  assert.equal(r1.method, "none");

  const r2 = verifyHandoffMatch(truncatedFence, truncatedFence);
  assert.equal(r2.matched, false);
  assert.equal(r2.method, "none");
});

test("7. Modified task instructions", () => {
  const pOut = { instruction: "original instruction here", inputFiles: ["README.md"] };
  const wIn = { instruction: "modified instruction here", inputFiles: ["README.md"] };

  const res = verifyHandoffMatch(pOut, wIn);
  assert.equal(res.matched, false);
  assert.equal(res.method, "canonical-json");
  assert.ok(res.reason?.includes("instruction"));
});

test("8. Matching first 80 characters but different remaining content", () => {
  const base = "A".repeat(100);
  const pOut = { instruction: base + " planner specific ending", inputFiles: ["README.md"] };
  const wIn = { instruction: base + " worker different ending", inputFiles: ["README.md"] };

  const res = verifyHandoffMatch(pOut, wIn);
  assert.equal(res.matched, false);
  assert.ok(res.reason?.includes("instruction"));
});

test("9. Missing or malformed Worker input", () => {
  const pOut = { instruction: "do work", inputFiles: ["README.md"] };
  const badInputs = [
    undefined,
    null,
    "",
    "   ",
    "{bad json",
    "[]",
    "123",
  ];

  for (const input of badInputs) {
    const res = verifyHandoffMatch(pOut, input);
    assert.equal(res.matched, false);
    assert.equal(res.method, "none");
  }

  const emptyObj = verifyHandoffMatch(pOut, "{}");
  assert.equal(emptyObj.matched, false);
  assert.equal(emptyObj.method, "canonical-json");
});

test("10. Equivalent JSON with different property ordering", () => {
  const objA = { instruction: "do work", inputFiles: ["README.md"], acceptanceCheck: "check" };
  const objB = { acceptanceCheck: "check", inputFiles: ["README.md"], instruction: "do work" };

  const res = verifyHandoffMatch(
    "   ```json\n" + JSON.stringify(objA) + "\n```   ",
    JSON.stringify(objB)
  );
  assert.equal(res.matched, true);
  assert.equal(res.method, "canonical-json");
  assert.equal(canonicalizeJson(objA), canonicalizeJson(objB));
});

test("11. Numeric token-count preservation", () => {
  const meta = {
    inputTokens: 150,
    outputTokens: 50,
    reasoningTokens: 10,
    totalTokens: 210,
    promptTokens: 140,
    completionTokens: 60,
    cacheReadInputTokens: 20,
    cacheWriteInputTokens: 10,
    usage: {
      inputTokens: 100,
      outputTokens: 30,
    },
    apiKey: "secret-key-string",
    inputTokensStr: "should-redact",
  };

  const sanitized = sanitizeMetadata(meta) as Record<string, unknown>;
  assert.equal(sanitized.inputTokens, 150);
  assert.equal(sanitized.outputTokens, 50);
  assert.equal(sanitized.reasoningTokens, 10);
  assert.equal(sanitized.totalTokens, 210);
  assert.equal(sanitized.promptTokens, 140);
  assert.equal(sanitized.completionTokens, 60);
  assert.equal(sanitized.cacheReadInputTokens, 20);
  assert.equal(sanitized.cacheWriteInputTokens, 10);
  assert.equal((sanitized.usage as Record<string, unknown>).inputTokens, 100);
  assert.equal(sanitized.apiKey, "[REDACTED]");
  assert.equal(sanitized.inputTokensStr, "[REDACTED]");
});

test("12. Sensitive credential redaction", () => {
  const synthetic1 = "AIza" + "0".repeat(35);
  const synthetic2 = "sk-" + "a".repeat(24);
  const synthetic3 = "ghp_" + "b".repeat(36);
  const synthetic4 = "Bearer " + "c".repeat(24);

  const sensitive = {
    apiKey: "123",
    api_key: "123",
    authToken: "123",
    accessToken: "123",
    secret: "123",
    password: "123",
    cookie: "123",
    authorization: "123",
    credential: "123",
    syn1: synthetic1,
    syn2: synthetic2,
    syn3: synthetic3,
    syn4: synthetic4,
  };

  const sanitized = sanitizeMetadata(sensitive);
  for (const k of Object.keys(sensitive)) {
    assert.equal((sanitized as Record<string, unknown>)[k], "[REDACTED]");
  }
});