const crypto = require("node:crypto");

const { id } = require("./id");
const { resolveCharacterAccess } = require("./characterAccess");
const { isEnabledStatus, isUsableProject } = require("./lifecycle");
const { canAccessProject, canOperatePlatformAccount } = require("./permissions");
const { validateProductionModelSelection } = require("./ai/modelCatalog");
const { resolveModelConfig } = require("./ai/modelResolver");
const {
  readDatabase: defaultReadDatabase,
  transaction: defaultTransaction
} = require("./db");

const VIDEO_GENERATION_JOB_TYPE = "video.shot.generate";
const RECOVERABLE_STATES = new Set(["SUBMITTING", "GENERATING", "TRANSFERRING", "CANCEL_REQUESTED"]);
const TERMINAL_STATES = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);
const RETRYABLE_PROVIDER_CODES = new Set([
  "PROVIDER_TIMEOUT", "PROVIDER_RATE_LIMITED", "PROVIDER_UNAVAILABLE"
]);
const DEFAULT_LEASE_MS = 60_000;
const MAX_LEASE_MS = 30 * 60_000;
const MAX_POLL_DELAY_MS = 5 * 60_000;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const ACTIVE_VIDEO_TASKS = new Set();
const SAFE_FAILURE_MESSAGES = Object.freeze({
  PROVIDER_TIMEOUT: "Video generation provider is temporarily unavailable.",
  PROVIDER_RATE_LIMITED: "Video generation provider is temporarily unavailable.",
  PROVIDER_UNAVAILABLE: "Video generation provider is temporarily unavailable.",
  PROVIDER_REJECTED: "Video generation request was rejected.",
  CONTENT_POLICY_REJECTED: "Video generation was rejected by content policy.",
  PROVIDER_AUTHORIZATION_FAILED: "Video generation provider authorization failed.",
  PROVIDER_MALFORMED_RESPONSE: "Video generation provider returned an invalid response.",
  SUPPLIER_TIMEOUT: "Generated video transfer is temporarily unavailable.",
  SUPPLIER_DOWNLOAD_FAILED: "Generated video transfer is temporarily unavailable.",
  SUPPLIER_DNS_FAILED: "Generated video transfer is temporarily unavailable.",
  VIDEO_TRANSFER_UNAVAILABLE: "Generated video transfer is temporarily unavailable.",
  COS_UPLOAD_UNAVAILABLE: "Generated video storage is temporarily unavailable.",
  COS_HEAD_UNAVAILABLE: "Generated video storage is temporarily unavailable.",
  COS_HEAD_MISMATCH: "Generated video storage verification failed.",
  COS_DELETE_UNAVAILABLE: "Generated video cleanup is temporarily unavailable.",
  MEDIA_TYPE_INVALID: "Generated video media validation failed.",
  MEDIA_TOO_LARGE: "Generated video media validation failed.",
  MEDIA_LENGTH_MISMATCH: "Generated video media validation failed.",
  MEDIA_HASH_MISMATCH: "Generated video media validation failed.",
  MEDIA_FORMAT_INVALID: "Generated video media validation failed.",
  MEDIA_DURATION_INVALID: "Generated video media validation failed.",
  SUPPLIER_HOST_REJECTED: "Generated video source was rejected.",
  SUPPLIER_REDIRECT_LIMIT: "Generated video source was rejected.",
  SUPPLIER_URL_INVALID: "Generated video source was rejected."
});

function fail(message, statusCode = 409) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function requiredId(value, label) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!SAFE_ID.test(normalized)) throw fail(`${label} is invalid`, 400);
  return normalized;
}

function clock(options = {}) {
  const value = typeof options.now === "function" ? options.now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.valueOf())) throw fail("Video task clock is invalid", 500);
  return date;
}

function collections(db) {
  if (!db || typeof db !== "object") throw fail("Database is required", 500);
  db.videoGenerationTasks ||= [];
  db.jobs ||= [];
  return db;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function uniqueIds(values, label) {
  if (!Array.isArray(values)) throw fail(`${label} must be an array`, 400);
  return [...new Set(values.map((value) => requiredId(value, label)))].sort();
}

function controlledInput(input) {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt || prompt.length > 12_000) throw fail("prompt is invalid", 400);
  const aspectRatio = String(input.aspectRatio || "");
  if (!["16:9", "9:16", "1:1"].includes(aspectRatio)) throw fail("aspectRatio is invalid", 400);
  const durationSeconds = Number(input.durationSeconds);
  if (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 30) {
    throw fail("durationSeconds is invalid", 400);
  }
  const resolution = String(input.resolution || "");
  if (!["480p", "720p", "1080p"].includes(resolution)) throw fail("resolution is invalid", 400);
  if (typeof input.watermark !== "boolean") throw fail("watermark is invalid", 400);
  return {
    prompt,
    aspectRatio,
    durationSeconds,
    resolution,
    watermark: input.watermark,
    characterIds: uniqueIds(input.characterIds || [], "characterIds"),
    referenceAssetIds: uniqueIds(input.referenceAssetIds || [], "referenceAssetIds")
  };
}

function enabled(item) {
  return item && isEnabledStatus(item.status);
}

const VISUAL_IDENTITY_FIELDS = [
  "gender", "age", "appearance", "face", "hair", "clothing", "height", "bodyType",
  "personalityStyle", "visualStyle", "defaultSceneStyle", "style"
];
const PROJECT_VISUAL_FIELDS = [
  "brandTone", "visualStyle", "defaultSceneStyle", "palette", "colorPalette", "lighting", "composition"
];

function controlledVisualObject(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result = {};
  for (const field of fields) {
    const item = value[field];
    if (typeof item === "string" && item.trim()) result[field] = item.trim().slice(0, 500);
    else if (Number.isFinite(item)) result[field] = item;
  }
  return result;
}

