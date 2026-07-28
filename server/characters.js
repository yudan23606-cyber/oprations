const { id } = require("./id");
const { ROLES } = require("./permissions");
const { isEnabledStatus, normalizeCharacterStatus } = require("./lifecycle");

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw new Error(`${field} is required`);
  return normalized;
}

function ensureCollection(db, name) {
  if (!db || typeof db !== "object") throw new Error("database is required");
  db[name] ||= [];
  if (!Array.isArray(db[name])) throw new Error(`${name} must be an array`);
  return db[name];
}

function structuredObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? structuredClone(value) : {};
}

function structuredArray(value) {
  return Array.isArray(value) ? structuredClone(value) : [];
}

function isActive(account) {
  return isEnabledStatus(account.status);
}

function ownedAccount(db, projectId, accountId) {
  const account = ensureCollection(db, "platformAccounts")
    .find((item) => item.id === accountId && item.projectId === projectId);
  if (!account || !isActive(account)) throw new Error("Owner account is not active in this project");
  return account;
}

function findCharacter(db, projectId, characterId) {
  const ownerId = requiredText(projectId, "projectId");
  const targetId = requiredText(characterId, "characterId");
  const character = ensureCollection(db, "characters")
    .find((item) => item.id === targetId && item.projectId === ownerId);
  if (!character) throw new Error("Character not found");
  return character;
}

function assertProjectAuthority(db, projectId, actor = {}) {
  const projects = ensureCollection(db, "projects");
  const members = db.projectMembers;
  const project = projects.find((item) => item.id === projectId);
  const membership = Array.isArray(members)
    ? members.find((item) => item.projectId === projectId && item.userId === actor.id)
    : null;
  const isProjectOwner = Boolean(project && project.ownerId === actor.id && membership);
  const isProjectAdmin = Boolean(membership && (
    membership.role === "项目负责人"
    || (Array.isArray(membership.permissions) && membership.permissions.includes("project:admin"))
  ));
  const isSuperAdmin = actor.role === ROLES.SUPER_ADMIN && Array.isArray(members);
  if (project && (isProjectOwner || isProjectAdmin || isSuperAdmin)) return;
  const error = new Error("Owner project authority is required");
  error.statusCode = 403;
  throw error;
}

function appendPromptVersion(db, character, input, actor, sourceVersionId = null) {
  const versions = ensureCollection(db, "characterPromptVersions");
  const now = new Date().toISOString();
  const nextVersion = versions
    .filter((item) => item.characterId === character.id)
    .reduce((highest, item) => Math.max(highest, Number(item.version) || 0), 0) + 1;
  const version = {
    id: id("character_prompt_version"),
    characterId: character.id,
    version: nextVersion,
    prompt: requiredText(input.prompt, "prompt"),
    changeSummary: input.changeSummary || "Prompt updated",
    sourceVersionId,
    createdBy: actor.id,
    createdAt: now
  };
  versions.push(version);
  character.currentPromptVersionId = version.id;
  character.updatedAt = now;
  return version;
}

function versionConflict() {
  const error = new Error("Prompt version conflict");
  error.statusCode = 409;
  return error;
}

function createCharacter(db, input = {}, actor = {}) {
  const characters = ensureCollection(db, "characters");
  ensureCollection(db, "characterPromptVersions");
  const projectId = requiredText(input.projectId, "projectId");
  assertProjectAuthority(db, projectId, actor);
  const ownerAccountId = requiredText(input.ownerAccountId, "ownerAccountId");
  ownedAccount(db, projectId, ownerAccountId);
  const prompt = requiredText(input.prompt, "prompt");
  const now = new Date().toISOString();
  const characterId = id("character");
  const {
    id: ignoredId,
    projectId: ignoredProjectId,
    ownerAccountId: ignoredOwnerAccountId,
    currentPromptVersionId: ignoredCurrentPromptVersionId,
    sourceVersionId: ignoredSourceVersionId,
    prompt: ignoredPrompt,
    ...details
  } = input;
  const character = {
    ...details,
    id: characterId,
    projectId,
    ownerAccountId,
    name: requiredText(input.name, "name"),
    type: requiredText(input.type, "type"),
    status: normalizeCharacterStatus(input.status),
    currentPromptVersionId: null,
    visualIdentity: structuredObject(input.visualIdentity),
    voiceConfig: structuredObject(input.voiceConfig),
    prohibitedExpressions: structuredArray(input.prohibitedExpressions),
    knowledgeRules: structuredArray(input.knowledgeRules),
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now
  };
  characters.push(character);
  appendPromptVersion(db, character, { ...input, prompt, changeSummary: input.changeSummary || "Initial prompt" }, actor);
  return character;
}

