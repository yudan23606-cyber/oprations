const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const previousDataDir = process.env.DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-project-delete-"));
process.env.DATA_DIR = dataDir;
delete require.cache[require.resolve("../server/config")];
const {
  cascadeProjectData,
  compensateProjectAssetCleanup,
  finalizeProjectAssetCleanup,
  finalizeProjectAssetCleanupDurably,
  MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
  MAX_COS_CLEANUP_ATTEMPTS,
  normalizeCosCleanupTask,
  projectAssetRoot,
  retryPendingCosCleanups,
  retryPendingProjectAssetCleanups,
  stageCosAssetCleanup,
  stageProjectAssetCleanup
} = require("../server/projectDeletion");

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
});

function fixture() {
  const ownedCharacterIds = ["owner-character"];
  return {
    projects: [{ id: "owner" }, { id: "consumer" }],
    projectMembers: [{ projectId: "owner" }, { projectId: "consumer" }],
    platformAccounts: [{ id: "owner-account", projectId: "owner" }, { id: "consumer-account", projectId: "consumer" }],
    projectAiConfigs: [{ id: "project-ai", projectId: "owner" }],
    accountAiConfigs: [{ id: "account-ai", projectId: "owner", accountId: "owner-account" }],
    characters: [{ id: ownedCharacterIds[0], projectId: "owner" }],
    characterPromptVersions: [{ id: "prompt", characterId: ownedCharacterIds[0] }],
    characterReferences: [{ id: "reference", characterId: ownedCharacterIds[0] }],
    characterGrants: [
      { id: "owned-grant", ownerProjectId: "owner", targetProjectId: "consumer", characterId: ownedCharacterIds[0] },
      { id: "target-grant", ownerProjectId: "consumer", targetProjectId: "owner", characterId: "consumer-character" }
    ],
    workflows: [{ id: "owner-workflow", projectId: "owner" }, { id: "consumer-workflow", projectId: "consumer", characterId: ownedCharacterIds[0] }],
    knowledgeBase: [{ id: "knowledge", projectId: "owner" }],
    topics: [], contentItems: [], leads: [], assets: [], sourceDocuments: [], pendingKnowledgeItems: [],
    materialPacks: [], reviewRecords: [], exceptionTasks: [], agents: [], jobs: [], ingestKeys: [],
    metricSnapshots: [], publishRecords: [], retroReports: [],
    characterUsageLogs: [{ id: "usage-audit", ownerProjectId: "owner", consumerProjectId: "consumer" }],
    aiExecutionLogs: [{ id: "execution-audit", projectId: "owner" }],
    aiCostLogs: [{ id: "cost-audit", projectId: "owner" }],
    auditLogs: [{ id: "audit", projectId: "owner" }]
  };
}

function addM3State(db) {
  db.videoProjects = [
    { id: "video-owner", projectId: "owner", storyboardId: "board-owner" },
    { id: "video-consumer", projectId: "consumer", storyboardId: "board-consumer" }
  ];
  db.scriptVersions = [
    { id: "script-owner", videoProjectId: "video-owner" },
    { id: "script-consumer", videoProjectId: "video-consumer" }
  ];
  db.storyboards = [
    { id: "board-owner", videoProjectId: "video-owner" },
    { id: "board-consumer", videoProjectId: "video-consumer" }
  ];
  db.shots = [
    { id: "shot-owner", videoProjectId: "video-owner", storyboardId: "board-owner" },
    { id: "shot-consumer", videoProjectId: "video-consumer", storyboardId: "board-consumer" }
  ];
  db.shotVersions = [
    { id: "shot-version-owner", shotId: "shot-owner" },
    { id: "shot-version-consumer", shotId: "shot-consumer" }
  ];
  for (const key of ["assetCandidates", "assetConfirmations", "assetRequirements"]) {
    db[key] = [
      { id: `${key}-owner`, videoProjectId: "video-owner", storyboardId: "board-owner", shotId: "shot-owner", shotVersionId: "shot-version-owner" },
      { id: `${key}-consumer`, videoProjectId: "video-consumer", storyboardId: "board-consumer", shotId: "shot-consumer", shotVersionId: "shot-version-consumer" }
    ];
  }
  db.storyboardReviews = [
    { id: "review-owner", videoProjectId: "video-owner", storyboardId: "board-owner" },
    { id: "review-consumer", videoProjectId: "video-consumer", storyboardId: "board-consumer" }
  ];
  db.storyboardReviewPolicies = [
    { id: "policy-owner", platformAccountId: "owner-account" },
    { id: "policy-consumer", platformAccountId: "consumer-account" }
  ];
  db.jobs = [
    {
      id: "job-owner", type: "video.assets.plan",
      payload: { context: { projectId: "owner", videoProjectId: "video-owner", storyboardId: "board-owner" } },
      providerResultCheckpoints: [{ shotId: "shot-owner", shotVersionId: "shot-version-owner" }]
    },
    {
      id: "job-consumer", type: "video.assets.plan",
      payload: { context: { projectId: "consumer", videoProjectId: "video-consumer", storyboardId: "board-consumer" } },
      providerResultCheckpoints: [{ shotId: "shot-consumer", shotVersionId: "shot-version-consumer" }]
    }
  ];
}

