const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { executeModel } = require("../server/ai/modelExecutor");
const { sanitizeExecutionSnapshot } = require("../server/ai/executionLog");
const {
  buildModelResult,
  costLogFromResult,
  providerResponseFromResult,
  runModel
} = require("../server/modelGateway");
const { createTempDataDir } = require("./helpers/temp-db");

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

test("persists after every attempt, including each failure before fallback", async () => {
  const db = fixtureDb();
  const persistedLengths = [];

  const result = await executeModel({
    db,
    context: fixtureContext(),
    request: { prompt: "persist attempts" },
    invoke: async (selected) => {
      if (selected.id === "primary") throw new Error("primary failed");
      return { output: "fallback worked" };
    },
    persistAttempt: () => persistedLengths.push(db.aiExecutionLogs.length)
  });

  assert.equal(result.output, "fallback worked");
  assert.deepEqual(persistedLengths, [1, 2, 3]);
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

test("sanitizes additional credential-shaped keys", () => {
  const snapshot = sanitizeExecutionSnapshot({
    bearerToken: "bearer-secret",
    idToken: "identity-secret",
    privateKey: "private-secret",
    signingPrivateKey: "signing-secret",
    sessionToken: "session-secret",
    csrfToken: "csrf-secret",
    authToken: "auth-secret",
    safe: "visible"
  });

  assert.deepEqual(snapshot, { safe: "visible" });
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
    }),
    persistDatabase: () => {}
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
      cost: db.aiCostLogs[0].cost,
      usageStatus: db.aiCostLogs[0].usageStatus,
      estimatedTokens: db.aiCostLogs[0].estimatedTokens,
      estimatedCost: db.aiCostLogs[0].estimatedCost
    },
    {
      projectId: "project-1",
      taskType: "copy",
      modelName: "primary-name",
      provider: "test",
      tokens: 20,
      cost: 0.75,
      usageStatus: "reported",
      estimatedTokens: null,
      estimatedCost: null
    }
  );
});

test("gateway persists one cost log for a failed attempt carrying billable metadata", async () => {
  const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [] });
  const liveModel = model("primary", {
    provider: "live-provider",
    modelName: "live-primary-name",
    unitCost: 2
  });

  await assert.rejects(runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "bill failed validation" },
    invoke: async () => {
      const error = new Error("schema invalid");
      error.recordModelAttempt = true;
      error.attemptResponse = { usage: { total_tokens: 1000 } };
      error.executedModel = liveModel;
      throw error;
    },
    persistDatabase: () => {}
  }), /all model attempts failed/i);

  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.equal(db.aiExecutionLogs[0].invocationId, db.aiCostLogs[0].invocationId);
  assert.deepEqual({
    provider: db.aiCostLogs[0].provider,
    modelName: db.aiCostLogs[0].modelName,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost
  }, {
    provider: "live-provider",
    modelName: "live-primary-name",
    tokens: 1000,
    cost: 2
  });
});

test("gateway records a completed no-usage response as unreported without fake actual zeroes", async () => {
  const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [] });

  const result = await runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "successful response without usage" },
    invoke: async () => ({ output: { ok: true } }),
    persistDatabase: () => {}
  });

  assert.deepEqual(result.output, { ok: true });
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "unreported",
    tokens: null,
    cost: null,
    estimatedTokens: 120,
    estimatedCost: 0.06
  });
  assert.equal(db.aiCostLogs.reduce((sum, item) => sum + Number(item.cost || 0), 0), 0);
});

test("gateway keeps provider-reported cost while leaving unreported token totals nullable", async () => {
  const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [] });

  await runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "cost-only provider response" },
    invoke: async () => ({
      output: { ok: true },
      usage: { cost: 0.75 },
      cost: 0.75
    }),
    persistDatabase: () => {}
  });

  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    usageStatus: "reported",
    tokens: null,
    cost: 0.75,
    estimatedTokens: 120,
    estimatedCost: null
  });
});

test("gateway marks a top-level provider cost as reported while leaving tokens nullable", async () => {
  const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [] });

  await runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "top-level cost-only provider response" },
    invoke: async () => ({ output: { ok: true }, cost: 0.75 }),
    persistDatabase: () => {}
  });

  assert.deepEqual({
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    usageStatus: "reported",
    tokens: null,
    cost: 0.75,
    estimatedTokens: 120,
    estimatedCost: null
  });
});