function characterVisualIdentity(character) {
  return controlledVisualObject(character?.visualIdentity, VISUAL_IDENTITY_FIELDS);
}

function projectVisualIdentity(project) {
  return {
    ...controlledVisualObject(project, PROJECT_VISUAL_FIELDS),
    ...controlledVisualObject(project?.visualRules, PROJECT_VISUAL_FIELDS)
  };
}

function visualHash(value) {
  return sha256(stableJson(value));
}

function liveReferenceAsset(db, task, snapshot) {
  const confirmation = (db.assetConfirmations || []).find((item) => item.id === snapshot.confirmationId
    && item.projectId === task.projectId && item.videoProjectId === task.videoProjectId
    && item.shotId === task.shotId && item.shotVersionId === task.shotVersionId
    && item.assetId === snapshot.assetId && item.candidateId === snapshot.candidateId
    && item.status === "confirmed" && item.assetSource === snapshot.assetSource
    && item.assetVersion === snapshot.version);
  const candidate = (db.assetCandidates || []).find((item) => item.id === snapshot.candidateId
    && item.projectId === task.projectId && item.videoProjectId === task.videoProjectId
    && item.storyboardId === task.storyboardId && item.shotId === task.shotId
    && item.shotVersionId === task.shotVersionId && item.assetId === snapshot.assetId
    && item.assetSource === snapshot.assetSource && item.assetVersion === snapshot.version
    && item.status === "active" && item.confirmationStatus === "confirmed");
  if (!confirmation || !candidate) throw fail("Asset identity changed");
  if (snapshot.assetSource === "character_reference") {
    const authorization = candidate.authorizationSnapshot;
    const characterId = typeof authorization?.characterId === "string" ? authorization.characterId : "";
    let access;
    try {
      access = resolveCharacterAccess(db, {
        consumerProjectId: task.projectId, consumerAccountId: task.accountId, characterId
      });
    } catch { throw fail("Asset authorization changed"); }
    const matches = (db.characterReferences || []).filter((item) => item.id === snapshot.assetId
      && item.characterId === characterId && item.status === "active");
    const reference = matches.length === 1 ? matches[0] : null;
    const version = reference?.updatedAt || "1";
    if (!reference || version !== snapshot.version || reference.sha256 !== snapshot.contentHash
      || authorization?.referenceId !== reference.id
      || authorization?.consumerProjectId !== task.projectId
      || authorization?.consumerAccountId !== task.accountId
      || (authorization?.grantId || null) !== (access.grant?.id || null)
      || authorization?.scope !== access.source) throw fail("Asset authorization changed");
    return {
      id: reference.id, mimeType: reference.mimeType, relativePath: reference.relativePath,
      assetSource: "character_reference", contentHash: reference.sha256, version
    };
  }
  const matches = (db.assets || []).filter((item) => item.id === snapshot.assetId);
  const asset = matches.length === 1 ? matches[0] : null;
  if (!asset || asset.projectId !== task.projectId || !enabled(asset)
    || (asset.assetSource || "project_asset") !== snapshot.assetSource
    || (asset.version ?? null) !== snapshot.version
    || (asset.contentHash || null) !== snapshot.contentHash
    || (Array.isArray(asset.allowedAccountIds) && !asset.allowedAccountIds.includes(task.accountId))) {
    throw fail("Asset identity changed");
  }
  return {
    id: asset.id, mimeType: asset.mimeType, relativePath: asset.relativePath,
    assetSource: snapshot.assetSource, contentHash: asset.contentHash, version: asset.version
  };
}

function findBindings(db, task) {
  const project = (db.projects || []).find((item) => item.id === task.projectId);
  if (!isUsableProject(project)) throw fail("Project is no longer active");
  const user = (db.users || []).find((item) => item.id === task.actorId && enabled(item));
  if (!user || !canAccessProject(user, task.projectId, db)) throw fail("User access was revoked");
  if (!canOperatePlatformAccount(user, task.projectId, task.accountId, db)) {
    throw fail("Account access was revoked");
  }
  const videoProject = (db.videoProjects || []).find((item) => item.id === task.videoProjectId
    && item.projectId === task.projectId && item.platformAccountId === task.accountId);
  if (!videoProject || videoProject.storyboardId !== task.storyboardId || videoProject.status === "CANCELLED") {
    throw fail("Video project or storyboard changed");
  }
  const storyboard = (db.storyboards || []).find((item) => item.id === task.storyboardId
    && item.videoProjectId === task.videoProjectId);
  if (!storyboard) throw fail("Storyboard changed");
  const shot = (db.shots || []).find((item) => item.id === task.shotId
    && item.videoProjectId === task.videoProjectId && item.storyboardId === task.storyboardId && enabled(item));
  if (!shot || shot.currentVersionId !== task.shotVersionId) throw fail("Shot version changed");
  const shotVersion = (db.shotVersions || []).find((item) => item.id === task.shotVersionId
    && item.shotId === task.shotId);
  if (!shotVersion || shotVersion.visualType !== "ai_video") throw fail("Shot version changed");
  const liveCharacterIds = [...new Set((shotVersion.characterBindings || [])
    .map((binding) => binding?.characterId).filter(Boolean))].sort();
  const queuedCharacterIds = task.characterSnapshots.map((item) => item.characterId).sort();
  if (stableJson(liveCharacterIds) !== stableJson(queuedCharacterIds)) throw fail("Role binding changed");
  const workflow = (db.workflows || []).find((item) => item.id === videoProject.workflowId
    && item.projectId === task.projectId && enabled(item));
  let resolvedModel;
  try {
    resolvedModel = resolveModelConfig(db, {
      projectId: task.projectId,
      accountId: task.accountId,
      nodeKey: "video_generate",
      taskType: "video_generate",
      capability: "video_generation",
      nodeConfig: workflow?.nodeAiConfig?.video_generate || {},
      production: true
    });
  } catch {
    throw fail("Video model changed");
  }
  if (resolvedModel.primaryModel.id !== task.modelId || resolvedModel.fallbackModel) {
    throw fail("Video model changed");
  }
  const model = validateProductionModelSelection(db, task.modelId, "video_generation");
  if (String(model.provider || "").trim().toLowerCase() !== "seedance") throw fail("Video model changed");
  for (const snapshot of task.characterSnapshots) {
    let access;
    try {
      access = resolveCharacterAccess(db, {
        consumerProjectId: task.projectId,
        consumerAccountId: task.accountId,
        characterId: snapshot.characterId
      });
    } catch {
      throw fail("Character authorization changed");
    }
    if (access.promptVersion.id !== snapshot.promptVersionId
      || (access.grant?.id || null) !== snapshot.grantId
      || visualHash(characterVisualIdentity(access.character)) !== snapshot.visualIdentityHash) {
      throw fail("Character authorization changed");
    }
  }
  const referenceAssets = task.assetSnapshots.map((snapshot) => liveReferenceAsset(db, task, snapshot));
  return { project, videoProject, storyboard, shot, shotVersion, model, referenceAssets };
}

