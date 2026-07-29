const { id } = require("./id");
const { canAccessProject } = require("./permissions");
const { resolveCharacterAccess } = require("./characterAccess");
const { getVideoProject } = require("./videoProjects");
const { validateShotRoute } = require("./shotRouter");
const { isEnabledStatus } = require("./lifecycle");
const { isSensitiveKey } = require("./sanitize");

const SHOT_STATUSES = Object.freeze({
  ACTIVE: "ACTIVE",
  INACTIVE: "INACTIVE",
  AUTHORIZATION_REQUIRED: "AUTHORIZATION_REQUIRED"
});

const VERSION_IDENTITY_FIELDS = new Set([
  "id", "shotId", "storyboardId", "videoProjectId", "version", "sourceVersionId",
  "currentVersionId", "expectedCurrentVersionId", "expectedRevision", "sequence", "status",
  "origin", "createdAt", "createdBy", "updatedAt", "updatedBy"
]);
const STORYBOARD_DTO_FIELDS = new Set([
  "id", "videoProjectId", "scriptVersionId", "revision",
  "createdBy", "createdAt", "updatedBy", "updatedAt"
]);
const SHOT_DTO_FIELDS = new Set([
  "id", "storyboardId", "videoProjectId", "sequence", "status", "origin",
  "currentVersionId", "createdBy", "createdAt", "updatedBy", "updatedAt"
]);
const SHOT_VERSION_DTO_FIELDS = new Set([
  "id", "shotId", "version", "sourceVersionId", "createdBy", "createdAt",
  "visualType", "durationSeconds", "transition", "camera", "description",
  "characterBindings", "contentKind", "requiresProductUi", "productUi", "exactText",
  "consumerFactSourceId", "factSourceId", "projectAssetId", "sourceAssetId", "assetId",
  "composition", "title", "narration", "dialogue", "voiceover", "onScreenText", "text",
  "prompt", "negativePrompt", "action", "setting", "subject", "notes", "caption",
  "overlay", "audio", "sound", "music", "style", "lighting", "chartSpec",
  "screenRecording", "uiDemo", "metadata", "referenceIds"
]);
const CAMERA_DTO_FIELDS = new Set(["shotSize", "angle", "movement"]);
const BINDING_DTO_FIELDS = new Set([
  "role", "characterId", "promptVersionId", "accessSource", "grantId"
]);

function invalidUse(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.statusCode = 404;
  return error;
}

function conflict(message) {
  const error = new Error(message);
  error.statusCode = 409;
  return error;
}

function forbidden(message) {
  const error = new Error(message);
  error.statusCode = 403;
  return error;
}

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

function isBinary(value) {
  return Buffer.isBuffer(value)
    || value instanceof ArrayBuffer
    || ArrayBuffer.isView(value);
}

function forbiddenDtoKey(key) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  return isSensitiveKey(key)
    || normalized.includes("path")
    || normalized.includes("bytes")
    || normalized.includes("buffer")
    || normalized.includes("credential")
    || normalized.startsWith("owner")
    || normalized === "knowledgerules"
    || normalized === "error"
    || normalized === "errors"
    || normalized === "rawerror"
    || normalized === "errordetails"
    || normalized === "stack";
}

