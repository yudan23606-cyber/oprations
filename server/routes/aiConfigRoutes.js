const { id, readDatabase, transaction } = require("../db");
const { parseBody, sendJson } = require("../http");
const { ROLES, canAccessProject, requireRole } = require("../permissions");
const { auditLog } = require("../audit");
const {
  isEnabled,
  listCompatibleModels,
  publicModel,
  validateProductionModelSelection
} = require("../ai/modelCatalog");
const { resolveModelConfig } = require("../ai/modelResolver");
const { AI_STAGE_SPECS, stageSpec } = require("../ai/stageCatalog");
const { sanitizeSnapshotValue } = require("../characterSnapshot");
const { sanitize } = require("./platformAccountRoutes");

const MAX_PUBLIC_LOG_TEXT_LENGTH = 200;
const MIN_PUBLIC_LOG_BASE64_LENGTH = 12;
const MAX_PUBLIC_LOG_BASE64_LENGTH = 256;
const SAFE_LOG_IDENTIFIER = /^[a-z0-9][a-z0-9_.:-]{0,199}$/i;
const SAFE_MODEL_IDENTIFIER = /^[a-z0-9][a-z0-9_.-]{0,99}(?:\/[a-z0-9][a-z0-9_.-]{0,99})?$/i;
const SENSITIVE_LOG_VALUE_TOKENS = [
  "authorization", "credential", "password", "secret", "token", "apikey",
  "accesstoken", "refreshtoken", "bearer", "bearertoken", "privatekey", "clientsecret",
  "prompt", "context", "path"
];
const CREDENTIAL_SHAPED_LOG_VALUE = /\b(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[a-z0-9_-]{20,}|xox[baprs]-[a-z0-9-]{10,})\b/i;
const BEARER_PREFIXED_LOG_VALUE = /(?:^|[^a-z0-9])bearer(?:[\s_:\/\\-]+)(?:token(?:[\s_:\/\\-]+))?[a-z0-9._~+/=-]{8,}/i;
const OPAQUE_LOG_TOKEN = /^(?=.{32,200}$)(?=.*[a-z])(?=.*\d)[a-z0-9+/_=-]+$/i;
const PUBLIC_USAGE_SCALARS = [
  "prompt_tokens", "completion_tokens", "input_tokens", "output_tokens", "total_tokens", "tokens",
  "cached_tokens", "reasoning_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"
];
const PUBLIC_USAGE_DETAILS = {
  prompt_tokens_details: ["cached_tokens", "audio_tokens"],
  completion_tokens_details: [
    "reasoning_tokens", "audio_tokens", "accepted_prediction_tokens", "rejected_prediction_tokens"
  ],
  input_tokens_details: ["cached_tokens", "audio_tokens"],
  output_tokens_details: ["reasoning_tokens", "audio_tokens"]
};
const MODEL_CAPABILITIES = new Set([
  "text_generation", "reasoning", "vision", "image_generation", "video_generation", "review"
]);

function isMockProvider(provider) {
  return String(provider || "").trim().toLowerCase() === "mock";
}

function decodedBase64LogText(value) {
  if (value.length < MIN_PUBLIC_LOG_BASE64_LENGTH || value.length > MAX_PUBLIC_LOG_BASE64_LENGTH
    || !/^[a-z0-9+/_-]+={0,2}$/i.test(value)) return null;
  const standard = value.replace(/-/g, "+").replace(/_/g, "/");
  if (standard.length % 4 === 1) return null;
  const padded = standard.padEnd(standard.length + ((4 - (standard.length % 4)) % 4), "=");
  const bytes = Buffer.from(padded, "base64");
  if (!bytes.length || bytes.length > MAX_PUBLIC_LOG_BASE64_LENGTH) return null;
  if (bytes.toString("base64").replace(/=+$/u, "") !== standard.replace(/=+$/u, "")) return null;
  const decoded = bytes.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(bytes)
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(decoded)) {
    return { decoded: "", readable: false };
  }
  return { decoded, readable: true };
}

function unsafeLogPath(value, allowQualifiedModelId = false) {
  if (allowQualifiedModelId && SAFE_MODEL_IDENTIFIER.test(value)) return false;
  return /^[a-z]:[\\/]/i.test(value)
    || /^(?:\\\\|\/\/)[^\\/]/u.test(value)
    || /^[/\\][^/\\]/u.test(value)
    || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(value)
    || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    || /^file:/i.test(value)
    || /[\\/]/u.test(value);
}

