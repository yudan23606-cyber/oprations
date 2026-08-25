const fs = require("node:fs");
const { backupDatabase, dbPath, defaultDatabase, writeDatabase } = require("./db");
const { migrateProductionModels } = require("./ai/productionModelMigration");

function requiredEnvironmentValue(env, name) {
  const value = String(env?.[name] || "").trim();
  if (!value) throw new Error(`${name} must be configured before production model migration`);
  return value;
}

function existingDeepSeekModel(db) {
  const model = (Array.isArray(db?.aiModels) ? db.aiModels : []).find((item) => item
    && String(item.provider || "").toLowerCase() === "deepseek"
    && String(item.id || "").trim()
    && String(item.modelName || "").trim());
  if (!model) throw new Error("An existing DeepSeek catalog entry is required for the production fallback");
  return { id: model.id, modelName: model.modelName };
}

function productionModelsFromEnvironment(db, env = process.env) {
  requiredEnvironmentValue(env, "SEEDANCE_MODEL_ID");
  return {
    doubao: { id: "model_production_doubao", modelName: requiredEnvironmentValue(env, "DOUBAO_MODEL") },
    deepseekFallback: existingDeepSeekModel(db),
    seedance: { id: "model_production_seedance", modelName: "seedance-2.0" }
  };
}

function migrateProductionModelDatabase(dependencies = {}) {
  const targetPath = dependencies.dbPath || dbPath;
  const exists = dependencies.existsSync || fs.existsSync;
  const read = dependencies.readFileSync || fs.readFileSync;
  const backup = dependencies.backupDatabase || backupDatabase;
  const write = dependencies.writeDatabase || writeDatabase;
  const log = dependencies.log || console.log;
  const env = dependencies.env || process.env;
  const existed = exists(targetPath);
  const backupPath = existed ? backup() : null;
  const db = existed ? JSON.parse(read(targetPath, "utf8")) : defaultDatabase();
  const counts = migrateProductionModels(db, productionModelsFromEnvironment(db, env));
  write(db);
  const result = { ok: true, ...counts, backupPath };
  log(JSON.stringify(result));
  return result;
}

if (require.main === module) migrateProductionModelDatabase();

module.exports = {
  existingDeepSeekModel,
  migrateProductionModelDatabase,
  productionModelsFromEnvironment
};
