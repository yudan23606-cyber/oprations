const { readDatabase, transaction } = require("../db");
const { parseBody, sendJson } = require("../http");
const { canAccessProject } = require("../permissions");
const { auditLog } = require("../audit");
const {
  createPlatformAccount,
  listPlatformAccounts,
  updatePlatformAccount
} = require("../platformAccounts");

const SECRET_KEY = /api.?key|authorization|password|(^|_)token$/i;

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !SECRET_KEY.test(key))
    .map(([key, nested]) => [key, sanitize(nested)]));
}

function deny(req, res, cors, user, projectId, action) {
  auditLog({
    userId: user.id,
    action: "denied",
    resourceType: "platformAccount",
    projectId,
    detail: { attempted: action },
    ip: req.socket.remoteAddress || ""
  });
  sendJson(res, 403, { error: "Forbidden" }, cors);
}

function badRequest(error) {
  error.statusCode = 400;
  throw error;
}

async function handlePlatformAccountRoutes(req, res, cors, user, pathname) {
  const collectionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/platform-accounts$/);
  const itemMatch = pathname.match(/^\/api\/projects\/([^/]+)\/platform-accounts\/([^/]+)$/);
  if (!collectionMatch && !itemMatch) return false;

  const projectId = (collectionMatch || itemMatch)[1];
  const db = readDatabase();
  if (!canAccessProject(user, projectId, db)) {
    deny(req, res, cors, user, projectId, `${req.method.toLowerCase()}:account`);
    return true;
  }

  if (collectionMatch && req.method === "GET") {
    sendJson(res, 200, { items: listPlatformAccounts(db, projectId).map(sanitize) }, cors);
    return true;
  }

  if (collectionMatch && req.method === "POST") {
    const body = sanitize(await parseBody(req));
    let item;
    try {
      item = transaction((nextDb) => createPlatformAccount(nextDb, { ...body, projectId }));
    } catch (error) {
      badRequest(error);
    }
    auditLog({
      userId: user.id,
      action: "create",
      resourceType: "platformAccount",
      resourceId: item.id,
      projectId,
      detail: sanitize(item),
      ip: req.socket.remoteAddress || ""
    });
    sendJson(res, 201, { item: sanitize(item) }, cors);
    return true;
  }

  if (itemMatch && req.method === "PATCH") {
    const body = sanitize(await parseBody(req));
    let item;
    try {
      item = transaction((nextDb) => updatePlatformAccount(nextDb, projectId, itemMatch[2], body));
    } catch (error) {
      if (/not found/i.test(error.message)) error.statusCode = 404;
      else error.statusCode = 400;
      throw error;
    }
    auditLog({
      userId: user.id,
      action: "update",
      resourceType: "platformAccount",
      resourceId: item.id,
      projectId,
      detail: body,
      ip: req.socket.remoteAddress || ""
    });
    sendJson(res, 200, { item: sanitize(item) }, cors);
    return true;
  }

  return false;
}

module.exports = { handlePlatformAccountRoutes, sanitize };
