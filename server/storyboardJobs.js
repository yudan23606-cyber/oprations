const crypto = require("node:crypto");

const { id } = require("./id");
const { listAvailableCharacters, resolveCharacterAccess } = require("./characterAccess");
const { listCharacterReferences } = require("./characterReferences");
const { collectSensitiveStrings, sanitizeSnapshotValue } = require("./characterSnapshot");
const { isEnabledStatus } = require("./lifecycle");
const { canAccessProject, canOperatePlatformAccount } = require("./permissions");
const {
  confirmScriptVersion,
  createScriptVersion,
  getVideoProject
} = require("./videoProjects");
const { getStoryboardReviewPolicy } = require("./storyboardPolicy");
const { createStoryboard, createShotVersion, replaceGeneratedShots } = require("./storyboards");
const {
  executeStoryboardNode: defaultExecuteStoryboardNode,
  validateStoryboardNodeResult: defaultValidateStoryboardNodeResult
} = require("./storyboardAi");
const {
  readDatabase: defaultReadDatabase,
  transaction: defaultTransaction,
  writeDatabase: defaultWriteDatabase
} = require("./db");

const STORYBOARD_JOB_TYPES = Object.freeze([
  "video.script.generate",
  "video.storyboard.generate",
  "video.storyboard.review",
  "video.assets.plan",
  "video.shot.regenerate"
]);
const STORYBOARD_JOB_TYPE_SET = new Set(STORYBOARD_JOB_TYPES);
const REVIEW_POLICY_MANUAL_CODE = "STORYBOARD_REVIEW_POLICY_MANUAL";
const ACTIVE_JOB_CODE = "STORYBOARD_JOB_ACTIVE";
const DEFAULT_JOB_LEASE_MS = 10 * 60 * 1000;
const ACTIVE_STORYBOARD_CLAIMS = new Set();

const ALLOWED_STATUS_TRANSITIONS = Object.freeze({
  DRAFT: new Set(["SCRIPT_GENERATING", "CANCELLED"]),
  SCRIPT_GENERATING: new Set(["SCRIPT_READY", "FAILED", "CANCELLED", "AUTHORIZATION_REQUIRED"]),
  SCRIPT_READY: new Set(["SCRIPT_GENERATING", "STORYBOARD_GENERATING", "CANCELLED", "AUTHORIZATION_REQUIRED"]),
  STORYBOARD_GENERATING: new Set(["STORYBOARD_REVIEW", "FAILED", "CANCELLED", "AUTHORIZATION_REQUIRED"]),
  STORYBOARD_REVIEW: new Set([
    "STORYBOARD_GENERATING", "STORYBOARD_APPROVED", "FAILED", "CANCELLED", "AUTHORIZATION_REQUIRED"
  ]),
  STORYBOARD_APPROVED: new Set([
    "STORYBOARD_REVIEW", "ASSET_PLANNING", "FAILED", "CANCELLED", "AUTHORIZATION_REQUIRED"
  ]),
  ASSET_PLANNING: new Set([
    "STORYBOARD_REVIEW", "ASSET_REVIEW", "FAILED", "CANCELLED", "AUTHORIZATION_REQUIRED"
  ]),
  ASSET_REVIEW: new Set([
    "STORYBOARD_REVIEW", "ASSET_PLANNING", "READY_FOR_VIDEO", "FAILED", "CANCELLED",
    "AUTHORIZATION_REQUIRED"
  ]),
  READY_FOR_VIDEO: new Set([
    "STORYBOARD_REVIEW", "ASSET_PLANNING", "CANCELLED", "AUTHORIZATION_REQUIRED"
  ]),
  FAILED: new Set([
    "DRAFT", "SCRIPT_GENERATING", "SCRIPT_READY", "STORYBOARD_GENERATING", "STORYBOARD_REVIEW",
    "STORYBOARD_APPROVED", "ASSET_PLANNING", "ASSET_REVIEW", "CANCELLED", "AUTHORIZATION_REQUIRED"
  ]),
  CANCELLED: new Set(["DRAFT", "SCRIPT_READY", "STORYBOARD_REVIEW", "STORYBOARD_APPROVED"]),
  AUTHORIZATION_REQUIRED: new Set([
    "DRAFT", "SCRIPT_GENERATING", "SCRIPT_READY", "STORYBOARD_GENERATING", "STORYBOARD_REVIEW",
    "STORYBOARD_APPROVED", "ASSET_PLANNING", "ASSET_REVIEW", "CANCELLED"
  ])
});

const QUEUE_TARGET_STATUS = Object.freeze({
  "video.script.generate": "SCRIPT_GENERATING",
  "video.storyboard.generate": "STORYBOARD_GENERATING",
  "video.storyboard.review": null,
  "video.assets.plan": "ASSET_PLANNING",
  "video.shot.regenerate": null
});
const SHOT_REGEN_REVIEW_INVALIDATION_STATUSES = new Set([
  "STORYBOARD_APPROVED", "ASSET_PLANNING", "ASSET_REVIEW", "READY_FOR_VIDEO"
]);
const SHOT_REGEN_EXECUTION_STATUSES = new Set([
  "STORYBOARD_REVIEW", ...SHOT_REGEN_REVIEW_INVALIDATION_STATUSES
]);

const INSTRUCTION_STRING_FIELDS = Object.freeze([
  "note", "focus", "tone", "style", "language", "audience", "callToAction", "shotGuidance"
]);
const INSTRUCTION_LIST_FIELDS = Object.freeze(["constraints", "keywords"]);
const SAFE_JOB_OUTCOMES = new Set(["pass", "reject", "uncertain", "manual"]);
const SAFE_JOB_REASONS = new Set([
  "Manual storyboard review is required by the effective policy.",
  "AI storyboard review passed.",
  "AI storyboard review rejected the storyboard.",
  "AI storyboard review requested changes.",
  "AI storyboard review was uncertain; manual review is required."
]);
const ASSET_CANDIDATE_IDENTITY_FIELDS = Object.freeze([
  "id", "projectId", "videoProjectId", "storyboardId", "shotId", "shotVersionId", "assetId", "title", "status",
  "assetSource", "assetType", "assetVersion", "version", "contentId", "contentVersion",
  "contentHash", "checksum", "etag", "sourceKey", "sourceFingerprint", "identityFingerprint", "updatedAt"
]);
const ASSET_IDENTITY_FIELDS = Object.freeze([
  "id", "projectId", "title", "status", "assetSource", "assetType", "type", "version",
  "contentId", "contentVersion", "contentHash", "checksum", "etag", "characterId", "referenceType",
  "mimeType", "updatedAt"
]);
const ASSET_COMPATIBILITY_IDENTITY_FIELDS = Object.freeze([
  "aspectRatio", "duration", "durationSeconds", "width", "height", "resolution", "orientation",
  "mimeType", "codec", "hasAudio", "validationStatus"
]);
const ASSET_AUTHORIZATION_IDENTITY_FIELDS = Object.freeze([
  "authorizationId", "authorizationVersion", "projectId", "ownerProjectId", "consumerProjectId",
  "accountId", "platformAccountId", "ownerAccountId", "consumerAccountId", "characterId", "grantId",
  "referenceId", "assetId", "assetVersion", "sourceAssetId", "status", "scope", "usageRight",
  "validFrom", "validUntil", "expiresAt", "version", "updatedAt"
]);

function errorWithStatus(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function manualReviewPolicyError() {
  const error = errorWithStatus("Manual storyboard review is required by the effective policy.", 409);
  error.code = REVIEW_POLICY_MANUAL_CODE;
  return error;
}

function activeJobError() {
  const error = errorWithStatus("Storyboard job is already running", 409);
  error.code = ACTIVE_JOB_CODE;
  return error;
}

function dependencyNow(dependencies = {}) {
  const value = typeof dependencies.now === "function" ? dependencies.now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.valueOf())) throw errorWithStatus("Storyboard job clock is invalid", 500);
  return date;
}

function leaseDuration(dependencies = {}) {
  const value = Number(dependencies.leaseDurationMs ?? DEFAULT_JOB_LEASE_MS);
  return Number.isFinite(value) ? Math.max(30_000, Math.min(value, 30 * 60 * 1000))
    : DEFAULT_JOB_LEASE_MS;
}

