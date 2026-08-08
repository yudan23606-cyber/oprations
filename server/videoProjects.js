const { id } = require("./id");
const { resolveCharacterAccess } = require("./characterAccess");
const { isUsableProject } = require("./lifecycle");
const { canAccessProject } = require("./permissions");
const { getStoryboardReviewPolicy, REVIEW_POLICIES } = require("./storyboardPolicy");

const VIDEO_STATUSES = new Set([
  "DRAFT", "SCRIPT_GENERATING", "SCRIPT_READY", "STORYBOARD_GENERATING",
  "STORYBOARD_REVIEW", "STORYBOARD_APPROVED", "ASSET_PLANNING",
  "ASSET_REVIEW", "READY_FOR_VIDEO", "FAILED", "CANCELLED",
  "AUTHORIZATION_REQUIRED"
]);

const SCRIPT_IDENTITY_FIELDS = new Set([
  "id", "projectId", "videoProjectId", "version", "sourceVersionId", "currentScriptVersionId",
  "expectedCurrentVersionId", "createdBy", "createdAt", "updatedBy", "updatedAt"
]);

function invalidUse(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function notFound(message = "Video project not found") {
  const error = new Error(message);
  error.statusCode = 404;
  return error;
}

function conflict(message) {
  const error = new Error(message);
  error.statusCode = 409;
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

function dto(value) {
  return structuredClone(value);
}

function duration(value) {
  if (!Number.isInteger(value) || value < 15 || value > 180) {
    throw invalidUse("targetDurationSeconds must be an integer from 15 through 180");
  }
  return value;
}

function aspectRatio(value) {
  if (value !== "9:16") throw invalidUse("aspectRatio must be 9:16");
  return value;
}

function videoStatus(value, fallback = "DRAFT") {
  const status = value === undefined ? fallback : value;
  if (!VIDEO_STATUSES.has(status)) throw invalidUse("Video project status is invalid");
  return status;
}

function expectedPointer(value, supplied, field) {
  if (!supplied) throw invalidUse(`${field} is required`);
  if (value === null) return null;
  return requiredText(value, field);
}

function nextTimestamp(previous) {
  const now = Date.now();
  const prior = new Date(previous || 0).valueOf();
  return new Date(Number.isFinite(prior) && prior >= now ? prior + 1 : now).toISOString();
}

function workflowForAccount(db, projectId, workflowId, accountId, platform) {
  if (workflowId === undefined || workflowId === null || workflowId === "") return null;
  const targetId = requiredText(workflowId, "workflowId");
  const workflow = ensureCollection(db, "workflows")
    .find((item) => item.id === targetId && item.projectId === projectId);
  if (!workflow) throw invalidUse("Workflow is not available in this project");
  const stableAccountIds = Array.isArray(workflow.platformAccountIds)
    ? [...new Set(workflow.platformAccountIds.filter(Boolean))]
    : [];
  const legacyAccountIds = Array.isArray(workflow.platformAccounts)
    ? [...new Set(workflow.platformAccounts.map((item) => item && item.accountId).filter(Boolean))]
    : [];
  const accountIds = stableAccountIds.length ? stableAccountIds : legacyAccountIds;
  if (accountIds.length && !accountIds.includes(accountId)) {
    throw invalidUse("Workflow is not bound to the platform account");
  }
  if (workflow.targetPlatforms !== undefined && !Array.isArray(workflow.targetPlatforms)) {
    throw invalidUse("Workflow target platforms are invalid");
  }
  const targetPlatforms = Array.isArray(workflow.targetPlatforms)
    ? workflow.targetPlatforms.map((item) => requiredText(item, "workflow target platform"))
    : [];
  if (targetPlatforms.length && (targetPlatforms.length !== 1 || targetPlatforms[0] !== platform)) {
    throw invalidUse("Workflow target platform does not match the platform account");
  }
  const selectedLegacySnapshots = Array.isArray(workflow.platformAccounts)
    ? workflow.platformAccounts.filter((item) => item && item.accountId === accountId)
    : [];
  for (const snapshot of selectedLegacySnapshots) {
    if (snapshot.platform !== undefined
      && requiredText(snapshot.platform, "workflow account platform") !== platform) {
      throw invalidUse("Workflow account platform does not match the live platform account");
    }
  }
  return workflow;
}

function usableProject(db, projectId) {
  const project = ensureCollection(db, "projects").find((item) => item.id === projectId);
  if (!isUsableProject(project)) throw invalidUse("Project was not found or is inactive");
  return project;
}

function assertProjectAccess(db, projectId, actor) {
  usableProject(db, projectId);
  if (canAccessProject(actor, projectId, db)) return;
  const error = new Error("Actor project authority is required");
  error.statusCode = 403;
  throw error;
}

function liveCharacterAccess(db, videoProject) {
  return resolveCharacterAccess(db, {
    consumerProjectId: videoProject.projectId,
    consumerAccountId: videoProject.platformAccountId,
    characterId: videoProject.primaryCharacterId
  });
}

function liveVideoProjectBinding(db, videoProject) {
  const access = liveCharacterAccess(db, videoProject);
  const livePlatform = requiredText(access.consumerAccount.platform, "platform account platform");
  const storedPlatform = requiredText(videoProject.platform, "video project platform");
  if (storedPlatform !== livePlatform) {
    throw invalidUse("Video project platform does not match the live platform account");
  }
  workflowForAccount(
    db,
    videoProject.projectId,
    videoProject.workflowId,
    videoProject.platformAccountId,
    livePlatform
  );
  return access;
}

function revalidateMutation(db, videoProject, actor) {
  assertProjectAccess(db, videoProject.projectId, actor);
  return liveVideoProjectBinding(db, videoProject);
}

function effectiveReviewPolicy(db, projectId, accountId, requestedPolicy) {
  const accountPolicy = getStoryboardReviewPolicy(db, projectId, accountId).policy;
  if (requestedPolicy === undefined || requestedPolicy === null || requestedPolicy === "") return accountPolicy;
  const policy = requiredText(requestedPolicy, "reviewPolicy");
  if (!REVIEW_POLICIES.has(policy)) throw invalidUse("Review policy is invalid");
  if (accountPolicy === "manual" && policy === "ai_auto") {
    throw invalidUse("A video project cannot weaken the account review policy");
  }
  return policy;
}

function createVideoProject(db, input = {}, actor = {}) {
  const projects = ensureCollection(db, "videoProjects");
  const projectId = requiredText(input.projectId, "projectId");
  assertProjectAccess(db, projectId, actor);
  if (Object.hasOwn(input, "platformAccountIds")) {
    throw invalidUse("A video project must bind exactly one platform account");
  }
  const platformAccountId = requiredText(input.platformAccountId, "platformAccountId");
  const primaryCharacterId = requiredText(input.primaryCharacterId, "primaryCharacterId");
  const access = resolveCharacterAccess(db, {
    consumerProjectId: projectId,
    consumerAccountId: platformAccountId,
    characterId: primaryCharacterId
  });
  const platform = requiredText(access.consumerAccount.platform, "platform account platform");
  if (input.platform !== undefined && requiredText(input.platform, "platform") !== platform) {
    throw invalidUse("Platform account does not match the requested platform");
  }
  const workflow = workflowForAccount(db, projectId, input.workflowId, platformAccountId, platform);
  const reviewPolicySnapshot = effectiveReviewPolicy(
    db,
    projectId,
    platformAccountId,
    input.reviewPolicy ?? input.reviewPolicyOverride
  );
  const now = new Date().toISOString();
  const item = {
    id: id("video_project"),
    projectId,
    platformAccountId,
    platform,
    workflowId: workflow ? workflow.id : null,
    title: requiredText(input.title, "title"),
    topic: requiredText(input.topic, "topic"),
    aspectRatio: aspectRatio(input.aspectRatio),
    targetDurationSeconds: duration(input.targetDurationSeconds),
    primaryCharacterId,
    status: videoStatus(input.status),
    currentScriptVersionId: null,
    storyboardId: null,
    reviewPolicySnapshot,
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now
  };
  projects.push(item);
  return dto(item);
}

function findVideoProject(db, projectId, videoProjectId) {
  const ownerId = requiredText(projectId, "projectId");
  const targetId = requiredText(videoProjectId, "videoProjectId");
  usableProject(db, ownerId);
  const item = ensureCollection(db, "videoProjects")
    .find((candidate) => candidate.id === targetId && candidate.projectId === ownerId);
  if (!item) throw notFound();
  return item;
}

function getVideoProject(db, projectId, videoProjectId) {
  const item = findVideoProject(db, projectId, videoProjectId);
  liveVideoProjectBinding(db, item);
  return dto(item);
}

function listVideoProjects(db, projectId, filters = {}) {
  const ownerId = requiredText(projectId, "projectId");
  usableProject(db, ownerId);
  if (filters.status !== undefined) videoStatus(filters.status);
  const items = ensureCollection(db, "videoProjects").filter((item) => item.projectId === ownerId
    && (filters.status === undefined || item.status === filters.status)
    && (filters.platformAccountId === undefined || item.platformAccountId === filters.platformAccountId)
    && (filters.primaryCharacterId === undefined || item.primaryCharacterId === filters.primaryCharacterId)
    && (filters.workflowId === undefined || item.workflowId === filters.workflowId));
  for (const item of items) liveVideoProjectBinding(db, item);
  return dto(items);
}

function updateVideoProject(db, projectId, videoProjectId, patch = {}, expectedUpdatedAt, actor = {}) {
  const item = findVideoProject(db, projectId, videoProjectId);
  revalidateMutation(db, item, actor);
  const expected = requiredText(expectedUpdatedAt, "expectedUpdatedAt");
  if (expected !== item.updatedAt) throw conflict("Video project update conflict");

  const changes = {};
  if (Object.hasOwn(patch, "title")) changes.title = requiredText(patch.title, "title");
  if (Object.hasOwn(patch, "topic")) changes.topic = requiredText(patch.topic, "topic");
  if (Object.hasOwn(patch, "aspectRatio")) changes.aspectRatio = aspectRatio(patch.aspectRatio);
  if (Object.hasOwn(patch, "targetDurationSeconds")) {
    changes.targetDurationSeconds = duration(patch.targetDurationSeconds);
  }
  if (Object.hasOwn(patch, "status")) changes.status = videoStatus(patch.status);
  Object.assign(item, changes, {
    updatedBy: actor.id,
    updatedAt: nextTimestamp(item.updatedAt)
  });
  return dto(item);
}

function projectFromContext(db, context = {}) {
  return findVideoProject(db, context.projectId, context.videoProjectId || context.id);
}

function scriptDetails(input) {
  const details = {};
  for (const [key, value] of Object.entries(input)) {
    if (!SCRIPT_IDENTITY_FIELDS.has(key)) details[key] = structuredClone(value);
  }
  return details;
}

function nextScriptVersion(versions, videoProjectId) {
  return versions
    .filter((item) => item.videoProjectId === videoProjectId)
    .reduce((highest, item) => Math.max(highest, Number(item.version) || 0), 0) + 1;
}

function createScriptVersion(db, context = {}, input = {}, actor = {}) {
  const item = projectFromContext(db, context);
  revalidateMutation(db, item, actor);
  const expected = expectedPointer(
    input.expectedCurrentVersionId,
    Object.hasOwn(input, "expectedCurrentVersionId"),
    "expectedCurrentVersionId"
  );
  if (expected !== item.currentScriptVersionId) throw conflict("Script version conflict");
  const versions = ensureCollection(db, "scriptVersions");
  const now = new Date().toISOString();
  const version = {
    ...scriptDetails(input),
    id: id("script_version"),
    videoProjectId: item.id,
    version: nextScriptVersion(versions, item.id),
    sourceVersionId: null,
    createdBy: actor.id,
    createdAt: now
  };
  versions.push(version);
  return dto(version);
}

function confirmScriptVersion(db, context = {}, versionId, expectedCurrentVersionId, actor = {}) {
  const item = projectFromContext(db, context);
  revalidateMutation(db, item, actor);
  const expected = expectedPointer(expectedCurrentVersionId, arguments.length >= 4, "expectedCurrentVersionId");
  if (expected !== item.currentScriptVersionId) throw conflict("Script version conflict");
  const versions = ensureCollection(db, "scriptVersions");
  const sourceId = requiredText(versionId, "versionId");
  const source = versions.find((candidate) => candidate.id === sourceId && candidate.videoProjectId === item.id);
  if (!source) throw notFound("Script version not found");

  let confirmed = source;
  const current = item.currentScriptVersionId
    ? versions.find((candidate) => candidate.id === item.currentScriptVersionId && candidate.videoProjectId === item.id)
    : null;
  if (item.currentScriptVersionId && !current) throw invalidUse("Current script version is not available");
  if (current && source.id !== current.id && source.version < current.version) {
    confirmed = {
      ...structuredClone(source),
      id: id("script_version"),
      version: nextScriptVersion(versions, item.id),
      sourceVersionId: source.id,
      createdBy: actor.id,
      createdAt: new Date().toISOString()
    };
    versions.push(confirmed);
  }
  item.currentScriptVersionId = confirmed.id;
  item.status = "SCRIPT_READY";
  item.updatedBy = actor.id;
  item.updatedAt = nextTimestamp(item.updatedAt);
  return dto(confirmed);
}

module.exports = {
  VIDEO_STATUSES,
  workflowForAccount,
  createVideoProject,
  getVideoProject,
  listVideoProjects,
  updateVideoProject,
  createScriptVersion,
  confirmScriptVersion
};
