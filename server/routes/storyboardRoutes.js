const crypto = require("node:crypto");

const { auditLog } = require("../audit");
const { sanitizeSnapshotValue } = require("../characterSnapshot");
const { resolveCharacterAccess } = require("../characterAccess");
const { readDatabase, transaction } = require("../db");
const { parseBody, sendJson } = require("../http");
const { isEnabledStatus, isUsableProject } = require("../lifecycle");
const {
  canAccessProject,
  canAdministerProject,
  canOperatePlatformAccount
} = require("../permissions");
const { validateShotRoute } = require("../shotRouter");
const {
  discoverAssetCandidates,
  confirmAssetCandidate,
  createAssetRequirement
} = require("../storyboardAssets");
const {
  STORYBOARD_JOB_TYPES,
  queueStoryboardJob,
  storyboardJobDto,
  transitionVideoProjectStatus
} = require("../storyboardJobs");
const { getStoryboardReviewPolicy, updateStoryboardReviewPolicy } = require("../storyboardPolicy");
const {
  createShot,
  createShotVersion,
  rollbackShotVersion,
  reorderShots,
  deactivateShot
} = require("../storyboards");
const {
  createVideoProject,
  getVideoProject,
  listVideoProjects,
  updateVideoProject,
  confirmScriptVersion,
  workflowForAccount
} = require("../videoProjects");
const { id } = require("../id");
const { resolveModelConfig } = require("../ai/modelResolver");
const { validateProductionModelSelection } = require("../ai/modelCatalog");
const { queueShotVideoGeneration } = require("../videoGenerationJobs");

const VIDEO_FIELDS = Object.freeze([
  "id", "projectId", "platformAccountId", "platform", "workflowId", "title", "topic",
  "aspectRatio", "targetDurationSeconds", "primaryCharacterId", "status",
  "currentScriptVersionId", "storyboardId", "reviewPolicySnapshot", "createdBy", "createdAt",
  "updatedBy", "updatedAt"
]);
const SCRIPT_FIELDS = Object.freeze([
  "id", "videoProjectId", "version", "sourceVersionId", "title", "summary", "scenes",
  "segments", "narration", "dialogue", "durationSeconds", "modelId", "providerId",
  "createdBy", "createdAt"
]);
const SHOT_FIELDS = Object.freeze([
  "id", "storyboardId", "videoProjectId", "sequence", "status", "origin", "currentVersionId",
  "assetConfirmationStatus", "createdBy", "createdAt", "updatedBy", "updatedAt"
]);
const SHOT_VERSION_FIELDS = Object.freeze([
  "id", "shotId", "version", "sourceVersionId", "visualType", "durationSeconds", "transition",
  "camera", "description", "scene", "setting", "action", "subject", "composition", "title",
  "narration", "dialogue", "voiceover", "onScreenText", "text", "caption", "overlay",
  "style", "lighting", "chartSpec", "screenRecording", "uiDemo", "contentKind",
  "requiresProductUi", "consumerFactSourceId", "modelId", "providerId", "createdBy", "createdAt"
]);
const CANDIDATE_FIELDS = Object.freeze([
  "id", "projectId", "videoProjectId", "storyboardId", "shotId", "shotVersionId",
  "assetSource", "assetId", "assetVersion", "assetType", "title", "compatibility", "rank",
  "score", "rankReason", "status", "confirmationStatus", "confirmedBy", "confirmedAt",
  "createdAt", "updatedAt"
]);
const REQUIREMENT_FIELDS = Object.freeze([
  "id", "projectId", "videoProjectId", "storyboardId", "platformAccountId", "platform",
  "shotId", "shotVersionId", "scriptVersionId", "route", "description", "scene", "action",
  "durationSeconds", "aspectRatio", "characterIds", "notes", "constraints", "status",
  "createdAt", "updatedAt"
]);
const REVIEW_FIELDS = Object.freeze([
  "id", "projectId", "videoProjectId", "storyboardId", "storyboardRevision", "scriptVersionId",
  "reviewType", "decision", "summary", "issues", "modelId", "providerId", "createdBy", "createdAt"
]);
const FORBIDDEN_PUBLIC_KEY = /(prompt|knowledge|secret|token|credential|password|authorization|grant|path|bytes|buffer|payload|checkpoint|lease|rawerror|stack)/i;
const INTERNAL_PUBLIC_KEY_QUALIFIERS = Object.freeze([
  "", "producer", "provider", "request", "response", "execution", "internal", "job",
  "workflow", "model", "ai"
]);
const INTERNAL_PUBLIC_KEY_SUFFIXES = Object.freeze([
  "", "id", "ids", "metadata", "context", "detail", "details", "info", "data", "value",
  "values", "key", "keys", "ref", "reference", "status", "state", "attempt", "attempts",
  "error", "errors"
]);
const INTERNAL_PUBLIC_KEY_NAMESPACES = Object.freeze([
  "invocation", "trace", "correlation", "internalmetadata"
]);
const SAFE_ID = /^[a-z0-9_-]{1,200}$/i;
const PASS_DECISIONS = new Set(["pass", "approve", "approved"]);
const BLOCKING_MARKERS = new Set([
  "needs_validation", "needs_reconfirmation", "blocking", "blocked", "failed", "error",
  "authorization_required", "needs_authorization", "requires_authorization",
  "requires_validation", "requires_reconfirmation", "reconfirmation_required",
  "validation_failed", "reconfirmation_failed", "authorization_failed"
]);
const BLOCKING_STATUS_FIELDS = new Set([
  "status", "validationstatus", "reconfirmationstatus", "authorizationstatus",
  "confirmationstatus", "assetconfirmationstatus", "compatibilitystate", "severity"
]);
const BLOCKING_BOOLEAN_FIELDS = new Set([
  "needsvalidation", "needsreconfirmation", "needsauthorization",
  "requiresvalidation", "requiresreconfirmation", "requiresauthorization",
  "authorizationrequired", "reconfirmationrequired", "validationfailed",
  "reconfirmationfailed", "authorizationfailed", "blocking", "blocked", "failed"
]);
const SUCCESSFUL_JOB_STATUSES = new Set(["COMPLETED", "SUCCEEDED"]);
const STORYBOARD_JOB_TYPE_SET = new Set(STORYBOARD_JOB_TYPES);
const DOWNSTREAM_STORYBOARD_STATUSES = new Set([
  "STORYBOARD_APPROVED", "ASSET_PLANNING", "ASSET_REVIEW", "READY_FOR_VIDEO"
]);
const CREDENTIAL_PATTERNS = Object.freeze([
  /\btok_[a-f0-9]{48}\b/gi,
  /\bghp_[a-z0-9]{20,}\b/gi,
  /\bgithub_pat_[a-z0-9_]{20,}\b/gi,
  /\b(?:sk|pk|rk)-[a-z0-9_-]{8,}\b/gi,
  /\bxox[baprs]-[a-z0-9-]{10,}\b/gi,
  /\bAIza[a-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[^\s,;]+/gi,
  /\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b/gi
]);

function routeError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function videoTaskProgress(task) {
  if (task.status === "SUCCEEDED") return 100;
  if (["FAILED", "CANCELLED"].includes(task.status)) return 0;
  if (task.status === "CANCEL_REQUESTED") return Math.min(95, Math.max(10, Number(task.pollCount) || 0));
  if (task.status === "TRANSFERRING") return 90;
  if (task.status === "GENERATING") return Math.min(85, 30 + Math.max(0, Number(task.pollCount) || 0) * 5);
  return 10;
}

function videoGenerationTaskDto(task, model) {
  const safeError = task.safeErrorCode || task.safeErrorMessage
    ? { code: String(task.safeErrorCode || "VIDEO_GENERATION_FAILED").slice(0, 100), message: String(task.safeErrorMessage || "Video generation failed safely.").slice(0, 500) }
    : null;
  return {
    id: task.id, projectId: task.projectId, accountId: task.accountId,
    videoProjectId: task.videoProjectId, storyboardId: task.storyboardId,
    shotId: task.shotId, shotVersionId: task.shotVersionId,
    status: task.status, model: "Seedance 2.0",
    progress: videoTaskProgress(task), safeError,
    createdAt: task.createdAt || null, updatedAt: task.updatedAt || null,
    submittedAt: task.submittedAt || null, completedAt: task.completedAt || null,
    resultAssetId: task.resultAssetId || null
  };
}

function playbackExpiry(nowValue, expiresSeconds) {
  const now = new Date(nowValue);
  if (!Number.isFinite(now.valueOf())) throw routeError("Playback clock is invalid", 500);
  const seconds = Math.max(30, Math.min(3600, Number(expiresSeconds) || 600));
  return new Date(now.valueOf() + seconds * 1000).toISOString();
}

function cancelShotVideoGeneration(db, taskId, scope, nowValue = new Date().toISOString()) {
  const task = collection(db, "videoGenerationTasks").find((item) => item.id === taskId
    && item.projectId === scope.projectId && item.accountId === scope.accountId
    && item.videoProjectId === scope.videoProjectId && item.storyboardId === scope.storyboardId
    && item.shotId === scope.shotId && item.shotVersionId === scope.shotVersionId);
  if (!task) throw routeError("Video task not found", 404);
  if (["CANCEL_REQUESTED", "CANCELLED"].includes(task.status)) return task;
  if (["SUCCEEDED", "FAILED"].includes(task.status)) throw routeError("Video task is already completed", 409);
  task.cancelOriginStatus ||= task.status;
  task.status = "CANCEL_REQUESTED";
  task.cancelRequestedAt ||= nowValue;
  task.nextPollAt = nowValue;
  task.updatedAt = nowValue;
  return task;
}

function requiredText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw routeError(`${field} is required`);
  return text;
}

async function parseRouteBody(req) {
  try {
    return await parseBody(req);
  } catch (error) {
    if (!error.statusCode) error.statusCode = 400;
    throw error;
  }
}

function collection(db, name) {
  db[name] ||= [];
  if (!Array.isArray(db[name])) throw routeError(`${name} is invalid`, 409);
  return db[name];
}

function redactCredentialValues(value) {
  if (typeof value !== "string") return value;
  let safe = sanitizeSnapshotValue(value);
  if (typeof safe !== "string") return undefined;
  for (const pattern of CREDENTIAL_PATTERNS) safe = safe.replace(pattern, "[redacted]");
  return safe;
}

function isInternalPublicKey(key) {
  const normalized = typeof key === "string"
    ? key.replace(/[^a-z0-9]/gi, "").toLowerCase()
    : "";
  if (!normalized) return false;
  return INTERNAL_PUBLIC_KEY_NAMESPACES.some((namespace) => (
    INTERNAL_PUBLIC_KEY_QUALIFIERS.some((qualifier) => (
      INTERNAL_PUBLIC_KEY_SUFFIXES.some((suffix) => (
        normalized === `${qualifier}${namespace}${suffix}`
      ))
    ))
  ));
}