function claimKey(job) {
  return `${job?.id || ""}:${job?.leaseToken || ""}`;
}

function hasLiveLocalClaim(job) {
  return ACTIVE_STORYBOARD_CLAIMS.has(claimKey(job));
}

function leaseIsExpired(job, now = new Date()) {
  const expiresAt = new Date(job?.leaseExpiresAt || 0).valueOf();
  return !Number.isFinite(expiresAt) || expiresAt <= now.valueOf();
}

function isRecoverableStoryboardJob(job, now = new Date()) {
  if (!job || !STORYBOARD_JOB_TYPE_SET.has(job.type)) return false;
  if (job.status === "QUEUED") return true;
  return job.status === "RUNNING" && !hasLiveLocalClaim(job) && leaseIsExpired(job, now);
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw errorWithStatus(`${field} is required`, 400);
  return normalized;
}

function transitionVideoProjectStatus(videoProject, nextStatus, actor = {}) {
  const current = videoProject?.status;
  const allowed = ALLOWED_STATUS_TRANSITIONS[current];
  if (!allowed || !allowed.has(nextStatus)) {
    throw errorWithStatus(`Illegal video project status transition: ${current || "unknown"} -> ${nextStatus}`, 409);
  }
  const previousUpdatedAt = new Date(videoProject.updatedAt || 0).valueOf();
  const now = Date.now();
  Object.assign(videoProject, {
    status: nextStatus,
    updatedBy: actor.id || "storyboard-job",
    updatedAt: new Date(Number.isFinite(previousUpdatedAt) && previousUpdatedAt >= now
      ? previousUpdatedAt + 1
      : now).toISOString()
  });
  return videoProject;
}

function collection(db, name) {
  db[name] ||= [];
  if (!Array.isArray(db[name])) throw errorWithStatus(`${name} must be an array`, 400);
  return db[name];
}

