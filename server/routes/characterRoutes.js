const path = require("node:path");
const { config } = require("../config");
const { readDatabase, transaction } = require("../db");
const { parseBody, sendJson } = require("../http");
const { canAccessProject, canAdministerProject } = require("../permissions");
const { auditLog } = require("../audit");
const { sanitizeSensitive } = require("../sanitize");
const {
  listOwnedCharacters,
  getOwnedCharacter,
  createCharacter,
  updateCharacter,
  createPromptVersion,
  rollbackPromptVersion
} = require("../characters");
const {
  createCharacterGrant,
  updateCharacterGrant,
  listCharacterGrants,
  listAvailableCharacters,
  resolveCharacterAccess
} = require("../characterAccess");
const {
  saveCharacterReference,
  listCharacterReferences,
  deactivateCharacterReference,
  readCharacterReference
} = require("../characterReferences");

const CONTENT_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm"]);
const REFERENCE_BODY_BYTES = Math.ceil(config.characterReferenceVideoMaxBytes * 4 / 3) + 1024 * 1024;

function apiSafe(value) {
  const sanitized = sanitizeSensitive(value);
  if (typeof sanitized === "string"
    && (path.win32.isAbsolute(sanitized) || path.posix.isAbsolute(sanitized))) return undefined;
  if (Array.isArray(sanitized)) return sanitized.map(apiSafe).filter((item) => item !== undefined);
  if (!sanitized || typeof sanitized !== "object") return sanitized;
  const entries = [];
  for (const [key, nested] of Object.entries(sanitized)) {
      const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (normalized.includes("credential")
      || normalized.endsWith("path")
      || ["contentbase64", "buffer", "bytes"].includes(normalized)) continue;
    const safe = apiSafe(nested);
    if (safe !== undefined) entries.push([key, safe]);
  }
  return Object.fromEntries(entries);
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) {
    const error = new Error(`${field} is required`);
    error.statusCode = 400;
    throw error;
  }
  return normalized;
}

function normalizeServiceError(error) {
  if (!error.statusCode) {
    error.statusCode = /not found/i.test(error.message) ? 404 : 400;
  }
  throw error;
}

function runMutation(mutator) {
  try {
    return transaction(mutator);
  } catch (error) {
    normalizeServiceError(error);
  }
}

async function parseJsonBody(req, maxBytes) {
  try {
    return await parseBody(req, maxBytes);
  } catch (error) {
    if (!error.statusCode) error.statusCode = 400;
    throw error;
  }
}

function deny(req, res, cors, user, projectId, attempted) {
  auditLog({
    userId: user.id,
    action: "denied",
    resourceType: "character",
    projectId,
    detail: { attempted },
    ip: req.socket.remoteAddress || ""
  });
  sendJson(res, 403, { error: "Forbidden" }, cors);
}

function requireProjectAdmin(req, res, cors, user, projectId, db, attempted) {
  if (canAdministerProject(user, projectId, db)) return true;
  deny(req, res, cors, user, projectId, attempted);
  return false;
}

function auditMutation(req, user, action, resourceType, resourceId, projectId, detail) {
  auditLog({
    userId: user.id,
    action,
    resourceType,
    resourceId,
    projectId,
    detail: apiSafe(detail),
    ip: req.socket.remoteAddress || ""
  });
}

function currentPromptVersion(db, character) {
  return db.characterPromptVersions.find((item) => item.id === character.currentPromptVersionId
    && item.characterId === character.id);
}

function ownedDetail(db, projectId, characterId) {
  try {
    const character = getOwnedCharacter(db, projectId, characterId);
    return apiSafe({
      ...character,
      accessSource: "owned",
      currentPromptVersion: currentPromptVersion(db, character)
    });
  } catch (error) {
    if (/not found/i.test(error.message)) return null;
    normalizeServiceError(error);
  }
}

function accessDetail(access) {
  return apiSafe({
    ...access.character,
    currentPromptVersionId: access.promptVersion.id,
    currentPromptVersion: access.promptVersion,
    accessSource: access.source,
    ownerAccount: access.ownerAccount
  });
}

function accessContext(db, projectId, characterId, accountId) {
  const owned = db.characters.find((item) => item.id === characterId && item.projectId === projectId);
  return {
    consumerProjectId: projectId,
    consumerAccountId: accountId || owned?.ownerAccountId || requiredText(accountId, "accountId"),
    characterId
  };
}

function rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, attempted) {
  if (db.characters.some((item) => item.id === characterId && item.projectId === projectId)) return false;
  const requestedAccountId = url.searchParams.get("accountId");
  const accountIds = requestedAccountId
    ? [requestedAccountId]
    : (Array.isArray(db.platformAccounts) ? db.platformAccounts
      .filter((item) => item.projectId === projectId)
      .map((item) => item.id) : []);
  for (const accountId of accountIds) {
    try {
      const access = resolveCharacterAccess(db, accessContext(db, projectId, characterId, accountId));
      if (access.source === "granted") {
        deny(req, res, cors, user, projectId, attempted);
        return true;
      }
    } catch {}
  }
  return false;
}

function routeMatches(pathname) {
  return {
    available: pathname.match(/^\/api\/projects\/([^/]+)\/available-characters$/),
    content: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/references\/([^/]+)\/content$/),
    referenceItem: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/references\/([^/]+)$/),
    references: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/references$/),
    grantItem: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/grants\/([^/]+)$/),
    grants: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/grants$/),
    promptVersions: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/prompt-versions$/),
    rollback: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/rollback$/),
    usage: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)\/usage$/),
    character: pathname.match(/^\/api\/projects\/([^/]+)\/characters\/([^/]+)$/),
    characters: pathname.match(/^\/api\/projects\/([^/]+)\/characters$/)
  };
}