function containsSensitiveLogMarker(value) {
  const normalized = value.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return SENSITIVE_LOG_VALUE_TOKENS.some((token) => normalized.includes(token));
}

function snapshotSanitizerRejects(value, allowQualifiedModelId = false) {
  if (sanitizeSnapshotValue(value) === value) return false;
  if (!allowQualifiedModelId || !SAFE_MODEL_IDENTIFIER.test(value)) return true;
  return value.split("/").some((segment) => sanitizeSnapshotValue(segment) !== segment);
}

function unsafePlainLogText(value, options = {}) {
  return snapshotSanitizerRejects(value, options.allowQualifiedModelId)
    || CREDENTIAL_SHAPED_LOG_VALUE.test(value)
    || BEARER_PREFIXED_LOG_VALUE.test(value)
    || containsSensitiveLogMarker(value)
    || unsafeLogPath(value, options.allowQualifiedModelId)
    || OPAQUE_LOG_TOKEN.test(value);
}

function safeLogText(value, maxLength = MAX_PUBLIC_LOG_TEXT_LENGTH, options = {}) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > maxLength) return "";
  const decodedBase64 = decodedBase64LogText(text);
  if (unsafePlainLogText(text, options)
    || (decodedBase64?.readable && unsafePlainLogText(decodedBase64.decoded))) {
    return "";
  }
  return text;
}

function safeLogIdentifier(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.length > MAX_PUBLIC_LOG_TEXT_LENGTH) return "";
  const text = safeLogText(value);
  return SAFE_LOG_IDENTIFIER.test(text) ? text : "";
}

function safeModelIdentifier(value) {
  const text = safeLogText(value, MAX_PUBLIC_LOG_TEXT_LENGTH, { allowQualifiedModelId: true });
  return SAFE_MODEL_IDENTIFIER.test(text) ? text : "";
}

function safeModelName(value) {
  return safeLogText(value);
}

function nonNegativeNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function publicTokenUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = {};
  for (const key of PUBLIC_USAGE_SCALARS) {
    const safe = nonNegativeInteger(value[key]);
    if (safe !== null) usage[key] = safe;
  }
  for (const [branch, fields] of Object.entries(PUBLIC_USAGE_DETAILS)) {
    const source = value[branch];
    if (!source || typeof source !== "object" || Array.isArray(source)) continue;
    const details = {};
    for (const key of fields) {
      const safe = nonNegativeInteger(source[key]);
      if (safe !== null) details[key] = safe;
    }
    if (Object.keys(details).length) usage[branch] = details;
  }
  return Object.keys(usage).length ? usage : null;
}

function publicTimestamp(value) {
  const text = safeLogText(value, 40);
  if (!text) return "";
  const timestamp = new Date(text);
  return Number.isNaN(timestamp.getTime()) ? "" : timestamp.toISOString();
}

function publicExecutionError(error) {
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  return {
    name: "Error",
    code: "AI_EXECUTION_FAILED",
    message: "AI model execution failed."
  };
}

function publicExecutionLog(item) {
  return {
    id: safeLogIdentifier(item?.id),
    projectId: safeLogIdentifier(item?.projectId),
    accountId: safeLogIdentifier(item?.accountId),
    workflowId: safeLogIdentifier(item?.workflowId),
    nodeKey: safeLogIdentifier(item?.nodeKey),
    taskType: safeLogIdentifier(item?.taskType),
    capability: safeLogIdentifier(item?.capability),
    provider: safeLogIdentifier(item?.provider),
    modelId: safeModelIdentifier(item?.modelId),
    modelName: safeModelName(item?.modelName),
    configSource: safeLogIdentifier(item?.configSource),
    tokenUsage: publicTokenUsage(item?.tokenUsage),
    cost: nonNegativeNumber(item?.cost),
    durationMs: nonNegativeInteger(item?.durationMs),
    status: item?.status === "success" || item?.status === "failed" ? item.status : "unknown",
    error: publicExecutionError(item?.error),
    createdAt: publicTimestamp(item?.createdAt)
  };
}

function deny(req, res, cors, user, resourceType, projectId, action) {
  auditLog({ userId: user.id, action: "denied", resourceType, projectId: projectId || "", detail: { attempted: action }, ip: req.socket.remoteAddress || "" });
  sendJson(res, 403, { error: "Forbidden" }, cors);
}

