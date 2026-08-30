const test = require("node:test");
const assert = require("node:assert/strict");

const {
  queueShotVideoGeneration,
  processVideoGenerationTask,
  recoverDueVideoGenerationTasks,
  registerVideoGenerationJobHandler
} = require("../server/videoGenerationJobs");
const { normalizeDatabase } = require("../server/db");

const NOW = "2026-08-25T00:00:00.000Z";
const actor = { id: "operator-a" };

function fixture() {
  return {
    users: [{ id: actor.id, role: "运营人员", status: "active" }],
    projects: [{
      id: "project-a", ownerId: actor.id, status: "active",
      brandTone: "natural warm light", visualRules: { palette: "indigo and cream" }
    }],
    projectMembers: [{ projectId: "project-a", userId: actor.id, role: "operator", permissions: [] }],
    platformAccounts: [{ id: "account-a", projectId: "project-a", status: "active", platform: "douyin" }],
    workflows: [{
      id: "workflow-a", projectId: "project-a", status: "active",
      nodeAiConfig: { video_generate: { primaryModelId: "seedance-model" } }
    }],
    characters: [{
      id: "character-a", projectId: "project-a", ownerAccountId: "account-a", status: "active",
      currentPromptVersionId: "prompt-a", visualIdentity: { style: "documentary" }
    }],
    characterPromptVersions: [{ id: "prompt-a", characterId: "character-a", version: 1, prompt: "calm" }],
    characterGrants: [],
    characterReferences: [],
    videoProjects: [{
      id: "video-a", projectId: "project-a", platformAccountId: "account-a", workflowId: "workflow-a",
      storyboardId: "storyboard-a", topic: "A new product launch", aspectRatio: "9:16", status: "READY_FOR_VIDEO"
    }],
    storyboards: [{ id: "storyboard-a", videoProjectId: "video-a", revision: 1 }],
    shots: [{
      id: "shot-a", storyboardId: "storyboard-a", videoProjectId: "video-a", status: "ACTIVE",
      currentVersionId: "shot-v1"
    }],
    shotVersions: [{
      id: "shot-v1", shotId: "shot-a", version: 1, visualType: "ai_video", durationSeconds: 5,
      description: "A creator demonstrates the selected topic", scene: "studio based on the topic",
      action: "demonstrates the product", camera: "slow push in",
      characterBindings: [{ characterId: "character-a" }]
    }],
    assets: [{
      id: "reference-a", projectId: "project-a", status: "active", version: 1,
      contentHash: "asset-hash", assetSource: "project_asset", assetType: "image",
      mimeType: "image/png", relativePath: "assets/projects/project-a/reference-a.png"
    }],
    assetCandidates: [{
      id: "candidate-a", projectId: "project-a", videoProjectId: "video-a",
      storyboardId: "storyboard-a", shotId: "shot-a", shotVersionId: "shot-v1",
      assetId: "reference-a", assetVersion: 1, assetSource: "project_asset",
      status: "active", confirmationStatus: "confirmed"
    }],
    assetConfirmations: [{
      id: "confirmation-a", projectId: "project-a", videoProjectId: "video-a", shotId: "shot-a",
      shotVersionId: "shot-v1", candidateId: "candidate-a", assetId: "reference-a",
      assetVersion: 1, assetSource: "project_asset", status: "confirmed"
    }],
    aiModels: [{
      id: "seedance-model", provider: "seedance", modelName: "seedance-2.0", status: "active",
      capabilities: ["video_generation"]
    }],
    modelRoutes: [{
      id: "route-a", taskType: "video_generate", capability: "video_generation",
      modelId: "seedance-model", provider: "seedance", status: "active"
    }],
    videoGenerationTasks: [],
    jobs: []
  };
}

function input(patch = {}) {
  return {
    projectId: "project-a", accountId: "account-a", videoProjectId: "video-a",
    storyboardId: "storyboard-a", shotId: "shot-a", shotVersionId: "shot-v1",
    characterIds: ["character-a"], referenceAssetIds: ["reference-a"], modelId: "seedance-model",
    prompt: "Show the current product launch in the authored studio scene.", aspectRatio: "9:16",
    durationSeconds: 5, resolution: "720p", watermark: false,
    ...patch
  };
}