function snapshotsFor(db, normalized, taskIdentity) {
  const characterSnapshots = normalized.characterIds.map((characterId) => {
    let access;
    try {
      access = resolveCharacterAccess(db, {
        consumerProjectId: taskIdentity.projectId,
        consumerAccountId: taskIdentity.accountId,
        characterId
      });
    } catch {
      throw fail("Character authorization is not available", 400);
    }
    return {
      characterId,
      promptVersionId: access.promptVersion.id,
      grantId: access.grant?.id || null,
      visualIdentityHash: visualHash(characterVisualIdentity(access.character))
    };
  });
  const assetSnapshots = normalized.referenceAssetIds.map((assetId) => {
    const confirmation = (db.assetConfirmations || []).find((item) => item.projectId === taskIdentity.projectId
      && item.videoProjectId === taskIdentity.videoProjectId && item.shotId === taskIdentity.shotId
      && item.shotVersionId === taskIdentity.shotVersionId && item.assetId === assetId
      && item.status === "confirmed");
    if (!confirmation) throw fail("Reference asset is not confirmed", 400);
    const candidate = (db.assetCandidates || []).find((item) => item.id === confirmation.candidateId);
    const seed = {
      assetId,
      confirmationId: confirmation.id,
      candidateId: candidate?.id,
      assetSource: confirmation.assetSource,
      version: confirmation.assetVersion,
      contentHash: null
    };
    if (!candidate) throw fail("Reference asset candidate is not available", 400);
    if (seed.assetSource === "character_reference") {
      const reference = (db.characterReferences || []).find((item) => item.id === assetId);
      seed.contentHash = reference?.sha256 || null;
    } else {
      const asset = (db.assets || []).find((item) => item.id === assetId);
      seed.contentHash = asset?.contentHash || null;
    }
    liveReferenceAsset(db, { ...taskIdentity, storyboardId: taskIdentity.storyboardId }, seed);
    return seed;
  });
  return { characterSnapshots, assetSnapshots };
}

function safeTask(task) {
  const allowed = [
    "id", "projectId", "accountId", "videoProjectId", "storyboardId", "shotId", "shotVersionId",
    "modelId", "provider", "status", "attemptCount", "pollCount", "nextPollAt", "safeErrorCode",
    "safeErrorMessage", "submittedAt", "completedAt", "createdAt", "updatedAt"
  ];
  const result = {};
  for (const key of allowed) if (task[key] !== undefined) result[key] = task[key];
  return structuredClone(result);
}

function queueShotVideoGeneration(db, input = {}, actor = {}, options = {}) {
  collections(db);
  const identity = {
    projectId: requiredId(input.projectId, "projectId"),
    accountId: requiredId(input.accountId, "accountId"),
    videoProjectId: requiredId(input.videoProjectId, "videoProjectId"),
    storyboardId: requiredId(input.storyboardId, "storyboardId"),
    shotId: requiredId(input.shotId, "shotId"),
    shotVersionId: requiredId(input.shotVersionId, "shotVersionId"),
    modelId: requiredId(input.modelId, "modelId"),
    actorId: requiredId(actor.id, "actor.id")
  };
  const normalized = controlledInput(input);
  const snapshot = snapshotsFor(db, normalized, identity);
  const controlledInputHash = sha256(stableJson({ ...normalized, ...snapshot }));
  const idempotencyKey = sha256(stableJson({
    shotVersionId: identity.shotVersionId,
    modelId: identity.modelId,
    controlledInputHash
  }));
  const duplicate = db.videoGenerationTasks.find((item) => item.idempotencyKey === idempotencyKey);
  if (duplicate) return safeTask(duplicate);
  const now = clock(options).toISOString();
  const task = {
    id: id("video_task"),
    ...identity,
    provider: "seedance",
    controlledInput: normalized,
    controlledInputHash,
    idempotencyKey,
    ...snapshot,
    status: "SUBMITTING",
    providerTaskId: null,
    attemptCount: 0,
    pollCount: 0,
    nextPollAt: now,
    leaseToken: null,
    leaseExpiresAt: null,
    safeErrorCode: null,
    safeErrorMessage: null,
    submittedAt: null,
    completedAt: null,
    createdAt: now,
    updatedAt: now
  };
  findBindings(db, task);
  db.videoGenerationTasks.push(task);
  db.jobs.push({
    id: id("job"), type: VIDEO_GENERATION_JOB_TYPE, projectId: identity.projectId,
    payload: { videoGenerationTaskId: task.id }, status: "QUEUED",
    createdAt: now, updatedAt: now
  });
  return safeTask(task);
}