test("gateway keeps reported tokens but leaves cost nullable when live pricing is absent", async () => {
  const db = fixtureDb({
    aiModels: [model("primary", { unitCost: undefined })],
    aiExecutionLogs: [],
    aiCostLogs: []
  });

  await runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "reported usage without live pricing" },
    invoke: async () => ({ output: { ok: true }, usage: { total_tokens: 100 } }),
    persistDatabase: () => {}
  });

  assert.equal(db.aiExecutionLogs[0].cost, null);
  assert.deepEqual({
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    usageStatus: "reported",
    tokens: 100,
    cost: null,
    estimatedTokens: null,
    estimatedCost: null
  });
});

test("gateway preserves explicit reported zero usage and zero live pricing", async () => {
  const db = fixtureDb({
    aiModels: [model("primary", { unitCost: 0 })],
    aiExecutionLogs: [],
    aiCostLogs: []
  });

  await runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "reported zero usage" },
    invoke: async () => ({ output: { ok: true }, usage: { total_tokens: 0 } }),
    persistDatabase: () => {}
  });

  assert.deepEqual({
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    usageStatus: "reported",
    tokens: 0,
    cost: 0,
    estimatedTokens: null,
    estimatedCost: null
  });
});

test("gateway records a completed schema-invalid response without usage as unreported", async () => {
  const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [] });

  await assert.rejects(runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "completed validation failure without usage" },
    invoke: async () => {
      const error = new Error("schema invalid");
      error.recordModelAttempt = true;
      error.attemptResponse = {};
      throw error;
    },
    persistDatabase: () => {}
  }), /all model attempts failed/i);

  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "unreported",
    tokens: null,
    cost: null,
    estimatedTokens: 120,
    estimatedCost: 0.06
  });
});

test("gateway records a completed response and rolls back partial usage when its post-response hook fails", async () => {
  const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [], characterUsageLogs: [] });
  let providerCalls = 0;

  await assert.rejects(runModel({
    db,
    context: fixtureContext({
      nodeConfig: { primaryModelId: "primary", retryCount: 0 }
    }),
    request: { prompt: "completed response before hook failure" },
    invoke: async () => {
      providerCalls += 1;
      return { output: { ok: true }, usage: { total_tokens: 1000 } };
    },
    onSuccessfulAttempt: async () => {
      db.characterUsageLogs.push({ id: "partial-usage" });
      throw new Error("usage persistence failed");
    },
    persistDatabase: () => {}
  }), /usage persistence failed/i);

  assert.equal(providerCalls, 1);
  assert.deepEqual(db.characterUsageLogs, []);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiExecutionLogs[0].status, "failed");
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "reported",
    tokens: 1000,
    cost: 0.5
  });
});

test("legacy M1 cost conversion keeps pre-status numeric fields reported", () => {
  const legacy = costLogFromResult("project-legacy", {
    route: { taskType: "legacy-copy", modelName: "legacy-model", provider: "legacy-provider" },
    usage: { tokens: 25, cost: 0.125 }
  });

  assert.deepEqual({
    projectId: legacy.projectId,
    taskType: legacy.taskType,
    modelName: legacy.modelName,
    provider: legacy.provider,
    tokens: legacy.tokens,
    cost: legacy.cost,
    usageStatus: legacy.usageStatus,
    estimatedTokens: legacy.estimatedTokens,
    estimatedCost: legacy.estimatedCost
  }, {
    projectId: "project-legacy",
    taskType: "legacy-copy",
    modelName: "legacy-model",
    provider: "legacy-provider",
    tokens: 25,
    cost: 0.125,
    usageStatus: "reported",
    estimatedTokens: null,
    estimatedCost: null
  });
});

test("legacy M1 real result preserves estimates while its audit marks actual usage unreported", async () => {
  const result = await buildModelResult({
    taskType: "legacy-copy",
    input: "legacy input",
    systemContext: "system",
    userPrompt: "legacy input",
    parseOutput: false,
    model: model("legacy-live", { provider: "test", unitCost: 2 }),
    providerTransport: {
      providerApiKey: "fake-key",
      providerBaseUrl: "https://provider.invalid/v1",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: "legacy output" } }] })
      })
    }
  });
  const costLog = costLogFromResult("project-legacy", result);

  assert.deepEqual(result.usage, {
    tokens: 120,
    cost: 0.24,
    usageStatus: "unreported",
    pricingStatus: "estimated",
    reportedTokens: null,
    reportedCost: null,
    estimatedTokens: 120,
    estimatedCost: 0.24
  });
  assert.deepEqual({
    usageStatus: costLog.usageStatus,
    tokens: costLog.tokens,
    cost: costLog.cost,
    estimatedTokens: costLog.estimatedTokens,
    estimatedCost: costLog.estimatedCost
  }, {
    usageStatus: "unreported",
    tokens: null,
    cost: null,
    estimatedTokens: 120,
    estimatedCost: 0.24
  });
});