function deps(db, provider, patch = {}) {
  return {
    readDatabase: () => db,
    transaction: (mutator) => mutator(db),
    provider,
    now: () => new Date(NOW),
    random: () => 0,
    leaseDurationMs: 60_000,
    resolveReferenceAssets: async () => ({
      referenceImageUrls: ["https://references.example.test/opaque-image-token"],
      referenceVideoUrls: [], referenceAudioUrls: []
    }),
    ...patch
  };
}

test("database normalization creates durable video task storage", () => {
  const db = fixture();
  delete db.videoGenerationTasks;
  normalizeDatabase(db);
  assert.deepEqual(db.videoGenerationTasks, []);
});

test("database normalization closes corrupted and legacy video task records", () => {
  const corruptCollection = fixture();
  corruptCollection.videoGenerationTasks = { bad: true };
  normalizeDatabase(corruptCollection);
  assert.deepEqual(corruptCollection.videoGenerationTasks, []);

  const legacy = fixture();
  legacy.videoGenerationTasks = [{
    id: "video-task-old", status: "mystery", attemptCount: -4, pollCount: "9",
    nextPollAt: "not-a-date", leaseToken: { secret: true }, leaseExpiresAt: "bad",
    safeErrorMessage: { raw: "secret" }
  }, { id: "video-task-known-state-but-corrupt", status: "GENERATING", providerTaskId: { raw: "secret" } }];
  normalizeDatabase(legacy);
  assert.deepEqual(legacy.videoGenerationTasks[0], {
    id: "video-task-old",
    status: "FAILED",
    attemptCount: 0,
    pollCount: 9,
    nextPollAt: null,
    leaseToken: null,
    leaseExpiresAt: null,
    safeErrorCode: "INVALID_TASK_RECORD",
    safeErrorMessage: "Video generation task record was invalid.",
    submittedAt: null,
    completedAt: null,
    createdAt: null,
    updatedAt: null
  });
  assert.equal(legacy.videoGenerationTasks[1].status, "FAILED");
  assert.equal(legacy.videoGenerationTasks[1].safeErrorCode, "INVALID_TASK_RECORD");
  assert.equal(JSON.stringify(legacy.videoGenerationTasks).includes("secret"), false);
});

test("queue is idempotent for a stable shot version, model and controlled input", () => {
  const db = fixture();
  const first = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  const second = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  assert.equal(second.id, first.id);
  assert.equal(db.videoGenerationTasks.length, 1);
  assert.equal(db.jobs.length, 1);
  assert.deepEqual(db.jobs[0].payload, { videoGenerationTaskId: first.id });
  assert.equal(db.jobs[0].type, "video.shot.generate");
  assert.equal(JSON.stringify(first).includes("bank"), false);
  assert.equal(JSON.stringify(first).includes("resume"), false);
});

test("provider creation is committed once and restart recovery reuses supplier task", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  let creates = 0;
  const provider = {
    createTask: async () => ({ providerTaskId: `supplier-${++creates}`, status: "GENERATING", submittedAt: NOW }),
    getTask: async () => ({ status: "GENERATING" })
  };
  const first = await processVideoGenerationTask(task.id, deps(db, provider));
  assert.equal(Object.hasOwn(first, "providerTaskId"), false);
  assert.equal(db.videoGenerationTasks[0].providerTaskId, "supplier-1");
  assert.equal(first.status, "GENERATING");
  db.videoGenerationTasks[0].leaseExpiresAt = "2026-08-24T23:59:00.000Z";
  db.videoGenerationTasks[0].nextPollAt = NOW;
  await processVideoGenerationTask(task.id, deps(db, provider));
  assert.equal(creates, 1);
});