function safeDtoValue(value) {
  if (isBinary(value) || value instanceof Error) return undefined;
  if (Array.isArray(value)) {
    return value.map(safeDtoValue).filter((item) => item !== undefined);
  }
  if (value instanceof Date) return value.toISOString();
  if (!value || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const safe = {};
  for (const [key, nested] of Object.entries(value)) {
    if (forbiddenDtoKey(key)) continue;
    const projected = safeDtoValue(nested);
    if (projected !== undefined) safe[key] = projected;
  }
  return safe;
}

function projectFields(value, allowedFields) {
  const projected = {};
  for (const field of allowedFields) {
    if (!Object.hasOwn(value, field)) continue;
    const safe = safeDtoValue(value[field]);
    if (safe !== undefined) projected[field] = safe;
  }
  return projected;
}

function shotVersionDto(version) {
  const projected = projectFields(version, SHOT_VERSION_DTO_FIELDS);
  if (projected.camera && typeof projected.camera === "object") {
    projected.camera = projectFields(projected.camera, CAMERA_DTO_FIELDS);
  }
  if (Array.isArray(projected.characterBindings)) {
    projected.characterBindings = projected.characterBindings
      .filter((binding) => binding && typeof binding === "object" && !Array.isArray(binding))
      .map((binding) => projectFields(binding, BINDING_DTO_FIELDS));
  }
  return structuredClone(projected);
}

function nextTimestamp(previous) {
  const now = Date.now();
  const prior = new Date(previous || 0).valueOf();
  return new Date(Number.isFinite(prior) && prior >= now ? prior + 1 : now).toISOString();
}

function contextIds(context = {}) {
  return {
    projectId: requiredText(context.projectId, "projectId"),
    videoProjectId: requiredText(context.videoProjectId || context.id, "videoProjectId")
  };
}

function liveProject(db, context, actor) {
  const ids = contextIds(context);
  if (!canAccessProject(actor, ids.projectId, db)) {
    throw forbidden("Actor project authority is required");
  }
  const storedProject = ensureCollection(db, "videoProjects")
    .find((item) => item.id === ids.videoProjectId && item.projectId === ids.projectId);
  if (storedProject) {
    try {
      resolveCharacterAccess(db, {
        consumerProjectId: storedProject.projectId,
        consumerAccountId: storedProject.platformAccountId,
        characterId: storedProject.primaryCharacterId
      });
    } catch {
      markPrimaryAuthorizationRequired(db, storedProject, actor);
      throw invalidUse("Video project primary character authorization is required");
    }
  }
  const project = getVideoProject(db, ids.projectId, ids.videoProjectId);
  const script = ensureCollection(db, "scriptVersions")
    .find((item) => item.id === project.currentScriptVersionId && item.videoProjectId === project.id);
  if (!script) throw invalidUse("Current script version is not available");
  return { project, script };
}

function markPrimaryAuthorizationRequired(db, project, actor) {
  project.status = "AUTHORIZATION_REQUIRED";
  project.updatedBy = actor.id;
  project.updatedAt = nextTimestamp(project.updatedAt);
  if (!project.storyboardId) return;
  for (const shot of ensureCollection(db, "shots")) {
    if (shot.storyboardId === project.storyboardId && shot.status !== SHOT_STATUSES.INACTIVE) {
      shot.status = SHOT_STATUSES.AUTHORIZATION_REQUIRED;
    }
  }
}

function storyboardForProject(db, project) {
  if (!project.storyboardId) throw notFound("Storyboard not found");
  const board = ensureCollection(db, "storyboards")
    .find((item) => item.id === project.storyboardId && item.videoProjectId === project.id);
  if (!board) throw invalidUse("Current storyboard is not available");
  return board;
}

function currentVersion(db, shot) {
  const version = ensureCollection(db, "shotVersions")
    .find((item) => item.id === shot.currentVersionId && item.shotId === shot.id);
  if (!version) throw invalidUse("Current shot version is not available");
  return version;
}

function rawBindings(input) {
  const direct = input.characterBindings ?? input.characterRoles ?? input.roles;
  if (direct !== undefined) return direct;
  if (input.primaryCharacterId !== undefined || input.supportingCharacterIds !== undefined) {
    const supporting = input.supportingCharacterIds ?? [];
    if (!Array.isArray(supporting)) throw invalidUse("supportingCharacterIds must be an array");
    return [
      { role: "primary", characterId: input.primaryCharacterId },
      ...supporting.map((characterId, index) => ({ role: `supporting_${index + 1}`, characterId }))
    ];
  }
  return undefined;
}

function validateBindings(db, project, input) {
  const bindings = rawBindings(input);
  if (!Array.isArray(bindings) || !bindings.length) {
    throw invalidUse("A primary character binding is required");
  }
  const normalized = bindings.map((binding) => {
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
      throw invalidUse("Character binding is invalid");
    }
    return {
      role: requiredText(binding.isPrimary === true ? "primary" : binding.role, "character role"),
      characterId: requiredText(binding.characterId, "characterId")
    };
  });
  if (new Set(normalized.map((item) => item.characterId)).size !== normalized.length) {
    throw invalidUse("Character bindings cannot contain duplicates");
  }
  if (new Set(normalized.map((item) => item.role)).size !== normalized.length) {
    throw invalidUse("Character roles cannot contain duplicates");
  }
  const primary = normalized.filter((item) => item.role === "primary");
  if (primary.length !== 1 || primary[0].characterId !== project.primaryCharacterId) {
    throw invalidUse("The required primary character binding is invalid");
  }
  return normalized.map((binding) => {
    try {
      const access = resolveCharacterAccess(db, {
        consumerProjectId: project.projectId,
        consumerAccountId: project.platformAccountId,
        characterId: binding.characterId
      });
      return {
        ...binding,
        promptVersionId: access.promptVersion.id,
        accessSource: access.source,
        grantId: access.grant ? access.grant.id : null
      };
    } catch {
      throw invalidUse("Shot character authorization is invalid");
    }
  });
}