function safeInstructions(value) {
  if (typeof value === "string") value = { note: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const sensitiveStrings = collectSensitiveStrings(value);
  const safe = {};
  for (const field of INSTRUCTION_STRING_FIELDS) {
    if (typeof value[field] !== "string") continue;
    const sanitized = sanitizeSnapshotValue(value[field], sensitiveStrings);
    if (typeof sanitized === "string") safe[field] = sanitized.slice(0, 2000);
  }
  for (const field of INSTRUCTION_LIST_FIELDS) {
    if (!Array.isArray(value[field])) continue;
    safe[field] = value[field].filter((item) => typeof item === "string").slice(0, 20)
      .map((item) => sanitizeSnapshotValue(item, sensitiveStrings))
      .filter((item) => typeof item === "string")
      .map((item) => item.slice(0, 500));
  }
  return safe;
}

function safeJobInput(type, input = {}) {
  const safe = {};
  if (type === "video.shot.regenerate") safe.shotId = requiredText(input.shotId, "shotId");
  const instructions = safeInstructions(input.instructions ?? input.note);
  if (Object.keys(instructions).length) safe.instructions = instructions;
  return safe;
}

function findShotSnapshot(db, videoProject, type, input) {
  if (type !== "video.shot.regenerate") return { shotId: null, shotVersionId: null };
  const shotId = requiredText(input.shotId, "shotId");
  const shot = collection(db, "shots").find((item) => item.id === shotId
    && item.videoProjectId === videoProject.id && item.status !== "INACTIVE");
  if (!shot) throw errorWithStatus("Target shot is not available", 400);
  const version = collection(db, "shotVersions").find((item) => item.id === shot.currentVersionId
    && item.shotId === shot.id);
  if (!version) throw errorWithStatus("Target shot version is not available", 400);
  return { shotId: shot.id, shotVersionId: version.id };
}

function expectedExecutionStatus(videoProject, type) {
  const target = QUEUE_TARGET_STATUS[type];
  if (target) return target;
  if (type === "video.storyboard.review") {
    if (videoProject.status !== "STORYBOARD_REVIEW") {
      throw errorWithStatus("Storyboard review is not in its executable phase", 409);
    }
    return "STORYBOARD_REVIEW";
  }
  if (type === "video.shot.regenerate") {
    if (!SHOT_REGEN_EXECUTION_STATUSES.has(videoProject.status)) {
      throw errorWithStatus("Shot regeneration is not allowed in the current phase", 409);
    }
    return videoProject.status;
  }
  throw errorWithStatus("Storyboard job execution phase is invalid", 409);
}

function queueSnapshot(db, videoProject, type, input) {
  const storyboard = videoProject.storyboardId
    ? collection(db, "storyboards").find((item) => item.id === videoProject.storyboardId
      && item.videoProjectId === videoProject.id)
    : null;
  const shot = findShotSnapshot(db, videoProject, type, input);
  const availableCharacters = listAvailableCharacters(db, videoProject.projectId, videoProject.platformAccountId);
  const allowedCharacterIds = availableCharacters.map((item) => item.character.id).sort();
  if (!allowedCharacterIds.includes(videoProject.primaryCharacterId)) {
    throw errorWithStatus("Primary character is not currently allowed", 400);
  }
  const shotVersionIds = collection(db, "shots")
    .filter((item) => item.videoProjectId === videoProject.id && item.status !== "INACTIVE")
    .sort((left, right) => Number(left.sequence) - Number(right.sequence))
    .map((item) => ({ shotId: item.id, shotVersionId: item.currentVersionId }));
  const allowedCandidateIds = collection(db, "assetCandidates")
    .filter((item) => (!item.projectId || item.projectId === videoProject.projectId)
      && (!item.videoProjectId || item.videoProjectId === videoProject.id)
      && (!item.storyboardId || item.storyboardId === videoProject.storyboardId)
      && item.status !== "inactive" && item.status !== "disabled")
    .map((item) => item.id)
    .sort();
  return {
    projectId: videoProject.projectId,
    videoProjectId: videoProject.id,
    platformAccountId: videoProject.platformAccountId,
    platform: videoProject.platform,
    workflowId: videoProject.workflowId || null,
    scriptVersionId: videoProject.currentScriptVersionId || null,
    storyboardId: videoProject.storyboardId || null,
    storyboardRevision: storyboard?.revision ?? null,
    shotId: shot.shotId,
    shotVersionId: shot.shotVersionId,
    shotVersionIds,
    reviewPolicySnapshot: videoProject.reviewPolicySnapshot,
    allowedCharacterIds,
    allowedCandidateIds,
    expectedStatus: expectedExecutionStatus(videoProject, type)
  };
}

function stableIdempotencyKey(type, snapshot) {
  const identity = {
    type,
    projectId: snapshot.projectId,
    videoProjectId: snapshot.videoProjectId,
    scriptVersionId: snapshot.scriptVersionId,
    storyboardId: snapshot.storyboardId,
    storyboardRevision: snapshot.storyboardRevision,
    shotId: snapshot.shotId,
    shotVersionId: snapshot.shotVersionId
  };
  return crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function storyboardJobDto(job) {
  const safeResult = {};
  const result = job.result && typeof job.result === "object" && !Array.isArray(job.result)
    ? job.result
    : {};
  for (const field of ["scriptVersionId", "storyboardId", "shotId", "shotVersionId"]) {
    if (typeof result[field] === "string" && /^[a-z0-9_-]{1,200}$/i.test(result[field])) {
      safeResult[field] = result[field];
    }
  }
  if (["manual", "ai_auto"].includes(result.reviewPolicy)) safeResult.reviewPolicy = result.reviewPolicy;
  if (SAFE_JOB_OUTCOMES.has(result.outcome)) safeResult.outcome = result.outcome;
  if (SAFE_JOB_REASONS.has(result.reason)) safeResult.reason = result.reason;
  if (Array.isArray(result.shots)) {
    safeResult.shots = result.shots.map((item) => ({
      ...(typeof item?.shotId === "string" && /^[a-z0-9_-]{1,200}$/i.test(item.shotId)
        ? { shotId: item.shotId }
        : {}),
      ...(typeof item?.shotVersionId === "string" && /^[a-z0-9_-]{1,200}$/i.test(item.shotVersionId)
        ? { shotVersionId: item.shotVersionId }
        : {})
    }));
  }
  return structuredClone({
    id: job.id,
    type: job.type,
    projectId: job.projectId,
    videoProjectId: job.videoProjectId,
    idempotencyKey: job.idempotencyKey,
    status: job.status,
    retryCount: Number.isSafeInteger(job.retryCount) && job.retryCount >= 0 ? job.retryCount : 0,
    result: Object.keys(safeResult).length ? safeResult : null,
    error: job.status === "FAILED" ? "Storyboard job failed safely." : "",
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  });
}

function resolveLiveActor(db, actorId) {
  const id = requiredText(actorId, "actorId");
  const user = collection(db, "users").find((item) => item?.id === id);
  if (!user || !isEnabledStatus(user.status)) {
    throw errorWithStatus("Actor authority is no longer active", 403);
  }
  return { id: user.id, role: user.role };
}

function validateQueueContext(db, context, actor) {
  if (!db || typeof db !== "object") throw errorWithStatus("database is required", 400);
  const projectId = requiredText(context?.projectId, "projectId");
  const videoProjectId = requiredText(context?.videoProjectId || context?.id, "videoProjectId");
  const liveActor = resolveLiveActor(db, actor?.id);
  if (!canAccessProject(liveActor, projectId, db)) {
    throw errorWithStatus("Actor project authority is required", 403);
  }
  const videoProject = getVideoProject(db, projectId, videoProjectId);
  const stored = collection(db, "videoProjects").find((item) => item.id === videoProject.id
    && item.projectId === projectId);
  if (!canOperatePlatformAccount(liveActor, projectId, stored.platformAccountId, db)) {
    throw errorWithStatus("Actor platform account authority is required", 403);
  }
  const workflow = stored.workflowId
    ? collection(db, "workflows").find((item) => item.id === stored.workflowId && item.projectId === projectId)
    : null;
  if (stored.workflowId && (!workflow || !isEnabledStatus(workflow.status, { missingIsEnabled: true }))) {
    throw errorWithStatus("Video workflow is not active", 400);
  }
  if (workflow?.m3) {
    require("./workflowAi").validateM3VideoProjectWorkflowBinding(db, workflow, stored);
  }
  return { videoProject: stored, actor: liveActor };
}

function enqueueStoryboardJob(db, context = {}, type, input = {}, actor = {}) {
  if (!STORYBOARD_JOB_TYPE_SET.has(type)) throw errorWithStatus("Unsupported storyboard job type", 400);
  const queueContext = validateQueueContext(db, context, actor);
  const videoProject = queueContext.videoProject;
  const liveActor = queueContext.actor;
  const sanitizedInput = safeJobInput(type, input);
  const snapshot = queueSnapshot(db, videoProject, type, sanitizedInput);
  const idempotencyKey = stableIdempotencyKey(type, snapshot);
  const jobs = collection(db, "jobs");
  let duplicate = jobs.find((item) => item.type === type && item.idempotencyKey === idempotencyKey);
  if (type === "video.assets.plan" && duplicate?.status === "FAILED") {
    assertAssetPlanOwnedProgress(db, duplicate, videoProject);
  }
  if (type === "video.assets.plan" && !duplicate) {
    const failedAttempts = jobs.filter((item) => item.type === type && item.status === "FAILED"
      && item.projectId === videoProject.projectId && item.videoProjectId === videoProject.id
      && item.payload?.context?.storyboardId === videoProject.storyboardId);
    for (const failed of failedAttempts) {
      try {
        assertAssetPlanOwnedProgress(db, failed, videoProject);
        duplicate = failed;
        break;
      } catch {}
    }
    if (!duplicate && failedAttempts.length) {
      throw errorWithStatus("Asset planning production snapshot changed outside the failed job", 409);
    }
  }
  const targetStatus = QUEUE_TARGET_STATUS[type];
  if (duplicate) {
    if (duplicate.status !== "FAILED") return storyboardJobDto(duplicate);
    if (targetStatus) transitionVideoProjectStatus(videoProject, targetStatus, liveActor);
    const retrySnapshot = type === "video.assets.plan"
      ? structuredClone(duplicate.payload.context)
      : snapshot;
    Object.assign(duplicate, {
      payload: { context: retrySnapshot, input: sanitizedInput, actorId: liveActor.id },
      status: "QUEUED",
      retryCount: (Number.isSafeInteger(duplicate.retryCount) ? duplicate.retryCount : 0) + 1,
      result: null,
      error: "",
      updatedAt: new Date().toISOString()
    });
    return storyboardJobDto(duplicate);
  }

  if (targetStatus) transitionVideoProjectStatus(videoProject, targetStatus, liveActor);
  const now = new Date().toISOString();
  const job = {
    id: id("storyboard_job"),
    type,
    projectId: videoProject.projectId,
    videoProjectId: videoProject.id,
    idempotencyKey,
    payload: { context: snapshot, input: sanitizedInput, actorId: liveActor.id },
    status: "QUEUED",
    retryCount: 0,
    result: null,
    error: "",
    createdAt: now,
    updatedAt: now
  };
  jobs.push(job);
  return storyboardJobDto(job);
}

function queueStoryboardJob(db, context = {}, type, input = {}, actor = {}) {
  if (!db || typeof db !== "object") throw errorWithStatus("database is required", 400);
  const before = structuredClone(db);
  try {
    return enqueueStoryboardJob(db, context, type, input, actor);
  } catch (error) {
    for (const key of Object.keys(db)) delete db[key];
    Object.assign(db, before);
    throw error;
  }
}

function dependenciesForProcessing(dependencies = {}) {
  return {
    readDatabase: dependencies.readDatabase || defaultReadDatabase,
    writeDatabase: dependencies.writeDatabase || defaultWriteDatabase,
    transaction: dependencies.transaction || defaultTransaction,
    executeStoryboardNode: dependencies.executeStoryboardNode || defaultExecuteStoryboardNode,
    validateStoryboardNodeResult: dependencies.validateStoryboardNodeResult
      || defaultValidateStoryboardNodeResult,
    invoker: dependencies.invoker,
    now: dependencies.now,
    leaseDurationMs: dependencies.leaseDurationMs
  };
}

function storedJob(db, job) {
  const jobs = collection(db, "jobs");
  return jobs.find((item) => item.id === job?.id)
    || jobs.find((item) => item.type === job?.type && item.idempotencyKey === job?.idempotencyKey)
    || null;
}

function checkpointShotId(patch = {}) {
  return typeof patch.currentShotId === "string" ? patch.currentShotId : "";
}

function providerResultCheckpoints(stored) {
  if (stored.providerResultCheckpoints === undefined) stored.providerResultCheckpoints = [];
  if (!Array.isArray(stored.providerResultCheckpoints)) {
    throw errorWithStatus("Storyboard provider checkpoint state is invalid", 409);
  }
  return stored.providerResultCheckpoints;
}

function matchingProviderCheckpoint(stored, nodeType, currentShotId) {
  return providerResultCheckpoints(stored).find((item) => item?.nodeType === nodeType
    && item.currentShotId === currentShotId) || null;
}

function saveProviderResultCheckpoint(db, job, expectedNodeType, currentShotId, completed = {}) {
  const stored = storedJob(db, job);
  if (!stored || stored.status !== "RUNNING") {
    throw errorWithStatus("Running storyboard job is required for provider recovery", 409);
  }
  if (!job?.leaseToken || stored.leaseToken !== job.leaseToken) {
    throw errorWithStatus("Storyboard job lease ownership changed before provider recovery", 409);
  }
  if (completed.nodeType !== expectedNodeType) {
    throw errorWithStatus("Completed storyboard provider stage does not match the job", 409);
  }
  const invocationId = typeof completed.invocationId === "string" ? completed.invocationId : "";
  if (!/^[a-z0-9_-]{1,200}$/i.test(invocationId)) {
    throw errorWithStatus("Completed storyboard provider invocation is invalid", 409);
  }
  if (!completed.output || typeof completed.output !== "object" || Array.isArray(completed.output)) {
    throw errorWithStatus("Completed storyboard provider output is invalid", 409);
  }
  const producer = completed.producer;
  if (!producer || typeof producer !== "object" || Array.isArray(producer)
    || !/^[a-z0-9_-]{1,200}$/i.test(producer.modelId || "")
    || !["node", "account", "project", "system-route", "system-compatible"].includes(producer.configSource)
    || !["primary", "fallback"].includes(producer.routeSlot)) {
    throw errorWithStatus("Completed storyboard provider producer identity is invalid", 409);
  }
  const existing = matchingProviderCheckpoint(stored, expectedNodeType, currentShotId);
  if (existing) {
    if (existing.invocationId === invocationId && existing.state === "READY") return;
    throw errorWithStatus("A different storyboard provider result is already recoverable", 409);
  }
  providerResultCheckpoints(stored).push({
    nodeType: expectedNodeType,
    currentShotId,
    invocationId,
    output: structuredClone(completed.output),
    producer: {
      modelId: producer.modelId,
      configSource: producer.configSource,
      routeSlot: producer.routeSlot
    },
    state: "READY"
  });
  stored.updatedAt = new Date().toISOString();
}

function markProviderCheckpointApplied(state, nodeType, currentShotId, result, domainResult) {
  const checkpoint = matchingProviderCheckpoint(state.stored, nodeType, currentShotId);
  if (!checkpoint) return;
  if (checkpoint.state !== "READY" || checkpoint.invocationId !== result.invocationId) {
    throw errorWithStatus("Storyboard provider recovery checkpoint does not match the domain result", 409);
  }
  checkpoint.state = "APPLIED";
  checkpoint.domainResult = structuredClone(domainResult);
}

function appliedAssetRouteCheckpoint(stored, shotId) {
  return providerResultCheckpoints(stored).find((item) => item?.nodeType === "shot_route"
    && item.currentShotId === shotId && item.state === "APPLIED") || null;
}

function appliedAssetRankCheckpoint(stored, shotId) {
  return providerResultCheckpoints(stored).find((item) => item?.nodeType === "asset_rank"
    && item.currentShotId === shotId && item.state === "APPLIED") || null;
}

function safeIdentityProjection(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.fromEntries(fields.flatMap((field) => {
    const item = value[field];
    const type = typeof item;
    if (!["string", "number", "boolean"].includes(type)) return [];
    if (type === "number" && !Number.isFinite(item)) return [];
    return [[field, typeof item === "string" ? item.slice(0, 2000) : item]];
  }));
}

function authoritativeAssetForCandidate(db, candidate, scope) {
  const projectId = typeof scope?.projectId === "string" ? scope.projectId : "";
  const videoProjectId = typeof scope?.videoProjectId === "string" ? scope.videoProjectId : "";
  if (!projectId || !videoProjectId || !candidate || typeof candidate !== "object") {
    throw errorWithStatus("Asset candidate authoritative project binding is missing", 409);
  }
  const videoProjects = collection(db, "videoProjects").filter((item) => item?.id === videoProjectId);
  if (videoProjects.length !== 1 || videoProjects[0].projectId !== projectId) {
    throw errorWithStatus("Asset candidate authoritative project binding is ambiguous", 409);
  }
  if ((candidate.projectId && candidate.projectId !== projectId)
    || (candidate.videoProjectId && candidate.videoProjectId !== videoProjectId)
    || (candidate.storyboardId && candidate.storyboardId !== scope.storyboardId)
    || (candidate.shotId && candidate.shotId !== scope.shotId)) {
    throw errorWithStatus("Asset candidate is outside its authoritative project binding", 409);
  }
  if (!candidate.projectId && !candidate.videoProjectId && !candidate.storyboardId && !candidate.shotId) {
    throw errorWithStatus("Asset candidate authoritative project binding is missing", 409);
  }
  if (typeof candidate.assetId !== "string" || !candidate.assetId.trim()) {
    throw errorWithStatus("Asset candidate authoritative asset binding is missing or ambiguous", 409);
  }
  if (candidate.assetSource === "character_reference") {
    const videoProject = videoProjects[0];
    const authorization = candidate.authorizationSnapshot;
    const characterId = typeof authorization?.characterId === "string" ? authorization.characterId : "";
    if (!characterId || authorization?.referenceId !== candidate.assetId
      || authorization?.consumerProjectId !== projectId
      || authorization?.consumerAccountId !== videoProject.platformAccountId) {
      throw errorWithStatus("Character reference candidate authorization identity is ambiguous", 409);
    }
    let access;
    let references;
    try {
      access = resolveCharacterAccess(db, {
        consumerProjectId: projectId,
        consumerAccountId: videoProject.platformAccountId,
        characterId
      });
      references = listCharacterReferences(db, {
        consumerProjectId: projectId,
        consumerAccountId: videoProject.platformAccountId,
        characterId
      });
    } catch {
      throw errorWithStatus("Character reference candidate authorization is no longer current", 409);
    }
    const reference = references.find((item) => item.id === candidate.assetId && item.status === "active");
    const referenceVersion = reference?.updatedAt || "1";
    const liveGrantId = access.grant?.id || null;
    const authorizationVersion = crypto.createHash("sha256").update(JSON.stringify({
      source: access.source,
      grant: access.grant || null,
      referenceId: reference?.id,
      referenceUpdatedAt: reference?.updatedAt || null
    })).digest("hex");
    if (!reference || candidate.assetVersion !== referenceVersion
      || (authorization.grantId || null) !== liveGrantId
      || authorization.scope !== access.source
      || authorization.authorizationVersion !== authorizationVersion
      || (authorization.validFrom || null) !== (access.grant?.startsAt || null)
      || (authorization.expiresAt || null) !== (access.grant?.expiresAt || null)) {
      throw errorWithStatus("Character reference candidate identity or authorization changed", 409);
    }
    return {
      id: reference.id,
      projectId,
      status: reference.status,
      assetSource: "character_reference",
      assetType: "character_reference",
      version: referenceVersion,
      contentHash: reference.sha256,
      characterId,
      referenceType: reference.referenceType,
      mimeType: reference.mimeType,
      updatedAt: reference.updatedAt
    };
  }
  const matches = Array.isArray(db.assets)
    ? db.assets.filter((item) => item?.id === candidate.assetId)
    : [];
  if (matches.length !== 1 || matches[0].projectId !== projectId) {
    throw errorWithStatus("Asset candidate authoritative asset binding is missing or ambiguous", 409);
  }
  return matches[0];
}

function assetCandidateIdentityFingerprint(db, candidate, scope) {
  const asset = authoritativeAssetForCandidate(db, candidate, scope);
  const identity = {
    candidate: safeIdentityProjection(candidate, ASSET_CANDIDATE_IDENTITY_FIELDS),
    compatibility: safeIdentityProjection(candidate?.compatibility, ASSET_COMPATIBILITY_IDENTITY_FIELDS),
    authorization: safeIdentityProjection(
      candidate?.authorizationSnapshot,
      ASSET_AUTHORIZATION_IDENTITY_FIELDS
    ),
    asset: safeIdentityProjection(asset, ASSET_IDENTITY_FIELDS)
  };
  return crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function assetRecoveryContext(db, stored, snapshot, shotId) {
  const allowed = new Set(snapshot.allowedCandidateIds || []);
  const actor = collection(db, "users").find((item) => item?.id === stored.payload?.actorId);
  const allowedCandidateIds = collection(db, "assetCandidates")
    .filter((candidate) => allowed.has(candidate.id) && (!candidate.shotId || candidate.shotId === shotId))
    .map((candidate) => candidate.id);
  return {
    projectId: snapshot.projectId,
    videoProjectId: snapshot.videoProjectId,
    workflowRunId: stored.id,
    actor: actor ? { id: actor.id, role: actor.role } : null,
    allowedCharacterIds: structuredClone(snapshot.allowedCharacterIds || []),
    allowedCandidateIds,
    currentShotId: shotId
  };
}

function assertAppliedCheckpointCurrent(db, stored, snapshot, checkpoint, shotId) {
  if (!checkpoint) return;
  try {
    defaultValidateStoryboardNodeResult(
      db,
      assetRecoveryContext(db, stored, snapshot, shotId),
      checkpoint.nodeType,
      stored.payload?.input || {},
      checkpoint
    );
  } catch {
    throw errorWithStatus("Asset planning provider route or output changed outside the failed job", 409);
  }
}

function assertAppliedRankFingerprint(db, checkpoint, scope) {
  if (!checkpoint) return;
  const rankings = checkpoint.domainResult?.rankings;
  if (!Array.isArray(rankings) || rankings.length > 100) {
    throw errorWithStatus("Asset planning ranked state changed outside the failed job", 409);
  }
  const liveRanked = collection(db, "assetCandidates")
    .filter((candidate) => candidate?.rankedByInvocationId === checkpoint.invocationId);
  if (liveRanked.length !== rankings.length) {
    throw errorWithStatus("Asset planning ranked state changed outside the failed job", 409);
  }
  for (const expected of rankings) {
    const candidate = liveRanked.find((item) => item.id === expected.candidateId);
    if (!candidate || candidate.rank !== expected.rank || candidate.score !== expected.score
      || candidate.rankReason !== expected.rankReason
      || candidate.rankedByInvocationId !== expected.rankedByInvocationId
      || candidate.rankedAt !== expected.rankedAt
      || !/^[a-f0-9]{64}$/.test(expected.candidateIdentityFingerprint || "")
      || assetCandidateIdentityFingerprint(db, candidate, scope) !== expected.candidateIdentityFingerprint) {
      throw errorWithStatus("Asset planning ranked state changed outside the failed job", 409);
    }
  }
}

function expectedAssetShotVersion(stored, snapshot) {
  const checkpoint = appliedAssetRouteCheckpoint(stored, snapshot.shotId);
  return checkpoint?.domainResult?.shotVersionId || snapshot.shotVersionId;
}

function assertAssetPlanOwnedProgress(db, stored, videoProject) {
  const snapshot = stored.payload?.context || {};
  const drift = () => {
    throw errorWithStatus("Asset planning production snapshot changed outside the failed job", 409);
  };
  if (snapshot.projectId !== videoProject.projectId
    || snapshot.videoProjectId !== videoProject.id
    || snapshot.storyboardId !== videoProject.storyboardId
    || (snapshot.scriptVersionId || null) !== (videoProject.currentScriptVersionId || null)) drift();
  const board = collection(db, "storyboards").find((item) => item.id === snapshot.storyboardId
    && item.videoProjectId === videoProject.id);
  if (!board) drift();
  const queued = Array.isArray(snapshot.shotVersionIds) ? snapshot.shotVersionIds : [];
  const liveShots = collection(db, "shots")
    .filter((item) => item.videoProjectId === videoProject.id && item.status !== "INACTIVE")
    .sort((left, right) => Number(left.sequence) - Number(right.sequence));
  if (liveShots.length !== queued.length) drift();
  for (let index = 0; index < queued.length; index += 1) {
    const shotSnapshot = queued[index];
    const shot = liveShots[index];
    if (!shot || shot.id !== shotSnapshot.shotId
      || shot.currentVersionId !== expectedAssetShotVersion(stored, shotSnapshot)) drift();
    const checkpoint = appliedAssetRouteCheckpoint(stored, shotSnapshot.shotId);
    const rankCheckpoint = appliedAssetRankCheckpoint(stored, shotSnapshot.shotId);
    assertAppliedCheckpointCurrent(db, stored, snapshot, checkpoint, shotSnapshot.shotId);
    assertAppliedCheckpointCurrent(db, stored, snapshot, rankCheckpoint, shotSnapshot.shotId);
    assertAppliedRankFingerprint(db, rankCheckpoint, {
      projectId: snapshot.projectId,
      videoProjectId: snapshot.videoProjectId,
      storyboardId: snapshot.storyboardId,
      shotId: shotSnapshot.shotId
    });
    if (checkpoint) {
      if (checkpoint.domainResult?.shotVersionId !== shotSnapshot.shotVersionId) drift();
    }
  }
  if (board.revision !== Number(snapshot.storyboardRevision)) drift();
}

function completeStoredJob(state, result) {
  Object.assign(state.stored, {
    status: "SUCCEEDED",
    result: structuredClone(result || {}),
    providerResultCheckpoints: [],
    error: "",
    updatedAt: new Date().toISOString(),
    leaseToken: "",
    leaseExpiresAt: null,
    claimedAt: null
  });
  return storyboardJobDto(state.stored);
}

function completeAppliedJob(job, dependencies, result) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    return completeStoredJob(state, result);
  });
}

