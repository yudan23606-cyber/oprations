const { config } = require("../config");
const { readDatabase, transaction } = require("../db");
const { parseBody, sendJson } = require("../http");
const { canAccessProject, canAdministerProject } = require("../permissions");
const { auditLog } = require("../audit");
const { isSensitiveKey, sanitizeSensitive } = require("../sanitize");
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
  resolveCharacterAccess,
  isActive
} = require("../characterAccess");
const {
  persistCharacterReference,
  listCharacterReferences,
  deactivateCharacterReference,
  readCharacterReference
} = require("../characterReferences");

const CONTENT_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm"]);
const REFERENCE_BODY_BYTES = Math.ceil(config.characterReferenceVideoMaxBytes * 4 / 3) + 1024 * 1024;
const VISUAL_IDENTITY_FIELDS = [
  "gender", "age", "appearance", "face", "hair", "clothing", "height", "bodyType",
  "personalityStyle", "visualStyle", "defaultSceneStyle"
];
const VOICE_CONFIG_FIELDS = ["provider", "voiceId", "style", "speed", "pitch", "emotion"];
function isBinary(value) {
  return Buffer.isBuffer(value)
    || value instanceof ArrayBuffer
    || ArrayBuffer.isView(value);
}

function apiSafe(value) {
  if (isBinary(value)) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(apiSafe).filter((item) => item !== undefined);
  if (!value || typeof value !== "object") return value;
  const entries = [];
  for (const [key, nested] of Object.entries(value)) {
    const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (isSensitiveKey(key)
      || normalized.includes("credential")
      || normalized.endsWith("path")
      || ["contentbase64", "buffer", "bytes"].includes(normalized)) continue;
    const safe = apiSafe(nested);
    if (safe !== undefined) entries.push([key, safe]);
  }
  return Object.fromEntries(entries);
}

function pick(source, fields) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  return Object.fromEntries(fields
    .filter((field) => Object.hasOwn(source, field))
    .map((field) => [field, source[field]]));
}

function structuredProjection(value, fields) {
  return apiSafe(pick(value, fields)) || {};
}

function characterInput(value, includeCreateFields) {
  const fields = [
    "name", "type", "summary", "status", "visualIdentity", "voiceConfig",
    "prohibitedExpressions", "knowledgeRules"
  ];
  if (includeCreateFields) fields.push("ownerAccountId", "prompt", "changeSummary");
  const input = apiSafe(pick(value, fields)) || {};
  if (Object.hasOwn(input, "visualIdentity")) {
    input.visualIdentity = structuredProjection(input.visualIdentity, VISUAL_IDENTITY_FIELDS);
  }
  if (Object.hasOwn(input, "voiceConfig")) {
    input.voiceConfig = structuredProjection(input.voiceConfig, VOICE_CONFIG_FIELDS);
  }
  return input;
}

function promptInput(value) {
  return apiSafe(pick(value, ["prompt", "changeSummary", "expectedCurrentVersionId"])) || {};
}

function rollbackInput(value) {
  return apiSafe(pick(value, ["sourceVersionId", "expectedCurrentVersionId"])) || {};
}

function grantInput(value) {
  return apiSafe(pick(value, ["targetProjectId", "allowedAccountIds", "status", "startsAt", "expiresAt"])) || {};
}

function referenceInput(value) {
  const sanitized = sanitizeSensitive(value);
  return pick(sanitized, ["filename", "mimeType", "referenceType", "contentBase64"]);
}

function promptVersionPublic(value) {
  return apiSafe(pick(value, [
    "id", "characterId", "version", "prompt", "changeSummary", "sourceVersionId", "createdBy", "createdAt"
  ]));
}

function accountPublic(value) {
  return apiSafe(pick(value, ["id", "platform", "accountName", "status"]));
}

function characterPublic(value) {
  const item = pick(value, [
    "id", "projectId", "ownerAccountId", "name", "type", "summary", "status", "currentPromptVersionId",
    "visualIdentity", "voiceConfig", "prohibitedExpressions", "knowledgeRules", "createdBy", "createdAt",
    "updatedAt", "updatedBy"
  ]);
  item.visualIdentity = structuredProjection(value && value.visualIdentity, VISUAL_IDENTITY_FIELDS);
  item.voiceConfig = structuredProjection(value && value.voiceConfig, VOICE_CONFIG_FIELDS);
  item.prohibitedExpressions = apiSafe(Array.isArray(value && value.prohibitedExpressions)
    ? value.prohibitedExpressions : []);
  item.knowledgeRules = apiSafe(Array.isArray(value && value.knowledgeRules) ? value.knowledgeRules : []);
  return apiSafe(item);
}