function requiredText(value, name) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) {
    const error = new Error(`${name} is required`);
    error.statusCode = 400;
    throw error;
  }
  return normalized;
}

function validateConfig(db, config) {
  const defaults = config.defaults || config.capabilities || {};
  for (const [capability, selection] of Object.entries(defaults)) {
    if (!selection || typeof selection !== "object") {
      const error = new Error(`Invalid configuration for capability "${capability}"`);
      error.statusCode = 400;
      throw error;
    }
    try {
      if (selection.primaryModelId || selection.modelId) {
        validateProductionModelSelection(db, selection.primaryModelId || selection.modelId, capability);
      }
      if (selection.fallbackModelId) validateProductionModelSelection(db, selection.fallbackModelId, capability);
    } catch (error) {
      error.statusCode = 400;
      throw error;
    }
  }
  for (const [stageKey, selection] of Object.entries(config.stages || {})) {
    const spec = stageSpec(stageKey);
    if (!spec || !selection || typeof selection !== "object" || Array.isArray(selection)) {
      const error = new Error(`Invalid AI stage configuration "${stageKey}"`);
      error.statusCode = 400;
      throw error;
    }
    try {
      if (selection.primaryModelId || selection.modelId) {
        validateProductionModelSelection(db, selection.primaryModelId || selection.modelId, spec.capability);
      }
      if (selection.fallbackModelId) {
        validateProductionModelSelection(db, selection.fallbackModelId, spec.capability);
      }
    } catch (error) {
      error.statusCode = 400;
      throw error;
    }
  }
}