function claimStoryboardJob(job, dependencies) {
  const claim = dependencies.transaction((db) => {
    const stored = storedJob(db, job);
    if (!stored) throw errorWithStatus("Storyboard job is not available", 404);
    if (!STORYBOARD_JOB_TYPE_SET.has(stored.type)) throw errorWithStatus("Unsupported storyboard job type", 400);
    const completed = collection(db, "jobs").find((item) => item.type === stored.type
      && item.idempotencyKey === stored.idempotencyKey && item.status === "SUCCEEDED");
    if (completed) return { completed: storyboardJobDto(completed), job: completed };
    if (["FAILED", "CANCELLED"].includes(stored.status)) {
      return { completed: storyboardJobDto(stored), job: stored };
    }
    const now = dependencyNow(dependencies);
    if (stored.status === "RUNNING"
      && (hasLiveLocalClaim(stored) || !leaseIsExpired(stored, now))) throw activeJobError();
    if (!["QUEUED", "RUNNING"].includes(stored.status)) {
      throw errorWithStatus("Storyboard job is not claimable", 409);
    }
    liveJobState(stored, { ...dependencies, readDatabase: () => db }, { skipLease: true });
    const leaseToken = crypto.randomBytes(16).toString("hex");
    stored.status = "RUNNING";
    stored.error = "";
    stored.claimedAt = now.toISOString();
    stored.leaseToken = leaseToken;
    stored.leaseExpiresAt = new Date(now.valueOf() + leaseDuration(dependencies)).toISOString();
    stored.updatedAt = now.toISOString();
    const claimed = structuredClone(stored);
    return { completed: null, job: claimed };
  });
  if (!claim.completed) ACTIVE_STORYBOARD_CLAIMS.add(claimKey(claim.job));
  return claim;
}

