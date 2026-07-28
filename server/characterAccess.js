const { id } = require("./id");
const { assertProjectAuthority } = require("./characters");
const { isEnabledStatus, isUsableProject } = require("./lifecycle");

const GRANT_STATUSES = new Set(["active", "inactive", "revoked"]);

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw invalidUse(`${field} is required`);
  return normalized;
}

function ensureCollection(db, name) {
  if (!db || typeof db !== "object") throw invalidUse("database is required");
  db[name] ||= [];
  if (!Array.isArray(db[name])) throw invalidUse(`${name} must be an array`);
  return db[name];
}

function invalidUse(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function notFound() {
  const error = new Error("Character not found");
  error.statusCode = 404;
  return error;
}

function isActive(item) {
  return isEnabledStatus(item.status);
}

function findProject(db, projectId) {
  const project = ensureCollection(db, "projects").find((item) => item.id === projectId);
  if (!isUsableProject(project)) throw invalidUse("Target project was not found or is inactive");
  return project;
}

function findOwnerCharacter(db, ownerProjectId, characterId) {
  const character = ensureCollection(db, "characters")
    .find((item) => item.id === characterId && item.projectId === ownerProjectId);
  if (!character) throw notFound();
  return character;
}

function normalizeAllowedAccounts(db, targetProjectId, allowedAccountIds) {
  if (allowedAccountIds === undefined) return [];
  if (!Array.isArray(allowedAccountIds)) throw invalidUse("allowedAccountIds must be an array");
  const uniqueIds = [...new Set(allowedAccountIds.map((accountId) => requiredText(accountId, "allowed account")))];
  const accounts = ensureCollection(db, "platformAccounts");
  for (const accountId of uniqueIds) {
    if (!accounts.some((account) => account.id === accountId && account.projectId === targetProjectId)) {
      throw invalidUse("Allowed account must belong to the target project");
    }
  }
  return uniqueIds;
}

function normalizeStatus(value) {
  const status = value || "active";
  if (!GRANT_STATUSES.has(status)) throw invalidUse("Grant status is invalid");
  return status;
}

function timestamp(value, field) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf())) throw invalidUse(`${field} must be a valid timestamp`);
  return parsed.toISOString();
}

function validateGrantWindow(startsAt, expiresAt) {
  if (startsAt && expiresAt && new Date(expiresAt) <= new Date(startsAt)) {
    throw invalidUse("expiresAt must be later than startsAt");
  }
}

function createCharacterGrant(db, ownerProjectId, characterId, input = {}, actor = {}) {
  const ownerId = requiredText(ownerProjectId, "ownerProjectId");
  const character = findOwnerCharacter(db, ownerId, requiredText(characterId, "characterId"));
  assertProjectAuthority(db, ownerId, actor);
  const targetProjectId = requiredText(input.targetProjectId, "targetProjectId");
  findProject(db, targetProjectId);
  const startsAt = timestamp(input.startsAt, "startsAt");
  const expiresAt = timestamp(input.expiresAt, "expiresAt");
  validateGrantWindow(startsAt, expiresAt);
  const now = new Date().toISOString();
  const grant = {
    id: id("character_grant"),
    characterId: character.id,
    ownerProjectId: ownerId,
    targetProjectId,
    allowedAccountIds: normalizeAllowedAccounts(db, targetProjectId, input.allowedAccountIds),
    status: normalizeStatus(input.status),
    startsAt,
    expiresAt,
    revokedAt: null,
    revokedBy: null,
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now
  };
  if (grant.status === "revoked") {
    grant.revokedAt = now;
    grant.revokedBy = actor.id;
  }
  ensureCollection(db, "characterGrants").push(grant);
  return grant;
}

function findGrant(db, ownerProjectId, characterId, grantId) {
  const grant = ensureCollection(db, "characterGrants").find((item) => item.id === grantId
    && item.ownerProjectId === ownerProjectId && item.characterId === characterId);
  if (!grant) throw notFound();
  return grant;
}

