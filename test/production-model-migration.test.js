const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { migrateProductionModels } = require("../server/ai/productionModelMigration");
const { migrateProductionModelDatabase } = require("../server/migrate-production-models");

function productionModels() {
  return {
    doubao: { id: "doubao", modelName: "doubao-seed-1-6" },
    deepseekFallback: { id: "deepseek", modelName: "deepseek-chat" },
    seedance: { id: "seedance", modelName: "seedance-2.0" }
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

test("production migration routes video selections and routes only to the Seedance catalog model", () => {
  const db = fixtureWithMockModelsRoutesProjectAccountAndWorkflowRefs();
  db.projectAiConfigs[0].defaults.video_generation = {
    primaryModelId: "mock-model-topic",
    fallbackModelId: "mock-model-copy"
  };
  db.workflows[0].nodeAiConfig.video_generate = {
    modelId: "mock-model-review",
    fallbackModelId: "mock-model-retro"
  };
  db.modelRoutes.push({
    id: "video-route",
    taskType: "video_generate",
    capability: "video_generation",
    provider: "mock",
    modelId: "mock-model-topic",
    modelName: "mock-topic-planner"
  });

  migrateProductionModels(db, productionModels());

  const videoDefault = db.projectAiConfigs[0].defaults.video_generation;
  const videoNode = db.workflows[0].nodeAiConfig.video_generate;
  const videoRoute = db.modelRoutes.find((route) => route.id === "video-route");
  assert.equal(videoDefault.primaryModelId, "seedance");
  assert.equal(videoDefault.fallbackModelId, undefined);
  assert.equal(videoNode.modelId, "seedance");
  assert.equal(videoNode.fallbackModelId, undefined);
  assert.equal(videoRoute.modelId, "seedance");
  assert.equal(videoRoute.provider, "seedance");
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
  assert.equal(JSON.stringify(persisted).includes("seedance-endpoint-from-env"), false);
  assert.equal(persisted.aiModels.some((model) => model.modelName === "seedance-2.0"), true);
  assert.equal(persisted.aiModels.some((model) => model.id === "deepseek-existing"), true);
});

test("writeDatabase preserves a migrated production settings provider set", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-production-migration-write-"));
  const root = path.join(__dirname, "..");
  const script = [
    "const { defaultDatabase, writeDatabase } = require('./server/db');",
    "const { migrateProductionModels } = require('./server/ai/productionModelMigration');",
    "const db = defaultDatabase();",
    "db.aiModels.push({ id: 'deepseek', provider: 'deepseek', modelName: 'deepseek-chat', capabilities: ['text_generation', 'reasoning', 'review'], status: 'enabled' });",
    "migrateProductionModels(db, { doubao: { id: 'doubao', modelName: 'doubao-text-public' }, deepseekFallback: { id: 'deepseek', modelName: 'deepseek-chat' }, seedance: { id: 'seedance', modelName: 'seedance-2.0' } });",
    "writeDatabase(db);"
  ].join(" ");
  try {
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      env: { ...process.env, DATA_DIR: dataDir },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "ops-platform-db.json"), "utf8"));
    assert.equal(persisted.settings.providers.mock, undefined);
    assert.equal(persisted.settings.apiMode, "real");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("migration creates durable production settings when a legacy database omits settings", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-production-migration-no-settings-"));
  const root = path.join(__dirname, "..");
  const script = [
    "const { defaultDatabase, writeDatabase } = require('./server/db');",
    "const { migrateProductionModels } = require('./server/ai/productionModelMigration');",
    "const db = defaultDatabase(); delete db.settings;",
    "db.aiModels.push({ id: 'deepseek', provider: 'deepseek', modelName: 'deepseek-chat', capabilities: ['text_generation', 'reasoning', 'review'], status: 'enabled' });",
    "migrateProductionModels(db, { doubao: { id: 'doubao', modelName: 'doubao-text-public' }, deepseekFallback: { id: 'deepseek', modelName: 'deepseek-chat' }, seedance: { id: 'seedance', modelName: 'seedance-2.0' } });",
    "writeDatabase(db);"
  ].join(" ");
  try {
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      env: { ...process.env, DATA_DIR: dataDir },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "ops-platform-db.json"), "utf8"));
    assert.equal(persisted.settings.productionModelMigrationCompleted, true);
    assert.equal(persisted.settings.apiMode, "real");
    assert.equal(persisted.settings.activeProvider, "doubao");
    assert.equal(persisted.settings.providers.mock, undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