async function handleCharacterRoutes(req, res, cors, user, url) {
  const matches = routeMatches(url.pathname);
  const match = Object.values(matches).find(Boolean);
  if (!match) return false;

  const projectId = match[1];
  let db = readDatabase();
  if (!canAccessProject(user, projectId, db)) {
    deny(req, res, cors, user, projectId, `${req.method.toLowerCase()}:character`);
    return true;
  }

  if (matches.characters && req.method === "GET") {
    const items = listOwnedCharacters(db, projectId, url.searchParams.get("accountId") || undefined).map(apiSafe);
    sendJson(res, 200, { items }, cors);
    return true;
  }

  if (matches.characters && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "create:character")) return true;
    const body = apiSafe(await parseJsonBody(req));
    const item = runMutation((nextDb) => createCharacter(nextDb, { ...body, projectId }, user));
    auditMutation(req, user, "character.create", "character", item.id, projectId, {
      characterId: item.id,
      ownerAccountId: item.ownerAccountId,
      status: item.status
    });
    sendJson(res, 201, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.character && req.method === "GET") {
    const characterId = matches.character[2];
    const owned = ownedDetail(db, projectId, characterId);
    if (owned) {
      sendJson(res, 200, { item: owned }, cors);
      return true;
    }
    try {
      const access = resolveCharacterAccess(db, accessContext(
        db,
        projectId,
        characterId,
        url.searchParams.get("accountId")
      ));
      sendJson(res, 200, { item: accessDetail(access) }, cors);
      return true;
    } catch (error) {
      normalizeServiceError(error);
    }
  }

  if (matches.character && req.method === "PATCH") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "update:character")) return true;
    const characterId = matches.character[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "update:character")) return true;
    const body = apiSafe(await parseJsonBody(req));
    const item = runMutation((nextDb) => updateCharacter(nextDb, projectId, characterId, body, user));
    auditMutation(req, user, "character.update", "character", item.id, projectId, {
      characterId: item.id,
      status: item.status
    });
    sendJson(res, 200, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.promptVersions && req.method === "GET") {
    const characterId = matches.promptVersions[2];
    try {
      getOwnedCharacter(db, projectId, characterId);
    } catch (error) {
      normalizeServiceError(error);
    }
    const items = db.characterPromptVersions
      .filter((item) => item.characterId === characterId)
      .sort((left, right) => Number(left.version) - Number(right.version))
      .map(apiSafe);
    sendJson(res, 200, { items }, cors);
    return true;
  }

  if (matches.promptVersions && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "create:prompt-version")) return true;
    const characterId = matches.promptVersions[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "create:prompt-version")) return true;
    const body = apiSafe(await parseJsonBody(req));
    const item = runMutation((nextDb) => createPromptVersion(nextDb, projectId, characterId, body, user));
    auditMutation(req, user, "character.prompt.version", "characterPromptVersion", item.id, projectId, {
      characterId,
      promptVersionId: item.id,
      status: "created"
    });
    sendJson(res, 201, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.rollback && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "rollback:prompt")) return true;
    const characterId = matches.rollback[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "rollback:prompt")) return true;
    const body = apiSafe(await parseJsonBody(req));
    const item = runMutation((nextDb) => rollbackPromptVersion(
      nextDb,
      projectId,
      characterId,
      body.sourceVersionId,
      body.expectedCurrentVersionId,
      user
    ));
    auditMutation(req, user, "character.prompt.rollback", "characterPromptVersion", item.id, projectId, {
      characterId,
      promptVersionId: item.id,
      sourceVersionId: item.sourceVersionId,
      status: "created"
    });
    sendJson(res, 201, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.grants && req.method === "GET") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "list:grants")) return true;
    try {
      const items = listCharacterGrants(db, projectId, matches.grants[2]).map(apiSafe);
      sendJson(res, 200, { items }, cors);
      return true;
    } catch (error) {
      normalizeServiceError(error);
    }
  }

  if (matches.grants && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "create:grant")) return true;
    const characterId = matches.grants[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "regrant:character")) return true;
    const body = apiSafe(await parseJsonBody(req));
    const item = runMutation((nextDb) => createCharacterGrant(nextDb, projectId, characterId, body, user));
    auditMutation(req, user, "character.grant.create", "characterGrant", item.id, projectId, {
      characterId,
      grantId: item.id,
      targetProjectId: item.targetProjectId,
      status: item.status
    });
    sendJson(res, 201, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.grantItem && req.method === "PATCH") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "update:grant")) return true;
    const characterId = matches.grantItem[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "regrant:character")) return true;
    const body = apiSafe(await parseJsonBody(req));
    const item = runMutation((nextDb) => updateCharacterGrant(
      nextDb,
      projectId,
      characterId,
      matches.grantItem[3],
      body,
      user
    ));
    auditMutation(req, user, "character.grant.update", "characterGrant", item.id, projectId, {
      characterId,
      grantId: item.id,
      targetProjectId: item.targetProjectId,
      status: item.status
    });
    sendJson(res, 200, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.available && req.method === "GET") {
    const accountId = requiredText(url.searchParams.get("accountId"), "accountId");
    let items;
    try {
      items = listAvailableCharacters(db, projectId, accountId).map((access) => apiSafe({
        character: access.character,
        promptVersion: access.promptVersion,
        ownerAccount: access.ownerAccount,
        consumerAccount: access.consumerAccount,
        source: access.source
      }));
    } catch (error) {
      normalizeServiceError(error);
    }
    sendJson(res, 200, { items }, cors);
    return true;
  }

  if (matches.references && req.method === "GET") {
    const context = accessContext(db, projectId, matches.references[2], url.searchParams.get("accountId"));
    try {
      const items = listCharacterReferences(db, context).map(apiSafe);
      sendJson(res, 200, { items }, cors);
      return true;
    } catch (error) {
      normalizeServiceError(error);
    }
  }

  if (matches.references && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "create:reference")) return true;
    const characterId = matches.references[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "create:reference")) return true;
    const context = accessContext(db, projectId, characterId, url.searchParams.get("accountId"));
    const body = sanitizeSensitive(await parseJsonBody(req, REFERENCE_BODY_BYTES));
    const item = runMutation((nextDb) => saveCharacterReference(nextDb, context, body, user));
    auditMutation(req, user, "character.reference.create", "characterReference", item.id, projectId, {
      characterId,
      referenceId: item.id,
      status: item.status
    });
    sendJson(res, 201, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.referenceItem && req.method === "DELETE") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "deactivate:reference")) return true;
    const characterId = matches.referenceItem[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "deactivate:reference")) return true;
    const context = accessContext(db, projectId, characterId, url.searchParams.get("accountId"));
    const item = runMutation((nextDb) => deactivateCharacterReference(
      nextDb,
      context,
      matches.referenceItem[3],
      user
    ));
    auditMutation(req, user, "character.reference.deactivate", "characterReference", item.id, projectId, {
      characterId,
      referenceId: item.id,
      status: item.status
    });
    sendJson(res, 200, { item: apiSafe(item) }, cors);
    return true;
  }

  if (matches.content && req.method === "GET") {
    const context = accessContext(db, projectId, matches.content[2], url.searchParams.get("accountId"));
    let result;
    try {
      result = readCharacterReference(db, context, matches.content[3]);
    } catch (error) {
      normalizeServiceError(error);
    }
    const mimeType = String(result.reference.mimeType || "").toLowerCase();
    if (!CONTENT_TYPES.has(mimeType)) {
      const error = new Error("Reference content type is invalid");
      error.statusCode = 400;
      throw error;
    }
    res.writeHead(200, {
      ...cors,
      "Content-Type": mimeType,
      "Content-Length": String(result.buffer.length),
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff"
    });
    res.end(result.buffer);
    return true;
  }

  if (matches.usage && req.method === "GET") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "list:usage")) return true;
    const characterId = matches.usage[2];
    try {
      getOwnedCharacter(db, projectId, characterId);
    } catch (error) {
      normalizeServiceError(error);
    }
    const items = db.characterUsageLogs
      .filter((item) => item.characterId === characterId && item.ownerProjectId === projectId)
      .map(apiSafe);
    sendJson(res, 200, { items }, cors);
    return true;
  }

  return false;
}

module.exports = { handleCharacterRoutes, apiSafe };