test("project cascade removes M1/M2 executable state and retains immutable audit history", () => {
  const db = fixture();
  assert.equal(cascadeProjectData(db, "owner"), true);
  assert.deepEqual(db.projects.map((item) => item.id), ["consumer"]);
  assert.equal(db.projectMembers.some((item) => item.projectId === "owner"), false);
  assert.equal(db.platformAccounts.some((item) => item.projectId === "owner"), false);
  for (const key of ["projectAiConfigs", "accountAiConfigs", "characters", "characterPromptVersions", "characterReferences", "characterGrants", "knowledgeBase"]) assert.deepEqual(db[key], [], key);
  assert.deepEqual(db.workflows.map((item) => item.id), ["consumer-workflow"]);
  assert.deepEqual(db.characterUsageLogs.map((item) => item.id), ["usage-audit"]);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.id), ["execution-audit"]);
  assert.deepEqual(db.aiCostLogs.map((item) => item.id), ["cost-audit"]);
  assert.deepEqual(db.auditLogs.map((item) => item.id), ["audit"]);
  assert.equal(cascadeProjectData(db, "owner"), false);
});

test("project cascade removes every owned M3 root and descendant without crossing projects", () => {
  const db = fixture();
  addM3State(db);

  assert.equal(cascadeProjectData(db, "owner"), true);

  for (const key of [
    "videoProjects", "scriptVersions", "storyboards", "shots", "shotVersions",
    "assetCandidates", "assetConfirmations", "assetRequirements", "storyboardReviews",
    "storyboardReviewPolicies", "jobs"
  ]) {
    assert.equal(db[key].length, 1, key);
    assert.match(db[key][0].id, /consumer/, key);
  }
});

test("project asset cleanup is bounded, staged, compensatable, and purgeable", () => {
  const root = projectAssetRoot("owner");
  fs.mkdirSync(path.join(root, "characters", "character-a"), { recursive: true });
  fs.writeFileSync(path.join(root, "characters", "character-a", "asset.png"), "asset");

  const plan = stageProjectAssetCleanup("owner");
  assert.equal(fs.existsSync(root), false);
  assert.equal(fs.existsSync(plan.stagedPath), true);
  compensateProjectAssetCleanup(plan);
  assert.equal(fs.existsSync(root), true);

  const second = stageProjectAssetCleanup("owner");
  finalizeProjectAssetCleanup(second);
  assert.equal(fs.existsSync(second.stagedPath), false);
  assert.throws(() => projectAssetRoot("../outside"), /invalid/i);
});

test("pending project asset compensation retries only controlled staging names", () => {
  const root = projectAssetRoot("retry-owner");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "asset.bin"), "asset");
  const staged = stageProjectAssetCleanup("retry-owner");
  const results = retryPendingProjectAssetCleanups([
    { id: "cleanup-valid", stagedName: staged.stagedName, status: "pending" },
    { id: "cleanup-invalid", stagedName: "../outside", status: "pending" }
  ]);
  assert.deepEqual(results.map((item) => [item.id, item.ok]), [
    ["cleanup-valid", true], ["cleanup-invalid", false]
  ]);
  assert.equal(fs.existsSync(staged.stagedPath), false);
});

