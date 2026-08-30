const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { config } = require("./config");

const PROJECT_COLLECTIONS = [
  "projectMembers", "platformAccounts", "projectAiConfigs", "accountAiConfigs",
  "knowledgeBase", "topics", "contentItems", "leads", "assets", "sourceDocuments",
  "pendingKnowledgeItems", "materialPacks", "reviewRecords", "exceptionTasks", "agents",
  "jobs", "ingestKeys", "workflows", "workflowRuns", "metricSnapshots", "publishRecords",
  "characterReferenceCleanupTasks",
  "retroReports"
];
const MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS = 5;
const MAX_COS_CLEANUP_ATTEMPTS = 5;
const COS_CLEANUP_STATUSES = new Set(["RETRY_PENDING", "CLAIMED", "DELETED", "MANUAL_REQUIRED"]);
const SAFE_COS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const COS_HASH = /^[a-f0-9]{64}$/;
const COS_OBJECT_KEY = /^projects\/([A-Za-z0-9._-]+)\/videos\/([A-Za-z0-9._-]+)\/shots\/([A-Za-z0-9._-]+)\/versions\/([A-Za-z0-9._-]+)\/([a-f0-9]{64})\.mp4$/;
const COS_CLEANUP_CLAIM_MS = 120_000;
const COS_CLEANUP_HEARTBEAT_MS = 30_000;
const SAFE_CLAIM_TOKEN = /^[A-Za-z0-9_-]{16,200}$/;

function isoTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function cleanupNow(now) {
  const value = typeof now === "function" ? now() : now;
  const date = value == null ? new Date() : new Date(value);
  return Number.isFinite(date.valueOf()) ? date : new Date();
}

function cleanupIdentity(candidate) {
  const value = candidate && typeof candidate === "object" ? candidate : {};
  const bucket = value.storageBucket || value.bucket;
  const region = value.storageRegion || value.region;
  const objectKey = value.storageObjectKey || value.objectKey;
  const contentHash = value.contentHash;
  const match = typeof objectKey === "string" ? COS_OBJECT_KEY.exec(objectKey) : null;
  const valid = SAFE_COS_ID.test(String(bucket || "")) && SAFE_COS_ID.test(String(region || ""))
    && match && COS_HASH.test(String(contentHash || "")) && match[5] === contentHash;
  return {
    valid: Boolean(valid), bucket: valid ? bucket : null, region: valid ? region : null,
    objectKey: valid ? objectKey : null, contentHash: valid ? contentHash : null,
    keyProjectId: valid ? match[1] : null, videoProjectId: valid ? match[2] : null,
    shotId: valid ? match[3] : null, shotVersionId: valid ? match[4] : null
  };
}

function normalizeCosCleanupTask(record, options = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const identity = cleanupIdentity(record);
  const projectId = SAFE_COS_ID.test(String(record.projectId || "")) ? record.projectId : null;
  const status = String(record.status || "").trim().toUpperCase();
  const statusValid = COS_CLEANUP_STATUSES.has(status);
  const ownershipValid = identity.valid && projectId && identity.keyProjectId === projectId;
  const normalizedStatus = statusValid ? status : "MANUAL_REQUIRED";
  const now = cleanupNow(options.now);
  const claimToken = SAFE_CLAIM_TOKEN.test(String(record.claimToken || "")) ? record.claimToken : null;
  const claimExpiresAt = isoTime(record.claimExpiresAt);
  const claimActive = normalizedStatus === "CLAIMED" && claimToken && claimExpiresAt
    && new Date(claimExpiresAt) > now;
  const attempts = Number.isSafeInteger(Number(record.attempts)) && Number(record.attempts) >= 0
    ? Math.min(Number(record.attempts), MAX_COS_CLEANUP_ATTEMPTS) : 0;
  const normalized = {
    id: SAFE_COS_ID.test(String(record.id || "")) ? record.id : `cos_cleanup_${crypto.randomUUID()}`,
    projectId,
    assetId: SAFE_COS_ID.test(String(record.assetId || "")) ? record.assetId : null,
    videoGenerationTaskId: SAFE_COS_ID.test(String(record.videoGenerationTaskId || "")) ? record.videoGenerationTaskId : null,
    bucket: identity.bucket, region: identity.region, objectKey: identity.objectKey, contentHash: identity.contentHash,
    attempts, maxAttempts: MAX_COS_CLEANUP_ATTEMPTS,
    status: ownershipValid && normalizedStatus !== "CLAIMED" ? normalizedStatus
      : ownershipValid && claimActive ? "CLAIMED" : ownershipValid ? "RETRY_PENDING" : "MANUAL_REQUIRED",
    nextAttemptAt: isoTime(record.nextAttemptAt),
    reason: /^[A-Z][A-Z0-9_]{2,80}$/.test(String(record.reason || "")) ? record.reason : "LEGACY_CLEANUP",
    safeErrorCode: typeof record.safeErrorCode === "string" && /^[A-Z][A-Z0-9_]{2,80}$/.test(record.safeErrorCode)
      ? record.safeErrorCode : !ownershipValid ? "INVALID_COS_OWNERSHIP"
        : !statusValid ? "INVALID_COS_CLEANUP_RECORD" : null,
    claimToken: claimActive ? claimToken : null,
    claimExpiresAt: claimActive ? claimExpiresAt : null,
    createdAt: isoTime(record.createdAt), updatedAt: isoTime(record.updatedAt), lastAttemptAt: isoTime(record.lastAttemptAt)
  };
  if (normalized.status === "RETRY_PENDING" && !normalized.nextAttemptAt) normalized.nextAttemptAt = normalized.createdAt || new Date(0).toISOString();
  return normalized;
}