function validateSnapshotPointers(db, videoProject, snapshot, type) {
  if (snapshot.projectId !== videoProject.projectId
    || snapshot.videoProjectId !== videoProject.id
    || snapshot.platformAccountId !== videoProject.platformAccountId
    || snapshot.platform !== videoProject.platform
    || (snapshot.workflowId || null) !== (videoProject.workflowId || null)) {
    throw errorWithStatus("Queued storyboard bindings are no longer current", 409);
  }
  if (typeof snapshot.expectedStatus !== "string"
    || videoProject.status !== snapshot.expectedStatus) {
    throw errorWithStatus("Video project execution phase changed after queue", 409);
  }
  if ((snapshot.scriptVersionId || null) !== (videoProject.currentScriptVersionId || null)) {
    throw errorWithStatus("Current script version changed after queue", 409);
  }
  if ((snapshot.storyboardId || null) !== (videoProject.storyboardId || null)) {
    throw errorWithStatus("Current storyboard changed after queue", 409);
  }
  if (snapshot.storyboardId) {
    const board = collection(db, "storyboards").find((item) => item.id === snapshot.storyboardId
      && item.videoProjectId === videoProject.id);
    if (!board) throw errorWithStatus("Current storyboard is not available", 409);
    if (type !== "video.assets.plan" && board.revision !== snapshot.storyboardRevision) {
      throw errorWithStatus("Storyboard revision changed after queue", 409);
    }
  }
  if (type === "video.shot.regenerate") {
    const shot = collection(db, "shots").find((item) => item.id === snapshot.shotId
      && item.videoProjectId === videoProject.id && item.status !== "INACTIVE");
    if (!shot || shot.currentVersionId !== snapshot.shotVersionId) {
      throw errorWithStatus("Current shot version changed after queue", 409);
    }
  }
}