function safeValue(value) {
  if (Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  if (Array.isArray(value)) return value.map(safeValue).filter((item) => item !== undefined);
  if (value instanceof Date) return value.toISOString();
  if (!value || typeof value !== "object") {
    return typeof value === "string" ? redactCredentialValues(value) : value;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return undefined;
  return Object.fromEntries(Object.entries(value).flatMap(([key, nested]) => {
    if (FORBIDDEN_PUBLIC_KEY.test(key) || isInternalPublicKey(key)) return [];
    const safe = safeValue(nested);
    return safe === undefined ? [] : [[key, safe]];
  }));
}

function pick(value, fields) {
  if (!value || typeof value !== "object") return {};
  return structuredClone(Object.fromEntries(fields.flatMap((field) => {
    if (!Object.hasOwn(value, field)) return [];
    const safe = safeValue(value[field]);
    return safe === undefined ? [] : [[field, safe]];
  })));
}

function videoProjectDto(value) {
  return pick(value, VIDEO_FIELDS);
}

function scriptDto(value) {
  return pick(value, SCRIPT_FIELDS);
}

function shotVersionDto(value) {
  const item = pick(value, SHOT_VERSION_FIELDS);
  item.characterIds = Array.isArray(value?.characterBindings)
    ? [...new Set(value.characterBindings.map((binding) => binding?.characterId)
      .filter((characterId) => typeof characterId === "string" && SAFE_ID.test(characterId)))]
    : [];
  return item;
}

function shotDto(db, value) {
  const item = pick(value, SHOT_FIELDS);
  const current = collection(db, "shotVersions")
    .find((version) => version.id === value.currentVersionId && version.shotId === value.id);
  if (current) item.currentVersion = shotVersionDto(current);
  const task = collection(db, "videoGenerationTasks")
    .filter((candidate) => candidate.shotId === value.id && candidate.shotVersionId === value.currentVersionId)
    .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")))[0];
  if (task) {
    const model = collection(db, "aiModels").find((candidate) => candidate.id === task.modelId);
    item.videoTask = videoGenerationTaskDto(task, model);
  }
  return item;
}

function consumerFactSourceDtos(db, projectId) {
  return collection(db, "consumerFactSources")
    .filter((item) => item.projectId === projectId && isEnabledStatus(item.status, { missingIsEnabled: true }))
    .map((item) => pick(item, ["id", "title", "name", "label"]));
}

function storyboardDto(db, videoProject, readinessForShot = null) {
  const board = collection(db, "storyboards")
    .find((item) => item.id === videoProject.storyboardId && item.videoProjectId === videoProject.id);
  if (!board) throw routeError("Storyboard not found", 404);
  const shots = collection(db, "shots")
    .filter((shot) => shot.storyboardId === board.id && shot.videoProjectId === videoProject.id)
    .sort((left, right) => Number(left.sequence) - Number(right.sequence));
  const reviews = collection(db, "storyboardReviews")
    .filter((review) => review.storyboardId === board.id && review.videoProjectId === videoProject.id)
    .map((review) => pick(review, REVIEW_FIELDS));
  return structuredClone({
    ...pick(board, ["id", "videoProjectId", "scriptVersionId", "revision", "createdBy", "createdAt", "updatedBy", "updatedAt"]),
    shots: shots.map((shot) => {
      const item = shotDto(db, shot);
      if (readinessForShot) item.videoGeneration = readinessForShot(shot);
      return item;
    }),
    reviews,
    consumerFactSources: consumerFactSourceDtos(db, videoProject.projectId)
  });
}

function candidateDto(value) {
  const item = pick(value, CANDIDATE_FIELDS);
  if (item.rankReason !== undefined) {
    item.reason = item.rankReason;
    delete item.rankReason;
  }
  return item;
}

function requirementDto(value) {
  return pick(value, REQUIREMENT_FIELDS);
}

function boundedId(value) {
  return typeof value === "string" && SAFE_ID.test(value) ? value : "";
}

function auditDetail(value = {}) {
  const sanitized = safeValue(value) || {};
  const allowed = [
    "videoProjectId", "scriptVersionId", "storyboardId", "storyboardRevision", "reviewId",
    "shotId", "shotVersionId", "candidateId", "requirementSheetId", "accountId", "status",
    "version", "modelId", "providerId", "policy"
  ];
  return Object.fromEntries(allowed.flatMap((field) => {
    const item = sanitized[field];
    if (typeof item === "number" && Number.isSafeInteger(item)) return [[field, item]];
    if (typeof item === "string" && item.length <= 200
      && (field === "status" || field === "policy" || SAFE_ID.test(item))) return [[field, item]];
    return [];
  }));
}

function auditMutation(req, user, action, resourceType, resourceId, projectId, detail) {
  auditLog({
    userId: user.id,
    action,
    resourceType,
    resourceId: boundedId(resourceId),
    projectId: boundedId(projectId),
    detail: auditDetail(detail),
    ip: req.socket.remoteAddress || ""
  });
}

function deny(req, res, cors, user, projectId, attempted) {
  auditMutation(req, user, "denied", "storyboardAuthorization", "", projectId, { status: attempted });
  sendJson(res, 403, { error: "Forbidden" }, cors);
}

function projectFirst(req, res, cors, user, projectId, suppliedDb) {
  const db = suppliedDb || readDatabase();
  if (!canAccessProject(user, projectId, db)) {
    deny(req, res, cors, user, projectId, `${req.method.toLowerCase()}:m3`);
    return null;
  }
  return db;
}

function rawVideoProject(db, projectId, videoProjectId) {
  const item = collection(db, "videoProjects")
    .find((candidate) => candidate.id === videoProjectId && candidate.projectId === projectId);
  if (!item) throw routeError("Video project not found", 404);
  return item;
}

function assertOperator(db, user, videoProject) {
  if (!canOperatePlatformAccount(
    user, videoProject.projectId, videoProject.platformAccountId, db
  )) throw routeError("Active account operator authority is required", 403);
}

function liveActor(db, user) {
  const actor = collection(db, "users").find((item) => item.id === user?.id);
  if (!actor || !isEnabledStatus(actor.status)) {
    throw routeError("Active actor authority is required", 403);
  }
  return actor;
}

function liveOperator(db, user, videoProject) {
  const actor = liveActor(db, user);
  assertOperator(db, actor, videoProject);
  return actor;
}

function liveAdmin(db, user, projectId) {
  const actor = liveActor(db, user);
  assertAdmin(db, actor, projectId);
  return actor;
}

function assertMutable(videoProject) {
  if (["READY_FOR_VIDEO", "CANCELLED"].includes(videoProject.status)) {
    throw routeError("Video project is not editable", 409);
  }
}

function assertStoryboardMutable(videoProject) {
  if (videoProject.status === "CANCELLED") throw routeError("Video project is not editable", 409);
}

function assertAdmin(db, user, projectId) {
  if (!canAdministerProject(user, projectId, db)) {
    throw routeError("Project administrator authority is required", 403);
  }
}

function context(projectId, videoProjectId, patch = {}) {
  return { projectId, videoProjectId, ...patch };
}

function videoProjectInput(body, projectId) {
  return pick({ ...body, projectId }, [
    "projectId", "platformAccountId", "platform", "workflowId", "title", "topic", "aspectRatio",
    "targetDurationSeconds", "primaryCharacterId", "reviewPolicy", "reviewPolicyOverride"
  ]);
}

function shotInput(body) {
  const safe = safeValue(body) || {};
  for (const key of Object.keys(safe)) {
    if (FORBIDDEN_PUBLIC_KEY.test(key)) delete safe[key];
  }
  return safe;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

function stateHash(videoProject, manifest) {
  return crypto.createHash("sha256").update(JSON.stringify({
    videoProjectUpdatedAt: videoProject.updatedAt,
    manifest
  })).digest("hex");
}

function readinessSnapshot(manifest) {
  return {
    consumer: structuredClone(manifest.consumer),
    scriptVersionId: manifest.scriptVersionId,
    storyboardId: manifest.storyboard.id,
    storyboardRevision: manifest.storyboard.revision,
    shots: manifest.shots.map((shot) => ({
      shotId: shot.shotId,
      shotVersionId: shot.shotVersionId,
      characterIds: [...shot.characterIds],
      ...(shot.asset ? {
        assetId: shot.asset.assetId,
        assetVersion: shot.asset.assetVersion
      } : {
        requirementSheetId: shot.requirement.requirementSheetId
      })
    })),
    authorizationVerifiedAt: manifest.authorizationVerifiedAt
  };
}

function normalizedStateMarker(value) {
  return String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function blockingBooleanKey(key) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  return BLOCKING_BOOLEAN_FIELDS.has(normalized);
}

function blockingControlField(key, value) {
  const normalizedKey = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (typeof value === "string") {
    return BLOCKING_STATUS_FIELDS.has(normalizedKey)
      && BLOCKING_MARKERS.has(normalizedStateMarker(value));
  }
  if (typeof value === "boolean") return value && blockingBooleanKey(key);
  return false;
}

function blockingValue(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.entries(value).some(([key, fieldValue]) => blockingControlField(key, fieldValue))) {
    return true;
  }
  if (value.compatibility && typeof value.compatibility === "object"
    && !Array.isArray(value.compatibility)
    && Object.entries(value.compatibility)
      .some(([key, fieldValue]) => blockingControlField(key, fieldValue))) return true;
  return Array.isArray(value.issues) && value.issues.some((issue) => (
    issue && typeof issue === "object" && blockingControlField("severity", issue.severity)
  ));
}

function invalidateOutdatedStoryboardAssets(db, videoProject) {
  const currentVersionByShot = new Map(collection(db, "shots")
    .filter((shot) => shot.videoProjectId === videoProject.id && shot.status !== "INACTIVE")
    .map((shot) => [shot.id, shot.currentVersionId]));
  const outdated = (item) => item.videoProjectId === videoProject.id
    && currentVersionByShot.get(item.shotId) !== item.shotVersionId;
  for (const candidate of collection(db, "assetCandidates")) {
    if (!outdated(candidate)) continue;
    if (candidate.confirmationStatus === "confirmed") candidate.confirmationStatus = "needs_reconfirmation";
    if (candidate.status === "active") candidate.status = "superseded";
  }
  for (const confirmation of collection(db, "assetConfirmations")) {
    if (outdated(confirmation) && confirmation.status === "confirmed") {
      confirmation.status = "needs_reconfirmation";
    }
  }
  for (const requirement of collection(db, "assetRequirements")) {
    if (outdated(requirement) && requirement.status === "required") requirement.status = "superseded";
  }
}

function invalidateStoryboardDownstream(db, videoProject, actor) {
  invalidateOutdatedStoryboardAssets(db, videoProject);
  if (DOWNSTREAM_STORYBOARD_STATUSES.has(videoProject.status)) {
    transitionVideoProjectStatus(videoProject, "STORYBOARD_REVIEW", actor);
  }
  delete videoProject.readyForVideo;
}

function assertStoryboardRevision(db, videoProject, expectedRevision, required = false) {
  const board = collection(db, "storyboards").find((item) => item.id === videoProject.storyboardId
    && item.videoProjectId === videoProject.id);
  if (!board) throw routeError("Storyboard not found", 404);
  if (expectedRevision === undefined && !required) return board;
  if (!Number.isInteger(expectedRevision)) throw routeError("expectedRevision is required", 400);
  if (expectedRevision !== board.revision) throw routeError("Storyboard revision conflict", 409);
  return board;
}

function assertShotMutationConcurrency(db, videoProject, shot, expectedRevision, expectedCurrentVersionId) {
  const board = collection(db, "storyboards").find((item) => item.id === videoProject.storyboardId
    && item.videoProjectId === videoProject.id);
  if (!board) throw routeError("Storyboard not found", 404);
  if (!Number.isInteger(expectedRevision) || expectedRevision !== board.revision) {
    throw routeError("Storyboard revision conflict", 409);
  }
  const expectedVersionId = typeof expectedCurrentVersionId === "string"
    ? expectedCurrentVersionId.trim()
    : "";
  if (!expectedVersionId || expectedVersionId !== shot.currentVersionId) {
    throw routeError("Shot version conflict", 409);
  }
  return board;
}

function exactApprovedReview(db, videoProject, board) {
  const reviews = collection(db, "storyboardReviews")
    .filter((review) => review.videoProjectId === videoProject.id
      && review.storyboardId === board.id);
  const manual = reviews.find((review) => review.reviewType === "manual"
    && PASS_DECISIONS.has(String(review.decision).toLowerCase())
    && review.storyboardRevision === board.revision
    && review.scriptVersionId === videoProject.currentScriptVersionId);
  if (manual) return manual;
  const aiJobs = collection(db, "jobs").filter((job) => job.type === "video.storyboard.review"
    && job.videoProjectId === videoProject.id && SUCCESSFUL_JOB_STATUSES.has(job.status)
    && job.result?.outcome === "pass" && job.payload?.context?.storyboardId === board.id
    && job.payload?.context?.storyboardRevision === board.revision
    && job.payload?.context?.scriptVersionId === videoProject.currentScriptVersionId);
  const aiJobIds = new Set(aiJobs.map((job) => job.id));
  const aiReview = reviews.find((review) => review.reviewType === "ai_auto"
    && review.decision === "pass"
    && review.storyboardRevision === board.revision
    && review.scriptVersionId === videoProject.currentScriptVersionId
    && aiJobIds.has(review.jobId));
  if (!aiReview) throw routeError("Storyboard approval is stale or missing", 409);
  return aiReview;
}

function currentShotVersions(db, videoProject, board) {
  return new Map(collection(db, "shots")
    .filter((shot) => shot.videoProjectId === videoProject.id && shot.storyboardId === board.id
      && shot.status !== "INACTIVE")
    .map((shot) => [shot.id, shot.currentVersionId]));
}

function knownShotVersion(db, videoProject, shotVersionId) {
  const version = collection(db, "shotVersions").find((item) => item.id === shotVersionId);
  if (!version) return null;
  const shot = collection(db, "shots").find((item) => item.id === version.shotId
    && item.videoProjectId === videoProject.id);
  return shot ? { shot, version } : null;
}

function strictlyEarlierRecord(candidate, current) {
  if (!candidate || !current || candidate.id === current.id) return false;
  if (Number.isSafeInteger(candidate.version) && Number.isSafeInteger(current.version)) {
    return candidate.version < current.version;
  }
  const candidateTime = new Date(candidate.createdAt || "").valueOf();
  const currentTime = new Date(current.createdAt || "").valueOf();
  return Number.isFinite(candidateTime) && Number.isFinite(currentTime) && candidateTime < currentTime;
}

function scriptIdentityClassification(db, videoProject, scriptVersionId) {
  const script = collection(db, "scriptVersions").find((item) => item.id === scriptVersionId
    && item.videoProjectId === videoProject.id);
  if (!script) return "invalid";
  if (script.id === videoProject.currentScriptVersionId) return "current";
  const current = collection(db, "scriptVersions").find((item) => item.id === videoProject.currentScriptVersionId
    && item.videoProjectId === videoProject.id);
  return strictlyEarlierRecord(script, current) ? "historical" : "invalid";
}

function shotVersionIdentityClassification(db, videoProject, shotVersionId) {
  const known = knownShotVersion(db, videoProject, shotVersionId);
  if (!known) return "invalid";
  if (known.shot.status !== "INACTIVE" && known.shot.currentVersionId === shotVersionId) return "current";
  const current = knownShotVersion(db, videoProject, known.shot.currentVersionId);
  return current && strictlyEarlierRecord(known.version, current.version) ? "historical" : "invalid";
}

function storyboardIdentityClassification(
  db,
  videoProject,
  board,
  storyboardId,
  hasRevision,
  revision
) {
  const knownBoard = collection(db, "storyboards").find((item) => item.id === storyboardId
    && item.videoProjectId === videoProject.id);
  if (!knownBoard || !Number.isSafeInteger(knownBoard.revision) || knownBoard.revision <= 0) return "invalid";
  const knownBoardIsHistorical = storyboardId !== board.id
    && (strictlyEarlierRecord(knownBoard, board)
      || (typeof knownBoard.scriptVersionId === "string"
        && scriptIdentityClassification(db, videoProject, knownBoard.scriptVersionId) === "historical"));
  if (!hasRevision) {
    if (storyboardId === board.id) return "none";
    return knownBoardIsHistorical ? "historical" : "invalid";
  }
  if (!Number.isSafeInteger(revision) || revision <= 0 || revision > knownBoard.revision) return "invalid";
  if (storyboardId === board.id) return revision === board.revision ? "current" : "historical";
  return knownBoardIsHistorical ? "historical" : "invalid";
}

function identityRecordClassification(db, record, videoProject, board) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return "none";
  const states = new Set();
  let invalid = false;
  const addShotVersion = (shotId, shotVersionId) => {
    if (typeof shotVersionId !== "string" || !shotVersionId) {
      invalid = true;
      return;
    }
    const known = knownShotVersion(db, videoProject, shotVersionId);
    if (!known || (typeof shotId === "string" && shotId && known.shot.id !== shotId)) {
      invalid = true;
      return;
    }
    const classification = shotVersionIdentityClassification(db, videoProject, shotVersionId);
    if (classification === "invalid") invalid = true;
    else states.add(classification);
  };

  if (Object.hasOwn(record, "scriptVersionId")) {
    if (typeof record.scriptVersionId !== "string" || !record.scriptVersionId) {
      invalid = true;
    } else {
      const classification = scriptIdentityClassification(db, videoProject, record.scriptVersionId);
      if (classification === "invalid") invalid = true;
      else states.add(classification);
    }
  }

  const hasStoryboardId = Object.hasOwn(record, "storyboardId");
  const hasStoryboardRevision = Object.hasOwn(record, "storyboardRevision");
  if (hasStoryboardId || hasStoryboardRevision) {
    const storyboardId = record.storyboardId;
    const revision = record.storyboardRevision;
    if (hasStoryboardRevision && (!Number.isSafeInteger(revision) || revision <= 0)) {
      invalid = true;
    } else if (!hasStoryboardId && hasStoryboardRevision) {
      invalid = true;
    } else if (typeof storyboardId !== "string" || !storyboardId) {
      invalid = true;
    } else {
      const classification = storyboardIdentityClassification(
        db, videoProject, board, storyboardId, hasStoryboardRevision, revision
      );
      if (classification === "invalid") invalid = true;
      else if (classification !== "none") states.add(classification);
    }
  }

  if (Object.hasOwn(record, "shotVersionId")) {
    addShotVersion(record.shotId, record.shotVersionId);
  }
  if (Array.isArray(record.shots)) {
    for (const item of record.shots) {
      if (item && typeof item === "object" && Object.hasOwn(item, "shotVersionId")) {
        addShotVersion(item.shotId, item.shotVersionId);
      }
    }
  }
  if (invalid || (states.has("current") && states.has("historical"))) return "invalid";
  if (states.has("current")) return "current";
  if (states.has("historical")) return "historical";
  return "none";
}

function durableJobIdentityRecords(db, job, videoProject) {
  const records = [job, job.payload, job.result];
  let invalidAssociation = Object.hasOwn(job, "providerResultCheckpoints")
    && !Array.isArray(job.providerResultCheckpoints);
  const checkpoints = Array.isArray(job.providerResultCheckpoints)
    ? job.providerResultCheckpoints
    : [];
  for (const checkpoint of checkpoints) {
    if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
      invalidAssociation = true;
      continue;
    }
    records.push(checkpoint, checkpoint.domainResult, checkpoint.result, checkpoint.output);
  }

  const linkedLogs = collection(db, "aiExecutionLogs")
    .filter((log) => log?.workflowRunId === job.id);
  const invocationIds = new Set();
  for (const log of linkedLogs) {
    if ((log.projectId && log.projectId !== videoProject.projectId)
      || typeof log.invocationId !== "string" || !log.invocationId) {
      invalidAssociation = true;
      continue;
    }
    invocationIds.add(log.invocationId);
    records.push(log.outputSnapshot);
  }
  for (const usage of collection(db, "characterUsageLogs")
    .filter((item) => item?.workflowRunId === job.id)) {
    if ((usage.consumerProjectId && usage.consumerProjectId !== videoProject.projectId)
      || typeof usage.invocationId !== "string" || !usage.invocationId) {
      invalidAssociation = true;
      continue;
    }
    invocationIds.add(usage.invocationId);
  }
  for (const checkpoint of checkpoints) {
    if (typeof checkpoint?.invocationId === "string" && checkpoint.invocationId) {
      invocationIds.add(checkpoint.invocationId);
    }
  }
  if (typeof job.invocationId === "string" && job.invocationId) invocationIds.add(job.invocationId);

  for (const script of collection(db, "scriptVersions")) {
    if (script.videoProjectId === videoProject.id && invocationIds.has(script.producerInvocationId)) {
      records.push({ scriptVersionId: script.id });
    }
  }
  for (const version of collection(db, "shotVersions")) {
    if (invocationIds.has(version.metadata?.producerInvocationId)) {
      const known = knownShotVersion(db, videoProject, version.id);
      if (known) records.push({ shotId: known.shot.id, shotVersionId: version.id });
    }
  }
  for (const review of collection(db, "storyboardReviews")) {
    if (review.videoProjectId === videoProject.id
      && (review.jobId === job.id || invocationIds.has(review.invocationId))) {
      records.push({
        scriptVersionId: review.scriptVersionId,
        storyboardId: review.storyboardId,
        storyboardRevision: review.storyboardRevision
      });
    }
  }
  for (const candidate of collection(db, "assetCandidates")) {
    if (candidate.videoProjectId === videoProject.id && invocationIds.has(candidate.rankedByInvocationId)) {
      records.push({ shotId: candidate.shotId, shotVersionId: candidate.shotVersionId });
    }
  }
  return { records, invalidAssociation };
}