function leaseMs(dependencies) {
  const value = Number(dependencies.leaseDurationMs ?? DEFAULT_LEASE_MS);
  return Number.isFinite(value) ? Math.max(1_000, Math.min(value, MAX_LEASE_MS)) : DEFAULT_LEASE_MS;
}

function leaseExpired(task, now) {
  const expiry = new Date(task.leaseExpiresAt || 0).valueOf();
  return !Number.isFinite(expiry) || expiry <= now.valueOf();
}

function transact(dependencies, mutator) {
  return (dependencies.transaction || defaultTransaction)(mutator);
}

function claimTask(taskId, dependencies) {
  const now = clock(dependencies);
  if (ACTIVE_VIDEO_TASKS.has(taskId)) throw fail("Video generation task is not claimable");
  const claimed = transact(dependencies, (db) => {
    collections(db);
    const task = db.videoGenerationTasks.find((item) => item.id === taskId);
    if (!task) throw fail("Video generation task is not available", 404);
    if (TERMINAL_STATES.has(task.status)) return { terminal: safeTask(task), task: null };
    if (!RECOVERABLE_STATES.has(task.status)) throw fail("Video generation task is not claimable");
    if (task.leaseToken && !leaseExpired(task, now)) throw fail("Video generation task is not claimable");
    if (["GENERATING", "TRANSFERRING", "CANCEL_REQUESTED"].includes(task.status)
      && task.nextPollAt && new Date(task.nextPollAt) > now) return { deferred: safeTask(task), task: null };
    if (task.status !== "CANCEL_REQUESTED") {
      try {
        findBindings(db, task);
      } catch (error) {
        task.status = "FAILED";
        task.safeErrorCode = "INPUT_INVALIDATED";
        task.safeErrorMessage = "Video generation inputs are no longer current.";
        task.completedAt = now.toISOString();
        task.leaseToken = null;
        task.leaseExpiresAt = null;
        task.updatedAt = now.toISOString();
        return { invalidated: String(error?.message || "Video generation inputs changed"), task: null };
      }
    }
    task.leaseToken = crypto.randomBytes(18).toString("base64url");
    task.leaseExpiresAt = new Date(now.valueOf() + leaseMs(dependencies)).toISOString();
    task.updatedAt = now.toISOString();
    return { task: structuredClone(task), terminal: null };
  });
  if (claimed.invalidated) throw fail(claimed.invalidated);
  return claimed;
}

function startLeaseHeartbeat(task, dependencies) {
  const schedule = dependencies.setIntervalImpl || setInterval;
  const cancel = dependencies.clearIntervalImpl || clearInterval;
  const intervalMs = Math.max(250, Math.floor(leaseMs(dependencies) / 3));
  const handle = schedule(() => {
    try {
      transact(dependencies, (db) => {
        const stored = (db.videoGenerationTasks || []).find((item) => item.id === task.id);
        if (!stored || stored.leaseToken !== task.leaseToken || TERMINAL_STATES.has(stored.status)) return;
        const now = clock(dependencies);
        stored.leaseExpiresAt = new Date(now.valueOf() + leaseMs(dependencies)).toISOString();
        stored.updatedAt = now.toISOString();
      });
    } catch {}
  }, intervalMs);
  handle?.unref?.();
  return () => cancel(handle);
}

function liveOwnedTask(db, taskId, leaseToken) {
  const task = (db.videoGenerationTasks || []).find((item) => item.id === taskId);
  if (!task) throw fail("Video generation task is not available", 404);
  if (["CANCEL_REQUESTED", "CANCELLED"].includes(task.status)) throw fail("Video generation task cancellation was requested");
  if (task.leaseToken !== leaseToken) throw fail("Video generation task lease ownership changed");
  return task;
}

function leasedTask(db, taskId, leaseToken) {
  const task = (db.videoGenerationTasks || []).find((item) => item.id === taskId);
  if (!task) throw fail("Video generation task is not available", 404);
  if (task.leaseToken !== leaseToken) throw fail("Video generation task lease ownership changed");
  return task;
}

function invalidateTask(task, now) {
  task.status = "FAILED";
  task.safeErrorCode = "INPUT_INVALIDATED";
  task.safeErrorMessage = "Video generation inputs are no longer current.";
  task.completedAt = now.toISOString();
  task.leaseToken = null;
  task.leaseExpiresAt = null;
  task.updatedAt = now.toISOString();
}

function release(task, dependencies, mutate) {
  const committed = transact(dependencies, (db) => {
    const stored = liveOwnedTask(db, task.id, task.leaseToken);
    try {
      findBindings(db, stored);
    } catch (error) {
      invalidateTask(stored, clock(dependencies));
      return { invalidated: String(error?.message || "Video generation inputs changed") };
    }
    mutate(stored, db);
    stored.leaseToken = null;
    stored.leaseExpiresAt = null;
    stored.updatedAt = clock(dependencies).toISOString();
    return { task: safeTask(stored) };
  });
  if (committed.invalidated) throw fail(committed.invalidated);
  return committed.task;
}