function stageCosAssetCleanup(db, assets, reason = "PROJECT_DELETED") {
  db.cosCleanupTasks ||= [];
  const now = new Date().toISOString();
  const staged = [];
  for (const candidate of Array.isArray(assets) ? assets : []) {
    const identity = cleanupIdentity(candidate);
    const projectId = SAFE_COS_ID.test(String(candidate?.expectedProjectId || candidate?.projectId || ""))
      ? (candidate.expectedProjectId || candidate.projectId) : null;
    const ambiguous = !identity.valid || !projectId || identity.keyProjectId !== projectId
      || (candidate?.projectId && candidate.projectId !== projectId);
    const duplicate = identity.valid && db.cosCleanupTasks.find((item) => {
      const existing = normalizeCosCleanupTask(item);
      return existing?.bucket === identity.bucket && existing?.region === identity.region
        && existing?.objectKey === identity.objectKey;
    });
    if (duplicate) continue;
    const record = normalizeCosCleanupTask({
      id: `cos_cleanup_${crypto.randomUUID()}`, projectId,
      assetId: candidate?.assetId || candidate?.id || null,
      videoGenerationTaskId: candidate?.videoGenerationTaskId || null,
      bucket: identity.bucket, region: identity.region, objectKey: identity.objectKey,
      contentHash: identity.contentHash, attempts: 0,
      status: ambiguous ? "MANUAL_REQUIRED" : "RETRY_PENDING",
      nextAttemptAt: ambiguous ? null : now, reason,
      safeErrorCode: ambiguous ? "INVALID_COS_OWNERSHIP" : null,
      createdAt: now, updatedAt: now, lastAttemptAt: null
    });
    db.cosCleanupTasks.push(record);
    staged.push(record);
  }
  return staged;
}

function cosRetryDelay(attempts, random = Math.random) {
  const base = Math.min(60 * 60 * 1000, 5_000 * (2 ** Math.max(0, attempts - 1)));
  return base + Math.floor(base * 0.2 * Math.max(0, Math.min(1, Number(random()) || 0)));
}