function consumerFactSourceIds(db, projectId, context) {
  const fromContext = Array.isArray(context.consumerFactSourceIds)
    ? context.consumerFactSourceIds
    : [];
  const fromDb = ensureCollection(db, "consumerFactSources")
    .filter((item) => item.projectId === projectId && isEnabledStatus(item.status, { missingIsEnabled: true }))
    .map((item) => item.id);
  return [...new Set([...fromContext, ...fromDb])];
}

function versionDetails(db, project, context, input) {
  const routed = validateShotRoute(input, {
    ...context,
    consumerFactSourceIds: consumerFactSourceIds(db, project.projectId, context)
  });
  const details = {};
  for (const [key, value] of Object.entries(routed)) {
    if (!VERSION_IDENTITY_FIELDS.has(key)) details[key] = structuredClone(value);
  }
  details.characterBindings = validateBindings(db, project, input);
  delete details.characterRoles;
  delete details.roles;
  delete details.primaryCharacterId;
  delete details.supportingCharacterIds;
  return details;
}

function nextShotVersion(db, shotId) {
  return ensureCollection(db, "shotVersions")
    .filter((item) => item.shotId === shotId)
    .reduce((highest, item) => Math.max(highest, Number(item.version) || 0), 0) + 1;
}

function createVersionRecord(db, shotId, details, sourceVersionId, actor) {
  return {
    ...structuredClone(details),
    id: id("shot_version"),
    shotId,
    version: nextShotVersion(db, shotId),
    sourceVersionId,
    createdBy: actor.id,
    createdAt: new Date().toISOString()
  };
}

function createShotRecords(db, board, project, context, input, actor, sequence, origin) {
  const details = versionDetails(db, project, context, input);
  const now = new Date().toISOString();
  const shot = {
    id: id("shot"),
    storyboardId: board.id,
    videoProjectId: project.id,
    sequence,
    status: SHOT_STATUSES.ACTIVE,
    origin,
    currentVersionId: null,
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now
  };
  const version = createVersionRecord(db, shot.id, details, null, actor);
  shot.currentVersionId = version.id;
  return { shot, version };
}

function boardShots(db, board) {
  return ensureCollection(db, "shots")
    .filter((shot) => shot.storyboardId === board.id && shot.status !== SHOT_STATUSES.INACTIVE)
    .sort((left, right) => left.sequence - right.sequence);
}

function shotDto(db, shot) {
  return structuredClone({
    ...projectFields(shot, SHOT_DTO_FIELDS),
    currentVersion: shotVersionDto(currentVersion(db, shot))
  });
}

function boardDto(db, board) {
  return structuredClone({
    ...projectFields(board, STORYBOARD_DTO_FIELDS),
    shots: boardShots(db, board).map((shot) => shotDto(db, shot))
  });
}

function syncShotAuthorization(db, board, project) {
  let authorizationRequired = false;
  for (const shot of ensureCollection(db, "shots")) {
    if (shot.storyboardId !== board.id || shot.status === SHOT_STATUSES.INACTIVE) continue;
    const version = currentVersion(db, shot);
    let authorized;
    try {
      validateBindings(db, project, version);
      authorized = true;
    } catch {
      authorized = false;
      authorizationRequired = true;
    }
    shot.status = authorized ? SHOT_STATUSES.ACTIVE : SHOT_STATUSES.AUTHORIZATION_REQUIRED;
  }
  const storedProject = ensureCollection(db, "videoProjects").find((item) => item.id === project.id);
  if (!authorizationRequired && storedProject && storedProject.status === "AUTHORIZATION_REQUIRED") {
    storedProject.status = "STORYBOARD_REVIEW";
  }
}

function mutationContext(db, context, actor) {
  const live = liveProject(db, context, actor);
  const board = storyboardForProject(db, live.project);
  if (board.scriptVersionId !== live.script.id) {
    throw conflict("Storyboard is based on a superseded script version");
  }
  syncShotAuthorization(db, board, live.project);
  return { ...live, board };
}

