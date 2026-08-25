const TEXT_CAPABILITIES = ["text_generation", "reasoning", "review"];
const VIDEO_CAPABILITIES = ["video_generation"];
const SEEDANCE_PUBLIC_MODEL_NAME = "seedance-2.0";

function migrationCounts() {
  return {
    createdModels: 0,
    removedMockModels: 0,
    migratedRoutes: 0,
    migratedPrimaryRefs: 0,
    migratedFallbackRefs: 0
  };
}

function requiredModel(option, name) {
  if (!option || typeof option !== "object") throw new Error(`${name} production model is required`);
  const id = String(option.id || "").trim();
  const modelName = String(option.modelName || "").trim();
  if (!id || !modelName) throw new Error(`${name} production model must include id and modelName`);
  return { id, modelName };
}

function isMockModel(model) {
  return String(model?.provider || "").trim().toLowerCase() === "mock";
}

function newProductionModel(model, provider, displayName, capabilities, now) {
  return {
    id: model.id,
    provider,
    modelName: model.modelName,
    displayName,
    capabilities,
    status: "enabled",
    enabled: true,
    createdAt: now,
    updatedAt: now
  };
}

function ensureProductionModel(db, wanted, provider, displayName, capabilities, counts, now) {
  const existing = db.aiModels.find((model) => !isMockModel(model)
    && (model.id === wanted.id || (model.provider === provider && model.modelName === wanted.modelName)));
  if (existing) return existing;
  const created = newProductionModel(wanted, provider, displayName, capabilities, now);
  db.aiModels.push(created);
  counts.createdModels += 1;
  return created;
}

function controlledSelections(db) {
  return controlledSelectionEntries(db).map(({ selection }) => selection);
}

function controlledSelectionEntries(db) {
  const selections = [];
  for (const config of [...(Array.isArray(db.projectAiConfigs) ? db.projectAiConfigs : []), ...(Array.isArray(db.accountAiConfigs) ? db.accountAiConfigs : [])]) {
    for (const [branchName, branch] of [["defaults", config?.defaults], ["stages", config?.stages]]) {
      if (!branch || typeof branch !== "object" || Array.isArray(branch)) continue;
      for (const [key, selection] of Object.entries(branch)) selections.push({ branchName, key, selection });
    }
  }
  for (const workflow of Array.isArray(db.workflows) ? db.workflows : []) {
    for (const branch of [workflow?.nodeAiConfig, workflow?.m3?.nodeAiConfig]) {
      if (!branch || typeof branch !== "object" || Array.isArray(branch)) continue;
      for (const [key, selection] of Object.entries(branch)) selections.push({ branchName: "nodeAiConfig", key, selection });
    }
  }
  return selections;
}

function isVideoSelection(entry) {
  return entry.key === "video_generation" || entry.key === "video_generate";
}

function migrateSelection(selection, mockIds, primaryId, fallbackId, counts) {
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) return;
  if (mockIds.has(selection.primaryModelId) || mockIds.has(selection.modelId)) {
    if (Object.hasOwn(selection, "primaryModelId")) selection.primaryModelId = primaryId;
    if (Object.hasOwn(selection, "modelId")) selection.modelId = primaryId;
    counts.migratedPrimaryRefs += 1;
  }
  if (mockIds.has(selection.fallbackModelId)) {
    if (fallbackId && fallbackId !== primaryId) selection.fallbackModelId = fallbackId;
    else delete selection.fallbackModelId;
    counts.migratedFallbackRefs += 1;
  }
}

function remainingMockReferences(db, mockIds) {
  return controlledSelections(db).filter((selection) => selection && typeof selection === "object"
    && (mockIds.has(selection.primaryModelId)
      || mockIds.has(selection.modelId)
      || mockIds.has(selection.fallbackModelId)));
}