async function retryPendingCosCleanups(options = {}) {
  const now = cleanupNow(options.now);
  const limit = Math.max(1, Math.min(100, Number(options.limit) || 20));
  const claimLeaseMs = Number.isFinite(Number(options.claimLeaseMs))
    ? Math.max(20, Math.min(10 * 60_000, Math.floor(Number(options.claimLeaseMs)))) : COS_CLEANUP_CLAIM_MS;
  const requestedHeartbeatMs = Number.isFinite(Number(options.heartbeatIntervalMs))
    ? Math.max(5, Math.floor(Number(options.heartbeatIntervalMs))) : COS_CLEANUP_HEARTBEAT_MS;
  const heartbeatIntervalMs = Math.min(requestedHeartbeatMs, Math.max(5, Math.floor(claimLeaseMs / 3)));
  const randomToken = typeof options.randomToken === "function" ? options.randomToken
    : () => crypto.randomBytes(24).toString("base64url");
  const claimFrom = (db) => {
    db.cosCleanupTasks = (Array.isArray(db.cosCleanupTasks) ? db.cosCleanupTasks : [])
      .map((task) => normalizeCosCleanupTask(task, { now })).filter(Boolean);
    const due = db.cosCleanupTasks.filter((task) => task.status === "RETRY_PENDING"
      && (!task.nextAttemptAt || new Date(task.nextAttemptAt) <= now)).slice(0, limit);
    for (const task of due) {
      const token = String(randomToken());
      if (!SAFE_CLAIM_TOKEN.test(token)) throw new Error("COS cleanup claim token is invalid");
      task.status = "CLAIMED";
      task.claimToken = token;
      task.claimExpiresAt = new Date(now.valueOf() + claimLeaseMs).toISOString();
      task.updatedAt = now.toISOString();
    }
    return due;
  };
  const durable = typeof options.transaction === "function";
  const db = options.db;
  if (!durable && (!db || typeof db !== "object")) throw new Error("COS cleanup database is required");
  let claimed;
  claimed = durable ? options.transaction(claimFrom) : claimFrom(db);
  const update = (task, mutate) => {
    if (!durable) {
      const current = (db.cosCleanupTasks || []).find((item) => item.id === task.id);
      if (!current || current.status !== "CLAIMED" || current.claimToken !== task.claimToken) return false;
      mutate(current);
      current.claimToken = null;
      current.claimExpiresAt = null;
      return true;
    }
    return options.transaction((currentDb) => {
      const current = (currentDb.cosCleanupTasks || []).find((item) => item.id === task.id);
      if (!current || current.status !== "CLAIMED" || current.claimToken !== task.claimToken) return false;
      mutate(current);
      current.claimToken = null;
      current.claimExpiresAt = null;
      return true;
    });
  };
  const summary = { attempted: 0, deleted: 0, retried: 0, exhausted: 0 };
  for (const task of claimed) {
    summary.attempted += 1;
    const renew = () => {
      const renewedAt = cleanupNow(options.now);
      const mutate = (currentDb) => {
        const current = (currentDb.cosCleanupTasks || []).find((item) => item.id === task.id);
        if (!current || current.status !== "CLAIMED" || current.claimToken !== task.claimToken) return false;
        current.claimExpiresAt = new Date(renewedAt.valueOf() + claimLeaseMs).toISOString();
        current.updatedAt = renewedAt.toISOString();
        return true;
      };
      try {
        return durable ? options.transaction(mutate) : mutate(db);
      } catch {
        return false;
      }
    };
    const heartbeat = setInterval(renew, heartbeatIntervalMs);
    heartbeat.unref?.();
    try {
      if (!options.storage || typeof options.storage.deleteObject !== "function") {
        throw Object.assign(new Error("COS deletion unavailable"), { code: "COS_DELETE_UNAVAILABLE", retryable: true });
      }
      await options.storage.deleteObject({
        storageBucket: task.bucket, storageRegion: task.region, storageObjectKey: task.objectKey,
        contentHash: task.contentHash
      });
      const completed = update(task, (current) => {
        current.status = "DELETED"; current.safeErrorCode = null; current.nextAttemptAt = null;
        current.lastAttemptAt = now.toISOString(); current.updatedAt = now.toISOString();
      });
      if (completed !== false) summary.deleted += 1;
    } catch (error) {
      if (Number(error?.statusCode) === 404 || ["NoSuchKey", "NotFound"].includes(error?.code)) {
        const completed = update(task, (current) => {
          current.status = "DELETED"; current.safeErrorCode = null; current.nextAttemptAt = null;
          current.lastAttemptAt = now.toISOString(); current.updatedAt = now.toISOString();
        });
        if (completed !== false) summary.deleted += 1;
      } else {
        task.attempts += 1;
        if (error?.retryable === false || task.attempts >= task.maxAttempts) {
        const completed = update(task, (current) => {
          current.attempts = task.attempts; current.status = "MANUAL_REQUIRED"; current.nextAttemptAt = null;
          current.safeErrorCode = error?.retryable === false ? "COS_DELETE_REJECTED" : "COS_DELETE_UNAVAILABLE";
          current.lastAttemptAt = now.toISOString(); current.updatedAt = now.toISOString();
        });
        if (completed !== false) summary.exhausted += 1;
        } else {
          const nextAttemptAt = new Date(now.valueOf() + cosRetryDelay(task.attempts, options.random)).toISOString();
          const completed = update(task, (current) => {
            current.attempts = task.attempts; current.status = "RETRY_PENDING"; current.nextAttemptAt = nextAttemptAt;
            current.safeErrorCode = "COS_DELETE_UNAVAILABLE";
            current.lastAttemptAt = now.toISOString(); current.updatedAt = now.toISOString();
          });
          if (completed !== false) summary.retried += 1;
        }
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
  return summary;
}

function safeProjectId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id === "." || id === ".." || /[\\/:]/.test(id)
    || path.basename(id) !== id || path.win32.basename(id) !== id) {
    throw new Error("projectId is invalid");
  }
  return id;
}

function projectAssetRoot(projectId) {
  const assetsRoot = path.resolve(config.dataDir, "assets", "projects");
  const target = path.resolve(assetsRoot, safeProjectId(projectId));
  const relative = path.relative(assetsRoot, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("project asset path is invalid");
  }
  return target;
}

function stageProjectAssetCleanup(projectId) {
  const originalPath = projectAssetRoot(projectId);
  if (!fs.existsSync(originalPath)) return { projectId, originalPath, stagedPath: "", stagedName: "", existed: false };
  const stagingRoot = path.resolve(config.dataDir, "assets", ".project-deletion-staging");
  fs.mkdirSync(stagingRoot, { recursive: true });
  const stagedName = `${safeProjectId(projectId)}-${crypto.randomUUID()}`;
  const stagedPath = path.resolve(stagingRoot, stagedName);
  const relative = path.relative(stagingRoot, stagedPath);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("staging path is invalid");
  fs.renameSync(originalPath, stagedPath);
  return { projectId, originalPath, stagedPath, stagedName, existed: true };
}

function compensateProjectAssetCleanup(plan) {
  if (!plan?.existed || !plan.stagedPath || !fs.existsSync(plan.stagedPath)) return;
  if (fs.existsSync(plan.originalPath)) throw new Error("project asset compensation target already exists");
  fs.mkdirSync(path.dirname(plan.originalPath), { recursive: true });
  fs.renameSync(plan.stagedPath, plan.originalPath);
}

function finalizeProjectAssetCleanup(plan) {
  if (!plan?.existed || !plan.stagedPath) return;
  fs.rmSync(plan.stagedPath, { recursive: true, force: true });
}

function projectAssetCleanupRetryRecord(plan) {
  return {
    id: `asset_cleanup_${crypto.randomUUID()}`,
    projectId: safeProjectId(plan.projectId),
    stagedName: safeProjectId(plan.stagedName),
    status: "pending",
    attempts: 0,
    maxAttempts: MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
    error: "project asset cleanup failed",
    createdAt: new Date().toISOString()
  };
}

function finalizeProjectAssetCleanupDurably(plan, dependencies = {}) {
  const remove = dependencies.remove || (() => finalizeProjectAssetCleanup(plan));
  try {
    remove(plan.stagedPath, plan);
    return { pending: false, retryRecord: null };
  } catch (cleanupError) {
    const retryRecord = projectAssetCleanupRetryRecord(plan);
    if (typeof dependencies.persistRetry !== "function") {
      throw new AggregateError(
        [cleanupError],
        "Project asset cleanup failed and retry record could not be persisted"
      );
    }
    try {
      dependencies.persistRetry(retryRecord);
    } catch (persistenceError) {
      throw new AggregateError(
        [cleanupError, persistenceError],
        "Project asset cleanup failed and retry record could not be persisted"
      );
    }
    return { pending: true, retryRecord };
  }
}

function retryPendingProjectAssetCleanups(tasks) {
  const stagingRoot = path.resolve(config.dataDir, "assets", ".project-deletion-staging");
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task?.status === "pending")
    .map((task) => {
      if (Number(task.attempts || 0) >= MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS) {
        return { id: task.id, ok: false, exhausted: true, error: "project asset cleanup retry limit reached" };
      }
      try {
        const stagedName = safeProjectId(task.stagedName);
        const stagedPath = path.resolve(stagingRoot, stagedName);
        const relative = path.relative(stagingRoot, stagedPath);
        if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error("staging path is invalid");
        }
        fs.rmSync(stagedPath, { recursive: true, force: true });
        return { id: task.id, ok: true, error: "" };
      } catch {
        return {
          id: task.id,
          ok: false,
          exhausted: Number(task.attempts || 0) + 1 >= MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
          error: "project asset cleanup retry failed"
        };
      }
    });
}