function listOwnedCharacters(db, projectId, accountId) {
  const ownerId = requiredText(projectId, "projectId");
  const accountFilter = accountId === undefined ? null : requiredText(accountId, "accountId");
  return ensureCollection(db, "characters").filter((character) => character.projectId === ownerId
    && (accountFilter === null || character.ownerAccountId === accountFilter));
}

function getOwnedCharacter(db, projectId, characterId) {
  return findCharacter(db, projectId, characterId);
}

function updateCharacter(db, projectId, characterId, patch = {}, actor = {}) {
  const character = findCharacter(db, projectId, characterId);
  assertProjectAuthority(db, character.projectId, actor);
  const changes = { ...patch };
  for (const field of [
    "id", "projectId", "ownerAccountId", "currentPromptVersionId", "sourceVersionId", "promptVersionId", "prompt"
  ]) delete changes[field];
  if (Object.hasOwn(changes, "name")) changes.name = requiredText(changes.name, "name");
  if (Object.hasOwn(changes, "type")) changes.type = requiredText(changes.type, "type");
  if (Object.hasOwn(changes, "status")) changes.status = normalizeCharacterStatus(changes.status);
  if (Object.hasOwn(changes, "visualIdentity")) {
    changes.visualIdentity = structuredObject(changes.visualIdentity);
  }
  if (Object.hasOwn(changes, "voiceConfig")) {
    changes.voiceConfig = structuredObject(changes.voiceConfig);
  }
  for (const field of ["prohibitedExpressions", "knowledgeRules"]) {
    if (Object.hasOwn(changes, field)) changes[field] = structuredArray(changes[field]);
  }
  Object.assign(character, changes, { updatedAt: new Date().toISOString(), updatedBy: actor.id });
  return character;
}

function createPromptVersion(db, projectId, characterId, input = {}, actor = {}) {
  const character = findCharacter(db, projectId, characterId);
  assertProjectAuthority(db, character.projectId, actor);
  if (requiredText(input.expectedCurrentVersionId, "expectedCurrentVersionId") !== character.currentPromptVersionId) {
    throw versionConflict();
  }
  return appendPromptVersion(db, character, input, actor);
}

function rollbackPromptVersion(db, projectId, characterId, sourceVersionId, expectedCurrentVersionId, actor = {}) {
  const character = findCharacter(db, projectId, characterId);
  assertProjectAuthority(db, character.projectId, actor);
  if (requiredText(expectedCurrentVersionId, "expectedCurrentVersionId") !== character.currentPromptVersionId) {
    throw versionConflict();
  }
  const sourceId = requiredText(sourceVersionId, "sourceVersionId");
  const source = ensureCollection(db, "characterPromptVersions")
    .find((item) => item.id === sourceId && item.characterId === character.id);
  if (!source) throw new Error("Prompt version not found");
  return appendPromptVersion(db, character, {
    prompt: source.prompt,
    changeSummary: `Rolled back from V${source.version}`
  }, actor, source.id);
}

module.exports = {
  listOwnedCharacters,
  getOwnedCharacter,
  createCharacter,
  updateCharacter,
  createPromptVersion,
  rollbackPromptVersion,
  assertProjectAuthority
};