function liveJobState(job, dependencies, options = {}) {
  const db = dependencies.readDatabase();
  if (!db || typeof db !== "object") throw errorWithStatus("Current database is required", 500);
  const stored = storedJob(db, job);
  if (!stored) throw errorWithStatus("Storyboard job is not available", 404);
  if (!options.skipLease && stored.status === "RUNNING"
    && (!job?.leaseToken || stored.leaseToken !== job.leaseToken)) {
    throw errorWithStatus("Storyboard job lease ownership changed", 409);
  }
  const snapshot = stored.payload?.context;
  if (!snapshot || typeof snapshot !== "object") throw errorWithStatus("Storyboard job context is invalid", 400);
  const actor = resolveLiveActor(db, stored.payload.actorId || "");
  if (!canAccessProject(actor, snapshot.projectId, db)) {
    throw errorWithStatus("Actor project authority is no longer available", 403);
  }
  const videoProject = getVideoProject(db, snapshot.projectId, snapshot.videoProjectId);
  const storedProject = collection(db, "videoProjects").find((item) => item.id === videoProject.id
    && item.projectId === snapshot.projectId);
  if (!canOperatePlatformAccount(actor, storedProject.projectId, storedProject.platformAccountId, db)) {
    throw errorWithStatus("Actor platform account authority is no longer available", 403);
  }
  const workflow = storedProject.workflowId
    ? collection(db, "workflows").find((item) => item.id === storedProject.workflowId
      && item.projectId === storedProject.projectId)
    : null;
  if (storedProject.workflowId && (!workflow || !isEnabledStatus(workflow.status, { missingIsEnabled: true }))) {
    throw errorWithStatus("Video workflow is not active", 400);
  }
  if (workflow?.m3) {
    require("./workflowAi").validateM3VideoProjectWorkflowBinding(db, workflow, storedProject);
  }
  const liveCharacterIds = new Set(listAvailableCharacters(
    db, storedProject.projectId, storedProject.platformAccountId
  ).map((item) => item.character.id));
  for (const characterId of snapshot.allowedCharacterIds || []) {
    if (!liveCharacterIds.has(characterId)) {
      throw errorWithStatus(`Character ${characterId} is no longer authorized`, 403);
    }
  }
  validateSnapshotPointers(db, storedProject, snapshot, stored.type);
  if (stored.type === "video.assets.plan") {
    assertAssetPlanOwnedProgress(db, stored, storedProject);
  }
  return { db, stored, snapshot, actor, videoProject: storedProject };
}

function effectiveReviewPolicy(db, videoProject, snapshot) {
  const saved = snapshot.reviewPolicySnapshot;
  const current = getStoryboardReviewPolicy(
    db, videoProject.projectId, videoProject.platformAccountId
  ).policy;
  return saved === "ai_auto" && current === "ai_auto" ? "ai_auto" : "manual";
}

function assertAutoReviewPolicy(job, dependencies, currentDb) {
  const state = liveJobState(job, {
    ...dependencies,
    readDatabase: () => currentDb || dependencies.readDatabase()
  });
  if (effectiveReviewPolicy(state.db, state.videoProject, state.snapshot) !== "ai_auto") {
    throw manualReviewPolicyError();
  }
}

function executionContext(state, dependencies, patch = {}) {
  const allowedCandidateIds = patch.currentShotId
    ? candidatesForShot(state, patch.currentShotId).map((candidate) => candidate.id)
    : structuredClone(state.snapshot.allowedCandidateIds || []);
  return {
    projectId: state.videoProject.projectId,
    videoProjectId: state.videoProject.id,
    workflowRunId: state.stored.id,
    actor: state.actor,
    allowedCharacterIds: structuredClone(state.snapshot.allowedCharacterIds || []),
    allowedCandidateIds,
    loadDatabase: dependencies.readDatabase,
    persistDatabase: dependencies.writeDatabase,
    persistOutput: false,
    ...patch
  };
}

async function invokeStoryboardNode(job, dependencies, nodeType, input = {}, patch = {}) {
  const state = liveJobState(job, dependencies);
  const currentShotId = checkpointShotId(patch);
  const checkpoint = matchingProviderCheckpoint(state.stored, nodeType, currentShotId);
  if (checkpoint?.state === "APPLIED") {
    if (!checkpoint.domainResult || typeof checkpoint.domainResult !== "object"
      || Array.isArray(checkpoint.domainResult)) {
      throw errorWithStatus("Applied storyboard provider checkpoint is invalid", 409);
    }
    dependencies.validateStoryboardNodeResult(
      state.db,
      executionContext(state, dependencies, patch),
      nodeType,
      input,
      checkpoint
    );
    return { state, appliedResult: structuredClone(checkpoint.domainResult) };
  }
  if (checkpoint?.state === "READY") {
    return {
      state,
      result: dependencies.validateStoryboardNodeResult(
        state.db,
        executionContext(state, dependencies, patch),
        nodeType,
        input,
        checkpoint
      )
    };
  }
  const suppliedCheckpointHook = patch.onValidatedProviderResult;
  const suppliedBeforeProviderInvocation = patch.beforeProviderInvocation;
  const result = await dependencies.executeStoryboardNode(
    state.db,
    executionContext(state, dependencies, {
      ...patch,
      beforeProviderInvocation: ({ db } = {}) => {
        liveJobState(job, {
          ...dependencies,
          readDatabase: () => db || dependencies.readDatabase()
        });
        if (typeof suppliedBeforeProviderInvocation === "function") {
          return suppliedBeforeProviderInvocation({ db });
        }
        return undefined;
      },
      onValidatedProviderResult: async (completed) => {
        saveProviderResultCheckpoint(
          completed.db,
          job,
          nodeType,
          currentShotId,
          completed
        );
        if (typeof suppliedCheckpointHook === "function") await suppliedCheckpointHook(completed);
      }
    }),
    nodeType,
    input,
    dependencies.invoker
  );
  if (!result || typeof result !== "object" || !result.output || typeof result.output !== "object") {
    throw errorWithStatus("Storyboard provider returned no validated output", 502);
  }
  return { state, result };
}

function withProducerMetadata(value, invocationId, inheritedMetadata) {
  return {
    ...structuredClone(value),
    metadata: {
      ...(inheritedMetadata && typeof inheritedMetadata === "object" && !Array.isArray(inheritedMetadata)
        ? structuredClone(inheritedMetadata)
        : {}),
      ...(value?.metadata && typeof value.metadata === "object" && !Array.isArray(value.metadata)
        ? structuredClone(value.metadata)
        : {}),
      producerInvocationId: invocationId
    }
  };
}

function mergedShotVersion(current, output, invocationId) {
  const merged = {
    ...structuredClone(current),
    ...withProducerMetadata(output, invocationId, current.metadata)
  };
  for (const key of ["id", "shotId", "version", "sourceVersionId", "createdAt", "createdBy"]) {
    delete merged[key];
  }
  return merged;
}

function applyScriptResult(job, dependencies, result) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    const context = { projectId: state.videoProject.projectId, videoProjectId: state.videoProject.id };
    const created = createScriptVersion(db, context, {
      ...structuredClone(result.output),
      producerInvocationId: result.invocationId,
      expectedCurrentVersionId: state.videoProject.currentScriptVersionId
    }, state.actor);
    const confirmed = confirmScriptVersion(
      db, context, created.id, state.videoProject.currentScriptVersionId, state.actor
    );
    const domainResult = { scriptVersionId: confirmed.id };
    markProviderCheckpointApplied(state, "video_script", "", result, domainResult);
    return completeStoredJob(state, domainResult);
  });
}

function applyStoryboardResult(job, dependencies, result) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    const context = { projectId: state.videoProject.projectId, videoProjectId: state.videoProject.id };
    const shots = result.output.shots.map((shot) => withProducerMetadata(shot, result.invocationId));
    let board;
    if (state.videoProject.storyboardId) {
      board = replaceGeneratedShots(db, context, {
        expectedRevision: state.snapshot.storyboardRevision,
        shots
      }, state.actor);
    } else {
      board = createStoryboard(db, context, { shots }, state.actor);
    }
    const policy = effectiveReviewPolicy(db, state.videoProject, state.snapshot);
    if (policy === "ai_auto") {
      queueStoryboardJob(db, context, "video.storyboard.review", {}, state.actor);
    } else {
      state.videoProject.storyboardReviewReason = "Manual storyboard review is required.";
    }
    const domainResult = { storyboardId: board.id, reviewPolicy: policy };
    markProviderCheckpointApplied(state, "storyboard_generate", "", result, domainResult);
    return completeStoredJob(state, domainResult);
  });
}

