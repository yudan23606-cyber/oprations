const test = require("node:test");
const assert = require("node:assert/strict");

const { executionLog } = require("../server/ai/executionLog");
const { executeModel } = require("../server/ai/modelExecutor");
const { callRealModel } = require("../server/modelGateway");

test("durable AI execution errors retain only a bounded stable safe projection", () => {
  const error = new Error(
    "provider trace raw body: Bearer TOPSECRET123 at C:/private/provider.json prompt=do-not-store"
  );
  error.statusCode = 502;
  error.code = "TOKEN_PRIVATE_CONTEXT";
  error.response = {
    body: "sk-provider-secret-123456",
    context: "C:/private/context.json"
  };

  const log = executionLog({
    invocationId: "invocation-safe-error",
    context: { projectId: "project-a", capability: "text_generation" },
    model: { id: "model-a", provider: "test", modelName: "model-a" },
    configSource: "node",
    request: { prompt: "safe request" },
    error,
    startedAt: new Date("2026-08-22T00:00:00.000Z"),
    durationMs: 1
  });

  assert.deepEqual(Object.keys(log.error).sort(), ["category", "code", "message", "name", "statusCode"]);
  assert.equal(log.error.category, "provider_error");
  assert.equal(log.error.code, "AI_PROVIDER_ERROR");
  assert.equal(log.error.statusCode, 502);
  assert.equal(log.error.message, "AI provider request failed");
  const serialized = JSON.stringify(log.error);
  for (const forbidden of ["TOPSECRET123", "private", "provider.json", "raw body", "prompt", "context", "sk-provider-secret"]) {
    assert.doesNotMatch(serialized, new RegExp(forbidden, "i"), forbidden);
  }
});

test("provider HTTP failures retain a safe status classification without their raw response body", async () => {
  const db = {
    aiModels: [{
      id: "model-http", provider: "test", modelName: "model-http",
      capabilities: ["text_generation"], status: "enabled"
    }],
    accountAiConfigs: [{
      projectId: "project-http", accountId: "account-http",
      defaults: { text_generation: { primaryModelId: "model-http", retryCount: 0 } }
    }],
    projectAiConfigs: [], modelRoutes: [], aiExecutionLogs: []
  };

  await assert.rejects(executeModel({
    db,
    context: {
      projectId: "project-http", accountId: "account-http",
      capability: "text_generation", taskType: "copy"
    },
    request: { prompt: "safe" },
    invoke: (model) => callRealModel({
      route: model,
      taskType: "copy",
      input: {},
      providerApiKey: "test-key",
      providerBaseUrl: "https://provider.invalid/v1",
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        statusText: "Rate limited",
        json: async () => ({
          error: { message: "raw body Bearer HTTP_SECRET_123 at C:/private/http.json" }
        })
      })
    })
  }), /model attempts failed/i);

  assert.deepEqual(db.aiExecutionLogs[0].error, {
    name: "Error",
    category: "rate_limit",
    code: "AI_PROVIDER_RATE_LIMIT",
    statusCode: 429,
    message: "AI provider rate limit was reached"
  });
  assert.doesNotMatch(JSON.stringify(db.aiExecutionLogs[0].error), /HTTP_SECRET|private|raw body/i);
});
