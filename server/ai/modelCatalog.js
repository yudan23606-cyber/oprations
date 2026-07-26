const ENABLED_STATUSES = new Set(["enabled", "active", "启用"]);
const SECRET_KEY = /apiKey|authorization|password|token/i;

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
  return sanitizeValue(model);
}

function sanitizeValue(value) {
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !SECRET_KEY.test(key))
      .map(([key, nested]) => [key, sanitizeValue(nested)])
  );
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

module.exports = {
  isEnabled,
  listCompatibleModels,
  publicModel,
  supportsCapability,
  validateModelSelection
};