function durableRecordReferencesVideo(db, record, videoProject, seen = new Set()) {
  if (!record || typeof record !== "object" || seen.has(record)) return false;
  seen.add(record);
  if (Array.isArray(record)) {
    return record.some((item) => durableRecordReferencesVideo(db, item, videoProject, seen));
  }
  if (record.videoProjectId === videoProject.id) return true;
  if (typeof record.scriptVersionId === "string" && collection(db, "scriptVersions")
    .some((item) => item.id === record.scriptVersionId && item.videoProjectId === videoProject.id)) return true;
  if (typeof record.storyboardId === "string" && collection(db, "storyboards")
    .some((item) => item.id === record.storyboardId && item.videoProjectId === videoProject.id)) return true;
  if (typeof record.shotId === "string" && collection(db, "shots")
    .some((item) => item.id === record.shotId && item.videoProjectId === videoProject.id)) return true;
  if (typeof record.shotVersionId === "string" && knownShotVersion(db, videoProject, record.shotVersionId)) {
    return true;
  }
  return Object.values(record)
    .some((nested) => durableRecordReferencesVideo(db, nested, videoProject, seen));
}

function foreignJobOwnershipConflict(db, records, job, seen = new Set()) {
  const artifactVideoProjectId = (key, value) => {
    if (typeof value !== "string" || !value) return null;
    if (key === "scriptVersionId") {
      return collection(db, "scriptVersions").find((item) => item.id === value)?.videoProjectId || null;
    }
    if (key === "storyboardId") {
      return collection(db, "storyboards").find((item) => item.id === value)?.videoProjectId || null;
    }
    if (key === "shotId") {
      return collection(db, "shots").find((item) => item.id === value)?.videoProjectId || null;
    }
    if (key === "shotVersionId") {
      const version = collection(db, "shotVersions").find((item) => item.id === value);
      return version
        ? collection(db, "shots").find((item) => item.id === version.shotId)?.videoProjectId || null
        : null;
    }
    return null;
  };
  const inspect = (record) => {
    if (!record || typeof record !== "object" || seen.has(record)) return false;
    seen.add(record);
    if (Array.isArray(record)) return record.some(inspect);
    for (const [key, value] of Object.entries(record)) {
      if ((key === "projectId" || key === "consumerProjectId")
        && typeof value === "string" && value && value !== job.projectId) return true;
      if (key === "videoProjectId"
        && typeof value === "string" && value && value !== job.videoProjectId) return true;
      const artifactOwner = artifactVideoProjectId(key, value);
      if (artifactOwner && artifactOwner !== job.videoProjectId) return true;
      if (value && typeof value === "object" && inspect(value)) return true;
    }
    return false;
  };
  return records.some(inspect);
}

