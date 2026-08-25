const ENABLED_STATUSES = new Set(["enabled", "active", "启用"]);
const PUBLIC_CAPABILITIES = new Set([
  "text_generation", "reasoning", "review", "vision", "image_generation", "video_generation"
]);

function isMockProvider(provider) {
  return String(provider || "").trim().toLowerCase() === "mock";
}

function isEnabled(model) {
  if (model?.enabled === false) return false;
  return model?.enabled === true
    || model?.status == null
    || ENABLED_STATUSES.has(String(model.status).toLowerCase());
}

function supportsCapability(model, capability) {
  const capabilities = model?.capabilities;
  if (Array.isArray(capabilities)) return capabilities.includes(capability);
  if (capabilities && typeof capabilities === "object") return capabilities[capability] === true;
  return capability === "text_generation";
}

function publicModel(model) {
  if (!model || typeof model !== "object") return {};
  const capabilities = Array.isArray(model.capabilities)
    ? model.capabilities.filter((capability) => PUBLIC_CAPABILITIES.has(capability))
    : model.capabilities && typeof model.capabilities === "object"
      ? Object.entries(model.capabilities)
        .filter(([capability, enabled]) => enabled === true && PUBLIC_CAPABILITIES.has(capability))
        .map(([capability]) => capability)
      : [];
  return {
    id: model.id,
    provider: model.provider,
    modelName: model.modelName,
    displayName: model.displayName,
    capabilities,
    status: model.status,
    enabled: model.enabled,
    unitCost: Number.isFinite(model.unitCost) && model.unitCost >= 0 ? model.unitCost : undefined,
    createdAt: model.createdAt,
    updatedAt: model.updatedAt
  };
}

function listCompatibleModels(db, capability) {
  return (Array.isArray(db?.aiModels) ? db.aiModels : [])
    .filter((model) => isEnabled(model) && supportsCapability(model, capability))
    .map(publicModel);
}

function validateModelSelection(db, modelId, capability) {
  const models = Array.isArray(db?.aiModels) ? db.aiModels : [];
  const model = models.find((item) => item.id === modelId);
  if (!model) throw new Error(`AI model "${modelId}" does not exist for capability "${capability}"`);
  if (!isEnabled(model)) throw new Error(`AI model "${modelId}" is disabled for capability "${capability}"`);
  if (!supportsCapability(model, capability)) {
    throw new Error(`AI model "${modelId}" does not support capability "${capability}"`);
  }
  return publicModel(model);
}

function validateProductionModelSelection(db, modelId, capability) {
  const model = validateModelSelection(db, modelId, capability);
  if (isMockProvider(model.provider)) {
    const error = new Error(`Mock AI model "${modelId}" is not available in production`);
    error.code = "MOCK_MODEL_NOT_ALLOWED";
    throw error;
  }
  return model;
}

module.exports = {
  isEnabled,
  isMockProvider,
  listCompatibleModels,
  publicModel,
  supportsCapability,
  validateModelSelection,
  validateProductionModelSelection
};