function reviewOutcome(output) {
  const validated = output && typeof output === "object" && !Array.isArray(output)
    && typeof output.decision === "string"
    && typeof output.summary === "string" && Boolean(output.summary.trim())
    && Array.isArray(output.referenceIds) && output.referenceIds.every((item) => typeof item === "string")
    && Array.isArray(output.issues) && output.issues.every((issue) => issue
      && typeof issue === "object" && !Array.isArray(issue)
      && typeof issue.severity === "string" && typeof issue.message === "string");
  if (!validated) {
    return { outcome: "uncertain", reason: "AI storyboard review was uncertain; manual review is required." };
  }
  if (output.decision === "pass") {
    return { outcome: "pass", reason: "AI storyboard review passed." };
  }
  if (output?.decision === "reject" || output?.decision === "rejected") {
    return { outcome: "reject", reason: "AI storyboard review rejected the storyboard." };
  }
  if (output?.decision === "revise" || output?.decision === "changes_required") {
    return { outcome: "reject", reason: "AI storyboard review requested changes." };
  }
  return { outcome: "uncertain", reason: "AI storyboard review was uncertain; manual review is required." };
}

function safeReviewRecord(output, state, invocationId) {
  return {
    id: id("storyboard_review"),
    jobId: state.stored.id,
    invocationId: invocationId || "",
    projectId: state.videoProject.projectId,
    videoProjectId: state.videoProject.id,
    storyboardId: state.snapshot.storyboardId,
    storyboardRevision: state.snapshot.storyboardRevision,
    scriptVersionId: state.snapshot.scriptVersionId,
    reviewType: "ai_auto",
    decision: typeof output.decision === "string" ? output.decision : "uncertain",
    summary: typeof output.summary === "string" ? output.summary.slice(0, 2000) : "",
    referenceIds: Array.isArray(output.referenceIds)
      ? output.referenceIds.filter((item) => typeof item === "string").slice(0, 100)
      : [],
    issues: Array.isArray(output.issues) ? output.issues.slice(0, 100).map((issue) => ({
      severity: typeof issue?.severity === "string" ? issue.severity : "info",
      ...(typeof issue?.shotId === "string" ? { shotId: issue.shotId } : {}),
      message: typeof issue?.message === "string" ? issue.message.slice(0, 2000) : ""
    })) : [],
    createdBy: state.actor.id,
    createdAt: new Date().toISOString()
  };
}

function holdForManualReview(job, dependencies, reason) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    state.videoProject.storyboardReviewReason = reason;
    return completeStoredJob(state, { outcome: "manual", reason });
  });
}

function applyReviewResult(job, dependencies, result) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    if (effectiveReviewPolicy(db, state.videoProject, state.snapshot) !== "ai_auto") {
      const reason = "Manual storyboard review is required by the effective policy.";
      state.videoProject.storyboardReviewReason = reason;
      const domainResult = { outcome: "manual", reason };
      markProviderCheckpointApplied(state, "storyboard_review", "", result, domainResult);
      return completeStoredJob(state, domainResult);
    }
    const decision = reviewOutcome(result.output);
    collection(db, "storyboardReviews").push(safeReviewRecord(
      result.output, state, result.invocationId
    ));
    state.videoProject.storyboardReviewReason = decision.reason;
    if (decision.outcome === "pass") {
      transitionVideoProjectStatus(state.videoProject, "STORYBOARD_APPROVED", state.actor);
      queueStoryboardJob(
        db,
        { projectId: state.videoProject.projectId, videoProjectId: state.videoProject.id },
        "video.assets.plan",
        {},
        state.actor
      );
    }
    const domainResult = { outcome: decision.outcome, reason: decision.reason };
    markProviderCheckpointApplied(state, "storyboard_review", "", result, domainResult);
    return completeStoredJob(state, domainResult);
  });
}

function applyShotResult(job, dependencies, result) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    const shot = collection(db, "shots").find((item) => item.id === state.snapshot.shotId
      && item.videoProjectId === state.videoProject.id);
    const current = collection(db, "shotVersions").find((item) => item.id === shot.currentVersionId
      && item.shotId === shot.id);
    const version = createShotVersion(
      db,
      { projectId: state.videoProject.projectId, videoProjectId: state.videoProject.id },
      shot.id,
      mergedShotVersion(current, result.output, result.invocationId),
      current.id,
      state.actor
    );
    if (SHOT_REGEN_REVIEW_INVALIDATION_STATUSES.has(state.videoProject.status)) {
      transitionVideoProjectStatus(state.videoProject, "STORYBOARD_REVIEW", state.actor);
    }
    const domainResult = { shotId: shot.id, shotVersionId: version.id };
    markProviderCheckpointApplied(state, "shot_prompt_generate", shot.id, result, domainResult);
    return completeStoredJob(state, domainResult);
  });
}

function assertAssetRouteMatchesReviewedVersion(current, output) {
  for (const [field, value] of Object.entries(output || {})) {
    if (field === "shotId") continue;
    if (JSON.stringify(current[field]) !== JSON.stringify(value)) {
      throw errorWithStatus(
        "Asset planning route differs from the reviewed immutable shot version",
        409
      );
    }
  }
}

function applyAssetRoute(job, dependencies, shotId, result) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    const shot = collection(db, "shots").find((item) => item.id === shotId
      && item.videoProjectId === state.videoProject.id && item.status !== "INACTIVE");
    if (!shot) throw errorWithStatus("Planned shot is no longer available", 409);
    const current = collection(db, "shotVersions").find((item) => item.id === shot.currentVersionId
      && item.shotId === shot.id);
    if (!current) throw errorWithStatus("Planned shot version is no longer available", 409);
    assertAssetRouteMatchesReviewedVersion(current, result.output);
    markProviderCheckpointApplied(
      state,
      "shot_route",
      shotId,
      result,
      { shotVersionId: current.id }
    );
    return current.id;
  });
}

function queuedShot(db, videoProjectId, snapshot, expectedVersionId = snapshot.shotVersionId) {
  const shot = collection(db, "shots").find((item) => item.id === snapshot.shotId
    && item.videoProjectId === videoProjectId && item.status !== "INACTIVE");
  if (!shot || shot.currentVersionId !== expectedVersionId) {
    throw errorWithStatus("A queued shot version changed before asset planning", 409);
  }
  return shot;
}

function assertQueuedShotVersions(state) {
  for (const snapshot of state.snapshot.shotVersionIds || []) {
    queuedShot(
      state.db,
      state.videoProject.id,
      snapshot,
      expectedAssetShotVersion(state.stored, snapshot)
    );
  }
}

function candidatesForShot(state, shotId) {
  const allowed = new Set(state.snapshot.allowedCandidateIds || []);
  return collection(state.db, "assetCandidates").filter((candidate) => allowed.has(candidate.id)
    && (!candidate.projectId || candidate.projectId === state.videoProject.projectId)
    && (!candidate.videoProjectId || candidate.videoProjectId === state.videoProject.id)
    && (!candidate.storyboardId || candidate.storyboardId === state.videoProject.storyboardId)
    && (!candidate.shotId || candidate.shotId === shotId)
    && candidate.status !== "inactive" && candidate.status !== "disabled");
}

function applyAssetRank(job, dependencies, shotId, result) {
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    const offered = new Set(candidatesForShot(state, shotId).map((item) => item.id));
    const rankedAt = new Date().toISOString();
    const ranked = [];
    const rankings = [];
    for (const ranking of result.output.rankings || []) {
      if (!offered.has(ranking.candidateId)) {
        throw errorWithStatus("An asset candidate is no longer offered", 409);
      }
      const candidate = collection(db, "assetCandidates").find((item) => item.id === ranking.candidateId);
      Object.assign(candidate, {
        rank: ranking.rank,
        score: ranking.score,
        rankReason: ranking.reason,
        rankedByInvocationId: result.invocationId || "",
        rankedAt
      });
      ranked.push(candidate.id);
      rankings.push({
        candidateId: candidate.id,
        candidateIdentityFingerprint: assetCandidateIdentityFingerprint(db, candidate, {
          projectId: state.videoProject.projectId,
          videoProjectId: state.videoProject.id,
          storyboardId: state.videoProject.storyboardId,
          shotId
        }),
        rank: candidate.rank,
        score: candidate.score,
        rankReason: candidate.rankReason,
        rankedByInvocationId: candidate.rankedByInvocationId,
        rankedAt: candidate.rankedAt
      });
    }
    markProviderCheckpointApplied(state, "asset_rank", shotId, result, { rankings });
    return ranked;
  });
}