function foreignJobAssociationRecords(db, job, videoProject) {
  const records = [job, job.payload, job.result];
  const invocationIds = new Set();
  if (typeof job.invocationId === "string" && job.invocationId) invocationIds.add(job.invocationId);
  for (const checkpoint of Array.isArray(job.providerResultCheckpoints)
    ? job.providerResultCheckpoints
    : []) {
    records.push(checkpoint, checkpoint?.domainResult, checkpoint?.result, checkpoint?.output);
    if (typeof checkpoint?.invocationId === "string" && checkpoint.invocationId) {
      invocationIds.add(checkpoint.invocationId);
    }
  }
  for (const log of collection(db, "aiExecutionLogs").filter((item) => item?.workflowRunId === job.id)) {
    records.push(log, log.outputSnapshot);
    if (typeof log.invocationId === "string" && log.invocationId) invocationIds.add(log.invocationId);
  }
  for (const usage of collection(db, "characterUsageLogs").filter((item) => item?.workflowRunId === job.id)) {
    records.push(usage);
    if (typeof usage.invocationId === "string" && usage.invocationId) invocationIds.add(usage.invocationId);
  }
  for (const script of collection(db, "scriptVersions")) {
    if (script.videoProjectId === videoProject.id && invocationIds.has(script.producerInvocationId)) {
      records.push({ scriptVersionId: script.id });
    }
  }
  for (const version of collection(db, "shotVersions")) {
    if (!invocationIds.has(version.metadata?.producerInvocationId)) continue;
    const known = knownShotVersion(db, videoProject, version.id);
    if (known) records.push({ shotId: known.shot.id, shotVersionId: version.id });
  }
  for (const review of collection(db, "storyboardReviews")) {
    if (review.videoProjectId === videoProject.id
      && (review.jobId === job.id || invocationIds.has(review.invocationId))) {
      records.push({
        scriptVersionId: review.scriptVersionId,
        storyboardId: review.storyboardId,
        storyboardRevision: review.storyboardRevision
      });
    }
  }
  for (const candidate of collection(db, "assetCandidates")) {
    if (candidate.videoProjectId === videoProject.id && invocationIds.has(candidate.rankedByInvocationId)) {
      records.push({ shotId: candidate.shotId, shotVersionId: candidate.shotVersionId });
    }
  }
  return records;
}

function authoritativelyForeignJob(db, job, videoProject) {
  const snapshot = job.payload?.context;
  const completeId = (value) => typeof value === "string" && Boolean(value.trim());
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)
    || !completeId(job.projectId) || !completeId(job.videoProjectId)
    || !completeId(snapshot.projectId) || !completeId(snapshot.videoProjectId)) return false;
  if (job.projectId !== snapshot.projectId || job.videoProjectId !== snapshot.videoProjectId) return false;
  if (job.videoProjectId === videoProject.id) return false;
  const authoritativeVideo = collection(db, "videoProjects")
    .find((item) => item.id === job.videoProjectId);
  if (authoritativeVideo && authoritativeVideo.projectId !== job.projectId) return false;
  if (!authoritativeVideo && job.projectId === videoProject.projectId) return false;
  const records = foreignJobAssociationRecords(db, job, videoProject);
  if (foreignJobOwnershipConflict(db, records, job)) return false;
  return !records.some((record) => durableRecordReferencesVideo(db, record, videoProject));
}

function completeHistoricalDurableIdentity(db, records, videoProject, board) {
  let hasHistoricalScript = false;
  let hasHistoricalBoardOrShot = false;
  const inspect = (record) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) return;
    if (typeof record.scriptVersionId === "string"
      && scriptIdentityClassification(db, videoProject, record.scriptVersionId) === "historical") {
      hasHistoricalScript = true;
    }
    if (typeof record.storyboardId === "string"
      && Object.hasOwn(record, "storyboardRevision")
      && storyboardIdentityClassification(
        db,
        videoProject,
        board,
        record.storyboardId,
        Object.hasOwn(record, "storyboardRevision"),
        record.storyboardRevision
      ) === "historical") {
      hasHistoricalBoardOrShot = true;
    }
    if (typeof record.shotVersionId === "string"
      && shotVersionIdentityClassification(db, videoProject, record.shotVersionId) === "historical") {
      hasHistoricalBoardOrShot = true;
    }
    if (Array.isArray(record.shots)) record.shots.forEach(inspect);
  };
  records.forEach(inspect);
  return hasHistoricalScript && hasHistoricalBoardOrShot;
}

function durableIdentityConflict(db, records, videoProject) {
  const scriptIds = new Set();
  const storyboardIds = new Set();
  const revisionsByStoryboard = new Map();
  const versionsByShot = new Map();
  const inspect = (record) => {
    if (!record || typeof record !== "object") return;
    if (Array.isArray(record)) {
      record.forEach(inspect);
      return;
    }
    if (typeof record.scriptVersionId === "string" && record.scriptVersionId) {
      scriptIds.add(record.scriptVersionId);
    }
    if (typeof record.storyboardId === "string" && record.storyboardId) {
      storyboardIds.add(record.storyboardId);
      if (Number.isSafeInteger(record.storyboardRevision)) {
        const revisions = revisionsByStoryboard.get(record.storyboardId) || new Set();
        revisions.add(record.storyboardRevision);
        revisionsByStoryboard.set(record.storyboardId, revisions);
      }
    }
    if (typeof record.shotVersionId === "string" && record.shotVersionId) {
      const known = knownShotVersion(db, videoProject, record.shotVersionId);
      const shotId = typeof record.shotId === "string" && record.shotId
        ? record.shotId
        : known?.shot.id;
      if (shotId) {
        const versions = versionsByShot.get(shotId) || new Set();
        versions.add(record.shotVersionId);
        versionsByShot.set(shotId, versions);
      }
    }
    if (Array.isArray(record.shots)) record.shots.forEach(inspect);
  };
  records.forEach(inspect);
  if (scriptIds.size > 1 || storyboardIds.size > 1
    || [...revisionsByStoryboard.values()].some((revisions) => revisions.size > 1)
    || [...versionsByShot.values()].some((versions) => versions.size > 1)) return true;
  if (scriptIds.size === 1 && storyboardIds.size === 1) {
    const storyboardId = [...storyboardIds][0];
    const knownBoard = collection(db, "storyboards").find((item) => item.id === storyboardId
      && item.videoProjectId === videoProject.id);
    if (knownBoard?.scriptVersionId && knownBoard.scriptVersionId !== [...scriptIds][0]) return true;
  }
  return false;
}

function classifyDurableJobIdentity(db, job, videoProject, board) {
  const { records, invalidAssociation } = durableJobIdentityRecords(db, job, videoProject);
  if (invalidAssociation || durableIdentityConflict(db, records, videoProject)) {
    return { classification: "invalid", completeHistorical: false };
  }
  const states = new Set(records.map((record) => (
    identityRecordClassification(db, record, videoProject, board)
  )).filter((state) => state !== "none"));
  if (states.has("invalid") || (states.has("current") && states.has("historical"))) {
    return { classification: "invalid", completeHistorical: false };
  }
  if (states.has("current")) return { classification: "current", completeHistorical: false };
  if (states.has("historical")) {
    return {
      classification: "historical",
      completeHistorical: completeHistoricalDurableIdentity(db, records, videoProject, board)
    };
  }
  return { classification: "none", completeHistorical: false };
}

function classifySnapshotShotInputs(db, job, videoProject, board, snapshot, baseClassification) {
  const currentVersions = currentShotVersions(db, videoProject, board);
  const validatePair = (item) => {
    if (!item || typeof item.shotId !== "string" || !item.shotId
      || typeof item.shotVersionId !== "string" || !item.shotVersionId) return null;
    const known = knownShotVersion(db, videoProject, item.shotVersionId);
    return known && known.shot.id === item.shotId ? known : null;
  };
  if (job.type === "video.shot.regenerate") {
    const known = validatePair(snapshot);
    if (!known) return "invalid";
    if (baseClassification === "current") {
      return known.shot.status !== "INACTIVE"
        && currentVersions.get(known.shot.id) === known.version.id
        ? "current"
        : "invalid";
    }
    return baseClassification;
  }
  if (["video.storyboard.generate", "video.storyboard.review", "video.assets.plan"].includes(job.type)) {
    if (!Array.isArray(snapshot.shotVersionIds)) return "invalid";
    if (!snapshot.shotVersionIds.length) {
      return job.type === "video.storyboard.generate" && snapshot.storyboardId === null
        ? baseClassification
        : "invalid";
    }
    const supplied = new Map();
    for (const item of snapshot.shotVersionIds) {
      if (!validatePair(item) || supplied.has(item.shotId)) return "invalid";
      supplied.set(item.shotId, item.shotVersionId);
    }
    if (baseClassification === "current") {
      const exact = supplied.size === currentVersions.size
        && [...currentVersions].every(([shotId, versionId]) => supplied.get(shotId) === versionId);
      return exact ? "current" : "invalid";
    }
  }
  return baseClassification;
}

function classifyJobSnapshot(db, job, videoProject, board) {
  const snapshot = job.payload?.context;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return "invalid";
  if (snapshot.projectId !== videoProject.projectId || snapshot.videoProjectId !== videoProject.id) {
    return "invalid";
  }

  let classification = "current";
  if (job.type === "video.script.generate" && snapshot.scriptVersionId === null) {
    classification = "undetermined";
  } else if (typeof snapshot.scriptVersionId !== "string" || !snapshot.scriptVersionId) {
    return "invalid";
  } else {
    const scriptClassification = scriptIdentityClassification(db, videoProject, snapshot.scriptVersionId);
    if (scriptClassification === "invalid") return "invalid";
    if (scriptClassification === "historical") classification = "historical";
  }

  const allowsEmptyBoard = ["video.script.generate", "video.storyboard.generate"].includes(job.type);
  if (snapshot.storyboardId === null && snapshot.storyboardRevision === null && allowsEmptyBoard) {
    if (job.type === "video.storyboard.generate" && classification === "current") {
      classification = "historical";
    }
  } else {
    if (typeof snapshot.storyboardId !== "string" || !snapshot.storyboardId
      || !Number.isSafeInteger(snapshot.storyboardRevision) || snapshot.storyboardRevision <= 0) {
      return "invalid";
    }
    const snapshotBoard = collection(db, "storyboards").find((item) => item.id === snapshot.storyboardId
      && item.videoProjectId === videoProject.id);
    if (!snapshotBoard) return "invalid";
    if (snapshot.storyboardId !== board.id) {
      if (snapshot.storyboardRevision > snapshotBoard.revision
        || (snapshotBoard.scriptVersionId && snapshotBoard.scriptVersionId !== snapshot.scriptVersionId)) {
        return "invalid";
      }
      classification = "historical";
    } else if (snapshot.storyboardRevision < board.revision) {
      classification = "historical";
    } else if (snapshot.storyboardRevision > board.revision) {
      return "invalid";
    } else if (classification === "historical") {
      return "invalid";
    }
  }
  return classifySnapshotShotInputs(db, job, videoProject, board, snapshot, classification);
}

function classifyJobAuthority(db, job, videoProject, board) {
  if (job.projectId !== videoProject.projectId || job.videoProjectId !== videoProject.id) {
    return "invalid";
  }
  const durable = classifyDurableJobIdentity(db, job, videoProject, board);
  const snapshotClassification = classifyJobSnapshot(db, job, videoProject, board);
  if (durable.classification === "invalid") return "invalid";
  if (snapshotClassification === "invalid") {
    return durable.classification === "historical" && durable.completeHistorical
      ? "historical"
      : "invalid";
  }
  if (durable.classification === "current") return "current";
  if (durable.classification === "historical") {
    return snapshotClassification === "current" ? "invalid" : "historical";
  }
  return snapshotClassification === "undetermined" ? "invalid" : snapshotClassification;
}