function explicitlyOwnedByOtherProject(item, projectId) {
  return typeof item?.projectId === "string" && item.projectId && item.projectId !== projectId;
}

function collectProjectCosCleanupCandidates(db, projectId) {
  const videoIds = new Set((db.videoProjects || []).filter((item) => item?.projectId === projectId).map((item) => item.id));
  const storyboardIds = new Set((db.storyboards || []).filter((item) => videoIds.has(item?.videoProjectId)).map((item) => item.id));
  const shotIds = new Set((db.shots || []).filter((item) => videoIds.has(item?.videoProjectId)
    || storyboardIds.has(item?.storyboardId)).map((item) => item.id));
  const versionIds = new Set((db.shotVersions || []).filter((item) => shotIds.has(item?.shotId)).map((item) => item.id));
  const linkedAssetIds = new Set((db.shotVersions || []).filter((item) => versionIds.has(item?.id))
    .map((item) => item.generatedVideoAssetId).filter(Boolean));
  const candidates = [];
  for (const asset of db.assets || []) {
    const owned = asset?.projectId === projectId || linkedAssetIds.has(asset?.id)
      || videoIds.has(asset?.videoProjectId) || shotIds.has(asset?.shotId) || versionIds.has(asset?.shotVersionId);
    if (!owned || asset?.storageProvider !== "cos" || asset?.sourceType !== "generated_video") continue;
    candidates.push({ ...asset, assetId: asset.id, expectedProjectId: projectId });
  }
  for (const task of db.videoGenerationTasks || []) {
    const owned = task?.projectId === projectId || videoIds.has(task?.videoProjectId)
      || shotIds.has(task?.shotId) || versionIds.has(task?.shotVersionId);
    if (!owned) continue;
    for (const intent of [task.transferStorageIntent, task.cancellationStorage]) {
      if (intent) candidates.push({ ...intent, projectId: task.projectId, expectedProjectId: projectId,
        videoGenerationTaskId: task.id });
    }
    if (task.storageProvider === "cos" && task.storageObjectKey) {
      candidates.push({
        projectId: task.projectId, expectedProjectId: projectId, videoGenerationTaskId: task.id,
        bucket: task.storageBucket, region: task.storageRegion, objectKey: task.storageObjectKey,
        contentHash: task.contentHash
      });
    }
  }
  return candidates;
}

