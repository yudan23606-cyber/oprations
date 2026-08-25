const {
  isMockProvider,
  listCompatibleModels,
  validateModelSelection,
  validateProductionModelSelection
} = require("./modelCatalog");

const DEFAULT_PARAMETERS = Object.freeze({
  temperature: 0.7,
  maxTokens: 2000,
  timeoutMs: 60000,
  retryCount: 1
});
const PARAMETER_KEYS = Object.keys(DEFAULT_PARAMETERS);

function resolveModelConfig(db, context = {}) {
  const capability = context.capability;
  if (!capability) throw new Error("AI model capability is required");

  const nodeConfig = context.nodeConfig || {};
  const accountItem = context.accountId ? configItem(
    db?.accountAiConfigs,
    (item) => item.accountId === context.accountId
      && (!item.projectId || item.projectId === context.projectId)
  ) : null;
  const projectItem = context.projectId ? configItem(
    db?.projectAiConfigs,
    (item) => item.projectId === context.projectId
  ) : null;
  const accountStage = stageConfigFor(accountItem, context.nodeKey, context.taskType);
  const accountConfig = capabilityConfigFor(accountItem, capability);
  const projectStage = stageConfigFor(projectItem, context.nodeKey, context.taskType);
  const projectConfig = capabilityConfigFor(projectItem, capability);
  const route = routeFor(db, context.taskType, capability);
  const levels = [
    { config: nodeConfig, source: "node" },
    { config: accountStage, source: "account-stage" },
    { config: accountConfig, source: "account" },
    { config: projectStage, source: "project-stage" },
    { config: projectConfig, source: "project" },
    { config: route, source: "system-route" }
  ];

  let primaryModel;
  let source;
  const validateSelection = context.production ? validateProductionModelSelection : validateModelSelection;
  for (const level of levels) {
    const modelId = modelIdFromConfig(level.config, db);
    if (!modelId) continue;
    try {
      primaryModel = validateSelection(db, modelId, capability);
      source = level.source;
      break;
    } catch (error) {
      if (!context.production || error.code !== "MOCK_MODEL_NOT_ALLOWED") throw error;
    }
  }
  if (!primaryModel) {
    const compatibleModels = listCompatibleModels(db, capability)
      .filter((model) => !context.production || !isMockProvider(model.provider));
    primaryModel = compatibleModels[0];
    source = "system-compatible";
    if (!primaryModel) throw new Error(`No enabled AI model supports capability "${capability}"`);
  }

  let fallbackModel = null;
  for (const level of levels) {
    const fallbackModelId = configuredFallbackId(level.config);
    if (!fallbackModelId) continue;
    try {
      fallbackModel = validateSelection(db, fallbackModelId, capability);
      break;
    } catch (error) {
      if (!context.production || error.code !== "MOCK_MODEL_NOT_ALLOWED") throw error;
    }
  }

  return {
    primaryModel,
    fallbackModel,
    source,
    parameters: mergeParameters(
      route,
      projectConfig,
      projectStage,
      accountConfig,
      accountStage,
      nodeConfig
    )
  };
}

function configItem(collection, predicate) {
  return (Array.isArray(collection) ? collection : []).find(predicate) || null;
}

function capabilityConfigFor(item, capability) {
  return item?.defaults?.[capability] || item?.capabilities?.[capability] || {};
}

function stageConfigFor(item, nodeKey, taskType) {
  if (!item) return {};
  const stages = item.stages || item.stageDefaults || {};
  return (nodeKey && stages[nodeKey]) || (taskType && stages[taskType]) || {};
}

function routeFor(db, taskType, capability) {
  const routes = Array.isArray(db?.modelRoutes) ? db.modelRoutes : [];
  return routes.find((route) => routeEnabled(route) && route.taskType === taskType)
    || routes.find((route) => routeEnabled(route) && route.capability === capability)
    || {};
}

function routeEnabled(route) {
  return route.status == null || ["enabled", "active", "启用"].includes(String(route.status).toLowerCase());
}

function configuredModelId(config, db) {
  return modelIdFromConfig(config, db) || "";
}

function modelIdFromConfig(config, db) {
  const explicitId = config?.primaryModelId || config?.modelId;
  if (explicitId) return explicitId;
  if (!config?.modelName) return "";
  const models = Array.isArray(db?.aiModels) ? db.aiModels : [];
  const match = models.find((model) => model.modelName === config.modelName
    && (!config.provider || model.provider === config.provider));
  return match?.id || config.modelName;
}

function configuredFallbackId(config) {
  return config?.fallbackModelId || "";
}

function mergeParameters(...configs) {
  const result = { ...DEFAULT_PARAMETERS };
  for (const config of configs) {
    const sources = [config?.parameters, config];
    for (const source of sources) {
      for (const key of PARAMETER_KEYS) {
        if (validParameter(key, source?.[key])) result[key] = source[key];
      }
    }
  }
  return result;
}

function validParameter(key, value) {
  if (!Number.isFinite(value)) return false;
  if (key === "temperature") return value >= 0 && value <= 2;
  if (key === "retryCount") return Number.isInteger(value) && value >= 0;
  return Number.isInteger(value) && value > 0;
}

module.exports = { DEFAULT_PARAMETERS, resolveModelConfig };