test("failed project cleanup persists a bounded safe retry record and persistence failure is fatal", () => {
  const root = projectAssetRoot("durable-owner");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "asset.bin"), "asset");
  const staged = stageProjectAssetCleanup("durable-owner");
  let retryRecord;

  const result = finalizeProjectAssetCleanupDurably(staged, {
    remove: () => { throw new Error("C:\\private\\asset.bin sk-live-do-not-store"); },
    persistRetry: (record) => { retryRecord = record; }
  });

  assert.equal(result.pending, true);
  assert.equal(retryRecord.projectId, "durable-owner");
  assert.equal(retryRecord.stagedName, staged.stagedName);
  assert.equal(retryRecord.attempts, 0);
  assert.equal(retryRecord.maxAttempts, MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS);
  assert.equal(path.isAbsolute(retryRecord.stagedName), false);
  assert.equal(JSON.stringify(retryRecord).includes(dataDir), false);
  assert.equal(JSON.stringify(retryRecord).includes("sk-live"), false);
  assert.equal(JSON.stringify(retryRecord).includes("asset.bin"), false);

  const secondRoot = projectAssetRoot("untracked-owner");
  fs.mkdirSync(secondRoot, { recursive: true });
  const second = stageProjectAssetCleanup("untracked-owner");
  assert.throws(() => finalizeProjectAssetCleanupDurably(second, {
    remove: () => { throw new Error("cleanup failed"); },
    persistRetry: () => { throw new Error("database failed"); }
  }), /retry record could not be persisted/i);
});

test("project cascade refuses active or supplier-owned video tasks without deleting any evidence", () => {
  for (const task of [
    { status: "SUBMITTING", providerTaskId: null },
    { status: "GENERATING", providerTaskId: "supplier-generating" },
    { status: "TRANSFERRING", providerTaskId: "supplier-transfer" },
    { status: "CANCEL_REQUESTED", providerTaskId: "supplier-cancel" },
    { status: "GENERATING", providerTaskId: "supplier-nonterminal" }
  ]) {
    const db = fixture();
    addM3State(db);
    db.videoGenerationTasks = [{
      id: `task-${task.status}`, projectId: "owner", videoProjectId: "video-owner",
      storyboardId: "board-owner", shotId: "shot-owner", shotVersionId: "shot-version-owner",
      ...task
    }];
    db.jobs.push({ id: "provider-job", projectId: "owner", payload: { videoGenerationTaskId: `task-${task.status}` } });
    const before = structuredClone(db);
    assert.throws(() => cascadeProjectData(db, "owner"), (error) => error.statusCode === 409);
    assert.deepEqual(db, before);
  }
});

test("project cascade allows terminal supplier evidence to enter normal cleanup", () => {
  const db = fixture();
  addM3State(db);
  db.videoGenerationTasks = [{
    id: "task-terminal", projectId: "owner", videoProjectId: "video-owner",
    storyboardId: "board-owner", shotId: "shot-owner", shotVersionId: "shot-version-owner",
    status: "SUCCEEDED", providerTaskId: "supplier-terminal"
  }];
  assert.equal(cascadeProjectData(db, "owner"), true);
  assert.equal(db.videoGenerationTasks.length, 0);
});

function cosIdentity(overrides = {}) {
  const contentHash = "a".repeat(64);
  return {
    id: "asset-cos", projectId: "owner", videoProjectId: "video-owner",
    shotId: "shot-owner", shotVersionId: "shot-version-owner",
    sourceType: "generated_video", storageProvider: "cos", storageBucket: "bucket-1",
    storageRegion: "ap-guangzhou",
    storageObjectKey: `projects/owner/videos/video-owner/shots/shot-owner/versions/shot-version-owner/${contentHash}.mp4`,
    contentHash, ...overrides
  };
}

