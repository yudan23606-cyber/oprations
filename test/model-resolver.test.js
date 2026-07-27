const test = require("node:test");
const assert = require("node:assert/strict");

const {
  listCompatibleModels,
  validateModelSelection
} = require("../server/ai/modelCatalog");
const { resolveModelConfig } = require("../server/ai/modelResolver");
const { defaultDatabase, normalizeDatabase } = require("../server/db");

function model(id, capabilities = ["text_generation"], status = "enabled") {
  return { id, provider: "test", modelName: `${id}-name`, capabilities, status };
}

function fixtureDb() {
  return {
    aiModels: [
      model("node"),
      model("account"),
      model("project"),
      model("system"),
      model("compatible"),
      model("fallback"),
      model("review-only", ["review"]),
      model("disabled", ["text_generation"], "disabled"),
      model("mock", ["text_generation"])
    ],
    projectAiConfigs: [{
      projectId: "p1",
      defaults: {
        text_generation: {
          primaryModelId: "project",
          fallbackModelId: "fallback",
          temperature: 0.4,
          maxTokens: 3000
        }
      }
    }],
    accountAiConfigs: [{
      projectId: "p1",
      accountId: "a1",
      defaults: {
        text_generation: {
          primaryModelId: "account",
          temperature: 0.5,
          timeoutMs: 45000
        }
      }
    }],
    modelRoutes: [{
      taskType: "copy",
      modelName: "system-name",
      provider: "test",
      status: "enabled",
      parameters: { temperature: 0.2, retryCount: 2 }
    }]
  };
}

function context(overrides = {}) {
  return {
    capability: "text_generation",
    taskType: "copy",
    projectId: "p1",
    accountId: "a1",
    nodeConfig: {},
    ...overrides
  };
}

test("catalog lists only enabled models supporting the requested capability", () => {
  const db = fixtureDb();
  assert.deepEqual(
    listCompatibleModels(db, "review").map((item) => item.id),
    ["review-only"]
  );
  assert.equal(validateModelSelection(db, "node", "text_generation").id, "node");
});

test("disabled system routes are ignored when deriving a compatible default", () => {
  const db = fixtureDb();
  db.projectAiConfigs = [];
  db.accountAiConfigs = [];
  db.modelRoutes = [{
    taskType: "copy", provider: "test", modelName: "system-name", status: "disabled"
  }];

  const resolved = resolveModelConfig(db, context({ accountId: "" }));
  assert.notEqual(resolved.source, "system-route");
  assert.notEqual(resolved.primaryModel.id, "system");
});

test("an explicit enabled false flag disables a legacy model without status", () => {
  const db = fixtureDb();
  db.aiModels.push({ id: "legacy-off", enabled: false, capabilities: ["text_generation"] });

  assert.throws(
    () => validateModelSelection(db, "legacy-off", "text_generation"),
    /legacy-off.*text_generation/i
  );
});

test("catalog results recursively omit API secrets", () => {
  const db = fixtureDb();
  db.aiModels[0].credentials = { apiKey: "secret", region: "cn" };

  assert.deepEqual(validateModelSelection(db, "node", "text_generation").credentials, {
    region: "cn"
  });
});

test("resolves node then account then project then system route", () => {
  const db = fixtureDb();

  const node = resolveModelConfig(db, context({
    nodeConfig: { primaryModelId: "node" }
  }));
  const account = resolveModelConfig(db, context());
  const project = resolveModelConfig(db, context({ accountId: "missing" }));
  const system = resolveModelConfig(db, context({ projectId: "missing", accountId: "missing" }));

  assert.deepEqual([node.primaryModel.id, node.source], ["node", "node"]);
  assert.deepEqual([account.primaryModel.id, account.source], ["account", "account"]);
  assert.deepEqual([project.primaryModel.id, project.source], ["project", "project"]);
  assert.deepEqual([system.primaryModel.id, system.source], ["system", "system-route"]);
});

test("uses first compatible enabled model when no configured route resolves", () => {
  const db = fixtureDb();
  db.modelRoutes = [];
  const result = resolveModelConfig(db, context({ projectId: "none", accountId: "none" }));

  assert.equal(result.primaryModel.id, "node");
  assert.equal(result.source, "system-compatible");
});