function assembledPrompt(db, task, bindings) {
  const identities = task.characterSnapshots.map((snapshot) => {
    const access = resolveCharacterAccess(db, {
      consumerProjectId: task.projectId, consumerAccountId: task.accountId, characterId: snapshot.characterId
    });
    return characterVisualIdentity(access.character);
  }).filter((value) => Object.keys(value).length);
  const projectRules = projectVisualIdentity(bindings.project);
  const controlledSections = [
    identities.length ? `Character visual identities: ${stableJson(identities)}` : "",
    Object.keys(projectRules).length ? `Project visual rules: ${stableJson(projectRules)}` : ""
  ].filter(Boolean).join("\n");
  const authoredLimit = Math.max(1, 12_000 - controlledSections.length - (controlledSections ? 1 : 0));
  return [task.controlledInput.prompt.slice(0, authoredLimit), controlledSections].filter(Boolean).join("\n");
}

async function providerInput(task, dependencies) {
  const db = (dependencies.readDatabase || defaultReadDatabase)();
  const bindings = findBindings(db, task);
  let references = { referenceImageUrls: [], referenceVideoUrls: [], referenceAudioUrls: [] };
  if (bindings.referenceAssets.length) {
    if (typeof dependencies.resolveReferenceAssets !== "function") {
      throw fail("Video reference resolver is not configured", 500);
    }
    references = await dependencies.resolveReferenceAssets({ bindingId: task.id, assets: bindings.referenceAssets });
  }
  return {
    shotId: task.shotId,
    shotVersionId: task.shotVersionId,
    controlledUserId: task.actorId,
    prompt: assembledPrompt(db, task, bindings),
    referenceImageUrls: references.referenceImageUrls || [],
    referenceVideoUrls: references.referenceVideoUrls || [],
    referenceAudioUrls: references.referenceAudioUrls || [],
    aspectRatio: task.controlledInput.aspectRatio,
    durationSeconds: task.controlledInput.durationSeconds,
    resolution: task.controlledInput.resolution,
    watermark: task.controlledInput.watermark,
    idempotencyKey: task.idempotencyKey
  };
}

function pollDelay(task, dependencies) {
  const count = Math.max(0, Number(task.pollCount) || 0);
  const base = Math.min(MAX_POLL_DELAY_MS, 5_000 * (2 ** Math.min(count, 6)));
  const random = typeof dependencies.random === "function" ? dependencies.random() : Math.random();
  const jitter = Math.floor(base * 0.2 * Math.max(0, Math.min(1, Number(random) || 0)));
  return Math.min(MAX_POLL_DELAY_MS, base + jitter);
}

function safeFailure(error) {
  const code = Object.hasOwn(SAFE_FAILURE_MESSAGES, error?.code) ? error.code : "PROVIDER_UNAVAILABLE";
  return { code, message: SAFE_FAILURE_MESSAGES[code], retryable: error?.retryable === true };
}

function storageRecord(value) {
  const record = value && typeof value === "object" ? value : {};
  const contentLength = Number(record.contentLength);
  const durationSeconds = Number(record.durationSeconds);
  const contentHash = typeof record.contentHash === "string" ? record.contentHash : "";
  const objectKey = typeof record.objectKey === "string" ? record.objectKey : "";
  if (!SAFE_ID.test(String(record.bucket || "")) || !SAFE_ID.test(String(record.region || ""))
    || !/^projects\/[A-Za-z0-9._-]+\/videos\/[A-Za-z0-9._-]+\/shots\/[A-Za-z0-9._-]+\/versions\/[A-Za-z0-9._-]+\/[a-f0-9]{64}\.mp4$/.test(objectKey)
    || !/^[a-f0-9]{64}$/.test(contentHash) || record.contentType !== "video/mp4"
    || !Number.isSafeInteger(contentLength) || contentLength <= 0
    || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    const error = new Error("invalid storage result");
    error.code = "COS_HEAD_MISMATCH";
    error.retryable = true;
    throw error;
  }
  return {
    bucket: record.bucket, region: record.region, objectKey, contentHash,
    contentType: "video/mp4", contentLength, durationSeconds
  };
}

async function transferSucceededVideo(task, temporaryVideoUrl, dependencies) {
  if (!dependencies.videoStorage || typeof dependencies.videoStorage.storeSupplierVideo !== "function") {
    return release(task, dependencies, (stored) => {
      stored.status = "TRANSFERRING";
      stored.pollCount = (Number(stored.pollCount) || 0) + 1;
      stored.nextPollAt = clock(dependencies).toISOString();
    });
  }
  transact(dependencies, (db) => {
    const stored = liveOwnedTask(db, task.id, task.leaseToken);
    findBindings(db, stored);
    stored.status = "TRANSFERRING";
    stored.pollCount = (Number(stored.pollCount) || 0) + 1;
    stored.nextPollAt = clock(dependencies).toISOString();
    stored.updatedAt = clock(dependencies).toISOString();
  });
  task.status = "TRANSFERRING";
  const storedVideo = storageRecord(await dependencies.videoStorage.storeSupplierVideo({
    supplierUrl: temporaryVideoUrl,
    projectId: task.projectId,
    videoProjectId: task.videoProjectId,
    shotId: task.shotId,
    shotVersionId: task.shotVersionId,
    expectedDurationSeconds: task.controlledInput.durationSeconds,
    beforeUpload: (intent) => persistTransferIntent(task, dependencies, intent)
  }));
  const afterUpload = dependencies.readDatabase().videoGenerationTasks?.find((item) => item.id === task.id);
  if (afterUpload?.status === "CANCEL_REQUESTED") {
    return cleanupCancellationObject(task, dependencies, storedVideo);
  }
  return commitStoredVideo(task, storedVideo, dependencies);
}