test("project cascade stages linked assets and transfer/cancellation intents before removing domain rows", () => {
  const db = fixture();
  addM3State(db);
  const asset = cosIdentity();
  db.assets = [asset];
  db.shotVersions[0].generatedVideoAssetId = asset.id;
  db.videoGenerationTasks = [{
    id: "task-owner", projectId: "owner", videoProjectId: "video-owner", storyboardId: "board-owner",
    shotId: "shot-owner", shotVersionId: "shot-version-owner",
    transferStorageIntent: {
      bucket: asset.storageBucket, region: asset.storageRegion, objectKey: asset.storageObjectKey,
      contentHash: asset.contentHash, contentType: "video/mp4", contentLength: 10, durationSeconds: 4
    },
    cancellationStorage: {
      bucket: asset.storageBucket, region: asset.storageRegion, objectKey: asset.storageObjectKey,
      contentHash: asset.contentHash, contentType: "video/mp4", contentLength: 10, durationSeconds: 4
    }
  }];

  assert.equal(cascadeProjectData(db, "owner"), true);
  assert.equal(db.assets.length, 0);
  assert.equal(db.videoGenerationTasks.length, 0);
  assert.equal(db.cosCleanupTasks.length, 1, "same COS object is deduplicated");
  assert.equal(db.cosCleanupTasks[0].status, "RETRY_PENDING");
});

test("COS cleanup succeeds idempotently, retries durably, and exhausts to manual review", async () => {
  const db = { cosCleanupTasks: [] };
  stageCosAssetCleanup(db, [cosIdentity()], "PROJECT_DELETED");
  db.cosCleanupTasks[0].nextAttemptAt = "2026-08-25T00:00:00.000Z";
  let calls = 0;
  const storage = { deleteObject: async () => {
    calls += 1;
    if (calls < 2) throw Object.assign(new Error("temporary secret path"), { code: "COS_DELETE_UNAVAILABLE", retryable: true });
    return { deleted: true };
  } };
  const first = await retryPendingCosCleanups({ db, storage, now: () => new Date("2026-08-25T00:00:00Z"), random: () => 0 });
  assert.deepEqual(first, { attempted: 1, deleted: 0, retried: 1, exhausted: 0 });
  assert.equal(db.cosCleanupTasks[0].status, "RETRY_PENDING");
  assert.equal(JSON.stringify(db.cosCleanupTasks).includes("secret"), false);
  db.cosCleanupTasks[0].nextAttemptAt = "2026-08-25T00:00:00.000Z";
  const second = await retryPendingCosCleanups({ db, storage, now: () => new Date("2026-08-25T00:00:01Z") });
  assert.deepEqual(second, { attempted: 1, deleted: 1, retried: 0, exhausted: 0 });
  assert.equal(db.cosCleanupTasks[0].status, "DELETED");
});

test("COS cleanup claims concurrently and ambiguous ownership fails closed", async () => {
  const db = { cosCleanupTasks: [] };
  const bad = cosIdentity({ projectId: "consumer" });
  const [manual] = stageCosAssetCleanup(db, [bad], "PROJECT_DELETED");
  assert.equal(manual.status, "MANUAL_REQUIRED");
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  stageCosAssetCleanup(db, [cosIdentity({ id: "asset-second", contentHash: "b".repeat(64), storageObjectKey: `projects/owner/videos/video-owner/shots/shot-owner/versions/shot-version-owner/${"b".repeat(64)}.mp4` })], "PROJECT_DELETED");
  db.cosCleanupTasks.find((task) => task.status === "RETRY_PENDING").nextAttemptAt = "2026-08-25T00:00:00.000Z";
  const storage = { deleteObject: async () => { calls += 1; await blocked; return { deleted: true }; } };
  const first = retryPendingCosCleanups({ db, storage, now: () => new Date("2026-08-25T00:00:00Z") });
  const second = await retryPendingCosCleanups({ db, storage, now: () => new Date("2026-08-25T00:00:00Z") });
  release();
  await first;
  assert.equal(calls, 1);
  assert.equal(second.attempted, 0);
});