test("prefers an exact task route over an earlier generic capability route", () => {
  const db = fixtureDb();
  db.modelRoutes = [
    { capability: "text_generation", modelName: "compatible-name", provider: "test", status: "enabled" },
    { taskType: "copy", modelName: "system-name", provider: "test", status: "enabled" }
  ];

  const result = resolveModelConfig(db, context({ projectId: "none", accountId: "none" }));
  assert.deepEqual([result.primaryModel.id, result.source], ["system", "system-route"]);
});

test("does not read orphan account or project configs when context IDs are absent", () => {
  const db = fixtureDb();
  db.accountAiConfigs = [{ defaults: { text_generation: { primaryModelId: "account" } } }];
  db.projectAiConfigs = [{ defaults: { text_generation: { primaryModelId: "project" } } }];

  const result = resolveModelConfig(db, context({ projectId: undefined, accountId: undefined }));
  assert.deepEqual([result.primaryModel.id, result.source], ["system", "system-route"]);
});

test("default database mock routes resolve through a seeded compatible catalog", () => {
  const db = normalizeDatabase(defaultDatabase());
  const route = db.modelRoutes[0];
  const result = resolveModelConfig(db, {
    capability: "text_generation",
    taskType: route.taskType
  });

  assert.equal(result.source, "system-route");
  assert.equal(result.primaryModel.modelName, route.modelName);
  assert.equal(result.primaryModel.provider, "mock");
});

test("returns source, inherited fallback, and deterministic parameter overrides", () => {
  const result = resolveModelConfig(fixtureDb(), context({
    nodeConfig: { primaryModelId: "node", maxTokens: 4000, retryCount: 3 }
  }));

  assert.equal(result.source, "node");
  assert.equal(result.fallbackModel.id, "fallback");
  assert.deepEqual(result.parameters, {
    temperature: 0.5,
    maxTokens: 4000,
    timeoutMs: 45000,
    retryCount: 3
  });
});

test("ignores invalid parameter overrides", () => {
  const result = resolveModelConfig(fixtureDb(), context({
    nodeConfig: {
      maxTokens: 0,
      timeoutMs: -1,
      retryCount: 1.5,
      temperature: Number.NaN
    }
  }));

  assert.deepEqual(result.parameters, {
    temperature: 0.5,
    maxTokens: 3000,
    timeoutMs: 45000,
    retryCount: 2
  });
});

for (const [name, modelId, capability, message] of [
  ["missing model", "absent", "text_generation", /absent.*text_generation/i],
  ["disabled model", "disabled", "text_generation", /disabled.*text_generation/i],
  ["capability mismatch", "review-only", "text_generation", /review-only.*text_generation/i]
]) {
  test(`rejects ${name} selections`, () => {
    assert.throws(
      () => validateModelSelection(fixtureDb(), modelId, capability),
      message
    );
  });
}

test("rejects an invalid explicit primary instead of silently choosing Mock", () => {
  assert.throws(
    () => resolveModelConfig(fixtureDb(), context({
      nodeConfig: { primaryModelId: "absent" }
    })),
    /absent.*text_generation/i
  );
});

test("rejects invalid explicit fallbacks", () => {
  assert.throws(
    () => resolveModelConfig(fixtureDb(), context({
      nodeConfig: { fallbackModelId: "review-only" }
    })),
    /review-only.*text_generation/i
  );
});

test("rejects missing and disabled fallback selections", () => {
  assert.throws(
    () => resolveModelConfig(fixtureDb(), context({
      nodeConfig: { fallbackModelId: "absent" }
    })),
    /absent.*text_generation/i
  );
  assert.throws(
    () => resolveModelConfig(fixtureDb(), context({
      nodeConfig: { fallbackModelId: "disabled" }
    })),
    /disabled.*text_generation/i
  );
});

test("throws a readable error for an empty compatible catalog", () => {
  const db = { aiModels: [], projectAiConfigs: [], accountAiConfigs: [], modelRoutes: [] };
  assert.throws(
    () => resolveModelConfig(db, context()),
    /text_generation/i
  );
});