function persistTransferIntent(task, dependencies, intent) {
  const normalized = storageRecord(intent);
  return transact(dependencies, (db) => {
    const stored = leasedTask(db, task.id, task.leaseToken);
    if (!["TRANSFERRING", "CANCEL_REQUESTED"].includes(stored.status)) {
      throw fail("Video generation task transfer state changed");
    }
    stored.transferStorageIntent = normalized;
    stored.updatedAt = clock(dependencies).toISOString();
    return structuredClone(normalized);
  });
}

function commitStoredVideo(task, storedVideo, dependencies) {
  return release(task, dependencies, (stored, db) => {
    let asset = (db.assets || []).find((item) => item.projectId === stored.projectId
      && item.videoProjectId === stored.videoProjectId && item.shotId === stored.shotId
      && item.shotVersionId === stored.shotVersionId && item.sourceType === "generated_video"
      && item.storageProvider === "cos" && item.storageObjectKey === storedVideo.objectKey
      && item.contentHash === storedVideo.contentHash && item.status !== "deleted");
    if (!asset) {
      asset = {
        id: id("asset"), projectId: stored.projectId, videoProjectId: stored.videoProjectId,
        shotId: stored.shotId, shotVersionId: stored.shotVersionId, sourceType: "generated_video",
        status: "active", storageProvider: "cos", storageBucket: storedVideo.bucket,
        storageRegion: storedVideo.region, storageObjectKey: storedVideo.objectKey,
        contentHash: storedVideo.contentHash, contentType: storedVideo.contentType,
        contentLength: storedVideo.contentLength, durationSeconds: storedVideo.durationSeconds,
        createdAt: clock(dependencies).toISOString(), updatedAt: clock(dependencies).toISOString()
      };
      db.assets ||= [];
      db.assets.push(asset);
    }
    const shotVersion = (db.shotVersions || []).find((item) => item.id === stored.shotVersionId
      && item.shotId === stored.shotId);
    if (!shotVersion) throw fail("Shot version changed");
    shotVersion.generatedVideoAssetId = asset.id;
    shotVersion.updatedAt = clock(dependencies).toISOString();
    stored.resultAssetId = asset.id;
    stored.storageProvider = "cos";
    stored.storageBucket = storedVideo.bucket;
    stored.storageRegion = storedVideo.region;
    stored.storageObjectKey = storedVideo.objectKey;
    stored.contentHash = storedVideo.contentHash;
    stored.contentType = storedVideo.contentType;
    stored.contentLength = storedVideo.contentLength;
    stored.durationSeconds = storedVideo.durationSeconds;
    delete stored.transferStorageIntent;
    stored.status = "SUCCEEDED";
    stored.safeErrorCode = null;
    stored.safeErrorMessage = null;
    stored.completedAt = clock(dependencies).toISOString();
    stored.nextPollAt = null;
  });
}

async function reuseTransferIntent(task, dependencies) {
  if (task.status !== "TRANSFERRING" || !task.transferStorageIntent
    || typeof dependencies.videoStorage?.verifyStoredVideo !== "function") return null;
  const intent = storageRecord(task.transferStorageIntent);
  if (!(await dependencies.videoStorage.verifyStoredVideo(intent))) return null;
  return commitStoredVideo(task, intent, dependencies);
}

async function reuseExistingAsset(task, dependencies) {
  if (task.status !== "TRANSFERRING" || typeof dependencies.videoStorage?.verifyStoredVideo !== "function") return null;
  const snapshot = dependencies.readDatabase();
  const asset = (snapshot.assets || []).find((item) => item.projectId === task.projectId
    && item.videoProjectId === task.videoProjectId && item.shotId === task.shotId
    && item.shotVersionId === task.shotVersionId && item.sourceType === "generated_video"
    && item.storageProvider === "cos" && item.status !== "deleted");
  if (!asset) return null;
  const candidate = {
    bucket: asset.storageBucket, region: asset.storageRegion, objectKey: asset.storageObjectKey,
    contentHash: asset.contentHash, contentLength: Number(asset.contentLength)
  };
  if (!(await dependencies.videoStorage.verifyStoredVideo(candidate))) return null;
  return release(task, dependencies, (stored, db) => {
    const current = (db.assets || []).find((item) => item.id === asset.id
      && item.shotVersionId === stored.shotVersionId && item.storageObjectKey === asset.storageObjectKey
      && item.contentHash === asset.contentHash && item.status !== "deleted");
    if (!current) throw fail("Generated video asset changed");
    const shotVersion = (db.shotVersions || []).find((item) => item.id === stored.shotVersionId
      && item.shotId === stored.shotId);
    if (!shotVersion) throw fail("Shot version changed");
    shotVersion.generatedVideoAssetId = current.id;
    shotVersion.updatedAt = clock(dependencies).toISOString();
    stored.resultAssetId = current.id;
    stored.storageProvider = "cos";
    stored.storageBucket = current.storageBucket;
    stored.storageRegion = current.storageRegion;
    stored.storageObjectKey = current.storageObjectKey;
    stored.contentHash = current.contentHash;
    stored.contentType = current.contentType;
    stored.contentLength = current.contentLength;
    stored.durationSeconds = current.durationSeconds;
    stored.status = "SUCCEEDED";
    stored.safeErrorCode = null;
    stored.safeErrorMessage = null;
    stored.completedAt = clock(dependencies).toISOString();
    stored.nextPollAt = null;
  });
}

function recordFailure(task, dependencies, error) {
  const failure = safeFailure(error);
  return transact(dependencies, (db) => {
    const stored = liveOwnedTask(db, task.id, task.leaseToken);
    stored.safeErrorCode = failure.code;
    stored.safeErrorMessage = failure.message;
    stored.attemptCount = (Number(stored.attemptCount) || 0) + 1;
    if (failure.retryable) {
      stored.nextPollAt = new Date(clock(dependencies).valueOf() + pollDelay(stored, dependencies)).toISOString();
    } else {
      stored.status = "FAILED";
      stored.completedAt = clock(dependencies).toISOString();
    }
    stored.leaseToken = null;
    stored.leaseExpiresAt = null;
    stored.updatedAt = clock(dependencies).toISOString();
    return safeTask(stored);
  });
}