test("durable cleanup claims survive database normalization and expired claims recover after restart", async () => {
  const persisted = { cosCleanupTasks: [] };
  stageCosAssetCleanup(persisted, [cosIdentity()], "PROJECT_DELETED");
  persisted.cosCleanupTasks[0].nextAttemptAt = new Date(0).toISOString();
  const transaction = (mutator) => {
    const draft = structuredClone(persisted);
    const result = mutator(draft);
    draft.cosCleanupTasks = draft.cosCleanupTasks.map((task) => normalizeCosCleanupTask(task, {
      now: () => new Date("2026-08-25T00:00:00Z")
    }));
    persisted.cosCleanupTasks = draft.cosCleanupTasks;
    return result;
  };
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const options = {
    transaction, now: () => new Date("2026-08-25T00:00:00Z"),
    storage: { deleteObject: async () => { calls += 1; await blocked; return { deleted: true }; } }
  };
  const first = retryPendingCosCleanups(options);
  assert.match(persisted.cosCleanupTasks[0].claimToken || "", /^[A-Za-z0-9_-]{16,200}$/);
  assert.ok(persisted.cosCleanupTasks[0].claimExpiresAt);
  const concurrent = await retryPendingCosCleanups(options);
  assert.equal(concurrent.attempted, 0);
  release();
  await first;
  assert.equal(calls, 1);

  const active = normalizeCosCleanupTask({ ...cosIdentity(), id: "active-claim", assetId: "asset-cos",
    bucket: "bucket-1", region: "ap-guangzhou", objectKey: cosIdentity().storageObjectKey,
    status: "CLAIMED", claimToken: "token_active_claim_1234", claimExpiresAt: "2026-08-25T00:02:00.000Z",
    attempts: 0, reason: "PROJECT_DELETED" }, { now: () => new Date("2026-08-25T00:01:00Z") });
  assert.equal(active.status, "CLAIMED");
  const expired = normalizeCosCleanupTask({ ...active, id: "restarted-claim",
    claimExpiresAt: "2026-08-25T00:00:00.000Z" }, { now: () => new Date("2026-08-25T00:01:00Z") });
  assert.equal(expired.status, "RETRY_PENDING");
  assert.equal(expired.claimToken, null);
  assert.equal(expired.claimExpiresAt, null);
});

test("an expired worker claim cannot overwrite a newer cleanup claim", async () => {
  const persisted = { cosCleanupTasks: [] };
  stageCosAssetCleanup(persisted, [cosIdentity()], "PROJECT_DELETED");
  persisted.cosCleanupTasks[0].nextAttemptAt = new Date(0).toISOString();
  const transaction = (mutator) => {
    const draft = structuredClone(persisted);
    const result = mutator(draft);
    persisted.cosCleanupTasks = draft.cosCleanupTasks;
    return structuredClone(result);
  };
  let releaseFirst;
  const firstBlocked = new Promise((resolve) => { releaseFirst = resolve; });
  let calls = 0;
  const storage = { deleteObject: async () => {
    calls += 1;
    if (calls === 1) { await firstBlocked; return { deleted: true }; }
    throw Object.assign(new Error("retry"), { retryable: true });
  } };
  const first = retryPendingCosCleanups({ transaction, storage,
    now: () => new Date("2026-08-25T00:00:00Z"), randomToken: () => "token_first_worker_1234" });
  const second = await retryPendingCosCleanups({ transaction, storage,
    now: () => new Date("2026-08-25T00:02:00Z"), random: () => 0,
    randomToken: () => "token_second_worker_123" });
  assert.equal(second.retried, 1);
  releaseFirst();
  const stale = await first;
  assert.equal(stale.deleted, 0);
  assert.equal(persisted.cosCleanupTasks[0].status, "RETRY_PENDING");
  assert.equal(persisted.cosCleanupTasks[0].attempts, 1);
});

test("a long COS delete renews its durable claim across scheduler ticks without duplicate calls", async () => {
  const persisted = { cosCleanupTasks: [] };
  stageCosAssetCleanup(persisted, [cosIdentity()], "PROJECT_DELETED");
  persisted.cosCleanupTasks[0].nextAttemptAt = new Date(0).toISOString();
  const transaction = (mutator) => {
    const draft = structuredClone(persisted);
    const result = mutator(draft);
    persisted.cosCleanupTasks = draft.cosCleanupTasks;
    return structuredClone(result);
  };
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const options = { transaction, now: () => new Date(), claimLeaseMs: 40, heartbeatIntervalMs: 10,
    storage: { deleteObject: async () => { calls += 1; await blocked; return { deleted: true }; } } };
  const first = retryPendingCosCleanups(options);
  const initialExpiry = persisted.cosCleanupTasks[0].claimExpiresAt;
  await new Promise((resolve) => setTimeout(resolve, 70));
  const concurrentPromise = retryPendingCosCleanups(options);
  await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  const concurrent = await concurrentPromise;
  assert.equal(concurrent.attempted, 0);
  assert.equal(calls, 1);
  assert.ok(persisted.cosCleanupTasks[0].claimExpiresAt > initialExpiry);
  await first;
  const settledExpiry = persisted.cosCleanupTasks[0].claimExpiresAt;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(persisted.cosCleanupTasks[0].claimExpiresAt, settledExpiry, "heartbeat timer stopped after settle");
});

