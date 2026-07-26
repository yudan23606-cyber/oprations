const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const { executeModel } = require("../server/ai/modelExecutor");
const { sanitizeExecutionSnapshot } = require("../server/ai/executionLog");
const { runModel } = require("../server/modelGateway");

function model(id, overrides = {}) {
  return {
    id,
    provider: "test",
    modelName: `${id}-name`,
    capabilities: ["text_generation"],
    status: "enabled",
    unitCost: 0.5,
    ...overrides
  };
}

function fixtureDb(overrides = {}) {
  return {
    aiModels: [model("primary"), model("fallback")],
    projectAiConfigs: [],
    accountAiConfigs: [],
    modelRoutes: [],
    aiExecutionLogs: [],
    ...overrides
  };
}

function fixtureContext(overrides = {}) {
  return {
    projectId: "project-1",
    accountId: "account-1",
    workflowId: "workflow-1",
    workflowRunId: "run-1",
    nodeKey: "script",
    taskType: "copy",
    capability: "text_generation",
    nodeConfig: {
      primaryModelId: "primary",
      fallbackModelId: "fallback",
      retryCount: 1
    },
    ...overrides
  };
}

function clock(...values) {
  let index = 0;
  return () => new Date(values[Math.min(index++, values.length - 1)]);
}

test("retries primary then uses fallback and records every attempt", async () => {
  const db = fixtureDb();
  const attempts = [];
  const result = await executeModel({
    db,
    context: fixtureContext(),
    request: { prompt: "hello" },
    invoke: async (selected) => {
      attempts.push(selected.id);
      if (selected.id === "primary") throw new Error("primary failed");
      return { output: { ok: true }, usage: { total_tokens: 12, cost: 0.25 } };
    },
    now: clock(
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.010Z",
      "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:01.020Z",
      "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:02.030Z"
    )
  });

  assert.deepEqual(attempts, ["primary", "primary", "fallback"]);
  assert.equal(result.model.id, "fallback");
  assert.deepEqual(result.output, { ok: true });
  assert.equal(result.logs.length, 3);
  assert.strictEqual(result.logs[0], db.aiExecutionLogs[0]);
  assert.deepEqual(result.logs.map((entry) => entry.status), ["failed", "failed", "success"]);
  assert.deepEqual(result.logs.map((entry) => entry.durationMs), [10, 20, 30]);
  assert.deepEqual(result.logs.map((entry) => entry.modelId), ["primary", "primary", "fallback"]);
  assert.equal(result.logs[2].tokenUsage.total_tokens, 12);
  assert.equal(result.logs[2].cost, 0.25);
});

test("retryCount zero invokes the primary once and does not require a fallback", async () => {
  const db = fixtureDb({ aiModels: [model("primary")] });
  const attempts = [];
  const result = await executeModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "once" },
    invoke: async (selected) => {
      attempts.push(selected.id);
      return { output: "ok" };
    }
  });

  assert.deepEqual(attempts, ["primary"]);
  assert.equal(result.output, "ok");
  assert.equal(db.aiExecutionLogs.length, 1);
});

