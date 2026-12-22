import test from "node:test";
import assert from "node:assert/strict";
import {
  extractFailedStepError,
  isTransientWorkflowError,
  shouldRetryWorkflowResult,
  runWorkflowWithRetry,
} from "../src/retry.js";

test("a. extractFailedStepError", () => {
  // Returns the failed step error
  const res1 = extractFailedStepError({
    status: "failed",
    steps: [
      { nodeId: "agent_1_planner", status: "succeeded" },
      { nodeId: "agent_2_worker", status: "failed", error: "stream ended before a finish_reason" },
    ],
  });
  assert.equal(res1, "stream ended before a finish_reason");

  // Falls back to output.error
  const res2 = extractFailedStepError({
    status: "failed",
    output: { error: "fallback error string" },
  });
  assert.equal(res2, "fallback error string");

  // Caps at 500 chars
  const longMsg = "A".repeat(600);
  const res3 = extractFailedStepError({
    status: "failed",
    output: { error: longMsg },
  });
  assert.equal(res3.length, 500);
});

test("b. isTransientWorkflowError", () => {
  assert.equal(isTransientWorkflowError("stream ended before a finish_reason"), true);
  assert.equal(isTransientWorkflowError("ECONNRESET"), true);
  assert.equal(isTransientWorkflowError("503 High Demand"), true);
  assert.equal(isTransientWorkflowError("API key not valid"), false);
  assert.equal(isTransientWorkflowError("404 model not found"), false);
  assert.equal(isTransientWorkflowError("Invalid WorkerDraft"), false);
});

test("c. transient planner error then success", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    if (calls === 1) {
      return {
        status: "failed",
        steps: [{ nodeId: "agent_1_planner", kind: "agent", status: "failed", error: "stream ended before" }],
      };
    }
    return {
      status: "succeeded",
      steps: [
        { nodeId: "agent_1_planner", kind: "agent", status: "succeeded" },
        { nodeId: "agent_2_worker", kind: "agent", status: "succeeded" },
      ],
    };
  };

  let retryCount = 0;
  const res = await runWorkflowWithRetry(run, {
    maxRetries: 1,
    isRetryableThrown: () => false,
    onRetry: () => {
      retryCount++;
    },
    sleep: async () => {},
  });

  assert.equal(calls, 2);
  assert.equal(retryCount, 1);
  assert.equal(res.output.status, "succeeded");
  assert.equal(res.attempts, 2);
});

test("d. transient failure twice (max one retry)", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return {
      status: "failed",
      steps: [{ nodeId: "agent_1_planner", kind: "agent", status: "failed", error: "503 service unavailable" }],
    };
  };

  let retryCount = 0;
  const res = await runWorkflowWithRetry(run, {
    maxRetries: 1,
    isRetryableThrown: () => false,
    onRetry: () => {
      retryCount++;
    },
    sleep: async () => {},
  });

  assert.equal(calls, 2);
  assert.equal(retryCount, 1);
  assert.equal(res.output.status, "failed");
  assert.equal(res.attempts, 2);
});

test("e. non-transient failure", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return {
      status: "failed",
      steps: [{ nodeId: "agent_1_planner", kind: "agent", status: "failed", error: "401 unauthorized" }],
    };
  };

  let retryCount = 0;
  const res = await runWorkflowWithRetry(run, {
    maxRetries: 1,
    isRetryableThrown: () => false,
    onRetry: () => {
      retryCount++;
    },
    sleep: async () => {},
  });

  assert.equal(calls, 1);
  assert.equal(retryCount, 0);
  assert.equal(res.output.status, "failed");
  assert.equal(res.attempts, 1);
});

test("f. Planner step succeeded and worker step failed transiently: NOT retried", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return {
      status: "failed",
      steps: [
        { nodeId: "agent_1_planner", kind: "agent", status: "succeeded" },
        { nodeId: "agent_2_worker", kind: "agent", status: "failed", error: "timed out" },
      ],
    };
  };

  let retryCount = 0;
  const res = await runWorkflowWithRetry(run, {
    maxRetries: 1,
    isRetryableThrown: () => false,
    onRetry: () => {
      retryCount++;
    },
    sleep: async () => {},
  });

  assert.equal(calls, 1);
  assert.equal(retryCount, 0);
  assert.equal(res.attempts, 1);
});

test("g. Thrown retryable error then success", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    if (calls === 1) {
      throw new Error("socket hang up");
    }
    return { status: "succeeded" };
  };

  let retryCount = 0;
  const res = await runWorkflowWithRetry(run, {
    maxRetries: 1,
    isRetryableThrown: (err) => err instanceof Error && err.message.includes("socket hang up"),
    onRetry: () => {
      retryCount++;
    },
    sleep: async () => {},
  });

  assert.equal(calls, 2);
  assert.equal(retryCount, 1);
  assert.equal(res.output.status, "succeeded");
  assert.equal(res.attempts, 2);
});

test("g2. Thrown non-retryable error rethrown after 1 call", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    throw new Error("invalid api key");
  };

  await assert.rejects(async () => {
    await runWorkflowWithRetry(run, {
      maxRetries: 1,
      isRetryableThrown: () => false,
      onRetry: () => {},
      sleep: async () => {},
    });
  }, /invalid api key/);

  assert.equal(calls, 1);
});

test("h. maxRetries clamping and zero", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return {
      status: "failed",
      steps: [{ nodeId: "agent_1_planner", kind: "agent", status: "failed", error: "stream ended before" }],
    };
  };

  const res = await runWorkflowWithRetry(run, {
    maxRetries: 0,
    isRetryableThrown: () => false,
    onRetry: () => {},
    sleep: async () => {},
  });

  assert.equal(calls, 1);
  assert.equal(res.attempts, 1);

  // maxRetries: 5 clamped to 1 retry
  calls = 0;
  const res2 = await runWorkflowWithRetry(run, {
    maxRetries: 5,
    isRetryableThrown: () => false,
    onRetry: () => {},
    sleep: async () => {},
  });
  assert.equal(calls, 2);
  assert.equal(res2.attempts, 2);
});

test("i. Success on first call", async () => {
  let calls = 0;
  const run = async () => {
    calls++;
    return { status: "succeeded" };
  };

  const res = await runWorkflowWithRetry(run, {
    maxRetries: 1,
    isRetryableThrown: () => false,
    onRetry: () => {},
    sleep: async () => {},
  });

  assert.equal(calls, 1);
  assert.equal(res.attempts, 1);
  assert.equal(res.output.status, "succeeded");
});