test("a stale cleanup heartbeat cannot extend a replacement claim token", async () => {
  const persisted = { cosCleanupTasks: [] };
  stageCosAssetCleanup(persisted, [cosIdentity()], "PROJECT_DELETED");
  persisted.cosCleanupTasks[0].nextAttemptAt = new Date(0).toISOString();
  const transaction = (mutator) => {
    const draft = structuredClone(persisted);
    const result = mutator(draft);
    persisted.cosCleanupTasks = draft.cosCleanupTasks;
    return structuredClone(result);
  };
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = retryPendingCosCleanups({ transaction, now: () => new Date(), claimLeaseMs: 60,
    heartbeatIntervalMs: 15, randomToken: () => "token_first_worker_1234",
    storage: { deleteObject: async () => { await blocked; return { deleted: true }; } } });
  persisted.cosCleanupTasks[0].claimToken = "token_replacement_12345";
  persisted.cosCleanupTasks[0].claimExpiresAt = "2099-01-01T00:00:00.000Z";
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(persisted.cosCleanupTasks[0].claimExpiresAt, "2099-01-01T00:00:00.000Z");
  release();
  const stale = await first;
  assert.equal(stale.deleted, 0);
});

test("missing COS objects are idempotent success and terminal errors retain manual evidence", async () => {
  const missingDb = { cosCleanupTasks: [] };
  stageCosAssetCleanup(missingDb, [cosIdentity()], "PROJECT_DELETED");
  missingDb.cosCleanupTasks[0].nextAttemptAt = new Date(0).toISOString();
  const missing = await retryPendingCosCleanups({
    db: missingDb,
    storage: { deleteObject: async () => { throw Object.assign(new Error("not found"), { statusCode: 404 }); } }
  });
  assert.deepEqual(missing, { attempted: 1, deleted: 1, retried: 0, exhausted: 0 });

  const terminalDb = { cosCleanupTasks: [] };
  stageCosAssetCleanup(terminalDb, [cosIdentity()], "PROJECT_DELETED");
  terminalDb.cosCleanupTasks[0].nextAttemptAt = new Date(0).toISOString();
  const terminal = await retryPendingCosCleanups({
    db: terminalDb,
    storage: { deleteObject: async () => { throw Object.assign(new Error("denied raw sdk response"), { retryable: false }); } }
  });
  assert.deepEqual(terminal, { attempted: 1, deleted: 0, retried: 0, exhausted: 1 });
  assert.equal(terminalDb.cosCleanupTasks[0].status, "MANUAL_REQUIRED");
  assert.equal(JSON.stringify(terminalDb.cosCleanupTasks).includes("raw sdk"), false);
});

test("retry ceiling and corrupt legacy cleanup records normalize fail closed", async () => {
  const valid = stageCosAssetCleanup({ cosCleanupTasks: [] }, [cosIdentity()], "PROJECT_DELETED")[0];
  valid.attempts = MAX_COS_CLEANUP_ATTEMPTS - 1;
  valid.nextAttemptAt = new Date(0).toISOString();
  const db = { cosCleanupTasks: [valid] };
  const result = await retryPendingCosCleanups({
    db, storage: { deleteObject: async () => { throw new Error("temporary"); } }
  });
  assert.equal(result.exhausted, 1);
  assert.equal(db.cosCleanupTasks[0].status, "MANUAL_REQUIRED");

  const normalized = normalizeCosCleanupTask({
    id: "legacy", projectId: "owner", bucket: "bucket-1", region: "ap-guangzhou",
    objectKey: "projects/consumer/videos/v/shots/s/versions/x/not-a-hash.mp4",
    status: "CLAIMED", signedUrl: "https://secret.example/?signature=secret",
    credentials: { SecretKey: "do-not-store" }
  });
  assert.equal(normalized.status, "MANUAL_REQUIRED");
  assert.equal(normalized.safeErrorCode, "INVALID_COS_OWNERSHIP");
  assert.equal(JSON.stringify(normalized).includes("signature"), false);
  assert.equal(JSON.stringify(normalized).includes("SecretKey"), false);
});
