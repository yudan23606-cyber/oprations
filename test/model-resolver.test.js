const test = require("node:test");
const assert = require("node:assert/strict");

const {
  listCompatibleModels,
  validateModelSelection
} = require("../server/ai/modelCatalog");
const { resolveModelConfig } = require("../server/ai/modelResolver");
const { effectiveStageConfig } = require("../server/routes/aiConfigRoutes");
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

test("catalog results use a closed DTO and omit provider credentials", () => {
  const db = fixtureDb();
  db.aiModels[0].credentials = { apiKey: "secret", region: "cn" };
  db.aiModels[0].providerKey = "provider-secret";
  db.aiModels[0].capabilities = { text_generation: true, apiKey: "cap-secret" };
  db.aiModels[0].unitCost = { amount: 1, apiKey: "cost-secret" };

  const selected = validateModelSelection(db, "node", "text_generation");
  assert.equal(selected.credentials, undefined);
  assert.equal(selected.providerKey, undefined);
  assert.deepEqual(selected.capabilities, ["text_generation"]);
  assert.equal(selected.unitCost, undefined);
  assert.equal(selected.id, "node");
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

test("resolves account and project stage selections before capability defaults", () => {
  const db = fixtureDb();
  db.projectAiConfigs[0].stages = {
    content: { primaryModelId: "project", temperature: 0.35 }
  };
  db.accountAiConfigs[0].stages = {
    content: { primaryModelId: "node", fallbackModelId: "fallback", temperature: 0.25 }
  };

  const accountStage = resolveModelConfig(db, context({ nodeKey: "content" }));
  const projectStage = resolveModelConfig(db, context({ nodeKey: "content", accountId: "missing" }));
  const capabilityFallback = resolveModelConfig(db, context({ nodeKey: "material" }));

  assert.deepEqual([accountStage.primaryModel.id, accountStage.source], ["node", "account-stage"]);
  assert.equal(accountStage.fallbackModel.id, "fallback");
  assert.equal(accountStage.parameters.temperature, 0.25);
  assert.deepEqual([projectStage.primaryModel.id, projectStage.source], ["project", "project-stage"]);
  assert.deepEqual([capabilityFallback.primaryModel.id, capabilityFallback.source], ["account", "account"]);
});

test("uses first compatible enabled model when no configured route resolves", () => {
  const db = fixtureDb();
  db.modelRoutes = [];
  const result = resolveModelConfig(db, context({ projectId: "none", accountId: "none" }));

  assert.equal(result.primaryModel.id, "node");
  assert.equal(result.source, "system-compatible");
});

test("production resolution excludes Mock providers despite casing and whitespace", () => {
  const db = {
    aiModels: [
      { id: "legacy-mock", provider: " Mock ", modelName: "legacy-mock", capabilities: ["text_generation"], status: "enabled" },
      model("production-compatible", ["text_generation"])
    ],
    projectAiConfigs: [], accountAiConfigs: [], modelRoutes: []
  };

  const result = resolveModelConfig(db, context({
    projectId: "none", accountId: "none", production: true
  }));

  assert.equal(result.primaryModel.id, "production-compatible");
  assert.equal(result.primaryModel.provider, "test");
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

test("stage summaries keep unavailable capabilities explicit without failing the whole config", () => {
  const db = {
    aiModels: [model("text-only", ["text_generation"])],
    projectAiConfigs: [], accountAiConfigs: [], modelRoutes: []
  };

  const stages = effectiveStageConfig(db, "p1", "");
  assert.equal(stages.material.primaryModel.id, "text-only");
  assert.equal(stages.video_generate, null);
  assert.equal(stages.final_review, null);
});

test("stage summaries degrade stale disabled selections to unavailable", () => {
  const db = fixtureDb();
  db.aiModels.find((model) => model.id === "node").status = "disabled";
  db.projectAiConfigs = [{ projectId: "project", stages: { topic: { primaryModelId: "node" } } }];

  assert.equal(effectiveStageConfig(db, "project", "",).topic, null);
});