function grantPublic(value) {
  return apiSafe(pick(value, [
    "id", "characterId", "ownerProjectId", "targetProjectId", "allowedAccountIds", "status", "startsAt",
    "expiresAt", "revokedAt", "revokedBy", "createdBy", "createdAt", "updatedAt", "updatedBy"
  ]));
}

function referencePublic(value) {
  return apiSafe(pick(value, [
    "id", "characterId", "filename", "mimeType", "referenceType", "sizeBytes", "sha256", "status",
    "createdBy", "createdAt", "updatedAt", "deactivatedAt", "deactivatedBy"
  ]));
}

function usagePublic(value) {
  const item = pick(value, [
    "id", "invocationId", "characterId", "promptVersionId", "ownerProjectId", "ownerAccountId", "consumerProjectId",
    "consumerAccountId", "workflowId", "workflowRunId", "nodeKey", "grantId", "createdAt"
  ]);
  const snapshot = value && value.snapshot;
  item.snapshot = apiSafe({
    ...pick(snapshot, [
      "schemaVersion", "characterId", "promptVersionId", "ownerAccountId",
      "hasVisualIdentity", "hasVoiceConfig", "prohibitedExpressionCount",
      "characterName", "prompt", "prohibitedExpressions"
    ]),
    visualIdentity: structuredProjection(snapshot && snapshot.visualIdentity, VISUAL_IDENTITY_FIELDS),
    voiceConfig: structuredProjection(snapshot && snapshot.voiceConfig, VOICE_CONFIG_FIELDS)
  });
  return apiSafe(item);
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

function stableError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function safeRouteError(error) {
  if (Number.isInteger(error && error.statusCode)) {
    if (error.statusCode >= 500) {
      return stableError(500, "Internal Server Error");
    }
    return error;
  }
  const message = error && error.message;
  if (message === "Character not found") return stableError(404, message);
  if (message === "Prompt version not found") return stableError(404, message);
  if (message === "Owner account is not active in this project") return stableError(400, message);
  if (/^(projectId|characterId|ownerAccountId|name|type|prompt|expectedCurrentVersionId|sourceVersionId) is required$/.test(message)) {
    return stableError(400, message);
  }
  return stableError(500, "Internal Server Error");
}

function normalizeServiceError(error) {
  throw safeRouteError(error);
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
    return {
      ...characterPublic(character),
      accessSource: "owned",
      currentPromptVersion: promptVersionPublic(currentPromptVersion(db, character))
    };
  } catch (error) {
    if (error.message === "Character not found") return null;
    normalizeServiceError(error);
  }
}

function accessDetail(access) {
  return {
    ...characterPublic(access.character),
    currentPromptVersionId: access.promptVersion.id,
    currentPromptVersion: promptVersionPublic(access.promptVersion),
    accessSource: access.source,
    ownerAccount: accountPublic(access.ownerAccount)
  };
}

