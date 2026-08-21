const { id, readDatabase, transaction } = require("../db");
const { parseBody, sendJson } = require("../http");
const { ROLES, canAccessProject, requireRole } = require("../permissions");
const { auditLog } = require("../audit");
const {
  isEnabled,
  listCompatibleModels,
  publicModel,
  validateModelSelection
} = require("../ai/modelCatalog");
const { resolveModelConfig } = require("../ai/modelResolver");
const { sanitizeUsage } = require("../ai/executionLog");
const { sanitize } = require("./platformAccountRoutes");

const MAX_PUBLIC_LOG_TEXT_LENGTH = 200;

function boundedLogText(value, maxLength = MAX_PUBLIC_LOG_TEXT_LENGTH) {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

function nonNegativeNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function publicExecutionError(error) {
  if (!error || typeof error !== "object") return null;
  const name = /^[a-z][a-z0-9_.-]{0,99}$/i.test(error.name || "") ? error.name : "Error";
  const code = /^[a-z0-9_.-]{1,100}$/i.test(error.code || "") ? error.code : "";
  return {
    name,
    ...(code ? { code } : {}),
    message: "AI model execution failed."
  };
}

function publicExecutionLog(item) {
  return {
    id: boundedLogText(item?.id),
    projectId: boundedLogText(item?.projectId),
    accountId: boundedLogText(item?.accountId),
    workflowId: boundedLogText(item?.workflowId),
    nodeKey: boundedLogText(item?.nodeKey),
    taskType: boundedLogText(item?.taskType),
    capability: boundedLogText(item?.capability),
    provider: boundedLogText(item?.provider),
    modelId: boundedLogText(item?.modelId),
    modelName: boundedLogText(item?.modelName),
    configSource: boundedLogText(item?.configSource),
    tokenUsage: item?.tokenUsage && typeof item.tokenUsage === "object"
      ? sanitizeUsage(item.tokenUsage)
      : null,
    cost: nonNegativeNumber(item?.cost),
    durationMs: nonNegativeNumber(item?.durationMs),
    status: item?.status === "success" || item?.status === "failed" ? item.status : "unknown",
    error: publicExecutionError(item?.error),
    createdAt: boundedLogText(item?.createdAt, 40)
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
        validateModelSelection(db, selection.primaryModelId || selection.modelId, capability);
      }
      if (selection.fallbackModelId) validateModelSelection(db, selection.fallbackModelId, capability);
    } catch (error) {
      error.statusCode = 400;
      throw error;
    }
  }
}

function effectiveConfig(db, projectId, accountId) {
  const capabilities = supportedCapabilities(db, projectId, accountId);
  return Object.fromEntries([...capabilities].sort().map((capability) => [
    capability,
    resolveModelConfig(db, { projectId, accountId, capability })
  ]));
}

function supportedCapabilities(db, projectId, accountId) {
  const result = new Set();
  const addConfig = (config) => {
    for (const capability of Object.keys(config?.defaults || config?.capabilities || {})) result.add(capability);
  };
  const addModel = (model) => {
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
      Object.assign(existing, clean, { defaults: nextDefaults, ...identity, updatedAt: now });
      return existing;
    }
    const created = { id: id("aicfg"), ...identity, ...clean, createdAt: now, updatedAt: now };
    collection.push(created);
    return created;
  });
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
        ? listCompatibleModels(db, capability)
        : db.aiModels.filter(isEnabled).map(publicModel);
      sendJson(res, 200, { items }, cors);
      return true;
    }
    if (req.method === "POST") {
      if (!requireRole(user, ROLES.SUPER_ADMIN)) {
        deny(req, res, cors, user, "aiModel", "", "create:model");
        return true;
      }
      const body = sanitize(await parseBody(req));
      const now = new Date().toISOString();
      const item = transaction((db) => {
        const created = {
          ...body,
          id: id("model"),
          provider: requiredText(body.provider, "provider"),
          modelName: requiredText(body.modelName, "modelName"),
          displayName: body.displayName || body.modelName,
          capabilities: Array.isArray(body.capabilities) ? [...body.capabilities] : [],
          status: body.status || "enabled",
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
    const item = transaction((db) => {
      const target = db.aiModels.find((model) => model.id === modelMatch[1]);
      if (!target) {
        const error = new Error("AI model not found");
        error.statusCode = 404;
        throw error;
      }
      delete body.id;
      Object.assign(target, body, { updatedAt: new Date().toISOString() });
      return target;
    });
    auditMutation(req, user, "aiModel", item.id, "", body);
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

  sendJson(res, 200, { config: sanitize(config), effective: effectiveConfig(db, projectId, accountId) }, cors);
  return true;
}

module.exports = { handleAiConfigRoutes };