function closeCancellation(task, dependencies) {
  return transact(dependencies, (db) => {
    const stored = leasedTask(db, task.id, task.leaseToken);
    if (stored.status !== "CANCEL_REQUESTED") throw fail("Video generation task cancellation state changed");
    stored.status = "CANCELLED";
    stored.safeErrorCode = null;
    stored.safeErrorMessage = null;
    stored.nextPollAt = null;
    stored.completedAt = clock(dependencies).toISOString();
    stored.leaseToken = null;
    stored.leaseExpiresAt = null;
    stored.updatedAt = clock(dependencies).toISOString();
    return safeTask(stored);
  });
}

function retryCancellation(task, dependencies, code = "PROVIDER_UNAVAILABLE") {
  return transact(dependencies, (db) => {
    const stored = leasedTask(db, task.id, task.leaseToken);
    if (stored.status !== "CANCEL_REQUESTED") throw fail("Video generation task cancellation state changed");
    stored.safeErrorCode = code;
    stored.safeErrorMessage = SAFE_FAILURE_MESSAGES[code] || SAFE_FAILURE_MESSAGES.PROVIDER_UNAVAILABLE;
    stored.attemptCount = (Number(stored.attemptCount) || 0) + 1;
    stored.nextPollAt = new Date(clock(dependencies).valueOf() + pollDelay(stored, dependencies)).toISOString();
    stored.leaseToken = null;
    stored.leaseExpiresAt = null;
    stored.updatedAt = clock(dependencies).toISOString();
    return safeTask(stored);
  });
}

async function cleanupCancellationObject(task, dependencies, uploadedRecord = null) {
  const identity = transact(dependencies, (db) => {
    const stored = leasedTask(db, task.id, task.leaseToken);
    if (stored.status !== "CANCEL_REQUESTED") throw fail("Video generation task cancellation state changed");
    if (uploadedRecord) stored.cancellationStorage = storageRecord(uploadedRecord);
    else if (!stored.cancellationStorage && stored.transferStorageIntent) {
      stored.cancellationStorage = storageRecord(stored.transferStorageIntent);
    }
    if (!stored.cancellationStorage) throw fail("Cancelled video cleanup identity is unavailable");
    stored.updatedAt = clock(dependencies).toISOString();
    return structuredClone(stored.cancellationStorage);
  });
  if (typeof dependencies.videoStorage?.deleteObject !== "function") {
    return retryCancellation(task, dependencies, "COS_DELETE_UNAVAILABLE");
  }
  try {
    await dependencies.videoStorage.deleteObject(identity);
  } catch {
    return retryCancellation(task, dependencies, "COS_DELETE_UNAVAILABLE");
  }
  return closeCancellation(task, dependencies);
}