function accessContext(db, projectId, characterId, accountId) {
  const owned = db.characters.find((item) => item.id === characterId && item.projectId === projectId);
  if (!owned && !accountId) throw stableError(404, "Character not found");
  return {
    consumerProjectId: projectId,
    consumerAccountId: accountId || owned.ownerAccountId,
    characterId,
    bypassSelfGrantRestrictions: Boolean(owned)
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
    grantTargetAccounts: pathname.match(/^\/api\/projects\/([^/]+)\/character-grant-targets\/([^/]+)\/accounts$/),
    grantTargets: pathname.match(/^\/api\/projects\/([^/]+)\/character-grant-targets$/),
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

async function handleCharacterRoutesUnsafe(req, res, cors, user, url) {
  const matches = routeMatches(url.pathname);
  const match = Object.values(matches).find(Boolean);
  if (!match) return false;

  const projectId = match[1];
  let db = readDatabase();
  if (!canAccessProject(user, projectId, db)) {
    deny(req, res, cors, user, projectId, `${req.method.toLowerCase()}:character`);
    return true;
  }

  if (matches.grantTargets && req.method === "GET") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "list:character-grant-targets")) return true;
    sendJson(res, 200, {
      items: db.projects.map((project) => ({ id: project.id, name: project.name }))
    }, cors);
    return true;
  }

  if (matches.grantTargetAccounts && req.method === "GET") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "list:character-grant-target-accounts")) return true;
    const targetProjectId = matches.grantTargetAccounts[2];
    if (!db.projects.some((project) => project.id === targetProjectId)) throw stableError(404, "Project not found");
    const items = db.platformAccounts
      .filter((account) => account.projectId === targetProjectId && isActive(account))
      .map((account) => ({ id: account.id, accountName: account.accountName }));
    sendJson(res, 200, { items }, cors);
    return true;
  }

  if (matches.characters && req.method === "GET") {
    const accountId = url.searchParams.has("accountId")
      ? requiredText(url.searchParams.get("accountId"), "accountId")
      : undefined;
    const items = listOwnedCharacters(db, projectId, accountId)
      .map(characterPublic);
    sendJson(res, 200, { items }, cors);
    return true;
  }

  if (matches.characters && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "create:character")) return true;
    const body = characterInput(await parseJsonBody(req), true);
    const item = runMutation((nextDb) => createCharacter(nextDb, { ...body, projectId }, user));
    auditMutation(req, user, "character.create", "character", item.id, projectId, {
      characterId: item.id,
      ownerAccountId: item.ownerAccountId,
      status: item.status
    });
    sendJson(res, 201, { item: characterPublic(item) }, cors);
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
    const body = characterInput(await parseJsonBody(req), false);
    const item = runMutation((nextDb) => updateCharacter(nextDb, projectId, characterId, body, user));
    auditMutation(req, user, "character.update", "character", item.id, projectId, {
      characterId: item.id,
      status: item.status
    });
    sendJson(res, 200, { item: characterPublic(item) }, cors);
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
      .map(promptVersionPublic);
    sendJson(res, 200, { items }, cors);
    return true;
  }

  if (matches.promptVersions && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "create:prompt-version")) return true;
    const characterId = matches.promptVersions[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "create:prompt-version")) return true;
    const body = promptInput(await parseJsonBody(req));
    const item = runMutation((nextDb) => createPromptVersion(nextDb, projectId, characterId, body, user));
    auditMutation(req, user, "character.prompt.version", "characterPromptVersion", item.id, projectId, {
      characterId,
      promptVersionId: item.id,
      status: "created"
    });
    sendJson(res, 201, { item: promptVersionPublic(item) }, cors);
    return true;
  }

  if (matches.rollback && req.method === "POST") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "rollback:prompt")) return true;
    const characterId = matches.rollback[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "rollback:prompt")) return true;
    const body = rollbackInput(await parseJsonBody(req));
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
    sendJson(res, 201, { item: promptVersionPublic(item) }, cors);
    return true;
  }

  if (matches.grants && req.method === "GET") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "list:grants")) return true;
    try {
      const items = listCharacterGrants(db, projectId, matches.grants[2]).map(grantPublic);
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
    const body = grantInput(await parseJsonBody(req));
    const item = runMutation((nextDb) => createCharacterGrant(nextDb, projectId, characterId, body, user));
    auditMutation(req, user, "character.grant.create", "characterGrant", item.id, projectId, {
      characterId,
      grantId: item.id,
      targetProjectId: item.targetProjectId,
      status: item.status
    });
    sendJson(res, 201, { item: grantPublic(item) }, cors);
    return true;
  }

  if (matches.grantItem && req.method === "PATCH") {
    if (!requireProjectAdmin(req, res, cors, user, projectId, db, "update:grant")) return true;
    const characterId = matches.grantItem[2];
    if (rejectGrantedMutation(req, res, cors, user, url, db, projectId, characterId, "regrant:character")) return true;
    const body = grantInput(await parseJsonBody(req));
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
    sendJson(res, 200, { item: grantPublic(item) }, cors);
    return true;
  }

  if (matches.available && req.method === "GET") {
    const accountId = requiredText(url.searchParams.get("accountId"), "accountId");
    let items;
    try {
      items = listAvailableCharacters(db, projectId, accountId).map((access) => ({
        character: characterPublic(access.character),
        promptVersion: promptVersionPublic(access.promptVersion),
        ownerAccount: accountPublic(access.ownerAccount),
        consumerAccount: accountPublic(access.consumerAccount),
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
      const items = listCharacterReferences(db, context).map(referencePublic);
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
    const body = referenceInput(await parseJsonBody(req, REFERENCE_BODY_BYTES));
    let item;
    try {
      item = persistCharacterReference(context, body, user);
    } catch (error) {
      normalizeServiceError(error);
    }
    auditMutation(req, user, "character.reference.create", "characterReference", item.id, projectId, {
      characterId,
      referenceId: item.id,
      status: item.status
    });
    sendJson(res, 201, { item: referencePublic(item) }, cors);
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
    sendJson(res, 200, { item: referencePublic(item) }, cors);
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
      .map(usagePublic);
    sendJson(res, 200, { items }, cors);
    return true;
  }

  return false;
}

async function handleCharacterRoutes(req, res, cors, user, url) {
  try {
    return await handleCharacterRoutesUnsafe(req, res, cors, user, url);
  } catch (error) {
    throw safeRouteError(error);
  }
}

module.exports = { handleCharacterRoutes, apiSafe };