test("provider submission composes live visual identity and project rules and keeps resolved URLs memory-only", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  let submitted;
  await processVideoGenerationTask(task.id, deps(db, {
    createTask: async (providerInput) => {
      submitted = providerInput;
      return { providerTaskId: "supplier-visual", status: "GENERATING", submittedAt: NOW };
    }
  }));
  assert.match(submitted.prompt, /documentary/i);
  assert.match(submitted.prompt, /natural warm light/i);
  assert.match(submitted.prompt, /indigo and cream/i);
  assert.deepEqual(submitted.referenceImageUrls, ["https://references.example.test/opaque-image-token"]);
  assert.equal(JSON.stringify(db).includes("opaque-image-token"), false);
});

test("candidate source drift fails closed before resolving or submitting references", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  db.assetCandidates[0].assetSource = "account_asset";
  let resolved = 0;
  let submitted = 0;
  await assert.rejects(processVideoGenerationTask(task.id, deps(db, {
    createTask: async () => { submitted += 1; return { providerTaskId: "must-not-submit" }; }
  }, {
    resolveReferenceAssets: async () => { resolved += 1; return {}; }
  })), /asset|input|changed/i);
  assert.equal(resolved, 0);
  assert.equal(submitted, 0);
});

test("a long supplier create remains locally claimed past lease expiry and recovery cannot double-submit", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  let release;
  let creates = 0;
  const provider = {
    createTask: async (providerInput) => {
      creates += 1;
      assert.equal(providerInput.idempotencyKey, db.videoGenerationTasks[0].idempotencyKey);
      await new Promise((resolve) => { release = resolve; });
      return { providerTaskId: "supplier-long", status: "GENERATING", submittedAt: NOW };
    }
  };
  const first = processVideoGenerationTask(task.id, deps(db, provider));
  await new Promise((resolve) => setImmediate(resolve));
  db.videoGenerationTasks[0].leaseExpiresAt = "2026-08-24T23:59:00.000Z";
  const recovered = await recoverDueVideoGenerationTasks(deps(db, provider));
  await assert.rejects(processVideoGenerationTask(task.id, deps(db, provider)), /not claimable/i);
  assert.equal(recovered, 0);
  assert.equal(creates, 1);
  release();
  await first;
  assert.equal(creates, 1);
});

test("processor renews its durable lease during a long provider call", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  let now = new Date(NOW);
  let heartbeat;
  let release;
  const processing = processVideoGenerationTask(task.id, deps(db, {
    createTask: async () => {
      await new Promise((resolve) => { release = resolve; });
      return { providerTaskId: "supplier-heartbeat", status: "GENERATING", submittedAt: NOW };
    }
  }, {
    now: () => now,
    leaseDurationMs: 3_000,
    setIntervalImpl: (callback) => { heartbeat = callback; return { unref() {} }; },
    clearIntervalImpl: () => {}
  }));
  await new Promise((resolve) => setImmediate(resolve));
  const originalExpiry = db.videoGenerationTasks[0].leaseExpiresAt;
  now = new Date("2026-08-25T00:00:02.000Z");
  heartbeat();
  assert.equal(new Date(db.videoGenerationTasks[0].leaseExpiresAt) > new Date(originalExpiry), true);
  release();
  await processing;
});

test("an active lease prevents concurrent workers from submitting twice", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  let release;
  let creates = 0;
  const provider = {
    createTask: async () => {
      creates += 1;
      await new Promise((resolve) => { release = resolve; });
      return { providerTaskId: "supplier-1", status: "GENERATING", submittedAt: NOW };
    }
  };
  const first = processVideoGenerationTask(task.id, deps(db, provider));
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(processVideoGenerationTask(task.id, deps(db, provider)), /not claimable/i);
  release();
  await first;
  assert.equal(creates, 1);
});

test("successful supplier polling advances only to transfer and never attaches a domain asset", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "GENERATING", providerTaskId: "supplier-1", nextPollAt: NOW,
    leaseToken: null, leaseExpiresAt: null
  });
  const result = await processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => ({ status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/video.mp4?secret=x" })
  }));
  assert.equal(result.status, "TRANSFERRING");
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
  assert.equal(JSON.stringify(db).includes("supplier.example"), false);
});