function currentFactSourceIds(db, projectId) {
  return collection(db, "consumerFactSources")
    .filter((item) => item.projectId === projectId && isEnabledStatus(item.status, { missingIsEnabled: true }))
    .map((item) => item.id);
}

function validateBinding(db, videoProject, binding, now) {
  let access;
  try {
    access = resolveCharacterAccess(db, {
      consumerProjectId: videoProject.projectId,
      consumerAccountId: videoProject.platformAccountId,
      characterId: binding.characterId,
      now
    });
  } catch {
    throw routeError("Character authorization is no longer current", 409);
  }
  if (binding.promptVersionId !== access.promptVersion.id
    || binding.accessSource !== access.source
    || (binding.grantId || null) !== (access.grant?.id || null)) {
    throw routeError("Character authorization snapshot changed", 409);
  }
  return binding.characterId;
}

function validateBindings(db, videoProject, value, now) {
  const bindings = Array.isArray(value) ? value : [];
  if (!bindings.length || bindings.some((binding) => !binding
    || typeof binding !== "object" || Array.isArray(binding)
    || typeof binding.role !== "string" || typeof binding.characterId !== "string")) {
    throw routeError("Shot character bindings are missing or invalid", 409);
  }
  if (new Set(bindings.map((binding) => binding.role)).size !== bindings.length
    || new Set(bindings.map((binding) => binding.characterId)).size !== bindings.length) {
    throw routeError("Shot character bindings contain duplicates", 409);
  }
  const primary = bindings.filter((binding) => binding.role === "primary");
  if (primary.length !== 1 || primary[0].characterId !== videoProject.primaryCharacterId) {
    throw routeError("Shot primary character binding is invalid", 409);
  }
  return bindings.map((binding) => validateBinding(db, videoProject, binding, now));
}

function validateStoryboardForReview(db, videoProject, board, now = new Date()) {
  if (videoProject.status !== "STORYBOARD_REVIEW") {
    throw routeError("Video project is not awaiting storyboard review", 409);
  }
  try {
    getVideoProject(db, videoProject.projectId, videoProject.id);
  } catch {
    throw routeError("Video project account, workflow, or primary character authorization changed", 409);
  }
  if (!board || board.scriptVersionId !== videoProject.currentScriptVersionId) {
    throw routeError("Storyboard script version is stale", 409);
  }
  const shots = collection(db, "shots").filter((shot) => shot.videoProjectId === videoProject.id
    && shot.storyboardId === board.id && shot.status !== "INACTIVE");
  if (!shots.length) throw routeError("Storyboard has no active shots", 409);
  for (const shot of shots) {
    if (shot.status === "AUTHORIZATION_REQUIRED") {
      throw routeError("Shot character authorization is required", 409);
    }
    const version = collection(db, "shotVersions")
      .find((item) => item.id === shot.currentVersionId && item.shotId === shot.id);
    if (!version) throw routeError("Current immutable shot version is missing", 409);
    validateShotRoute(version, {
      consumerFactSourceIds: currentFactSourceIds(db, videoProject.projectId)
    });
    validateBindings(db, videoProject, version.characterBindings, now);
  }
}

function validateRequirement(requirement, videoProject, board, shot, version, characterIds) {
  if (!requirement || requirement.status !== "required"
    || requirement.videoProjectId !== videoProject.id || requirement.storyboardId !== board.id
    || requirement.shotId !== shot.id || requirement.shotVersionId !== version.id
    || requirement.scriptVersionId !== videoProject.currentScriptVersionId
    || requirement.route !== version.visualType || requirement.aspectRatio !== videoProject.aspectRatio
    || requirement.durationSeconds !== version.durationSeconds) {
    throw routeError("Asset requirement sheet is stale or invalid", 409);
  }
  const requirementCharacters = Array.isArray(requirement.characterIds)
    ? [...new Set(requirement.characterIds)].sort()
    : [];
  if (JSON.stringify(requirementCharacters) !== JSON.stringify([...characterIds].sort())) {
    throw routeError("Asset requirement character authorization changed", 409);
  }
  if (blockingValue(requirement)) throw routeError("Asset requirement needs validation", 409);
  return {
    requirementSheetId: requirement.id,
    compatibilityState: "validated"
  };
}

function validateConfirmedAsset(db, videoProject, board, shot, version, confirmation, now) {
  if (!confirmation || confirmation.status !== "confirmed"
    || confirmation.videoProjectId !== videoProject.id || confirmation.storyboardId !== board.id
    || confirmation.shotId !== shot.id || confirmation.shotVersionId !== version.id) {
    throw routeError("Asset confirmation is stale or missing", 409);
  }
  const currentCandidate = collection(db, "assetCandidates")
    .find((candidate) => candidate.id === confirmation.candidateId
      && candidate.videoProjectId === videoProject.id && candidate.storyboardId === board.id
      && candidate.shotId === shot.id && candidate.shotVersionId === version.id
      && candidate.status === "active" && candidate.confirmationStatus === "confirmed");
  if (!currentCandidate || blockingValue(currentCandidate)) {
    throw routeError("Asset candidate needs validation or reconfirmation", 409);
  }
  const probe = structuredClone(db);
  let offered;
  try {
    offered = discoverAssetCandidates(
      probe,
      { projectId: videoProject.projectId, videoProjectId: videoProject.id },
      shot.id,
      now
    );
  } catch {
    throw routeError("Asset authorization is no longer current", 409);
  }
  if (!offered.some((candidate) => candidate.id === currentCandidate.id
    && candidate.assetId === confirmation.assetId
    && candidate.assetVersion === confirmation.assetVersion
    && candidate.assetSource === confirmation.assetSource)) {
    throw routeError("Asset candidate identity or authorization changed", 409);
  }
  return {
    assetSource: confirmation.assetSource,
    assetId: confirmation.assetId,
    assetVersion: confirmation.assetVersion,
    compatibilityState: "validated"
  };
}

function buildReadyForVideoManifest(db, inputContext = {}) {
  const projectId = requiredText(inputContext.projectId, "projectId");
  const videoProjectId = requiredText(inputContext.videoProjectId || inputContext.id, "videoProjectId");
  const project = collection(db, "projects").find((item) => item.id === projectId);
  if (!isUsableProject(project)) throw routeError("Consumer project is not active", 409);
  const videoProject = rawVideoProject(db, projectId, videoProjectId);
  const requireFinalizedReadiness = inputContext.requireFinalizedReadiness === true;
  if (requireFinalizedReadiness && (videoProject.status !== "READY_FOR_VIDEO"
    || !videoProject.readyForVideo
    || typeof videoProject.readyForVideo.stateHash !== "string"
    || !videoProject.readyForVideo.stateHash
    || !videoProject.readyForVideo.snapshot)) {
    throw routeError("Video project has not been finalized for video", 409);
  }
  if (!["ASSET_REVIEW", "READY_FOR_VIDEO"].includes(videoProject.status)) {
    throw routeError("Video project is not ready to finalize", 409);
  }
  if (blockingValue(videoProject)) throw routeError("Video project needs validation", 409);
  const account = collection(db, "platformAccounts").find((item) => item.id === videoProject.platformAccountId
    && item.projectId === projectId && isEnabledStatus(item.status));
  if (!account || account.platform !== videoProject.platform) {
    throw routeError("Consumer account authorization is no longer current", 409);
  }
  if (videoProject.workflowId) {
    let workflow;
    try {
      workflow = workflowForAccount(
        db,
        projectId,
        videoProject.workflowId,
        account.id,
        account.platform
      );
    } catch {
      throw routeError("Video workflow binding is no longer current", 409);
    }
    if (!workflow || !isEnabledStatus(workflow.status, { missingIsEnabled: true })) {
      throw routeError("Video workflow binding is no longer current", 409);
    }
  }
  const validationNow = inputContext.now instanceof Date
    ? new Date(inputContext.now.valueOf())
    : new Date(inputContext.now || Date.now());
  if (Number.isNaN(validationNow.valueOf())) throw routeError("Current validation time is invalid", 409);
  try {
    resolveCharacterAccess(db, {
      consumerProjectId: projectId,
      consumerAccountId: account.id,
      characterId: videoProject.primaryCharacterId,
      now: validationNow
    });
  } catch {
    throw routeError("Primary character authorization is no longer current", 409);
  }
  const script = collection(db, "scriptVersions").find((item) => item.id === videoProject.currentScriptVersionId
    && item.videoProjectId === videoProject.id && Number.isSafeInteger(item.version) && item.version > 0);
  if (!script) throw routeError("Confirmed script version is missing or invalid", 409);
  if (blockingValue(script)) throw routeError("Confirmed script needs validation", 409);
  const board = collection(db, "storyboards").find((item) => item.id === videoProject.storyboardId
    && item.videoProjectId === videoProject.id && item.scriptVersionId === script.id
    && Number.isSafeInteger(item.revision) && item.revision > 0);
  if (!board) throw routeError("Current storyboard is stale or invalid", 409);
  if (blockingValue(board)) throw routeError("Current storyboard needs validation", 409);
  const review = exactApprovedReview(db, videoProject, board);
  if (blockingValue(review)) throw routeError("Current storyboard review is blocking", 409);
  const classifiedJobs = collection(db, "jobs")
    .filter((job) => STORYBOARD_JOB_TYPE_SET.has(job.type)
      && !authoritativelyForeignJob(db, job, videoProject))
    .map((job) => ({ job, classification: classifyJobAuthority(db, job, videoProject, board) }));
  if (classifiedJobs.some(({ classification }) => classification === "invalid")) {
    throw routeError("Storyboard job identity or snapshot is invalid", 409);
  }
  if (classifiedJobs.some(({ job, classification }) => classification === "current"
    && !SUCCESSFUL_JOB_STATUSES.has(job.status))) {
    throw routeError("An incomplete storyboard job blocks finalization", 409);
  }

  const shots = collection(db, "shots")
    .filter((shot) => shot.videoProjectId === videoProject.id && shot.storyboardId === board.id
      && shot.status !== "INACTIVE")
    .sort((left, right) => Number(left.sequence) - Number(right.sequence));
  if (!shots.length || new Set(shots.map((shot) => shot.sequence)).size !== shots.length) {
    throw routeError("Active storyboard shots are missing or unordered", 409);
  }
  const verifiedAt = videoProject.readyForVideo?.authorizationVerifiedAt
    || inputContext.authorizationVerifiedAt
    || (inputContext.now instanceof Date ? inputContext.now.toISOString() : inputContext.now)
    || new Date().toISOString();
  if (Number.isNaN(new Date(verifiedAt).valueOf())) throw routeError("Authorization verification time is invalid", 409);
  const now = validationNow;
  let totalDurationSeconds = 0;
  const manifestShots = shots.map((shot) => {
    if (shot.status === "AUTHORIZATION_REQUIRED"
      || normalizedStateMarker(shot.assetConfirmationStatus) === "needs_reconfirmation"
      || blockingValue(shot)) {
      throw routeError("Shot authorization or asset confirmation is blocking", 409);
    }
    const version = collection(db, "shotVersions")
      .find((item) => item.id === shot.currentVersionId && item.shotId === shot.id
        && Number.isSafeInteger(item.version) && item.version > 0);
    if (!version) throw routeError("Current immutable shot version is missing", 409);
    if (blockingValue(version)) throw routeError("Current shot version needs validation", 409);
    validateShotRoute(version, { consumerFactSourceIds: currentFactSourceIds(db, projectId) });
    totalDurationSeconds += version.durationSeconds;
    const characterIds = validateBindings(db, videoProject, version.characterBindings, now);
    const currentCandidates = collection(db, "assetCandidates")
      .filter((item) => item.videoProjectId === videoProject.id && item.storyboardId === board.id
        && item.shotId === shot.id && item.shotVersionId === version.id);
    const currentConfirmations = collection(db, "assetConfirmations")
      .filter((item) => item.videoProjectId === videoProject.id && item.storyboardId === board.id
        && item.shotId === shot.id && item.shotVersionId === version.id);
    if (currentCandidates.some(blockingValue) || currentConfirmations.some(blockingValue)) {
      throw routeError("Asset candidate needs validation or reconfirmation", 409);
    }
    const confirmed = currentConfirmations.filter((item) => item.status === "confirmed");
    if (confirmed.length > 1) throw routeError("A shot has multiple confirmed assets", 409);
    const currentRequirements = collection(db, "assetRequirements")
      .filter((item) => item.videoProjectId === videoProject.id && item.storyboardId === board.id
        && item.shotId === shot.id && item.shotVersionId === version.id);
    if (currentRequirements.some(blockingValue)) {
      throw routeError("Asset requirement needs validation or reconfirmation", 409);
    }
    const requirements = currentRequirements.filter((item) => item.status === "required");
    if (!confirmed.length && requirements.length !== 1) {
      throw routeError("A confirmed asset or one requirement sheet is required", 409);
    }
    const routedRequirement = { visualType: version.visualType };
    const material = confirmed.length
      ? { asset: validateConfirmedAsset(db, videoProject, board, shot, version, confirmed[0], now) }
      : { requirement: validateRequirement(requirements[0], videoProject, board, shot, version, characterIds) };
    return {
      shotId: shot.id,
      shotVersionId: version.id,
      visualType: version.visualType,
      durationSeconds: version.durationSeconds,
      characterIds,
      routedRequirement,
      ...material
    };
  });
  if (totalDurationSeconds < 15 || totalDurationSeconds > 180) {
    throw routeError("Storyboard duration must be from 15 through 180 seconds", 409);
  }
  const tolerance = Math.max(1, videoProject.targetDurationSeconds * 0.1);
  if (Math.abs(totalDurationSeconds - videoProject.targetDurationSeconds) > tolerance) {
    throw routeError("Storyboard duration is outside the target tolerance", 409);
  }
  const manifest = {
    videoProjectId: videoProject.id,
    consumer: { projectId, accountId: account.id, platform: account.platform },
    scriptVersionId: script.id,
    storyboard: { id: board.id, revision: board.revision, reviewId: review.id },
    shots: manifestShots,
    totalDurationSeconds,
    authorizationVerifiedAt: verifiedAt
  };
  if (!inputContext.ignoreStoredReadiness && videoProject.readyForVideo?.stateHash) {
    const currentSnapshot = readinessSnapshot(manifest);
    if (stateHash(videoProject, manifest) !== videoProject.readyForVideo.stateHash
      || (requireFinalizedReadiness
        && JSON.stringify(currentSnapshot) !== JSON.stringify(videoProject.readyForVideo.snapshot))) {
      throw routeError("READY_FOR_VIDEO state was invalidated by an upstream change", 409);
    }
  }
  return deepFreeze(structuredClone(manifest));
}