function assertExpectedRevision(board, expectedRevision, required = false) {
  if (expectedRevision === undefined && !required) return;
  if (!Number.isInteger(expectedRevision)) throw invalidUse("expectedRevision is required");
  if (expectedRevision !== board.revision) throw conflict("Storyboard revision conflict");
}

function nextSequence(db, board) {
  return ensureCollection(db, "shots")
    .filter((shot) => shot.storyboardId === board.id && shot.status !== SHOT_STATUSES.INACTIVE)
    .reduce((highest, shot) => Math.max(highest, Number(shot.sequence) || 0), 0) + 1;
}

function replacementSequences(db, board, count) {
  const reserved = new Set(ensureCollection(db, "shots")
    .filter((shot) => shot.storyboardId === board.id
      && shot.origin !== "GENERATED"
      && shot.status !== SHOT_STATUSES.INACTIVE)
    .map((shot) => shot.sequence));
  const sequences = [];
  for (let candidate = 1; sequences.length < count; candidate += 1) {
    if (!reserved.has(candidate)) sequences.push(candidate);
  }
  return sequences;
}

function bumpRevision(board, actor) {
  board.revision += 1;
  board.updatedBy = actor.id;
  board.updatedAt = nextTimestamp(board.updatedAt);
}

function inputShots(input) {
  const shots = input.shots ?? input.generatedShots;
  if (!Array.isArray(shots) || !shots.length) throw invalidUse("shots must be a non-empty array");
  return shots;
}

function createStoryboard(db, context = {}, input = {}, actor = {}) {
  const { project, script } = liveProject(db, context, actor);
  if (project.storyboardId) throw conflict("Video project already has a storyboard");
  const shotsInput = inputShots(input);
  if (input.scriptVersionId !== undefined && input.scriptVersionId !== script.id) {
    throw conflict("Current script version conflict");
  }
  const now = new Date().toISOString();
  const board = {
    id: id("storyboard"),
    videoProjectId: project.id,
    scriptVersionId: script.id,
    revision: 1,
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now
  };
  const records = shotsInput.map((shotInput, index) => createShotRecords(
    db, board, project, context, shotInput, actor, index + 1, "GENERATED"
  ));
  ensureCollection(db, "storyboards").push(board);
  ensureCollection(db, "shots").push(...records.map((record) => record.shot));
  ensureCollection(db, "shotVersions").push(...records.map((record) => record.version));
  const storedProject = ensureCollection(db, "videoProjects").find((item) => item.id === project.id);
  storedProject.storyboardId = board.id;
  storedProject.status = "STORYBOARD_REVIEW";
  storedProject.updatedBy = actor.id;
  storedProject.updatedAt = nextTimestamp(storedProject.updatedAt);
  return boardDto(db, board);
}

function replaceGeneratedShots(db, context = {}, input = {}, actor = {}) {
  const { project, board } = mutationContext(db, context, actor);
  assertExpectedRevision(board, input.expectedRevision, true);
  const shotsInput = inputShots(input);
  const sequences = replacementSequences(db, board, shotsInput.length);
  const records = shotsInput.map((shotInput, index) => createShotRecords(
    db, board, project, context, shotInput, actor, sequences[index], "GENERATED"
  ));
  for (const shot of ensureCollection(db, "shots")) {
    if (shot.storyboardId === board.id && shot.origin === "GENERATED"
      && shot.status !== SHOT_STATUSES.INACTIVE) {
      shot.status = SHOT_STATUSES.INACTIVE;
      shot.updatedBy = actor.id;
      shot.updatedAt = nextTimestamp(shot.updatedAt);
    }
  }
  ensureCollection(db, "shots").push(...records.map((record) => record.shot));
  ensureCollection(db, "shotVersions").push(...records.map((record) => record.version));
  bumpRevision(board, actor);
  return boardDto(db, board);
}

function createShot(db, context = {}, input = {}, actor = {}) {
  const { project, board } = mutationContext(db, context, actor);
  assertExpectedRevision(board, input.expectedRevision);
  const record = createShotRecords(db, board, project, context, input, actor, nextSequence(db, board), "MANUAL");
  ensureCollection(db, "shots").push(record.shot);
  ensureCollection(db, "shotVersions").push(record.version);
  bumpRevision(board, actor);
  return shotDto(db, record.shot);
}