test("supplier success is transferred to COS and atomically linked before domain success", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "GENERATING", providerTaskId: "supplier-1", nextPollAt: NOW
  });
  const storageRecord = {
    bucket: "private-125", region: "ap-guangzhou",
    objectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/shot-v1/${"a".repeat(64)}.mp4`,
    contentHash: "a".repeat(64), contentType: "video/mp4", contentLength: 48, durationSeconds: 5
  };
  const result = await processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => ({ status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/video.mp4?secret=x" })
  }, { videoStorage: { storeSupplierVideo: async () => storageRecord } }));
  assert.equal(result.status, "SUCCEEDED");
  assert.equal(db.assets.length, 2);
  const generated = db.assets.find((asset) => asset.sourceType === "generated_video");
  assert.equal(db.shotVersions[0].generatedVideoAssetId, generated.id);
  assert.equal(db.videoGenerationTasks[0].resultAssetId, generated.id);
  assert.equal(db.videoGenerationTasks[0].storageObjectKey, storageRecord.objectKey);
  normalizeDatabase(db);
  assert.equal(db.videoGenerationTasks[0].storageRegion, storageRecord.region);
  assert.equal(db.videoGenerationTasks[0].durationSeconds, 5);
  assert.equal(JSON.stringify(db).includes("supplier.example"), false);
  assert.equal(JSON.stringify(db).includes("?secret"), false);
});

test("TRANSFERRING recovery re-queries supplier and reuses an existing matching asset", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "TRANSFERRING", providerTaskId: "supplier-1", nextPollAt: NOW
  });
  const record = {
    bucket: "private-125", region: "ap-guangzhou",
    objectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/shot-v1/${"b".repeat(64)}.mp4`,
    contentHash: "b".repeat(64), contentType: "video/mp4", contentLength: 48, durationSeconds: 5
  };
  db.assets.push({
    id: "asset-generated", projectId: "project-a", videoProjectId: "video-a", shotId: "shot-a",
    shotVersionId: "shot-v1", sourceType: "generated_video", status: "active", storageProvider: "cos",
    storageBucket: record.bucket, storageRegion: record.region, storageObjectKey: record.objectKey,
    contentHash: record.contentHash, contentType: record.contentType, contentLength: record.contentLength,
    durationSeconds: record.durationSeconds
  });
  let polls = 0;
  let transfers = 0;
  let verifies = 0;
  const result = await processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => { polls += 1; return { status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/fresh.mp4" }; }
  }, { videoStorage: {
    verifyStoredVideo: async () => { verifies += 1; return true; },
    storeSupplierVideo: async () => { transfers += 1; return record; }
  } }));
  assert.equal(result.status, "SUCCEEDED");
  assert.equal(polls, 0);
  assert.equal(transfers, 0);
  assert.equal(verifies, 1);
  assert.equal(db.assets.length, 2);
  assert.equal(db.shotVersions[0].generatedVideoAssetId, "asset-generated");
});