function updateCharacterGrant(db, ownerProjectId, characterId, grantId, patch = {}, actor = {}) {
  const ownerId = requiredText(ownerProjectId, "ownerProjectId");
  const character = findOwnerCharacter(db, ownerId, requiredText(characterId, "characterId"));
  assertProjectAuthority(db, ownerId, actor);
  const grant = findGrant(db, ownerId, character.id, requiredText(grantId, "grantId"));
  const targetProjectId = Object.hasOwn(patch, "targetProjectId")
    ? requiredText(patch.targetProjectId, "targetProjectId")
    : grant.targetProjectId;
  findProject(db, targetProjectId);
  const status = Object.hasOwn(patch, "status") ? normalizeStatus(patch.status) : grant.status;
  const startsAt = Object.hasOwn(patch, "startsAt") ? timestamp(patch.startsAt, "startsAt") : grant.startsAt;
  const expiresAt = Object.hasOwn(patch, "expiresAt") ? timestamp(patch.expiresAt, "expiresAt") : grant.expiresAt;
  validateGrantWindow(startsAt, expiresAt);
  const now = new Date().toISOString();
  const changes = {
    targetProjectId,
    status,
    updatedAt: now,
    updatedBy: actor.id
  };
  if (Object.hasOwn(patch, "allowedAccountIds") || targetProjectId !== grant.targetProjectId) {
    changes.allowedAccountIds = normalizeAllowedAccounts(db, targetProjectId,
      Object.hasOwn(patch, "allowedAccountIds") ? patch.allowedAccountIds : grant.allowedAccountIds);
  }
  if (Object.hasOwn(patch, "startsAt")) changes.startsAt = startsAt;
  if (Object.hasOwn(patch, "expiresAt")) changes.expiresAt = expiresAt;
  if (status === "revoked") {
    changes.revokedAt = now;
    changes.revokedBy = actor.id;
  } else if (grant.status === "revoked") {
    changes.revokedAt = null;
    changes.revokedBy = null;
  }
  Object.assign(grant, changes);
  return grant;
}

function listCharacterGrants(db, ownerProjectId, characterId) {
  const ownerId = requiredText(ownerProjectId, "ownerProjectId");
  const character = findOwnerCharacter(db, ownerId, requiredText(characterId, "characterId"));
  return ensureCollection(db, "characterGrants")
    .filter((grant) => grant.ownerProjectId === ownerId && grant.characterId === character.id);
}

function consumerAccount(db, projectId, accountId) {
  const account = ensureCollection(db, "platformAccounts")
    .find((item) => item.id === accountId && item.projectId === projectId);
  if (!account || !isActive(account)) throw invalidUse("Consumer account is not active in this project");
  return account;
}

function activeOwnerAccount(db, character) {
  const account = ensureCollection(db, "platformAccounts")
    .find((item) => item.id === character.ownerAccountId && item.projectId === character.projectId);
  if (!account || !isActive(account)) throw invalidUse("Owner account is not active in this project");
  return account;
}

function currentPromptVersion(db, character) {
  const version = ensureCollection(db, "characterPromptVersions")
    .find((item) => item.id === character.currentPromptVersionId && item.characterId === character.id);
  if (!version) throw invalidUse("Current prompt version is not available");
  return version;
}

function validGrantAt(grant, now) {
  if (grant.status !== "active") return false;
  if (grant.revokedAt) return false;
  if (grant.startsAt && new Date(grant.startsAt) > now) return false;
  if (grant.expiresAt && new Date(grant.expiresAt) <= now) return false;
  return true;
}

function accessSafeCharacter(character) {
  return structuredClone({
    id: character.id,
    name: character.name,
    type: character.type,
    status: character.status,
    visualIdentity: character.visualIdentity || {},
    voiceConfig: character.voiceConfig || {},
    prohibitedExpressions: character.prohibitedExpressions || [],
    knowledgeRules: character.knowledgeRules || []
  });
}