function findShot(db, board, shotId) {
  const targetId = requiredText(shotId, "shotId");
  const shot = ensureCollection(db, "shots")
    .find((item) => item.id === targetId && item.storyboardId === board.id);
  if (!shot) throw notFound("Shot not found");
  return shot;
}

function assertMutableShot(shot) {
  if (shot.status === SHOT_STATUSES.INACTIVE) throw invalidUse("Shot is inactive");
}

function invalidateAssetConfirmations(db, shotId, previousVersionId) {
  for (const collectionName of ["assetCandidates", "assetConfirmations"]) {
    for (const item of ensureCollection(db, collectionName)) {
      if (item.shotId !== shotId) continue;
      if (item.shotVersionId && item.shotVersionId !== previousVersionId) continue;
      if (item.confirmationStatus === "confirmed") item.confirmationStatus = "needs_reconfirmation";
      if (item.status === "confirmed") item.status = "needs_reconfirmation";
    }
  }
}

function installShotVersion(db, board, shot, details, sourceVersionId, actor) {
  const previousVersionId = shot.currentVersionId;
  const version = createVersionRecord(db, shot.id, details, sourceVersionId, actor);
  ensureCollection(db, "shotVersions").push(version);
  shot.currentVersionId = version.id;
  shot.status = SHOT_STATUSES.ACTIVE;
  shot.updatedBy = actor.id;
  shot.updatedAt = nextTimestamp(shot.updatedAt);
  invalidateAssetConfirmations(db, shot.id, previousVersionId);
  bumpRevision(board, actor);
  return shotVersionDto(version);
}

function createShotVersion(db, context = {}, shotId, input = {}, expectedCurrentVersionId, actor = {}) {
  const { project, board } = mutationContext(db, context, actor);
  const shot = findShot(db, board, shotId);
  assertMutableShot(shot);
  const expected = requiredText(expectedCurrentVersionId, "expectedCurrentVersionId");
  if (expected !== shot.currentVersionId) throw conflict("Shot version conflict");
  const details = versionDetails(db, project, context, input);
  return installShotVersion(db, board, shot, details, null, actor);
}

function rollbackShotVersion(db, context = {}, shotId, sourceVersionId, expectedCurrentVersionId, actor = {}) {
  const { project, board } = mutationContext(db, context, actor);
  const shot = findShot(db, board, shotId);
  assertMutableShot(shot);
  const expected = requiredText(expectedCurrentVersionId, "expectedCurrentVersionId");
  if (expected !== shot.currentVersionId) throw conflict("Shot version conflict");
  const sourceId = requiredText(sourceVersionId, "sourceVersionId");
  const source = ensureCollection(db, "shotVersions")
    .find((item) => item.id === sourceId && item.shotId === shot.id);
  if (!source) throw notFound("Shot version not found");
  const details = versionDetails(db, project, context, source);
  return installShotVersion(db, board, shot, details, source.id, actor);
}

function reorderShots(db, context = {}, orderedShotIds, expectedRevision, actor = {}) {
  const { board } = mutationContext(db, context, actor);
  assertExpectedRevision(board, expectedRevision, true);
  if (!Array.isArray(orderedShotIds)) throw invalidUse("orderedShotIds must be an array");
  const active = boardShots(db, board);
  const normalized = orderedShotIds.map((shotId) => requiredText(shotId, "shotId"));
  if (normalized.length !== active.length
    || new Set(normalized).size !== normalized.length
    || active.some((shot) => !normalized.includes(shot.id))) {
    throw invalidUse("Every active shot must appear exactly once");
  }
  const byId = new Map(active.map((shot) => [shot.id, shot]));
  normalized.forEach((shotId, index) => { byId.get(shotId).sequence = index + 1; });
  board.revision += 1;
  return boardDto(db, board);
}

function deactivateShot(db, context = {}, shotId, actor = {}) {
  const { board } = mutationContext(db, context, actor);
  const shot = findShot(db, board, shotId);
  if (shot.status === SHOT_STATUSES.INACTIVE) throw invalidUse("Shot is inactive");
  shot.status = SHOT_STATUSES.INACTIVE;
  shot.updatedBy = actor.id;
  shot.updatedAt = nextTimestamp(shot.updatedAt);
  bumpRevision(board, actor);
  return shotDto(db, shot);
}

module.exports = {
  SHOT_STATUSES,
  createStoryboard,
  replaceGeneratedShots,
  createShot,
  createShotVersion,
  rollbackShotVersion,
  reorderShots,
  deactivateShot
};