test("authorization drift during COS transfer prevents asset linkage", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "TRANSFERRING", providerTaskId: "supplier-1", nextPollAt: NOW
  });
  await assert.rejects(processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => ({ status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/fresh.mp4" })
  }, { videoStorage: { storeSupplierVideo: async () => {
    db.shots[0].currentVersionId = "shot-v2";
    return { bucket: "b", region: "r", objectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/shot-v1/${"c".repeat(64)}.mp4`, contentHash: "c".repeat(64), contentType: "video/mp4", contentLength: 48, durationSeconds: 5 };
  } } })), /shot version changed/i);
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
  assert.equal(db.videoGenerationTasks[0].status, "FAILED");
});

test("retryable COS failure stays TRANSFERRING and does not recreate Seedance task", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "TRANSFERRING", providerTaskId: "supplier-1", nextPollAt: NOW
  });
  let creates = 0;
  const error = Object.assign(new Error("raw COS secret"), { code: "COS_UPLOAD_UNAVAILABLE", retryable: true });
  const result = await processVideoGenerationTask(task.id, deps(db, {
    createTask: async () => { creates += 1; },
    getTask: async () => ({ status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/fresh.mp4" })
  }, { videoStorage: { storeSupplierVideo: async () => { throw error; } } }));
  assert.equal(result.status, "TRANSFERRING");
  assert.equal(result.safeErrorCode, "COS_UPLOAD_UNAVAILABLE");
  assert.equal(creates, 0);
  assert.equal(JSON.stringify(db).includes("raw COS"), false);
});

test("invalid transferred media fails closed with a controlled storage error", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], { status: "TRANSFERRING", providerTaskId: "supplier-1", nextPollAt: NOW });
  const error = Object.assign(new Error("raw ffprobe /private/path"), { code: "MEDIA_FORMAT_INVALID", retryable: false });
  const result = await processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => ({ status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/fresh.mp4" })
  }, { videoStorage: { storeSupplierVideo: async () => { throw error; } } }));
  assert.equal(result.status, "FAILED");
  assert.equal(result.safeErrorCode, "MEDIA_FORMAT_INVALID");
  assert.equal(JSON.stringify(db).includes("/private/path"), false);
});

test("stale shot, model, role and asset identities fail closed before provider work", async (t) => {
  const mutations = [
    ["shot version changed", (db) => { db.shots[0].currentVersionId = "shot-v2"; }],
    ["video model changed", (db) => { db.workflows[0].nodeAiConfig.video_generate.primaryModelId = "other"; }],
    ["video model changed", (db) => { db.aiModels[0].provider = "other-video-provider"; }],
    ["character", (db) => { db.characters[0].status = "inactive"; }],
    ["role binding changed", (db) => { db.shotVersions[0].characterBindings = []; }],
    ["asset", (db) => { db.assets[0].contentHash = "changed"; }]
  ];
  for (const [message, mutate] of mutations) await t.test(message, async () => {
    const db = fixture();
    const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
    mutate(db);
    let called = false;
    await assert.rejects(processVideoGenerationTask(task.id, deps(db, {
      createTask: async () => { called = true; return { providerTaskId: "bad", status: "GENERATING" }; }
    })), new RegExp(message, "i"));
    assert.equal(called, false);
    assert.equal(db.videoGenerationTasks[0].status, "FAILED");
    assert.equal(db.videoGenerationTasks[0].safeErrorCode, "INPUT_INVALIDATED");
    assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
  });
});

test("cancellation racing with provider completion cannot advance or attach", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], { status: "GENERATING", providerTaskId: "supplier-1", nextPollAt: NOW });
  const provider = { getTask: async () => {
    db.videoGenerationTasks[0].status = "CANCEL_REQUESTED";
    db.videoGenerationTasks[0].cancelRequestedAt = NOW;
    return { status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/video.mp4" };
  } };
  await assert.rejects(processVideoGenerationTask(task.id, deps(db, provider)), /cancel/i);
  assert.equal(db.videoGenerationTasks[0].status, "CANCEL_REQUESTED");
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
});

test("a submitted cancel request calls the provider asynchronously before closing locally", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "CANCEL_REQUESTED", providerTaskId: "supplier-1", cancelRequestedAt: NOW,
    nextPollAt: NOW, leaseToken: null, leaseExpiresAt: null
  });
  let cancelledId;
  let polled = false;
  const result = await processVideoGenerationTask(task.id, deps(db, {
    cancelTask: async (providerTaskId) => { cancelledId = providerTaskId; return { status: "CANCELLED" }; },
    getTask: async () => { polled = true; return { status: "SUCCEEDED" }; }
  }));
  assert.equal(cancelledId, "supplier-1");
  assert.equal(polled, false);
  assert.equal(result.status, "CANCELLED");
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
});

test("an unsubmitted cancel request closes locally without calling the provider", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "CANCEL_REQUESTED", cancelRequestedAt: NOW, nextPollAt: NOW,
    leaseToken: null, leaseExpiresAt: null
  });
  let providerCalled = false;
  const result = await processVideoGenerationTask(task.id, deps(db, {
    cancelTask: async () => { providerCalled = true; return { status: "CANCELLED" }; }
  }));
  assert.equal(providerCalled, false);
  assert.equal(result.status, "CANCELLED");
});

test("recovery includes due durable cancel requests", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "CANCEL_REQUESTED", providerTaskId: "supplier-due", cancelRequestedAt: NOW,
    nextPollAt: NOW, leaseToken: null, leaseExpiresAt: null
  });
  const cancelled = [];
  const count = await recoverDueVideoGenerationTasks(deps(db, {
    cancelTask: async (id) => { cancelled.push(id); return { status: "SUCCEEDED" }; }
  }));
  assert.equal(count, 1);
  assert.deepEqual(cancelled, ["supplier-due"]);
  assert.equal(db.videoGenerationTasks[0].status, "CANCELLED");
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
});

test("cancellation during deferred COS upload persists identity, deletes the object and never links an asset", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "TRANSFERRING", providerTaskId: "supplier-uploading", nextPollAt: NOW
  });
  const record = {
    bucket: "private-125", region: "ap-guangzhou",
    objectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/shot-v1/${"d".repeat(64)}.mp4`,
    contentHash: "d".repeat(64), contentType: "video/mp4", contentLength: 48, durationSeconds: 5
  };
  const deleted = [];
  const result = await processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => ({ status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/fresh.mp4" })
  }, { videoStorage: {
    storeSupplierVideo: async () => {
      Object.assign(db.videoGenerationTasks[0], {
        status: "CANCEL_REQUESTED", cancelOriginStatus: "TRANSFERRING", cancelRequestedAt: NOW
      });
      return record;
    },
    deleteObject: async (identity) => { deleted.push(identity); return { deleted: true }; }
  } }));
  assert.equal(result.status, "CANCELLED");
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].objectKey, record.objectKey);
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
  assert.equal(db.assets.some((item) => item.sourceType === "generated_video"), false);
  assert.equal(JSON.stringify(result).includes(record.objectKey), false);
});