function migrateMockRoutes(db, mockIds, mockNames, doubao, seedance, counts) {
  for (const route of Array.isArray(db.modelRoutes) ? db.modelRoutes : []) {
    const isMockRoute = String(route?.provider || "").trim().toLowerCase() === "mock"
      || mockIds.has(route?.modelId)
      || mockNames.has(route?.modelName);
    if (!isMockRoute) continue;
    const target = route.capability === "video_generation" || route.taskType === "video_generate"
      ? seedance
      : doubao;
    route.provider = target.provider;
    route.modelId = target.id;
    route.modelName = target.modelName;
    counts.migratedRoutes += 1;
  }
}

function migrateProductionSettings(settings, doubao) {
  const nextSettings = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  nextSettings.apiMode = "real";
  nextSettings.productionModelMigrationCompleted = true;
  if (String(nextSettings.activeProvider || "").trim().toLowerCase() === "mock" || !nextSettings.activeProvider) {
    nextSettings.activeProvider = doubao.provider;
  }
  nextSettings.providers ||= {};
  if (typeof nextSettings.providers === "object" && !Array.isArray(nextSettings.providers)) {
    Object.keys(nextSettings.providers).forEach((provider) => {
      if (String(provider).trim().toLowerCase() === "mock") delete nextSettings.providers[provider];
    });
  }
  return nextSettings;
}

function migrateProductionModels(db, options) {
  if (!db || typeof db !== "object" || Array.isArray(db)) throw new Error("Database object is required");
  const doubaoOption = requiredModel(options?.doubao, "Doubao");
  const deepseekOption = requiredModel(options?.deepseekFallback, "DeepSeek fallback");
  const seedanceOption = requiredModel(options?.seedance, "Seedance");
  if (new Set([doubaoOption.id, deepseekOption.id, seedanceOption.id]).size !== 3) {
    throw new Error("Production model ids must be distinct");
  }

  const next = structuredClone(db);
  next.aiModels ||= [];
  next.modelRoutes ||= [];
  next.projectAiConfigs ||= [];
  next.accountAiConfigs ||= [];
  next.workflows ||= [];
  if (!Array.isArray(next.aiModels) || !Array.isArray(next.modelRoutes)
    || !Array.isArray(next.projectAiConfigs) || !Array.isArray(next.accountAiConfigs) || !Array.isArray(next.workflows)) {
    throw new Error("Production model migration requires array-backed model collections");
  }

  const counts = migrationCounts();
  const now = new Date().toISOString();
  const doubao = ensureProductionModel(next, doubaoOption, "doubao", "豆包", TEXT_CAPABILITIES, counts, now);
  const deepseekFallback = ensureProductionModel(next, deepseekOption, "deepseek", "DeepSeek", TEXT_CAPABILITIES, counts, now);
  const seedance = ensureProductionModel(
    next,
    { ...seedanceOption, modelName: SEEDANCE_PUBLIC_MODEL_NAME },
    "seedance",
    "Seedance 2.0",
    VIDEO_CAPABILITIES,
    counts,
    now
  );
  seedance.provider = "seedance";
  seedance.modelName = SEEDANCE_PUBLIC_MODEL_NAME;
  seedance.displayName = "Seedance 2.0";
  seedance.capabilities = VIDEO_CAPABILITIES;

  const mockModels = next.aiModels.filter(isMockModel);
  const mockIds = new Set(mockModels.map((model) => model.id).filter(Boolean));
  const mockNames = new Set(mockModels.map((model) => model.modelName).filter(Boolean));
  migrateMockRoutes(next, mockIds, mockNames, doubao, seedance, counts);
  for (const entry of controlledSelectionEntries(next)) {
    migrateSelection(
      entry.selection,
      mockIds,
      isVideoSelection(entry) ? seedance.id : doubao.id,
      isVideoSelection(entry) ? "" : deepseekFallback.id,
      counts
    );
  }
  next.settings = migrateProductionSettings(next.settings, doubao);
  if (remainingMockReferences(next, mockIds).length) {
    throw new Error("Production model migration left controlled Mock model references");
  }

  next.aiModels = next.aiModels.filter((model) => {
    if (!isMockModel(model)) return true;
    counts.removedMockModels += 1;
    return false;
  });
  Object.assign(db, next);
  return counts;
}

module.exports = {
  migrateProductionModels,
  migrateSelection,
  SEEDANCE_PUBLIC_MODEL_NAME
};