const ACTIVE_VIDEO_GENERATION_STATES = new Set([
  "SUBMITTING", "GENERATING", "TRANSFERRING", "CANCEL_REQUESTED"
]);
const TERMINAL_VIDEO_GENERATION_STATES = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);

function assertNoActiveProjectVideoGeneration(db, projectId) {
  const videoIds = new Set((db.videoProjects || [])
    .filter((item) => item?.projectId === projectId).map((item) => item.id));
  const blocking = (db.videoGenerationTasks || []).find((task) => {
    const owned = task?.projectId === projectId || videoIds.has(task?.videoProjectId);
    if (!owned) return false;
    const status = typeof task.status === "string" ? task.status : "";
    return ACTIVE_VIDEO_GENERATION_STATES.has(status)
      || (typeof task.providerTaskId === "string" && task.providerTaskId
        && !TERMINAL_VIDEO_GENERATION_STATES.has(status));
  });
  if (!blocking) return;
  const error = new Error("Project has active video generation tasks; cancel or finish them before deletion");
  error.statusCode = 409;
  error.code = "PROJECT_VIDEO_GENERATION_ACTIVE";
  throw error;
}

function removeM3ProjectData(db, projectId, accountIds) {
  const videoProjectIds = new Set((db.videoProjects || [])
    .filter((item) => item?.projectId === projectId)
    .map((item) => item.id));
  const storyboardIds = new Set((db.storyboards || [])
    .filter((item) => !explicitlyOwnedByOtherProject(item, projectId)
      && videoProjectIds.has(item?.videoProjectId))
    .map((item) => item.id));
  const shotIds = new Set((db.shots || [])
    .filter((item) => !explicitlyOwnedByOtherProject(item, projectId)
      && (videoProjectIds.has(item?.videoProjectId) || storyboardIds.has(item?.storyboardId)))
    .map((item) => item.id));
  const shotVersionIds = new Set((db.shotVersions || [])
    .filter((item) => !explicitlyOwnedByOtherProject(item, projectId) && shotIds.has(item?.shotId))
    .map((item) => item.id));

  const ownedM3Item = (item) => {
    if (explicitlyOwnedByOtherProject(item, projectId)) return false;
    return item?.projectId === projectId
      || accountIds.has(item?.platformAccountId)
      || videoProjectIds.has(item?.videoProjectId)
      || storyboardIds.has(item?.storyboardId)
      || shotIds.has(item?.shotId)
      || shotVersionIds.has(item?.shotVersionId);
  };
  const ownedM3Job = (job) => {
    const scopes = [job, job?.snapshot, job?.context, job?.payload?.context]
      .filter((item) => item && typeof item === "object" && !Array.isArray(item));
    if (scopes.some((item) => explicitlyOwnedByOtherProject(item, projectId))) return false;
    return scopes.some((item) => ownedM3Item(item) || item.projectId === projectId
      || videoProjectIds.has(item.videoProjectId)
      || storyboardIds.has(item.storyboardId)
      || shotIds.has(item.shotId)
      || shotVersionIds.has(item.shotVersionId));
  };

  db.videoProjects = (db.videoProjects || []).filter((item) => !videoProjectIds.has(item.id));
  db.scriptVersions = (db.scriptVersions || []).filter((item) => !ownedM3Item(item));
  db.storyboards = (db.storyboards || []).filter((item) => !storyboardIds.has(item.id));
  db.shots = (db.shots || []).filter((item) => !shotIds.has(item.id));
  db.shotVersions = (db.shotVersions || []).filter((item) => !shotVersionIds.has(item.id));
  db.videoGenerationTasks = (db.videoGenerationTasks || []).filter((item) => !ownedM3Item(item));
  for (const key of [
    "assetCandidates", "assetConfirmations", "assetRequirements", "storyboardReviews",
    "storyboardReviewPolicies"
  ]) {
    db[key] = (db[key] || []).filter((item) => !ownedM3Item(item));
  }
  db.jobs = (db.jobs || []).filter((job) => !ownedM3Job(job));
}