test("transient orphan deletion failure remains durable and restart recovery deletes before cancellation closes", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  const record = {
    bucket: "private-125", region: "ap-guangzhou",
    objectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/shot-v1/${"e".repeat(64)}.mp4`,
    contentHash: "e".repeat(64), contentType: "video/mp4", contentLength: 48, durationSeconds: 5
  };
  Object.assign(db.videoGenerationTasks[0], {
    status: "CANCEL_REQUESTED", providerTaskId: "supplier-finished", cancelOriginStatus: "TRANSFERRING",
    cancelRequestedAt: NOW, cancellationStorage: record, nextPollAt: NOW
  });
  const retryable = Object.assign(new Error("raw COS delete failure"), { code: "COS_DELETE_UNAVAILABLE", retryable: true });
  const first = await processVideoGenerationTask(task.id, deps(db, {}, {
    videoStorage: { deleteObject: async () => { throw retryable; } }
  }));
  assert.equal(first.status, "CANCEL_REQUESTED");
  assert.equal(db.videoGenerationTasks[0].cancellationStorage.objectKey, record.objectKey);
  assert.equal(db.videoGenerationTasks[0].completedAt, null);
  assert.equal(JSON.stringify(first).includes(record.objectKey), false);

  normalizeDatabase(db);
  assert.equal(db.videoGenerationTasks[0].cancellationStorage.objectKey, record.objectKey);
  db.videoGenerationTasks[0].nextPollAt = NOW;
  let deletes = 0;
  const recovered = await recoverDueVideoGenerationTasks(deps(db, {}, {
    videoStorage: { deleteObject: async () => { deletes += 1; return { deleted: true }; } }
  }));
  assert.equal(recovered, 1);
  assert.equal(deletes, 1);
  assert.equal(db.videoGenerationTasks[0].status, "CANCELLED");
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
  assert.equal(db.assets.some((item) => item.sourceType === "generated_video"), false);
});

test("a committed transfer intent survives upload interruption and cancellation cleans it without supplier access", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "TRANSFERRING", providerTaskId: "supplier-expired", nextPollAt: NOW
  });
  const record = {
    bucket: "private-125", region: "ap-guangzhou",
    objectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/shot-v1/${"f".repeat(64)}.mp4`,
    contentHash: "f".repeat(64), contentType: "video/mp4", contentLength: 48, durationSeconds: 5
  };
  await assert.rejects(processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => ({ status: "SUCCEEDED", temporaryVideoUrl: "https://supplier.example/once.mp4" })
  }, { videoStorage: {
    storeSupplierVideo: async (request) => {
      await request.beforeUpload(record);
      throw Object.assign(new Error("worker interrupted after put"), { statusCode: 503 });
    }
  } })), /interrupted/i);
  assert.equal(db.videoGenerationTasks[0].transferStorageIntent.objectKey, record.objectKey);
  Object.assign(db.videoGenerationTasks[0], {
    status: "CANCEL_REQUESTED", cancelOriginStatus: "TRANSFERRING", cancelRequestedAt: NOW,
    nextPollAt: NOW, leaseToken: null, leaseExpiresAt: null
  });
  normalizeDatabase(db);
  let supplierCalls = 0;
  let deleted;
  const recovered = await recoverDueVideoGenerationTasks(deps(db, {
    getTask: async () => { supplierCalls += 1; throw new Error("supplier URL expired"); }
  }, { videoStorage: {
    deleteObject: async (identity) => { deleted = identity; return { deleted: true }; }
  } }));
  assert.equal(recovered, 1);
  assert.equal(supplierCalls, 0);
  assert.equal(deleted.objectKey, record.objectKey);
  assert.equal(db.videoGenerationTasks[0].status, "CANCELLED");
  assert.equal(db.assets.some((item) => item.sourceType === "generated_video"), false);
});