function modelCapabilities(value) {
  if (!Array.isArray(value) || !value.length) {
    const error = new Error("At least one model capability is required");
    error.statusCode = 400;
    throw error;
  }
  const capabilities = [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
  if (capabilities.some((item) => !MODEL_CAPABILITIES.has(item))) {
    const error = new Error("Unsupported AI model capability");
    error.statusCode = 400;
    throw error;
  }
  return capabilities;
}

function modelMutation(body, { partial = false } = {}) {
  const clean = {};
  const copyText = (field, required = false) => {
    if (partial && body[field] === undefined) return;
    const value = required ? requiredText(body[field], field) : String(body[field] || "").trim();
    if (value) clean[field] = value.slice(0, 200);
  };
  copyText("provider", true);
  if (clean.provider) {
    clean.provider = clean.provider.toLowerCase();
    if (isMockProvider(clean.provider)) {
      const error = new Error("Mock AI provider is not available in production");
      error.statusCode = 400;
      throw error;
    }
  }
  copyText("modelName", true);
  copyText("displayName");
  if (!partial || body.capabilities !== undefined) clean.capabilities = modelCapabilities(body.capabilities);
  if (!partial || body.status !== undefined) {
    const status = String(body.status || "enabled").trim().toLowerCase();
    if (!["enabled", "disabled", "active", "inactive", "启用", "停用"].includes(status)) {
      const error = new Error("Unsupported AI model status");
      error.statusCode = 400;
      throw error;
    }
    clean.status = status;
  }
  if (body.unitCost !== undefined) {
    if (!Number.isFinite(body.unitCost) || body.unitCost < 0) {
      const error = new Error("AI model unitCost must be a non-negative number");
      error.statusCode = 400;
      throw error;
    }
    clean.unitCost = body.unitCost;
  }
  return clean;
}

function effectiveConfig(db, projectId, accountId) {
  const capabilities = supportedCapabilities(db, projectId, accountId);
  return Object.fromEntries([...capabilities].sort().map((capability) => [
    capability,
    resolveProductionSummary(db, { projectId, accountId, capability })
  ]));
}

function effectiveStageConfig(db, projectId, accountId) {
  return Object.fromEntries(Object.entries(AI_STAGE_SPECS).map(([stageKey, spec]) => [
    stageKey,
    resolveStageSummary(db, projectId, accountId, stageKey, spec)
  ]));
}

function resolveStageSummary(db, projectId, accountId, stageKey, spec) {
  return resolveProductionSummary(db, {
    projectId, accountId, nodeKey: stageKey, taskType: spec.taskType, capability: spec.capability
  });
}

function resolveProductionSummary(db, context) {
  try {
    return resolveModelConfig(db, { ...context, production: true });
  } catch (error) {
    if (/^(No enabled AI model supports capability |AI model ".*" (?:does not exist|is disabled|does not support capability))/i.test(error.message || "")) return null;
    throw error;
  }
}

function supportedCapabilities(db, projectId, accountId) {
  const result = new Set();
  const addConfig = (config) => {
    for (const capability of Object.keys(config?.defaults || config?.capabilities || {})) result.add(capability);
  };
  const addModel = (model) => {
    if (isMockProvider(model?.provider)) return;
    if (!isEnabled(model)) return;
    if (Array.isArray(model.capabilities)) model.capabilities.forEach((capability) => result.add(capability));
    else if (model.capabilities && typeof model.capabilities === "object") {
      Object.entries(model.capabilities).forEach(([capability, enabled]) => { if (enabled) result.add(capability); });
    }
  };

  db.aiModels.forEach(addModel);
  db.projectAiConfigs.filter((item) => item.projectId === projectId).forEach(addConfig);
  db.accountAiConfigs.filter((item) => item.projectId === projectId && item.accountId === accountId).forEach(addConfig);
  for (const route of db.modelRoutes.filter(isEnabledRoute)) {
    if (route.capability) result.add(route.capability);
    const model = db.aiModels.find((item) => item.id === route.modelId
      || (item.modelName === route.modelName && (!route.provider || item.provider === route.provider)));
    if (model) addModel(model);
  }
  return result;
}

function isEnabledRoute(route) {
  return route?.status == null
    || ["enabled", "active", "启用"].includes(String(route.status).toLowerCase());
}

function upsertConfig(collectionName, predicate, identity, patch) {
  return transaction((db) => {
    const collection = db[collectionName];
    const existing = collection.find(predicate);
    const clean = sanitize(patch);
    validateConfig(db, clean);
    const now = new Date().toISOString();
    if (existing) {
      const nextDefaults = clean.defaults === undefined
        ? existing.defaults
        : { ...(existing.defaults || {}), ...clean.defaults };
      const nextStages = clean.stages === undefined
        ? existing.stages
        : { ...(existing.stages || {}), ...clean.stages };
      Object.assign(existing, clean, { defaults: nextDefaults, stages: nextStages, ...identity, updatedAt: now });
      return existing;
    }
    const created = { id: id("aicfg"), ...identity, ...clean, createdAt: now, updatedAt: now };
    collection.push(created);
    return created;
  });
}

function publicProductionConfig(db, config) {
  const next = structuredClone(sanitize(config));
  const mockIds = new Set((Array.isArray(db?.aiModels) ? db.aiModels : [])
    .filter((model) => isMockProvider(model?.provider))
    .map((model) => model.id));
  for (const branch of [next.defaults, next.capabilities, next.stages]) {
    if (!branch || typeof branch !== "object" || Array.isArray(branch)) continue;
    for (const selection of Object.values(branch)) {
      if (!selection || typeof selection !== "object" || Array.isArray(selection)) continue;
      const primaryIsMock = mockIds.has(selection.primaryModelId) || mockIds.has(selection.modelId)
        || isMockProvider(selection.provider);
      if (primaryIsMock) {
        delete selection.primaryModelId;
        delete selection.modelId;
        delete selection.provider;
        delete selection.modelName;
      }
      if (mockIds.has(selection.fallbackModelId)) delete selection.fallbackModelId;
    }
  }
  return next;
}

function auditMutation(req, user, resourceType, resourceId, projectId, detail) {
  auditLog({ userId: user.id, action: "update", resourceType, resourceId, projectId, detail: sanitize(detail), ip: req.socket.remoteAddress || "" });
}

async function handleAiConfigRoutes(req, res, cors, user, url) {
  const { pathname, searchParams } = url;

  if (pathname === "/api/ai-models") {
    if (req.method === "GET") {
      const db = readDatabase();
      const capability = searchParams.get("capability");
      const items = capability
        ? listCompatibleModels(db, capability).filter((model) => !isMockProvider(model.provider))
        : db.aiModels.filter((model) => isEnabled(model) && !isMockProvider(model.provider)).map(publicModel);
      sendJson(res, 200, { items }, cors);
      return true;
    }
    if (req.method === "POST") {
      if (!requireRole(user, ROLES.SUPER_ADMIN)) {
        deny(req, res, cors, user, "aiModel", "", "create:model");
        return true;
      }
      const body = sanitize(await parseBody(req));
      const modelInput = modelMutation(body);
      const now = new Date().toISOString();
      const item = transaction((db) => {
        const { provider, modelName } = modelInput;
        if (db.aiModels.some((model) => model.provider === provider && model.modelName === modelName)) {
          const error = new Error("AI model already exists for this provider");
          error.statusCode = 409;
          throw error;
        }
        const created = {
          ...modelInput,
          id: id("model"),
          provider,
          modelName,
          displayName: modelInput.displayName || modelName,
          createdAt: now,
          updatedAt: now
        };
        db.aiModels.push(created);
        return created;
      });
      auditMutation(req, user, "aiModel", item.id, "", item);
      sendJson(res, 201, { item: publicModel(item) }, cors);
      return true;
    }
  }

  const modelMatch = pathname.match(/^\/api\/ai-models\/([^/]+)$/);
  if (modelMatch && req.method === "PATCH") {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      deny(req, res, cors, user, "aiModel", "", "update:model");
      return true;
    }
    const body = sanitize(await parseBody(req));
    const modelInput = modelMutation(body, { partial: true });
    const item = transaction((db) => {
      const target = db.aiModels.find((model) => model.id === modelMatch[1]);
      if (!target) {
        const error = new Error("AI model not found");
        error.statusCode = 404;
        throw error;
      }
      if (isMockProvider(target.provider)) {
        const error = new Error("Mock AI models cannot be updated in production");
        error.statusCode = 400;
        throw error;
      }
      const provider = modelInput.provider || target.provider;
      const modelName = modelInput.modelName || target.modelName;
      if (db.aiModels.some((model) => model.id !== target.id
        && model.provider === provider && model.modelName === modelName)) {
        const error = new Error("AI model already exists for this provider");
        error.statusCode = 409;
        throw error;
      }
      Object.assign(target, modelInput, { updatedAt: new Date().toISOString() });
      return target;
    });
    auditMutation(req, user, "aiModel", item.id, "", modelInput);
    sendJson(res, 200, { item: publicModel(item) }, cors);
    return true;
  }

  const projectConfigMatch = pathname.match(/^\/api\/projects\/([^/]+)\/ai-config$/);
  const accountConfigMatch = pathname.match(/^\/api\/projects\/([^/]+)\/platform-accounts\/([^/]+)\/ai-config$/);
  const executionsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/ai-executions$/);
  const scopedMatch = projectConfigMatch || accountConfigMatch || executionsMatch;
  if (!scopedMatch) return false;

  const projectId = scopedMatch[1];
  let db = readDatabase();
  if (!canAccessProject(user, projectId, db)) {
    deny(req, res, cors, user, "aiConfig", projectId, `${req.method.toLowerCase()}:ai-config`);
    return true;
  }

  if (executionsMatch && req.method === "GET") {
    sendJson(res, 200, {
      items: db.aiExecutionLogs
        .filter((item) => item.projectId === projectId)
        .map(publicExecutionLog)
    }, cors);
    return true;
  }

  const accountId = accountConfigMatch?.[2];
  if (accountId && !db.platformAccounts.some((item) => item.id === accountId && item.projectId === projectId)) {
    sendJson(res, 404, { error: "Platform account not found" }, cors);
    return true;
  }

  const collectionName = accountId ? "accountAiConfigs" : "projectAiConfigs";
  const predicate = accountId
    ? (item) => item.projectId === projectId && item.accountId === accountId
    : (item) => item.projectId === projectId;
  const identity = accountId ? { projectId, accountId } : { projectId };
  let config = db[collectionName].find(predicate) || identity;

  if (req.method === "PATCH") {
    config = upsertConfig(collectionName, predicate, identity, await parseBody(req));
    auditMutation(req, user, "aiConfig", config.id, projectId, config);
    db = readDatabase();
  } else if (req.method !== "GET") {
    return false;
  }

  sendJson(res, 200, {
    config: publicProductionConfig(db, config),
    effective: effectiveConfig(db, projectId, accountId),
    effectiveStages: effectiveStageConfig(db, projectId, accountId),
    stageSpecs: AI_STAGE_SPECS
  }, cors);
  return true;
}

module.exports = { effectiveStageConfig, handleAiConfigRoutes };
