const test = require("node:test");
const assert = require("node:assert/strict");

const { migrateProductionModels } = require("../server/ai/productionModelMigration");
const { migrateProductionModelDatabase } = require("../server/migrate-production-models");

function productionModels() {
  return {
    doubao: { id: "doubao", modelName: "doubao-seed-1-6" },
    deepseekFallback: { id: "deepseek", modelName: "deepseek-chat" },
    seedance: { id: "seedance", modelName: "seedance-endpoint" }
  };
}

function fixtureWithMockModelsRoutesProjectAccountAndWorkflowRefs() {
  const mockModels = ["topic", "copy", "review", "retro"].map((suffix) => ({
    id: `mock-model-${suffix}`,
    provider: "mock",
    modelName: `mock-${suffix}`,
    capabilities: ["text_generation", "reasoning", "review"],
    status: "enabled"
  }));
  return {
    aiModels: mockModels,
    modelRoutes: mockModels.map((model, index) => ({
      id: `route-${index}`,
      taskType: `task-${index}`,
      provider: "mock",
      modelId: model.id,
      modelName: model.modelName,
      status: "enabled"
    })),
    projectAiConfigs: [{
      id: "project-config",
      defaults: {
        text_generation: { primaryModelId: "mock-model-topic", fallbackModelId: "mock-model-copy" }
      },
      stages: {
        topic: { primaryModelId: "doubao", fallbackModelId: "deepseek" }
      }
    }],
    accountAiConfigs: [{
      id: "account-config",
      defaults: {
        reasoning: { modelId: "mock-model-review", fallbackModelId: "mock-model-retro" }
      },
      stages: {
        content: { primaryModelId: "doubao", fallbackModelId: "deepseek" }
      }
    }],
    workflows: [{
      id: "workflow-1",
      nodeAiConfig: {
        video_script: { primaryModelId: "mock-model-copy", fallbackModelId: "mock-model-review" },
        storyboard_generate: { primaryModelId: "doubao", fallbackModelId: "deepseek" }
      }
    }],
    settings: {
      apiMode: "mock",
      activeProvider: "mock",
      providers: { mock: { enabled: true } }
    }
  };
}

test("production migration removes mock and rewrites every controlled reference", () => {
  const db = fixtureWithMockModelsRoutesProjectAccountAndWorkflowRefs();
  const counts = migrateProductionModels(db, productionModels());

  assert.equal(db.aiModels.some((model) => model.provider === "mock"), false);
  assert.equal(JSON.stringify(db.projectAiConfigs).includes("mock-model"), false);
  assert.equal(JSON.stringify(db.accountAiConfigs).includes("mock-model"), false);
  assert.equal(JSON.stringify(db.workflows).includes("mock-model"), false);
  assert.equal(db.modelRoutes.every((route) => route.provider !== "mock"), true);
  assert.equal(db.settings.apiMode, "real");
  assert.equal(db.settings.activeProvider, "doubao");
  assert.equal(db.settings.providers.mock, undefined);
  assert.deepEqual(counts, {
    createdModels: 3,
    removedMockModels: 4,
    migratedRoutes: 4,
    migratedPrimaryRefs: 3,
    migratedFallbackRefs: 3
  });
});

test("production migration is idempotent", () => {
  const db = fixtureWithMockModelsRoutesProjectAccountAndWorkflowRefs();
  const options = productionModels();
  migrateProductionModels(db, options);

  assert.deepEqual(migrateProductionModels(db, options), {
    createdModels: 0,
    removedMockModels: 0,
    migratedRoutes: 0,
    migratedPrimaryRefs: 0,
    migratedFallbackRefs: 0
  });
});

test("production migration CLI uses model endpoint environment variables and an existing DeepSeek catalog entry", () => {
  let persisted;
  const fixture = {
    aiModels: [{
      id: "deepseek-existing",
      provider: "deepseek",
      modelName: "deepseek-chat",
      capabilities: ["text_generation", "reasoning", "review"],
      status: "enabled"
    }, {
      id: "mock-model",
      provider: "mock",
      modelName: "mock-model",
      capabilities: ["text_generation"],
      status: "enabled"
    }],
    modelRoutes: [{ id: "route", provider: "mock", modelId: "mock-model", modelName: "mock-model" }],
    projectAiConfigs: [],
    accountAiConfigs: [],
    workflows: []
  };
  const dependencies = {
    dbPath: "fixture.json",
    existsSync: () => true,
    readFileSync: () => JSON.stringify(persisted || fixture),
    backupDatabase: () => "fixture.backup.json",
    writeDatabase: (db) => { persisted = structuredClone(db); },
    log: () => {},
    env: {
      DOUBAO_MODEL: "doubao-endpoint-from-env",
      SEEDANCE_MODEL_ID: "seedance-endpoint-from-env",
      DOUBAO_API_KEY: "must-never-enter-the-database"
    }
  };

  const first = migrateProductionModelDatabase(dependencies);
  const second = migrateProductionModelDatabase(dependencies);

  assert.deepEqual(second, {
    ok: true,
    createdModels: 0,
    removedMockModels: 0,
    migratedRoutes: 0,
    migratedPrimaryRefs: 0,
    migratedFallbackRefs: 0,
    backupPath: "fixture.backup.json"
  });
  assert.equal(first.createdModels, 2);
  assert.equal(JSON.stringify(persisted).includes("must-never-enter-the-database"), false);
  assert.equal(persisted.aiModels.some((model) => model.modelName === "doubao-endpoint-from-env"), true);
  assert.equal(persisted.aiModels.some((model) => model.modelName === "seedance-endpoint-from-env"), true);
  assert.equal(persisted.aiModels.some((model) => model.id === "deepseek-existing"), true);
});