async function processAssetPlan(job, dependencies) {
  const initial = liveJobState(job, dependencies);
  assertQueuedShotVersions(initial);
  const planned = [];
  for (const item of initial.snapshot.shotVersionIds || []) {
    const state = liveJobState(job, dependencies);
    const liveShot = queuedShot(
      state.db,
      state.videoProject.id,
      item,
      expectedAssetShotVersion(state.stored, item)
    );
    const invoked = await invokeStoryboardNode(
      job,
      dependencies,
      "shot_route",
      state.stored.payload?.input || {},
      { currentShotId: liveShot.id }
    );
    if (!invoked.appliedResult && (!invoked.result?.output || typeof invoked.result.output !== "object")) {
      throw errorWithStatus("Storyboard provider returned no validated output", 502);
    }
    planned.push({
      shotId: liveShot.id,
      shotVersionId: invoked.appliedResult
        ? invoked.appliedResult.shotVersionId
        : applyAssetRoute(job, dependencies, liveShot.id, invoked.result)
    });
    const rankState = liveJobState(job, dependencies);
    if (candidatesForShot(rankState, liveShot.id).length) {
      const ranked = await invokeStoryboardNode(
        job,
        dependencies,
        "asset_rank",
        rankState.stored.payload?.input || {},
        { currentShotId: liveShot.id }
      );
      if (!ranked.appliedResult && (!ranked.result?.output || typeof ranked.result.output !== "object")) {
        throw errorWithStatus("Storyboard provider returned no validated output", 502);
      }
      if (!ranked.appliedResult) applyAssetRank(job, dependencies, liveShot.id, ranked.result);
    }
  }
  return dependencies.transaction((db) => {
    const state = liveJobState(job, { ...dependencies, readDatabase: () => db });
    transitionVideoProjectStatus(state.videoProject, "ASSET_REVIEW", state.actor);
    return completeStoredJob(state, { shots: planned });
  });
}

function authorizationFailure(error) {
  return error?.statusCode === 403 || /account|authority|authoriz|character|grant|workflow|project.*active/i
    .test(String(error?.message || ""));
}

function recordProcessingFailure(job, dependencies, error) {
  dependencies.transaction((db) => {
    const stored = storedJob(db, job);
    const ownsStoredClaim = !job?.leaseToken || stored?.leaseToken === job.leaseToken;
    if (stored && !ownsStoredClaim) return;
    if (stored) {
      stored.status = "FAILED";
      stored.error = "Storyboard job failed safely.";
      stored.result = null;
      stored.updatedAt = new Date().toISOString();
      stored.leaseToken = "";
      stored.leaseExpiresAt = null;
      stored.claimedAt = null;
    }
    const videoProjectId = stored?.payload?.context?.videoProjectId || job.videoProjectId;
    const videoProject = collection(db, "videoProjects").find((item) => item.id === videoProjectId);
    if (!videoProject || stored?.type === "video.shot.regenerate") return;
    if (videoProject.status !== stored?.payload?.context?.expectedStatus) return;
    if (stored?.type === "video.storyboard.review") {
      videoProject.storyboardReviewReason = "AI review could not be completed safely.";
      if (videoProject.status !== "STORYBOARD_REVIEW"
        && ALLOWED_STATUS_TRANSITIONS[videoProject.status]?.has("STORYBOARD_REVIEW")) {
        transitionVideoProjectStatus(videoProject, "STORYBOARD_REVIEW", { id: "storyboard-job" });
      }
      return;
    }
    const target = authorizationFailure(error) ? "AUTHORIZATION_REQUIRED" : "FAILED";
    if (videoProject.status !== target && ALLOWED_STATUS_TRANSITIONS[videoProject.status]?.has(target)) {
      transitionVideoProjectStatus(videoProject, target, { id: "storyboard-job" });
    }
  });
}

async function processStoryboardJob(job, suppliedDependencies = {}) {
  const dependencies = dependenciesForProcessing(suppliedDependencies);
  let activeJob = null;
  let completed;
  try {
    const claim = claimStoryboardJob(job, dependencies);
    if (claim.completed) return claim.completed;
    activeJob = claim.job;
    const initial = liveJobState(activeJob, dependencies);
    if (activeJob.type === "video.storyboard.review"
      && effectiveReviewPolicy(initial.db, initial.videoProject, initial.snapshot) !== "ai_auto") {
      completed = holdForManualReview(
        activeJob, dependencies, "Manual storyboard review is required by the effective policy."
      );
    } else if (activeJob.type === "video.script.generate") {
      const invoked = await invokeStoryboardNode(
        activeJob, dependencies, "video_script", activeJob.payload?.input || {}
      );
      completed = invoked.appliedResult
        ? completeAppliedJob(activeJob, dependencies, invoked.appliedResult)
        : applyScriptResult(activeJob, dependencies, invoked.result);
    } else if (activeJob.type === "video.storyboard.generate") {
      const invoked = await invokeStoryboardNode(
        activeJob, dependencies, "storyboard_generate", activeJob.payload?.input || {}
      );
      completed = invoked.appliedResult
        ? completeAppliedJob(activeJob, dependencies, invoked.appliedResult)
        : applyStoryboardResult(activeJob, dependencies, invoked.result);
    } else if (activeJob.type === "video.storyboard.review") {
      const invoked = await invokeStoryboardNode(
        activeJob,
        dependencies,
        "storyboard_review",
        activeJob.payload?.input || {},
        {
          beforeProviderInvocation: ({ db } = {}) => assertAutoReviewPolicy(
            activeJob, dependencies, db
          )
        }
      );
      completed = invoked.appliedResult
        ? completeAppliedJob(activeJob, dependencies, invoked.appliedResult)
        : applyReviewResult(activeJob, dependencies, invoked.result);
    } else if (activeJob.type === "video.assets.plan") {
      completed = await processAssetPlan(activeJob, dependencies);
    } else if (activeJob.type === "video.shot.regenerate") {
      const invoked = await invokeStoryboardNode(
        activeJob,
        dependencies,
        "shot_prompt_generate",
        activeJob.payload?.input || {},
        { currentShotId: activeJob.payload?.context?.shotId }
      );
      completed = invoked.appliedResult
        ? completeAppliedJob(activeJob, dependencies, invoked.appliedResult)
        : applyShotResult(activeJob, dependencies, invoked.result);
    }
    return completed;
  } catch (error) {
    if (error?.code === ACTIVE_JOB_CODE) throw error;
    if (error?.code === REVIEW_POLICY_MANUAL_CODE && activeJob) {
      return holdForManualReview(
        activeJob, dependencies, "Manual storyboard review is required by the effective policy."
      );
    }
    recordProcessingFailure(activeJob || job, dependencies, error);
    throw errorWithStatus("Storyboard job failed safely.", Number(error?.statusCode) || 500);
  } finally {
    if (activeJob) ACTIVE_STORYBOARD_CLAIMS.delete(claimKey(activeJob));
  }
}

function registerStoryboardJobHandlers(jobQueue, dependencies = {}) {
  if (!jobQueue || typeof jobQueue.registerHandler !== "function") {
    throw errorWithStatus("A storyboard job registry is required", 500);
  }
  const processor = dependencies.processStoryboardJob || processStoryboardJob;
  for (const type of STORYBOARD_JOB_TYPES) {
    jobQueue.registerHandler(type, (job) => processor(job, dependencies));
  }
}

module.exports = {
  STORYBOARD_JOB_TYPES,
  ALLOWED_STATUS_TRANSITIONS,
  transitionVideoProjectStatus,
  sanitizeStoryboardJobInput: safeJobInput,
  queueStoryboardJob,
  processStoryboardJob,
  registerStoryboardJobHandlers,
  storyboardJobDto,
  isRecoverableStoryboardJob
};