test("restart HEAD-reuses a committed transfer intent and links without an expired supplier URL", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  const record = {
    bucket: "private-125", region: "ap-guangzhou",
    objectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/shot-v1/${"1".repeat(64)}.mp4`,
    contentHash: "1".repeat(64), contentType: "video/mp4", contentLength: 48, durationSeconds: 5
  };
  Object.assign(db.videoGenerationTasks[0], {
    status: "TRANSFERRING", providerTaskId: "supplier-expired", transferStorageIntent: record,
    nextPollAt: NOW, leaseToken: null, leaseExpiresAt: null
  });
  normalizeDatabase(db);
  let supplierCalls = 0;
  const result = await processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => { supplierCalls += 1; throw new Error("supplier URL expired"); }
  }, { videoStorage: { verifyStoredVideo: async () => true } }));
  assert.equal(result.status, "SUCCEEDED");
  assert.equal(supplierCalls, 0);
  assert.equal(db.shotVersions[0].generatedVideoAssetId != null, true);
  assert.equal(db.videoGenerationTasks[0].transferStorageIntent, undefined);
});

test("supplier id survives a transactional cancellation race so recovery cannot double-submit", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  const transactional = (mutator) => {
    const draft = structuredClone(db);
    const result = mutator(draft);
    for (const key of Object.keys(db)) delete db[key];
    Object.assign(db, draft);
    return result;
  };
  await processVideoGenerationTask(task.id, deps(db, {
    createTask: async () => {
      db.videoGenerationTasks[0].status = "CANCEL_REQUESTED";
      db.videoGenerationTasks[0].cancelRequestedAt = NOW;
      return { providerTaskId: "supplier-cancelled", status: "GENERATING", submittedAt: NOW };
    }
  }, { transaction: transactional }));
  assert.equal(db.videoGenerationTasks[0].providerTaskId, "supplier-cancelled");
  assert.equal(db.videoGenerationTasks[0].status, "CANCEL_REQUESTED");
  assert.equal(db.videoGenerationTasks[0].nextPollAt, NOW);
});

test("authorization revoked during supplier creation persists the supplier id and fails closed", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  const transactional = (mutator) => {
    const draft = structuredClone(db);
    const result = mutator(draft);
    for (const key of Object.keys(db)) delete db[key];
    Object.assign(db, draft);
    return result;
  };
  await assert.rejects(processVideoGenerationTask(task.id, deps(db, {
    createTask: async () => {
      db.characters[0].status = "inactive";
      return { providerTaskId: "supplier-revoked", status: "GENERATING", submittedAt: NOW };
    }
  }, { transaction: transactional })), /character authorization changed/i);
  assert.equal(db.videoGenerationTasks[0].providerTaskId, "supplier-revoked");
  assert.equal(db.videoGenerationTasks[0].status, "FAILED");
  assert.equal(db.shotVersions[0].generatedVideoAssetId, undefined);
});

test("retryable failures schedule safe bounded retry while terminal failures close", async () => {
  for (const [error, expectedStatus] of [
    [Object.assign(new Error("raw key=secret"), { code: "PROVIDER_RATE_LIMITED", retryable: true }), "GENERATING"],
    [Object.assign(new Error("raw policy body"), { code: "CONTENT_POLICY_REJECTED", retryable: false }), "FAILED"]
  ]) {
    const db = fixture();
    const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
    Object.assign(db.videoGenerationTasks[0], { status: "GENERATING", providerTaskId: "supplier-1", nextPollAt: NOW });
    const result = await processVideoGenerationTask(task.id, deps(db, { getTask: async () => { throw error; } }));
    assert.equal(result.status, expectedStatus);
    assert.equal(result.safeErrorCode, error.code);
    assert.equal(JSON.stringify(db).includes("raw "), false);
    assert.equal(JSON.stringify(db).includes("secret"), false);
  }
});

test("normalized transient provider results remain recoverable", async () => {
  const db = fixture();
  const task = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks[0], {
    status: "GENERATING", providerTaskId: "supplier-1", nextPollAt: NOW
  });
  const result = await processVideoGenerationTask(task.id, deps(db, {
    getTask: async () => ({
      status: "FAILED", safeErrorCode: "PROVIDER_RATE_LIMITED",
      safeErrorMessage: "Video generation provider is temporarily unavailable."
    })
  }));
  assert.equal(result.status, "GENERATING");
  assert.equal(result.safeErrorCode, "PROVIDER_RATE_LIMITED");
  assert.equal(new Date(result.nextPollAt) > new Date(NOW), true);
});

test("due recovery processes recoverable states but skips active leases and future polls", async () => {
  const db = fixture();
  const due = queueShotVideoGeneration(db, input(), actor, { now: () => new Date(NOW) });
  const future = queueShotVideoGeneration(db, input({ prompt: "A second authored topic scene" }), actor, { now: () => new Date(NOW) });
  Object.assign(db.videoGenerationTasks.find((item) => item.id === due.id), {
    status: "GENERATING", providerTaskId: "supplier-due", nextPollAt: NOW
  });
  Object.assign(db.videoGenerationTasks.find((item) => item.id === future.id), {
    status: "GENERATING", providerTaskId: "supplier-future", nextPollAt: "2026-08-25T00:10:00.000Z"
  });
  const polled = [];
  const count = await recoverDueVideoGenerationTasks(deps(db, {
    getTask: async (id) => { polled.push(id); return { status: "GENERATING" }; }
  }));
  assert.equal(count, 1);
  assert.deepEqual(polled, ["supplier-due"]);
});

test("generic job registration passes only the stable video task id", async () => {
  let registered;
  registerVideoGenerationJobHandler({ registerHandler(type, handler) { registered = { type, handler }; } }, {
    processVideoGenerationTask: async (taskId) => ({ id: taskId, status: "GENERATING" })
  });
  assert.equal(registered.type, "video.shot.generate");
  assert.deepEqual(await registered.handler({ payload: { videoGenerationTaskId: "video-task-a" } }), {
    videoGenerationTaskId: "video-task-a"
  });
});