test("a failed primary without fallback stops after its configured attempts", async () => {
  const db = fixtureDb({ aiModels: [model("primary")] });
  let attempts = 0;
  await assert.rejects(
    executeModel({
      db,
      context: fixtureContext({
        nodeConfig: { primaryModelId: "primary", retryCount: 0 }
      }),
      request: { prompt: "no fallback" },
      invoke: async () => {
        attempts += 1;
        throw new Error("unavailable");
      }
    }),
    (error) => {
      assert.equal(error.logs.length, 1);
      return true;
    }
  );

  assert.equal(attempts, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
});

test("all failures throw an error carrying every persisted attempt log", async () => {
  const db = fixtureDb();
  await assert.rejects(
    executeModel({
      db,
      context: fixtureContext(),
      request: { prompt: "fail" },
      invoke: async (selected) => {
        const error = new Error(`${selected.id} unavailable`);
        error.authorization = "Bearer secret";
        throw error;
      }
    }),
    (error) => {
      assert.match(error.message, /all model attempts failed/i);
      assert.equal(error.logs.length, 3);
      assert.strictEqual(error.logs[2], db.aiExecutionLogs[2]);
      assert.deepEqual(error.logs.map((entry) => entry.status), ["failed", "failed", "failed"]);
      assert.equal(JSON.stringify(error.logs).includes("Bearer secret"), false);
      return true;
    }
  );
});

test("sanitizes recursive secrets and truncates strings above 8000 characters", () => {
  const snapshot = sanitizeExecutionSnapshot({
    apiKey: "top-secret",
    nested: {
      Authorization: "Bearer secret",
      passwordHint: "secret",
      safe: "kept",
      list: [{ accessToken: "secret", value: "visible" }]
    },
    long: "x".repeat(9000)
  });

  assert.deepEqual(snapshot.nested, { safe: "kept", list: [{ value: "visible" }] });
  assert.equal(snapshot.long.length, 8000);
  assert.equal(JSON.stringify(snapshot).includes("secret"), false);
});

test("logs full execution context, sanitized snapshots, usage, cost, and a deterministic prompt hash", async () => {
  const db = fixtureDb();
  const request = {
    prompt: "hello",
    apiKey: "request-secret",
    metadata: { password: "hidden", locale: "zh-CN" }
  };
  const result = await executeModel({
    db,
    context: fixtureContext(),
    request,
    invoke: async () => ({
      output: { text: "done", authorization: "response-secret" },
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      cost: 1.75
    }),
    now: clock("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.005Z")
  });
  const log = result.logs[0];

  assert.deepEqual(
    {
      projectId: log.projectId,
      accountId: log.accountId,
      workflowId: log.workflowId,
      workflowRunId: log.workflowRunId,
      nodeKey: log.nodeKey,
      taskType: log.taskType,
      capability: log.capability,
      provider: log.provider,
      modelId: log.modelId,
      modelName: log.modelName,
      configSource: log.configSource,
      status: log.status,
      createdAt: log.createdAt
    },
    {
      projectId: "project-1",
      accountId: "account-1",
      workflowId: "workflow-1",
      workflowRunId: "run-1",
      nodeKey: "script",
      taskType: "copy",
      capability: "text_generation",
      provider: "test",
      modelId: "primary",
      modelName: "primary-name",
      configSource: "node",
      status: "success",
      createdAt: "2026-01-01T00:00:00.000Z"
    }
  );
  assert.deepEqual(log.inputSnapshot, {
    prompt: "hello",
    metadata: { locale: "zh-CN" }
  });
  assert.deepEqual(log.outputSnapshot, { text: "done" });
  assert.deepEqual(log.tokenUsage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
  assert.equal(log.cost, 1.75);
  assert.equal(log.promptHash, crypto.createHash("sha256").update("hello").digest("hex"));
  assert.equal(JSON.stringify(log).includes("secret"), false);
});

test("gateway executes an explicit orchestration request and preserves legacy cost logs", async () => {
  const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [] });
  const result = await runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "through gateway" },
    invoke: async () => ({
      output: { text: "gateway output" },
      usage: { total_tokens: 20 },
      cost: 0.75
    })
  });

  assert.deepEqual(result.output, { text: "gateway output" });
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual(
    {
      projectId: db.aiCostLogs[0].projectId,
      taskType: db.aiCostLogs[0].taskType,
      modelName: db.aiCostLogs[0].modelName,
      provider: db.aiCostLogs[0].provider,
      tokens: db.aiCostLogs[0].tokens,
      cost: db.aiCostLogs[0].cost
    },
    {
      projectId: "project-1",
      taskType: "copy",
      modelName: "primary-name",
      provider: "test",
      tokens: 20,
      cost: 0.75
    }
  );
});