function cascadeProjectData(db, projectId) {
  const projectIds = new Set((db.projects || []).map((item) => item.id));
  if (!projectIds.has(projectId)) return false;
  assertNoActiveProjectVideoGeneration(db, projectId);
  const accountIds = new Set((db.platformAccounts || [])
    .filter((item) => item.projectId === projectId).map((item) => item.id));
  const characterIds = new Set((db.characters || [])
    .filter((item) => item.projectId === projectId).map((item) => item.id));

  stageCosAssetCleanup(db, collectProjectCosCleanupCandidates(db, projectId), "PROJECT_DELETED");

  removeM3ProjectData(db, projectId, accountIds);
  db.projects = (db.projects || []).filter((item) => item.id !== projectId);
  for (const key of PROJECT_COLLECTIONS) {
    db[key] = (db[key] || []).filter((item) => item.projectId !== projectId);
  }
  db.accountAiConfigs = (db.accountAiConfigs || [])
    .filter((item) => item.projectId !== projectId && !accountIds.has(item.accountId));
  db.characters = (db.characters || []).filter((item) => !characterIds.has(item.id));
  db.characterPromptVersions = (db.characterPromptVersions || [])
    .filter((item) => !characterIds.has(item.characterId));
  db.characterReferences = (db.characterReferences || [])
    .filter((item) => !characterIds.has(item.characterId));
  db.characterGrants = (db.characterGrants || []).filter((item) =>
    item.ownerProjectId !== projectId && item.targetProjectId !== projectId && !characterIds.has(item.characterId));
  return true;
}

module.exports = {
  assertNoActiveProjectVideoGeneration,
  cascadeProjectData,
  collectProjectCosCleanupCandidates,
  compensateProjectAssetCleanup,
  finalizeProjectAssetCleanup,
  finalizeProjectAssetCleanupDurably,
  MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
  MAX_COS_CLEANUP_ATTEMPTS,
  normalizeCosCleanupTask,
  projectAssetRoot,
  retryPendingProjectAssetCleanups,
  retryPendingCosCleanups,
  stageCosAssetCleanup,
  stageProjectAssetCleanup
};
