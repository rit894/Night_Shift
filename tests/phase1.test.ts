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