test("default real-provider usage with missing pricing keeps the fallback projection estimate-only", async () => {
  const result = await buildModelResult({
    taskType: "legacy-copy",
    input: "usage-only missing-pricing input",
    systemContext: "system",
    userPrompt: "usage-only missing-pricing input",
    parseOutput: false,
    model: model("missing-pricing-live", { provider: "test", unitCost: undefined }),
    providerTransport: {
      providerApiKey: "fake-key",
      providerBaseUrl: "https://provider.invalid/v1",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: "legacy output" } }],
          usage: { total_tokens: 100 }
        })
      })
    }
  });
  const response = providerResponseFromResult(result);
  const costLog = costLogFromResult("project-legacy", result);

  assert.deepEqual(result.usage, {
    tokens: 100,
    cost: null,
    usageStatus: "reported",
    pricingStatus: "estimated",
    reportedTokens: 100,
    reportedCost: null,
    estimatedTokens: null,
    estimatedCost: 0.001
  });
  assert.deepEqual(response, {
    output: "legacy output",
    usage: { tokens: 100, total_tokens: 100 },
    pricingStatus: "estimated",
    estimatedCost: 0.001
  });
  assert.deepEqual({
    usageStatus: costLog.usageStatus,
    pricingStatus: costLog.pricingStatus,
    tokens: costLog.tokens,
    cost: costLog.cost,
    estimatedTokens: costLog.estimatedTokens,
    estimatedCost: costLog.estimatedCost
  }, {
    usageStatus: "reported",
    pricingStatus: "estimated",
    tokens: 100,
    cost: null,
    estimatedTokens: null,
    estimatedCost: 0.001
  });
});

test("legacy M1 unreported estimates honor an explicit zero live unit cost", async () => {
  const result = await buildModelResult({
    taskType: "legacy-copy",
    input: "zero-cost live input",
    systemContext: "system",
    userPrompt: "zero-cost live input",
    parseOutput: false,
    model: model("zero-cost-live", { provider: "test", unitCost: 0 }),
    providerTransport: {
      providerApiKey: "fake-key",
      providerBaseUrl: "https://provider.invalid/v1",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: "legacy output" } }] })
      })
    }
  });
  const costLog = costLogFromResult("project-legacy", result);

  assert.equal(result.usage.usageStatus, "unreported");
  assert.equal(result.usage.estimatedCost, 0);
  assert.equal(costLog.cost, null);
  assert.equal(costLog.estimatedCost, 0);
});

test("legacy M1 real result keeps cost-only provider usage separate from token estimates", async () => {
  const result = await buildModelResult({
    taskType: "legacy-copy",
    input: "cost-only live input",
    systemContext: "system",
    userPrompt: "cost-only live input",
    parseOutput: false,
    model: model("cost-only-live", { provider: "test", unitCost: undefined }),
    providerTransport: {
      providerApiKey: "fake-key",
      providerBaseUrl: "https://provider.invalid/v1",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: "legacy output" } }],
          usage: { cost: 0.75 }
        })
      })
    }
  });
  const response = providerResponseFromResult(result);
  const costLog = costLogFromResult("project-legacy", result);

  assert.deepEqual(result.usage, {
    tokens: 120,
    cost: 0.75,
    usageStatus: "reported",
    pricingStatus: "reported",
    reportedTokens: null,
    reportedCost: 0.75,
    estimatedTokens: 120,
    estimatedCost: null
  });
  assert.deepEqual(response, {
    output: "legacy output",
    usage: { cost: 0.75 },
    cost: 0.75,
    pricingStatus: "reported",
    estimatedTokens: 120
  });
  assert.deepEqual({
    usageStatus: costLog.usageStatus,
    tokens: costLog.tokens,
    cost: costLog.cost,
    estimatedTokens: costLog.estimatedTokens,
    estimatedCost: costLog.estimatedCost
  }, {
    usageStatus: "reported",
    tokens: null,
    cost: 0.75,
    estimatedTokens: 120,
    estimatedCost: null
  });
});