function findShotVideoProject(db, projectId, shotId, requestedVideoProjectId) {
  const shot = collection(db, "shots").find((item) => item.id === shotId);
  if (!shot) throw routeError("Shot not found", 404);
  const videoProjectId = requestedVideoProjectId || shot.videoProjectId;
  const videoProject = rawVideoProject(db, projectId, videoProjectId);
  if (shot.videoProjectId !== videoProject.id || shot.storyboardId !== videoProject.storyboardId) {
    throw routeError("Shot not found", 404);
  }
  return { shot, videoProject };
}

function currentVideoScope(db, projectId, videoProjectId, shotId, body = {}, requireConcurrency = false) {
  const videoProject = rawVideoProject(db, projectId, videoProjectId);
  if (body.accountId !== undefined && body.accountId !== null
    && videoProject.platformAccountId !== body.accountId) {
    throw routeError("Video project not found", 404);
  }
  const board = collection(db, "storyboards").find((item) => item.id === videoProject.storyboardId
    && item.videoProjectId === videoProject.id);
  const shot = collection(db, "shots").find((item) => item.id === shotId
    && item.videoProjectId === videoProject.id && item.storyboardId === board?.id && item.status !== "INACTIVE");
  const version = shot && collection(db, "shotVersions").find((item) => item.id === shot.currentVersionId && item.shotId === shot.id);
  if (!board || !shot || !version) throw routeError("Shot not found", 404);
  if (requireConcurrency && (Number(body.expectedRevision) !== board.revision
    || body.expectedShotVersionId !== shot.currentVersionId)) throw routeError("Storyboard or shot version conflict", 409);
  return { videoProject, board, shot, version };
}

function effectiveSeedanceModel(db, scope) {
  const workflow = collection(db, "workflows").find((item) => item.id === scope.videoProject.workflowId
    && item.projectId === scope.videoProject.projectId && isEnabledStatus(item.status));
  let resolved;
  try {
    resolved = resolveModelConfig(db, {
      projectId: scope.videoProject.projectId, accountId: scope.videoProject.platformAccountId,
      nodeKey: "video_generate", taskType: "video_generate", capability: "video_generation",
      nodeConfig: workflow?.nodeAiConfig?.video_generate || {}, production: true
    });
  } catch {
    throw routeError("Seedance video model is not configured", 409);
  }
  if (resolved.fallbackModel) throw routeError("Video generation fallback is not allowed", 409);
  const model = validateProductionModelSelection(db, resolved.primaryModel.id, "video_generation");
  if (String(model.provider || "").trim().toLowerCase() !== "seedance") {
    throw routeError("Seedance video model is not configured", 409);
  }
  const activeRoute = collection(db, "modelRoutes").some((route) => route.taskType === "video_generate"
    && route.capability === "video_generation" && route.modelId === model.id
    && isEnabledStatus(route.status));
  if (!activeRoute) throw routeError("Seedance video model is not configured", 409);
  return model;
}

function validateVideoGenerationMaterials(db, videoProject, board, shot, version, now) {
  validateBindings(db, videoProject, version.characterBindings, now);
  const candidates = collection(db, "assetCandidates").filter((item) => item.videoProjectId === videoProject.id
    && item.storyboardId === board.id && item.shotId === shot.id && item.shotVersionId === version.id);
  const confirmations = collection(db, "assetConfirmations").filter((item) => item.videoProjectId === videoProject.id
    && item.storyboardId === board.id && item.shotId === shot.id && item.shotVersionId === version.id);
  if (candidates.some(blockingValue) || confirmations.some(blockingValue)) {
    throw routeError("Asset candidate needs validation or reconfirmation", 409);
  }
  const confirmed = confirmations.filter((item) => item.status === "confirmed");
  if (confirmed.length > 1) throw routeError("A shot has multiple confirmed assets", 409);
  if (confirmed.length === 1) validateConfirmedAsset(db, videoProject, board, shot, version, confirmed[0], now);
}

function videoGenerationReadiness(db, videoProject, shot, user, dependencies) {
  const result = { ready: false, model: "Seedance 2.0" };
  if (dependencies.videoGenerationReady !== true) return result;
  try {
    liveOperator(db, user, videoProject);
    const board = collection(db, "storyboards").find((item) => item.id === videoProject.storyboardId
      && item.videoProjectId === videoProject.id);
    if (!board) return result;
    if (!shot || shot.storyboardId !== board.id || shot.videoProjectId !== videoProject.id
      || shot.status === "INACTIVE") return result;
    const version = collection(db, "shotVersions").find((item) => item.id === shot.currentVersionId
      && item.shotId === shot.id);
    if (version?.visualType !== "ai_video") return result;
    effectiveSeedanceModel(db, { videoProject, board, shot, version });
    const now = new Date().toISOString();
    validateVideoGenerationMaterials(db, videoProject, board, shot, version, now);
    return { ready: true, model: "Seedance 2.0" };
  } catch {
    return result;
  }
}

function shotGenerationInput(db, scope, actor, model) {
  if (scope.version.visualType !== "ai_video") throw routeError("Shot does not use AI video", 409);
  const characterIds = [...new Set((scope.version.characterBindings || []).map((item) => item?.characterId).filter(Boolean))];
  const referenceAssetIds = collection(db, "assetConfirmations")
    .filter((item) => item.projectId === scope.videoProject.projectId
      && item.videoProjectId === scope.videoProject.id && item.shotId === scope.shot.id
      && item.shotVersionId === scope.version.id && item.status === "confirmed")
    .map((item) => item.assetId).filter(Boolean);
  const prompt = [scope.version.scene, scope.version.description, scope.version.action,
    scope.version.camera?.movement || scope.version.camera, scope.version.style, scope.version.lighting]
    .filter((item) => typeof item === "string" && item.trim()).join(". ").slice(0, 12000);
  if (!prompt) throw routeError("Current shot has no generation instructions", 409);
  return {
    projectId: scope.videoProject.projectId, accountId: scope.videoProject.platformAccountId,
    videoProjectId: scope.videoProject.id, storyboardId: scope.board.id,
    shotId: scope.shot.id, shotVersionId: scope.version.id, modelId: model.id,
    prompt, aspectRatio: scope.videoProject.aspectRatio,
    durationSeconds: Math.max(1, Math.min(30, Math.round(Number(scope.version.durationSeconds) || 1))),
    resolution: "1080p", watermark: false, characterIds, referenceAssetIds
  };
}