async function processVideoGenerationTask(taskId, suppliedDependencies = {}) {
  const dependencies = {
    readDatabase: defaultReadDatabase,
    transaction: defaultTransaction,
    ...suppliedDependencies
  };
  requiredId(taskId, "taskId");
  if (!dependencies.provider || typeof dependencies.provider !== "object") {
    throw fail("Video generation provider is required", 500);
  }
  const claim = claimTask(taskId, dependencies);
  if (claim.terminal) return claim.terminal;
  if (claim.deferred) return claim.deferred;
  const task = claim.task;
  ACTIVE_VIDEO_TASKS.add(task.id);
  const stopLeaseHeartbeat = startLeaseHeartbeat(task, dependencies);
  try {
    if (task.status === "CANCEL_REQUESTED") {
      if (task.cancellationStorage || task.transferStorageIntent) return cleanupCancellationObject(task, dependencies);
      if (!task.providerTaskId) return closeCancellation(task, dependencies);
      if (task.cancelOriginStatus === "TRANSFERRING" && typeof dependencies.provider.getTask === "function") {
        try {
          const result = await dependencies.provider.getTask(task.providerTaskId);
          if (result?.status === "SUCCEEDED") {
            if (typeof dependencies.videoStorage?.storeSupplierVideo !== "function") {
              return retryCancellation(task, dependencies, "COS_DELETE_UNAVAILABLE");
            }
            const storedVideo = storageRecord(await dependencies.videoStorage.storeSupplierVideo({
              supplierUrl: result.temporaryVideoUrl,
              projectId: task.projectId, videoProjectId: task.videoProjectId,
              shotId: task.shotId, shotVersionId: task.shotVersionId,
              expectedDurationSeconds: task.controlledInput.durationSeconds,
              beforeUpload: (intent) => persistTransferIntent(task, dependencies, intent)
            }));
            return cleanupCancellationObject(task, dependencies, storedVideo);
          }
          if (result?.status === "CANCELLED") return closeCancellation(task, dependencies);
        } catch {
          return retryCancellation(task, dependencies);
        }
      }
      if (typeof dependencies.provider.cancelTask !== "function") return retryCancellation(task, dependencies);
      try {
        const result = await dependencies.provider.cancelTask(task.providerTaskId);
        if (!["CANCELLED", "SUCCEEDED"].includes(result?.status)) return retryCancellation(task, dependencies);
        return closeCancellation(task, dependencies);
      } catch {
        return retryCancellation(task, dependencies);
      }
    }
    if (!task.providerTaskId) {
      if (typeof dependencies.provider.createTask !== "function") throw fail("Video generation provider is invalid", 500);
      const created = await dependencies.provider.createTask(await providerInput(task, dependencies));
      const committed = transact(dependencies, (db) => {
        const stored = (db.videoGenerationTasks || []).find((item) => item.id === task.id);
        if (!stored) throw fail("Video generation task is not available", 404);
        if (stored.leaseToken !== task.leaseToken) throw fail("Video generation task lease ownership changed");
        // Persist the supplier identity even if cancellation won the race, preventing a later duplicate submission.
        stored.providerTaskId ||= requiredId(created?.providerTaskId, "providerTaskId");
        stored.submittedAt ||= created?.submittedAt || clock(dependencies).toISOString();
        if (stored.status === "CANCEL_REQUESTED") {
          stored.leaseToken = null;
          stored.leaseExpiresAt = null;
          stored.nextPollAt = clock(dependencies).toISOString();
          stored.updatedAt = clock(dependencies).toISOString();
          return { cancelRequested: true, task: safeTask(stored) };
        }
        if (stored.status === "CANCELLED") {
          stored.leaseToken = null;
          stored.leaseExpiresAt = null;
          stored.updatedAt = clock(dependencies).toISOString();
          return { cancelled: true, task: safeTask(stored) };
        }
        try {
          findBindings(db, stored);
        } catch (error) {
          invalidateTask(stored, clock(dependencies));
          return { invalidated: String(error?.message || "Video generation inputs changed") };
        }
        stored.status = "GENERATING";
        stored.nextPollAt = new Date(clock(dependencies).valueOf() + pollDelay(stored, dependencies)).toISOString();
        stored.attemptCount = (Number(stored.attemptCount) || 0) + 1;
        stored.leaseToken = null;
        stored.leaseExpiresAt = null;
        stored.updatedAt = clock(dependencies).toISOString();
        return { cancelled: false, cancelRequested: false, task: safeTask(stored) };
      });
      if (committed.cancelled) throw fail("Video generation task was cancelled");
      if (committed.cancelRequested) return committed.task;
      if (committed.invalidated) throw fail(committed.invalidated);
      return committed.task;
    }
    if (task.status === "TRANSFERRING" && !dependencies.videoStorage) return release(task, dependencies, () => {});
    const reusedIntent = await reuseTransferIntent(task, dependencies);
    if (reusedIntent) return reusedIntent;
    const reused = await reuseExistingAsset(task, dependencies);
    if (reused) return reused;
    if (typeof dependencies.provider.getTask !== "function") throw fail("Video generation provider is invalid", 500);
    const result = await dependencies.provider.getTask(task.providerTaskId);
    if (result?.status === "GENERATING") {
      return release(task, dependencies, (stored) => {
        stored.pollCount = (Number(stored.pollCount) || 0) + 1;
        stored.nextPollAt = new Date(clock(dependencies).valueOf() + pollDelay(stored, dependencies)).toISOString();
      });
    }
    if (result?.status === "SUCCEEDED") {
      return await transferSucceededVideo(task, result.temporaryVideoUrl, dependencies);
    }
    if (result?.status === "CANCELLED") {
      return release(task, dependencies, (stored) => {
        stored.status = "CANCELLED";
        stored.completedAt = clock(dependencies).toISOString();
      });
    }
    const terminal = new Error(result?.safeErrorMessage || "provider failed");
    terminal.code = result?.safeErrorCode || "PROVIDER_REJECTED";
    terminal.retryable = RETRYABLE_PROVIDER_CODES.has(terminal.code);
    throw terminal;
  } catch (error) {
    if (error?.statusCode) throw error;
    return recordFailure(task, dependencies, error);
  } finally {
    stopLeaseHeartbeat();
    ACTIVE_VIDEO_TASKS.delete(task.id);
    try {
      const current = (dependencies.readDatabase || defaultReadDatabase)()
        .videoGenerationTasks?.find((item) => item.id === task.id);
      if (TERMINAL_STATES.has(current?.status)) dependencies.revokeReferenceAssets?.(task.id);
    } catch {}
  }
}

async function recoverDueVideoGenerationTasks(suppliedDependencies = {}) {
  const dependencies = { readDatabase: defaultReadDatabase, ...suppliedDependencies };
  const db = dependencies.readDatabase();
  const now = clock(dependencies);
  const due = (db.videoGenerationTasks || [])
    .filter((task) => RECOVERABLE_STATES.has(task.status)
      && !ACTIVE_VIDEO_TASKS.has(task.id)
      && (!task.leaseToken || leaseExpired(task, now))
      && (!task.nextPollAt || new Date(task.nextPollAt) <= now))
    .map((task) => task.id);
  let processed = 0;
  for (const taskId of due) {
    try {
      await processVideoGenerationTask(taskId, dependencies);
      processed += 1;
    } catch (error) {
      if (typeof dependencies.logFailure === "function") {
        dependencies.logFailure({ taskId, error: "video generation task failed" });
      }
    }
  }
  return processed;
}

function registerVideoGenerationJobHandler(jobQueue, dependencies = {}) {
  if (!jobQueue || typeof jobQueue.registerHandler !== "function") throw fail("A video job registry is required", 500);
  const processor = dependencies.processVideoGenerationTask || processVideoGenerationTask;
  jobQueue.registerHandler(VIDEO_GENERATION_JOB_TYPE, async (job) => {
    const taskId = requiredId(job?.payload?.videoGenerationTaskId, "videoGenerationTaskId");
    await processor(taskId, dependencies);
    return { videoGenerationTaskId: taskId };
  });
}

module.exports = {
  VIDEO_GENERATION_JOB_TYPE,
  queueShotVideoGeneration,
  processVideoGenerationTask,
  recoverDueVideoGenerationTasks,
  registerVideoGenerationJobHandler
};