function accessSafePromptVersion(version) {
  return structuredClone({
    id: version.id,
    version: version.version,
    prompt: version.prompt,
    changeSummary: version.changeSummary,
    createdAt: version.createdAt
  });
}

function accessSafeAccount(account) {
  return structuredClone({
    id: account.id,
    platform: account.platform,
    accountName: account.accountName,
    status: account.status
  });
}

function accessSafeGrant(grant) {
  if (!grant) return null;
  return structuredClone({
    id: grant.id,
    status: grant.status,
    startsAt: grant.startsAt,
    expiresAt: grant.expiresAt,
    allowedAccountIds: grant.allowedAccountIds
  });
}

function resolveCharacterAccess(db, context = {}) {
  const consumerProjectId = requiredText(context.consumerProjectId || context.projectId, "consumerProjectId");
  const consumerAccountId = requiredText(context.consumerAccountId || context.accountId, "consumerAccountId");
  const characterId = requiredText(context.characterId, "characterId");
  const now = context.now ? new Date(context.now) : new Date();
  if (Number.isNaN(now.valueOf())) throw invalidUse("now must be a valid timestamp");
  findProject(db, consumerProjectId);
  const consumer = consumerAccount(db, consumerProjectId, consumerAccountId);
  const character = ensureCollection(db, "characters").find((item) => item.id === characterId);
  if (!character) throw notFound();
  const ownerProject = ensureCollection(db, "projects").find((item) => item.id === character.projectId);
  if (!isUsableProject(ownerProject)) throw invalidUse("Owner project was not found or is inactive");

  const exactOwner = character.projectId === consumerProjectId
    && character.ownerAccountId === consumerAccountId;
  let source = exactOwner ? "owned" : "granted";
  let grant = null;
  const grants = ensureCollection(db, "characterGrants")
    .filter((item) => item.characterId === character.id && item.ownerProjectId === character.projectId
      && item.targetProjectId === consumerProjectId);
  if (!exactOwner) {
    if (!grants.length) throw notFound();
    grant = grants.find((item) => validGrantAt(item, now)
      && (!item.allowedAccountIds.length || item.allowedAccountIds.includes(consumerAccountId)));
    if (!grant) throw invalidUse("Character grant is not active for this account");
  }
  if (!isActive(character)) throw invalidUse("Character is not active");
  const owner = activeOwnerAccount(db, character);
  const promptVersion = currentPromptVersion(db, character);
  return {
    character: accessSafeCharacter(character),
    promptVersion: accessSafePromptVersion(promptVersion),
    grant: accessSafeGrant(grant),
    ownerAccount: accessSafeAccount(owner),
    consumerAccount: accessSafeAccount(consumer),
    source
  };
}

function listAvailableCharacters(db, consumerProjectId, consumerAccountId, now) {
  const projectId = requiredText(consumerProjectId, "consumerProjectId");
  const accountId = requiredText(consumerAccountId, "consumerAccountId");
  consumerAccount(db, projectId, accountId);
  const characterIds = new Set();
  for (const character of ensureCollection(db, "characters")) {
    if (character.projectId === projectId) characterIds.add(character.id);
  }
  for (const grant of ensureCollection(db, "characterGrants")) {
    if (grant.targetProjectId === projectId) characterIds.add(grant.characterId);
  }
  const available = [];
  for (const characterId of characterIds) {
    try {
      available.push(resolveCharacterAccess(db, { consumerProjectId: projectId, consumerAccountId: accountId, characterId, now }));
    } catch (error) {
      if (error.statusCode !== 400 && error.statusCode !== 404) throw error;
    }
  }
  return available;
}

module.exports = {
  createCharacterGrant,
  updateCharacterGrant,
  listCharacterGrants,
  listAvailableCharacters,
  resolveCharacterAccess,
  isActive
};