async function routeStoryboardRequest(req, res, cors, user, url, dependencies = {}) {
  const readDatabaseFn = dependencies.readDatabase || readDatabase;
  const transactionFn = dependencies.transaction || transaction;
  const pathname = url.pathname;
  const scoped = pathname.match(/^\/api\/projects\/([^/]+)\/(?:video-projects|video-assets|shots|accounts)\b/);
  if (!scoped) return false;
  const projectId = scoped[1];
  let db = projectFirst(req, res, cors, user, projectId, readDatabaseFn());
  if (!db) return true;

  const videoCollection = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects$/);
  if (videoCollection && req.method === "GET") {
    const filters = Object.fromEntries(["status", "platformAccountId", "primaryCharacterId", "workflowId"]
      .flatMap((key) => url.searchParams.has(key) ? [[key, url.searchParams.get(key)]] : []));
    sendJson(res, 200, { items: listVideoProjects(db, projectId, filters).map(videoProjectDto) }, cors);
    return true;
  }
  if (videoCollection && req.method === "POST") {
    const body = await parseRouteBody(req);
    const input = videoProjectInput(body, projectId);
    const item = transaction((nextDb) => {
      const actor = liveActor(nextDb, user);
      if (!canOperatePlatformAccount(actor, projectId, input.platformAccountId, nextDb)) {
        throw routeError("Active account operator authority is required", 403);
      }
      return createVideoProject(nextDb, input, actor);
    });
    auditMutation(req, user, "create", "videoProject", item.id, projectId, {
      videoProjectId: item.id, status: item.status
    });
    sendJson(res, 201, { item: videoProjectDto(item) }, cors);
    return true;
  }

  const policy = pathname.match(/^\/api\/projects\/([^/]+)\/accounts\/([^/]+)\/storyboard-review-policy$/);
  if (policy) {
    if (req.method === "GET") {
      sendJson(res, 200, { item: pick(getStoryboardReviewPolicy(db, projectId, policy[2]), [
        "id", "projectId", "platformAccountId", "policy", "createdBy", "createdAt", "updatedBy", "updatedAt"
      ]) }, cors);
      return true;
    }
    if (req.method === "PATCH") {
      assertAdmin(db, user, projectId);
      const body = await parseRouteBody(req);
      const item = transaction((nextDb) => {
        const actor = liveAdmin(nextDb, user, projectId);
        return updateStoryboardReviewPolicy(
          nextDb, projectId, policy[2], { policy: body.policy }, actor
        );
      });
      auditMutation(req, user, "update", "storyboardReviewPolicy", item.id, projectId, {
        accountId: policy[2], policy: item.policy
      });
      sendJson(res, 200, { item: pick(item, [
        "id", "projectId", "platformAccountId", "policy", "createdBy", "createdAt", "updatedBy", "updatedAt"
      ]) }, cors);
      return true;
    }
  }

  const detail = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)$/);
  if (detail && req.method === "GET") {
    sendJson(res, 200, { item: videoProjectDto(getVideoProject(db, projectId, detail[2])) }, cors);
    return true;
  }
  if (detail && req.method === "PATCH") {
    const videoProject = rawVideoProject(db, projectId, detail[2]);
    assertOperator(db, user, videoProject);
    assertMutable(videoProject);
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const current = rawVideoProject(nextDb, projectId, detail[2]);
      const actor = liveOperator(nextDb, user, current);
      assertMutable(current);
      return updateVideoProject(
        nextDb,
        projectId,
        detail[2],
        pick(body, ["title", "topic", "aspectRatio", "targetDurationSeconds"]),
        body.expectedUpdatedAt,
        actor
      );
    });
    auditMutation(req, user, "update", "videoProject", item.id, projectId, {
      videoProjectId: item.id, status: item.status
    });
    sendJson(res, 200, { item: videoProjectDto(item) }, cors);
    return true;
  }

  const scriptList = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/scripts?$/);
  if (scriptList && req.method === "GET") {
    rawVideoProject(db, projectId, scriptList[2]);
    sendJson(res, 200, { items: collection(db, "scriptVersions")
      .filter((item) => item.videoProjectId === scriptList[2])
      .sort((left, right) => Number(left.version) - Number(right.version))
      .map(scriptDto) }, cors);
    return true;
  }

  const jobAction = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/(script\/generate|storyboard\/generate|assets\/plan)$/);
  if (jobAction && req.method === "POST") {
    const type = {
      "script/generate": "video.script.generate",
      "storyboard/generate": "video.storyboard.generate",
      "assets/plan": "video.assets.plan"
    }[jobAction[3]];
    const body = await parseRouteBody(req);
    const job = transaction((nextDb) => {
      const videoProject = rawVideoProject(nextDb, projectId, jobAction[2]);
      const actor = liveOperator(nextDb, user, videoProject);
      assertMutable(videoProject);
      return queueStoryboardJob(nextDb, context(projectId, videoProject.id), type, body, actor);
    });
    auditMutation(req, user, "queue", "storyboardJob", job.id, projectId, {
      videoProjectId: jobAction[2], status: job.status
    });
    sendJson(res, 202, { job: storyboardJobDto(job) }, cors);
    return true;
  }

  const confirmScript = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/script\/confirm$/);
  if (confirmScript && req.method === "POST") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const videoProject = rawVideoProject(nextDb, projectId, confirmScript[2]);
      const actor = liveOperator(nextDb, user, videoProject);
      assertMutable(videoProject);
      return confirmScriptVersion(
        nextDb, context(projectId, videoProject.id), body.versionId, body.expectedCurrentVersionId, actor
      );
    });
    auditMutation(req, user, "confirm", "storyboardScript", item.id, projectId, {
      videoProjectId: confirmScript[2], scriptVersionId: item.id, version: item.version
    });
    sendJson(res, 200, { item: scriptDto(item) }, cors);
    return true;
  }

  const boardRead = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/storyboard$/);
  if (boardRead && req.method === "GET") {
    const videoProject = rawVideoProject(db, projectId, boardRead[2]);
    sendJson(res, 200, { item: storyboardDto(db, videoProject,
      (shot) => videoGenerationReadiness(db, videoProject, shot, user, dependencies)) }, cors);
    return true;
  }

  const review = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/storyboard\/review$/);
  if (review && req.method === "POST") {
    assertAdmin(db, user, projectId);
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const actor = liveAdmin(nextDb, user, projectId);
      const videoProject = rawVideoProject(nextDb, projectId, review[2]);
      const board = collection(nextDb, "storyboards").find((candidate) => candidate.id === videoProject.storyboardId
        && candidate.videoProjectId === videoProject.id);
      if (!board || body.expectedRevision !== board.revision) throw routeError("Storyboard revision conflict", 409);
      validateStoryboardForReview(nextDb, videoProject, board);
      const decision = requiredText(body.decision, "decision").toLowerCase();
      if (!PASS_DECISIONS.has(decision) && !["reject", "rejected"].includes(decision)) {
        throw routeError("Review decision is invalid");
      }
      const record = {
        id: id("storyboard_review"), projectId, videoProjectId: videoProject.id,
        storyboardId: board.id, storyboardRevision: board.revision,
        scriptVersionId: videoProject.currentScriptVersionId, reviewType: "manual",
        decision: PASS_DECISIONS.has(decision) ? "pass" : "reject",
        summary: typeof body.summary === "string"
          ? (redactCredentialValues(body.summary) || "").slice(0, 1000)
          : "",
        issues: [], createdBy: actor.id, createdAt: new Date().toISOString()
      };
      collection(nextDb, "storyboardReviews").push(record);
      if (record.decision === "pass") transitionVideoProjectStatus(videoProject, "STORYBOARD_APPROVED", actor);
      return record;
    });
    auditMutation(req, user, "review", "storyboardReview", item.id, projectId, {
      videoProjectId: review[2], storyboardId: item.storyboardId,
      storyboardRevision: item.storyboardRevision, reviewId: item.id, status: item.decision
    });
    sendJson(res, 200, { item: pick(item, REVIEW_FIELDS) }, cors);
    return true;
  }

  const manifestRead = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/manifest$/);
  if (manifestRead && req.method === "GET") {
    const item = buildReadyForVideoManifest(db, context(projectId, manifestRead[2], {
      requireFinalizedReadiness: true
    }));
    sendJson(res, 200, { item }, cors);
    return true;
  }

  const finalize = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/finalize$/);
  if (finalize && req.method === "POST") {
    assertAdmin(db, user, projectId);
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const actor = liveAdmin(nextDb, user, projectId);
      const videoProject = rawVideoProject(nextDb, projectId, finalize[2]);
      if (requiredText(body.expectedUpdatedAt, "expectedUpdatedAt") !== videoProject.updatedAt) {
        throw routeError("Video project update conflict", 409);
      }
      transitionVideoProjectStatus(videoProject, "READY_FOR_VIDEO", actor);
      const authorizationVerifiedAt = new Date().toISOString();
      const manifest = buildReadyForVideoManifest(nextDb, context(projectId, videoProject.id, {
        authorizationVerifiedAt,
        ignoreStoredReadiness: true
      }));
      videoProject.readyForVideo = {
        authorizationVerifiedAt,
        stateHash: stateHash(videoProject, manifest),
        snapshot: readinessSnapshot(manifest)
      };
      return manifest;
    });
    auditMutation(req, user, "finalize", "videoProject", finalize[2], projectId, {
      videoProjectId: finalize[2], storyboardId: item.storyboard.id,
      storyboardRevision: item.storyboard.revision, reviewId: item.storyboard.reviewId,
      scriptVersionId: item.scriptVersionId, status: "READY_FOR_VIDEO"
    });
    sendJson(res, 200, { item }, cors);
    return true;
  }

  const queueVideo = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/shots\/([^/]+)\/video-tasks$/);
  if (queueVideo && req.method === "POST") {
    if (!dependencies.videoGenerationReady) throw routeError("Seedance and COS video generation are not configured", 503);
    const body = await parseRouteBody(req);
    const item = transactionFn((nextDb) => {
      const scope = currentVideoScope(nextDb, projectId, queueVideo[2], queueVideo[3], body, true);
      const actor = liveOperator(nextDb, user, scope.videoProject);
      const model = effectiveSeedanceModel(nextDb, scope);
      validateVideoGenerationMaterials(nextDb, scope.videoProject, scope.board, scope.shot, scope.version,
        new Date().toISOString());
      return queueShotVideoGeneration(nextDb, shotGenerationInput(nextDb, scope, actor, model), actor);
    });
    db = readDatabaseFn();
    const stored = collection(db, "videoGenerationTasks").find((candidate) => candidate.id === item.id);
    const model = collection(db, "aiModels").find((candidate) => candidate.id === stored.modelId);
    sendJson(res, 202, { task: videoGenerationTaskDto(stored, model) }, cors);
    return true;
  }

  const videoTask = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/shots\/([^/]+)\/video-tasks\/([^/]+)$/);
  if (videoTask && req.method === "GET") {
    const scope = currentVideoScope(db, projectId, videoTask[2], videoTask[3], {
      accountId: url.searchParams.get("accountId")
    });
    const task = collection(db, "videoGenerationTasks").find((item) => item.id === videoTask[4]
      && item.projectId === projectId && item.accountId === scope.videoProject.platformAccountId
      && item.videoProjectId === scope.videoProject.id && item.storyboardId === scope.board.id
      && item.shotId === scope.shot.id && item.shotVersionId === scope.version.id);
    if (!task) throw routeError("Video task not found", 404);
    const model = collection(db, "aiModels").find((item) => item.id === task.modelId);
    sendJson(res, 200, { task: videoGenerationTaskDto(task, model) }, cors);
    return true;
  }

  const cancelVideo = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/shots\/([^/]+)\/video-tasks\/([^/]+)\/cancel$/);
  if (cancelVideo && req.method === "POST") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const scope = currentVideoScope(nextDb, projectId, cancelVideo[2], cancelVideo[3], body, true);
      liveOperator(nextDb, user, scope.videoProject);
      return cancelShotVideoGeneration(nextDb, cancelVideo[4], {
        projectId, accountId: scope.videoProject.platformAccountId, videoProjectId: scope.videoProject.id,
        storyboardId: scope.board.id, shotId: scope.shot.id, shotVersionId: scope.version.id
      });
    });
    db = readDatabase();
    const model = collection(db, "aiModels").find((candidate) => candidate.id === item.modelId);
    sendJson(res, 200, { task: videoGenerationTaskDto(item, model) }, cors);
    return true;
  }

  const regenerateVideo = pathname.match(/^\/api\/projects\/([^/]+)\/video-projects\/([^/]+)\/shots\/([^/]+)\/video-tasks\/regenerate$/);
  if (regenerateVideo && req.method === "POST") {
    if (!dependencies.videoGenerationReady) throw routeError("Seedance and COS video generation are not configured", 503);
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const scope = currentVideoScope(nextDb, projectId, regenerateVideo[2], regenerateVideo[3], body, true);
      const actor = liveOperator(nextDb, user, scope.videoProject);
      if (collection(nextDb, "videoGenerationTasks").some((task) => task.shotId === scope.shot.id
        && task.shotVersionId === scope.version.id && !["SUCCEEDED", "FAILED", "CANCELLED"].includes(task.status))) {
        throw routeError("An active video task already exists", 409);
      }
      const newVersion = createShotVersion(nextDb, context(projectId, scope.videoProject.id), scope.shot.id,
        scope.version, scope.version.id, actor);
      const refreshed = currentVideoScope(nextDb, projectId, scope.videoProject.id, scope.shot.id, {
        accountId: scope.videoProject.platformAccountId
      });
      const model = effectiveSeedanceModel(nextDb, refreshed);
      return queueShotVideoGeneration(nextDb, shotGenerationInput(nextDb, refreshed, actor, model), actor);
    });
    db = readDatabase();
    const stored = collection(db, "videoGenerationTasks").find((candidate) => candidate.id === item.id);
    const model = collection(db, "aiModels").find((candidate) => candidate.id === stored.modelId);
    sendJson(res, 202, { task: videoGenerationTaskDto(stored, model) }, cors);
    return true;
  }

  const playback = pathname.match(/^\/api\/projects\/([^/]+)\/video-assets\/([^/]+)\/playback$/);
  if (playback && req.method === "GET") {
    if (!dependencies.videoStorage) throw routeError("Video playback is not configured", 503);
    const asset = collection(db, "assets").find((item) => item.id === playback[2]
      && item.projectId === projectId && item.sourceType === "generated_video"
      && item.status === "active");
    if (!asset) throw routeError("Video asset not found", 404);
    const videoProject = rawVideoProject(db, projectId, asset.videoProjectId);
    assertOperator(db, user, videoProject);
    const shot = collection(db, "shots").find((item) => item.id === asset.shotId
      && item.videoProjectId === videoProject.id && item.currentVersionId === asset.shotVersionId);
    if (!shot || shot.storyboardId !== videoProject.storyboardId) throw routeError("Video asset not found", 404);
    const version = collection(db, "shotVersions").find((item) => item.id === asset.shotVersionId
      && item.shotId === shot.id && item.generatedVideoAssetId === asset.id);
    const succeededTask = collection(db, "videoGenerationTasks").find((item) => item.status === "SUCCEEDED"
      && item.resultAssetId === asset.id && item.projectId === projectId
      && item.accountId === videoProject.platformAccountId && item.videoProjectId === videoProject.id
      && item.storyboardId === videoProject.storyboardId && item.shotId === shot.id
      && item.shotVersionId === version?.id);
    if (!version || !succeededTask) throw routeError("Video asset not found", 404);
    try {
      validateBindings(db, videoProject, version.characterBindings, new Date().toISOString());
    } catch {
      throw routeError("Video asset is no longer authorized", 409);
    }
    let parsed;
    try {
      parsed = dependencies.videoStorage.parseStoredAsset(asset);
    } catch {
      throw routeError("Video asset not found", 404);
    }
    if (parsed.projectId !== asset.projectId || parsed.videoProjectId !== asset.videoProjectId
      || parsed.shotId !== asset.shotId || parsed.shotVersionId !== asset.shotVersionId
      || parsed.contentHash !== asset.contentHash) throw routeError("Video asset not found", 404);
    const now = new Date().toISOString();
    const expiresSeconds = dependencies.videoSignedUrlExpiresSeconds || 600;
    const urlValue = await dependencies.videoStorage.signReadUrl(asset, { actor: liveActor(db, user), expiresSeconds });
    sendJson(res, 200, { url: urlValue, expiresAt: playbackExpiry(now, expiresSeconds) }, cors);
    return true;
  }

  const shotCreate = pathname.match(/^\/api\/projects\/([^/]+)\/shots$/);
  if (shotCreate && req.method === "POST") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const videoProject = rawVideoProject(nextDb, projectId, requiredText(body.videoProjectId, "videoProjectId"));
      const actor = liveOperator(nextDb, user, videoProject);
      assertStoryboardMutable(videoProject);
      assertStoryboardRevision(nextDb, videoProject, body.expectedRevision, true);
      const created = createShot(nextDb, context(projectId, videoProject.id), shotInput(body), actor);
      invalidateStoryboardDownstream(nextDb, videoProject, actor);
      return created;
    });
    auditMutation(req, user, "create", "storyboardShot", item.id, projectId, {
      videoProjectId: body.videoProjectId, shotId: item.id, shotVersionId: item.currentVersionId
    });
    db = readDatabase();
    const stored = collection(db, "shots").find((candidate) => candidate.id === item.id);
    sendJson(res, 201, { item: shotDto(db, stored) }, cors);
    return true;
  }

  const reorder = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/reorder$/);
  if (reorder && req.method === "PATCH") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const videoProject = rawVideoProject(nextDb, projectId, requiredText(body.videoProjectId, "videoProjectId"));
      const actor = liveOperator(nextDb, user, videoProject);
      assertStoryboardMutable(videoProject);
      reorderShots(
        nextDb, context(projectId, videoProject.id), body.orderedShotIds, body.expectedRevision, actor
      );
      invalidateStoryboardDownstream(nextDb, videoProject, actor);
      return storyboardDto(nextDb, videoProject);
    });
    auditMutation(req, user, "reorder", "storyboard", item.id, projectId, {
      videoProjectId: body.videoProjectId, storyboardId: item.id, storyboardRevision: item.revision
    });
    sendJson(res, 200, { item }, cors);
    return true;
  }

  const shotItem = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)$/);
  if (shotItem && req.method === "PATCH") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const scope = findShotVideoProject(nextDb, projectId, shotItem[2], body.videoProjectId);
      const actor = liveOperator(nextDb, user, scope.videoProject);
      assertStoryboardMutable(scope.videoProject);
      if (body.status === "INACTIVE") {
        assertStoryboardRevision(nextDb, scope.videoProject, body.expectedRevision, true);
        const expectedVersionId = requiredText(body.expectedCurrentVersionId, "expectedCurrentVersionId");
        if (expectedVersionId !== scope.shot.currentVersionId) {
          throw routeError("Shot version conflict", 409);
        }
        const deactivated = deactivateShot(
          nextDb, context(projectId, scope.videoProject.id), scope.shot.id, actor
        );
        invalidateStoryboardDownstream(nextDb, scope.videoProject, actor);
        return shotDto(nextDb, deactivated);
      }
      assertShotMutationConcurrency(
        nextDb,
        scope.videoProject,
        scope.shot,
        body.expectedRevision,
        body.expectedCurrentVersionId
      );
      const version = createShotVersion(
        nextDb,
        context(projectId, scope.videoProject.id),
        scope.shot.id,
        shotInput(body),
        body.expectedCurrentVersionId,
        actor
      );
      invalidateStoryboardDownstream(nextDb, scope.videoProject, actor);
      return version;
    });
    auditMutation(req, user, "update", "storyboardShot", shotItem[2], projectId, {
      videoProjectId: body.videoProjectId, shotId: shotItem[2], shotVersionId: item.id || item.currentVersionId,
      version: item.version
    });
    sendJson(res, 200, { item: body.status === "INACTIVE" ? item : shotVersionDto(item) }, cors);
    return true;
  }

  const regenerate = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/regenerate$/);
  if (regenerate && req.method === "POST") {
    const body = await parseRouteBody(req);
    const job = transaction((nextDb) => {
      const scope = findShotVideoProject(nextDb, projectId, regenerate[2], body.videoProjectId);
      const actor = liveOperator(nextDb, user, scope.videoProject);
      assertMutable(scope.videoProject);
      return queueStoryboardJob(
        nextDb,
        context(projectId, scope.videoProject.id),
        "video.shot.regenerate",
        { ...body, shotId: scope.shot.id },
        actor
      );
    });
    auditMutation(req, user, "queue", "storyboardJob", job.id, projectId, {
      videoProjectId: body.videoProjectId, shotId: regenerate[2], status: job.status
    });
    sendJson(res, 202, { job: storyboardJobDto(job) }, cors);
    return true;
  }

  const rollback = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/rollback$/);
  if (rollback && req.method === "POST") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const scope = findShotVideoProject(nextDb, projectId, rollback[2], body.videoProjectId);
      const actor = liveOperator(nextDb, user, scope.videoProject);
      assertStoryboardMutable(scope.videoProject);
      assertShotMutationConcurrency(
        nextDb,
        scope.videoProject,
        scope.shot,
        body.expectedRevision,
        body.expectedCurrentVersionId
      );
      const version = rollbackShotVersion(
        nextDb,
        context(projectId, scope.videoProject.id),
        scope.shot.id,
        body.sourceVersionId,
        body.expectedCurrentVersionId,
        actor
      );
      invalidateStoryboardDownstream(nextDb, scope.videoProject, actor);
      return version;
    });
    auditMutation(req, user, "rollback", "storyboardShot", rollback[2], projectId, {
      videoProjectId: body.videoProjectId, shotId: rollback[2], shotVersionId: item.id, version: item.version
    });
    sendJson(res, 200, { item: shotVersionDto(item) }, cors);
    return true;
  }

  const versions = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/versions$/);
  if (versions && req.method === "GET") {
    const scope = findShotVideoProject(db, projectId, versions[2], url.searchParams.get("videoProjectId"));
    sendJson(res, 200, { items: collection(db, "shotVersions")
      .filter((item) => item.shotId === scope.shot.id)
      .sort((left, right) => Number(left.version) - Number(right.version))
      .map(shotVersionDto) }, cors);
    return true;
  }

  const candidates = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/asset-candidates$/);
  if (candidates && req.method === "GET") {
    const scope = findShotVideoProject(db, projectId, candidates[2], url.searchParams.get("videoProjectId"));
    sendJson(res, 200, { items: collection(db, "assetCandidates")
      .filter((item) => item.videoProjectId === scope.videoProject.id && item.shotId === scope.shot.id
        && item.shotVersionId === scope.shot.currentVersionId && item.status === "active")
      .map(candidateDto) }, cors);
    return true;
  }

  const confirmation = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/asset-confirmation$/);
  if (confirmation && req.method === "POST") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const scope = findShotVideoProject(nextDb, projectId, confirmation[2], body.videoProjectId);
      const actor = liveOperator(nextDb, user, scope.videoProject);
      assertMutable(scope.videoProject);
      return confirmAssetCandidate(
        nextDb,
        context(projectId, scope.videoProject.id),
        scope.shot.id,
        body.candidateId,
        body.expectedShotVersionId,
        actor
      );
    });
    auditMutation(req, user, "confirm", "storyboardAsset", item.id, projectId, {
      videoProjectId: item.videoProjectId, shotId: item.shotId, shotVersionId: item.shotVersionId,
      candidateId: item.candidateId, status: item.status
    });
    sendJson(res, 200, { item: pick(item, [
      "id", "videoProjectId", "storyboardId", "shotId", "shotVersionId", "candidateId",
      "assetSource", "assetId", "assetVersion", "status", "confirmedBy", "confirmedAt"
    ]) }, cors);
    return true;
  }

  const requirements = pathname.match(/^\/api\/projects\/([^/]+)\/shots\/([^/]+)\/asset-requirements?$/);
  if (requirements && req.method === "GET") {
    const scope = findShotVideoProject(db, projectId, requirements[2], url.searchParams.get("videoProjectId"));
    sendJson(res, 200, { items: collection(db, "assetRequirements")
      .filter((item) => item.videoProjectId === scope.videoProject.id && item.shotId === scope.shot.id
        && item.shotVersionId === scope.shot.currentVersionId)
      .map(requirementDto) }, cors);
    return true;
  }
  if (requirements && req.method === "POST") {
    const body = await parseRouteBody(req);
    const item = transaction((nextDb) => {
      const scope = findShotVideoProject(nextDb, projectId, requirements[2], body.videoProjectId);
      liveOperator(nextDb, user, scope.videoProject);
      assertMutable(scope.videoProject);
      return createAssetRequirement(
        nextDb,
        context(projectId, scope.videoProject.id),
        scope.shot.id,
        pick(body, ["route", "notes", "constraints"])
      );
    });
    auditMutation(req, user, "create", "storyboardAssetRequirement", item.id, projectId, {
      videoProjectId: item.videoProjectId, shotId: item.shotId, shotVersionId: item.shotVersionId,
      requirementSheetId: item.id, status: item.status
    });
    sendJson(res, 201, { item: requirementDto(item) }, cors);
    return true;
  }

  return false;
}

async function handleStoryboardRoutes(req, res, cors, user, url, dependencies = {}) {
  try {
    return await routeStoryboardRequest(req, res, cors, user, url, dependencies);
  } catch (error) {
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    const original = typeof error?.message === "string" ? error.message : "";
    const safe = sanitizeSnapshotValue(original);
    if (statusCode >= 500 || typeof safe !== "string" || safe !== original) {
      throw routeError("Storyboard request failed safely", statusCode >= 500 ? statusCode : 400);
    }
    error.statusCode = statusCode;
    throw error;
  }
}

module.exports = {
  handleStoryboardRoutes,
  buildReadyForVideoManifest,
  videoGenerationTaskDto,
  cancelShotVideoGeneration,
  playbackExpiry
};