test("gateway derives failed-attempt billing from standard split token usage", async () => {
  for (const { usage, safeUsage } of [
    {
      usage: { prompt_tokens: 400, completion_tokens: 600 },
      safeUsage: { prompt_tokens: 400, completion_tokens: 600 }
    },
    {
      usage: { input_tokens: 250, output_tokens: 750 },
      safeUsage: { input_tokens: 250, output_tokens: 750 }
    },
    {
      usage: { total_tokens: "unknown", tokens: 1000 },
      safeUsage: { tokens: 1000 }
    }
  ]) {
    const db = fixtureDb({ aiExecutionLogs: [], aiCostLogs: [] });
    const liveModel = model("primary", {
      provider: "live-provider",
      modelName: "live-primary-name",
      unitCost: 2
    });

    await assert.rejects(runModel({
      db,
      context: fixtureContext({
        nodeConfig: { primaryModelId: "primary", retryCount: 0 }
      }),
      request: { prompt: "split token billing" },
      invoke: async () => {
        const error = new Error("schema invalid");
        error.recordModelAttempt = true;
        error.attemptResponse = { usage };
        error.executedModel = liveModel;
        throw error;
      },
      persistDatabase: () => {}
    }), /all model attempts failed/i);

    assert.equal(db.aiExecutionLogs.length, 1);
    assert.equal(db.aiCostLogs.length, 1);
    assert.deepEqual(db.aiExecutionLogs[0].tokenUsage, safeUsage);
    assert.equal(db.aiExecutionLogs[0].cost, 2);
    assert.deepEqual({
      invocationId: db.aiCostLogs[0].invocationId,
      tokens: db.aiCostLogs[0].tokens,
      cost: db.aiCostLogs[0].cost
    }, {
      invocationId: db.aiExecutionLogs[0].invocationId,
      tokens: 1000,
      cost: 2
    });
  }
});

test("gateway audit logs survive database reload after success and total failure", () => {
  const temp = createTempDataDir();
  try {
    const script = `
      const { defaultDatabase, writeDatabase } = require("./server/db");
      const { runModel } = require("./server/modelGateway");
      const db = defaultDatabase();
      db.aiModels = [
        { id: "primary", provider: "test", modelName: "primary-name", capabilities: ["text_generation"], status: "enabled" },
        { id: "fallback", provider: "test", modelName: "fallback-name", capabilities: ["text_generation"], status: "enabled" }
      ];
      db.projectAiConfigs = [];
      db.accountAiConfigs = [];
      db.modelRoutes = [];
      db.aiExecutionLogs = [];
      db.aiCostLogs = [];
      writeDatabase(db);
      const context = {
        projectId: "project-1", accountId: "account-1", workflowId: "workflow-1",
        workflowRunId: "run-1", nodeKey: "script", taskType: "copy",
        capability: "text_generation",
        nodeConfig: { primaryModelId: "primary", fallbackModelId: "fallback", retryCount: 1 }
      };
      (async () => {
        await runModel({ db, context, request: { prompt: "success" }, invoke: async () => ({ output: "ok", usage: { total_tokens: 2 }, cost: 0.1 }) });
        try {
          await runModel({ db, context, request: { prompt: "failure" }, invoke: async () => { throw new Error("offline"); } });
        } catch {}
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    execFileSync(process.execPath, ["-e", script], {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, DATA_DIR: temp.dataDir },
      stdio: "pipe"
    });

    const reloadScript = `
      const { readDatabase } = require("./server/db");
      const db = readDatabase();
      process.stdout.write(JSON.stringify({ aiExecutionLogs: db.aiExecutionLogs, aiCostLogs: db.aiCostLogs }));
    `;
    const reloaded = JSON.parse(execFileSync(process.execPath, ["-e", reloadScript], {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, DATA_DIR: temp.dataDir },
      encoding: "utf8"
    }));

    assert.deepEqual(
      reloaded.aiExecutionLogs.map((entry) => entry.status),
      ["success", "failed", "failed", "failed"]
    );
    assert.equal(reloaded.aiCostLogs.length, 1);
    assert.equal(reloaded.aiCostLogs[0].cost, 0.1);
    assert.equal(fs.existsSync(path.join(temp.dataDir, "ops-platform-db.json.tmp")), false);
  } finally {
    temp.cleanup();
  }
});
