const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createTempDataDir } = require("./helpers/temp-db");
const { discoverAssetCandidates, confirmAssetCandidate } = require("../server/storyboardAssets");

const {
  cancelShotVideoGeneration,
  videoGenerationTaskDto,
  playbackExpiry
} = require("../server/routes/storyboardRoutes");

test("server startup keeps the COS SDK behind a lazy client boundary", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "server", "index.js"), "utf8");
  assert.doesNotMatch(source, /^const COS = require\("cos-nodejs-sdk-v5"\);$/m);
  assert.match(source, /function createLazyCosClient/);
});

test("video task DTO is a closed public projection", () => {
  const dto = videoGenerationTaskDto({
    id: "video-task-a", projectId: "project-a", accountId: "account-a",
    videoProjectId: "video-a", storyboardId: "board-a", shotId: "shot-a",
    shotVersionId: "shot-version-a", modelId: "seedance-public", status: "GENERATING",
    pollCount: 3, safeErrorCode: null, safeErrorMessage: null,
    createdAt: "2026-08-25T00:00:00.000Z", updatedAt: "2026-08-25T00:01:00.000Z",
    providerTaskId: "supplier-secret", objectKey: "private/key.mp4", contentHash: "hash",
    leaseToken: "lease-secret", controlledInput: { prompt: "private prompt" }
  }, { displayName: "Seedance 2.0" });

  assert.deepEqual(dto, {
    id: "video-task-a", projectId: "project-a", accountId: "account-a",
    videoProjectId: "video-a", storyboardId: "board-a", shotId: "shot-a",
    shotVersionId: "shot-version-a", status: "GENERATING", model: "Seedance 2.0",
    progress: 45, safeError: null, createdAt: "2026-08-25T00:00:00.000Z",
    updatedAt: "2026-08-25T00:01:00.000Z", submittedAt: null, completedAt: null,
    resultAssetId: null
  });
  const text = JSON.stringify(dto);
  for (const secret of ["supplier-secret", "private/key.mp4", "private prompt", "lease-secret", "hash"]) {
    assert.equal(text.includes(secret), false);
  }
});

test("video task DTO never falls back to a provider endpoint model name", () => {
  const dto = videoGenerationTaskDto({
    id: "video-task-a", projectId: "project-a", accountId: "account-a",
    videoProjectId: "video-a", storyboardId: "board-a", shotId: "shot-a",
    shotVersionId: "version-a", status: "GENERATING"
  }, { modelName: "private-seedance-endpoint-id" });
  assert.equal(dto.model, "Seedance 2.0");
  assert.equal(JSON.stringify(dto).includes("private-seedance-endpoint-id"), false);
});

test("cancellation is owned, durable, idempotent, and never claims provider completion", () => {
  const db = { videoGenerationTasks: [
    { id: "task-active", projectId: "project-a", accountId: "account-a", videoProjectId: "video-a", storyboardId: "board-a", shotId: "shot-a", shotVersionId: "version-a", status: "GENERATING", leaseToken: "active-lease", leaseExpiresAt: "2026-08-25T00:05:00.000Z" },
    { id: "task-done", projectId: "project-a", accountId: "account-a", videoProjectId: "video-a", storyboardId: "board-a", shotId: "shot-a", shotVersionId: "version-a", status: "SUCCEEDED", resultAssetId: "asset-a" }
  ] };
  const scope = { projectId: "project-a", accountId: "account-a", videoProjectId: "video-a", storyboardId: "board-a", shotId: "shot-a", shotVersionId: "version-a" };
  assert.equal(cancelShotVideoGeneration(db, "task-active", scope, "2026-08-25T00:02:00.000Z").status, "CANCEL_REQUESTED");
  assert.equal(db.videoGenerationTasks[0].cancelRequestedAt, "2026-08-25T00:02:00.000Z");
  assert.equal(db.videoGenerationTasks[0].nextPollAt, "2026-08-25T00:02:00.000Z");
  assert.equal(db.videoGenerationTasks[0].leaseToken, "active-lease", "in-flight worker must checkpoint a supplier id after cancellation wins");
  assert.equal(cancelShotVideoGeneration(db, "task-active", scope, "2026-08-25T00:03:00.000Z").status, "CANCEL_REQUESTED");
  assert.equal(db.videoGenerationTasks[0].cancelRequestedAt, "2026-08-25T00:02:00.000Z");
  assert.throws(() => cancelShotVideoGeneration(db, "task-done", scope), /completed/i);
  assert.equal(db.videoGenerationTasks[1].status, "SUCCEEDED");
  assert.throws(() => cancelShotVideoGeneration(db, "task-active", { ...scope, accountId: "account-b" }), /not found/i);
});

test("playback expiry is derived from the bounded signing lifetime", () => {
  assert.equal(
    playbackExpiry("2026-08-25T00:00:00.000Z", 600),
    "2026-08-25T00:10:00.000Z"
  );
  assert.throws(() => playbackExpiry("invalid", 600), /clock/i);
});

async function port() {
  return new Promise((resolve) => { const server = net.createServer(); server.listen(0, "127.0.0.1", () => {
    const value = server.address().port; server.close(() => resolve(value));
  }); });
}

function apiSeed({ revoked = false } = {}) {
  const { defaultDatabase, hashPassword } = require("../server/db");
  const db = defaultDatabase();
  db.users = [
    { id: "operator", name: "Operator", phone: "video-op", passwordHash: hashPassword("password"), role: "运营人员", status: "启用" },
    { id: "reader", name: "Reader", phone: "video-read", passwordHash: hashPassword("password"), role: "运营人员", status: "启用" }
  ];
  db.sessions = [
    { id: "s1", token: "operator-token", userId: "operator", expiresAt: "2999-01-01T00:00:00.000Z" },
    { id: "s2", token: "reader-token", userId: "reader", expiresAt: "2999-01-01T00:00:00.000Z" }
  ];
  db.projects = [{ id: "project-a", ownerId: revoked ? "nobody" : "operator", name: "Museum", status: "active" }];
  db.projectMembers = [
    { id: "m1", projectId: "project-a", userId: "operator", role: "运营人员" },
    { id: "m2", projectId: "project-a", userId: "reader", role: "运营人员" }
  ].filter((item) => !revoked || item.userId !== "operator");
  db.platformAccounts = [{ id: "account-a", projectId: "project-a", platform: "douyin", status: "active", operatorUserIds: revoked ? [] : ["operator"] }];
  db.aiModels = [{ id: "seedance-public", provider: "seedance", modelName: "seedance-2.0", displayName: "Seedance 2.0", status: "enabled", capabilities: ["video_generation"] }];
  db.modelRoutes = [{ id: "route-video", taskType: "video_generate", capability: "video_generation", modelId: "seedance-public", status: "enabled" }];
  db.workflows = [{ id: "workflow-a", projectId: "project-a", status: "active", nodeAiConfig: { video_generate: { primaryModelId: "seedance-public" } } }];
  db.characters = [{ id: "character-a", projectId: "project-a", ownerAccountId: "account-a", status: "active", currentPromptVersionId: "prompt-a" }];
  db.characterPromptVersions = [{ id: "prompt-a", characterId: "character-a", version: 1, prompt: "private" }];
  db.videoProjects = [{ id: "video-a", projectId: "project-a", platformAccountId: "account-a", platform: "douyin", workflowId: "workflow-a", storyboardId: "board-a", currentScriptVersionId: "script-a", primaryCharacterId: "character-a", aspectRatio: "9:16", status: "READY_FOR_VIDEO" }];
  db.scriptVersions = [{ id: "script-a", videoProjectId: "video-a", version: 1 }];
  db.storyboards = [{ id: "board-a", videoProjectId: "video-a", scriptVersionId: "script-a", revision: 4 }];
  db.shots = [{ id: "shot-a", videoProjectId: "video-a", storyboardId: "board-a", currentVersionId: "version-a", sequence: 1, status: "ACTIVE" }];
  db.shotVersions = [{ id: "version-a", shotId: "shot-a", version: 1, visualType: "ai_video", durationSeconds: 5, scene: "A museum gallery after sunset", action: "The curator walks past an illuminated sculpture", camera: { shotSize: "medium", movement: "static" }, characterBindings: [{ role: "primary", characterId: "character-a", promptVersionId: "prompt-a", accessSource: "owned", grantId: null }] }];
  const hash = "a".repeat(64);
  db.videoGenerationTasks = []; db.jobs = []; db.assets = [{
    id: "generated-a", projectId: "project-a", videoProjectId: "video-a", shotId: "shot-a",
    shotVersionId: "version-a", sourceType: "generated_video", status: "active", storageProvider: "cos",
    storageBucket: "bucket-123", storageRegion: "ap-test",
    storageObjectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/version-a/${hash}.mp4`,
    contentHash: hash, contentLength: 1234
  }]; db.assetConfirmations = [];
  return db;
}

async function startApi(t, { ready = true, revoked = false, playbackReady = false, seedMutator } = {}) {
  const temp = createTempDataDir();
  const seed = apiSeed({ revoked });
  if (playbackReady) {
    seed.shotVersions[0].generatedVideoAssetId = "generated-a";
    seed.videoGenerationTasks.push({
      id: "video-task-succeeded", projectId: "project-a", accountId: "account-a",
      videoProjectId: "video-a", storyboardId: "board-a", shotId: "shot-a",
      shotVersionId: "version-a", modelId: "seedance-public", status: "SUCCEEDED",
      actorId: "operator", provider: "seedance", providerTaskId: "supplier-succeeded",
      controlledInput: { prompt: "museum", aspectRatio: "9:16", durationSeconds: 5, resolution: "1080p", watermark: false, characterIds: ["character-a"], referenceAssetIds: [] },
      controlledInputHash: "b".repeat(64), idempotencyKey: "c".repeat(64),
      characterSnapshots: [{ characterId: "character-a", promptVersionId: "prompt-a", grantId: null }],
      assetSnapshots: [], resultAssetId: "generated-a", createdAt: "2026-08-24T00:00:00.000Z"
    });
  }
  seedMutator?.(seed);
  fs.writeFileSync(path.join(temp.dataDir, "ops-platform-db.json"), JSON.stringify(seed));
  const listenPort = await port();
  const baseUrl = `http://127.0.0.1:${listenPort}`;
  const env = { ...process.env, DATA_DIR: temp.dataDir, PORT: String(listenPort),
    ...(ready ? { SEEDANCE_API_KEY: "test-key", SEEDANCE_MODEL_ID: "endpoint-private", TENCENT_COS_SECRET_ID: "id", TENCENT_COS_SECRET_KEY: "key", TENCENT_COS_BUCKET: "bucket-123", TENCENT_COS_REGION: "ap-test", VIDEO_SUPPLIER_HOST_ALLOWLIST: "supplier.example.com" } : {}) };
  const child = spawn(process.execPath, ["server/index.js"], { cwd: path.join(__dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => { child.kill(); await new Promise((resolve) => child.once("exit", resolve)); temp.cleanup(); });
  for (let i = 0; i < 200; i += 1) {
    try { if ((await fetch(`${baseUrl}/api/health`)).ok) return { baseUrl, temp }; } catch {}
    if (child.exitCode !== null) throw new Error(stderr);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${stderr}`);
}

async function call(baseUrl, method, pathname, token, body) {
  const response = await fetch(`${baseUrl}${pathname}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() };
}

test("video task HTTP is operator-only, queue-only, single-flight, and concurrency closed", async (t) => {
  const { baseUrl, temp } = await startApi(t);
  const pathname = "/api/projects/project-a/video-projects/video-a/shots/shot-a/video-tasks";
  const body = { accountId: "account-a", expectedRevision: 4, expectedShotVersionId: "version-a" };
  assert.equal((await call(baseUrl, "POST", pathname, "reader-token", body)).status, 403);
  assert.equal((await call(baseUrl, "POST", pathname, "operator-token", { ...body, expectedRevision: 3 })).status, 409);
  const first = await call(baseUrl, "POST", pathname, "operator-token", body);
  assert.equal(first.status, 202);
  const second = await call(baseUrl, "POST", pathname, "operator-token", body);
  assert.equal(second.status, 202);
  assert.equal(second.body.task.id, first.body.task.id);
  const status = await call(baseUrl, "GET", `${pathname}/${first.body.task.id}`, "operator-token");
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.deepEqual(status.body, { task: first.body.task });
  assert.deepEqual(Object.keys(first.body), ["task"]);
  const text = JSON.stringify(first.body);
  for (const forbidden of ["endpoint-private", "providerTaskId", "objectKey", "controlledInput", "leaseToken"]) assert.equal(text.includes(forbidden), false);
  const db = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(db.videoGenerationTasks.length, 1);
  assert.equal(db.videoGenerationTasks[0].providerTaskId, null, "HTTP must not invoke Seedance");
});

test("missing Seedance/COS configuration fails safely without a fallback task", async (t) => {
  const { baseUrl, temp } = await startApi(t, { ready: false });
  const response = await call(baseUrl, "POST", "/api/projects/project-a/video-projects/video-a/shots/shot-a/video-tasks", "operator-token", { accountId: "account-a", expectedRevision: 4, expectedShotVersionId: "version-a" });
  assert.equal(response.status, 503);
  const db = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(db.videoGenerationTasks.length, 0);
});

test("storyboard readiness is server-authoritative and independent per current shot", async (t) => {
  const readyServer = await startApi(t);
  const ready = await call(readyServer.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "operator-token");
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.deepEqual(ready.body.item.shots[0].videoGeneration, { ready: true, model: "Seedance 2.0" });

  const reader = await call(readyServer.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "reader-token");
  assert.deepEqual(reader.body.item.shots[0].videoGeneration, { ready: false, model: "Seedance 2.0" });

  const missingRuntime = await startApi(t, { ready: false });
  const unconfigured = await call(missingRuntime.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "operator-token");
  assert.deepEqual(unconfigured.body.item.shots[0].videoGeneration, { ready: false, model: "Seedance 2.0" });

  const invalidRoute = await startApi(t, { seedMutator: (db) => { db.modelRoutes[0].status = "disabled"; } });
  const unrouted = await call(invalidRoute.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "operator-token");
  assert.deepEqual(unrouted.body.item.shots[0].videoGeneration, { ready: false, model: "Seedance 2.0" });

  const invalidCharacter = await startApi(t, { seedMutator: (db) => { db.characters[0].status = "inactive"; } });
  const unauthorized = await call(invalidCharacter.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "operator-token");
  assert.deepEqual(unauthorized.body.item.shots[0].videoGeneration, { ready: false, model: "Seedance 2.0" });

  const split = await startApi(t, { seedMutator: (db) => {
    db.shots.push({ id: "shot-b", videoProjectId: "video-a", storyboardId: "board-a", currentVersionId: "version-b", sequence: 2, status: "ACTIVE" });
    db.characters.push({ id: "character-b", projectId: "project-a", ownerAccountId: "account-a", status: "inactive", currentPromptVersionId: "prompt-b" });
    db.characterPromptVersions.push({ id: "prompt-b", characterId: "character-b", version: 1, prompt: "private" });
    db.shotVersions.push({ id: "version-b", shotId: "shot-b", version: 1, visualType: "ai_video", durationSeconds: 5, scene: "A second gallery", action: "A visitor looks at an exhibit", camera: { movement: "static" }, characterBindings: [{ role: "primary", characterId: "character-b", promptVersionId: "prompt-b", accessSource: "owned", grantId: null }] });
  } });
  const independentlyReady = await call(split.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "operator-token");
  assert.equal(independentlyReady.body.item.shots.find((shot) => shot.id === "shot-a").videoGeneration.ready, true);
  assert.equal(independentlyReady.body.item.shots.find((shot) => shot.id === "shot-b").videoGeneration.ready, false);
});

test("per-shot readiness reuses full confirmed candidate identity and authorization validation", async (t) => {
  const withConfirmedReference = (db) => {
    db.assets = [{
      id: "reference-current", projectId: "project-a", title: "Portrait museum reference",
      status: "active", assetSource: "project_asset", assetType: "image", version: 1,
      aspectRatio: "9:16", width: 1080, height: 1920, capabilities: ["ai_video"], usageRight: "internal"
    }];
    db.assetCandidates = [];
    db.assetConfirmations = [];
    const [candidate] = discoverAssetCandidates(db, { projectId: "project-a", videoProjectId: "video-a" }, "shot-a", new Date().toISOString());
    confirmAssetCandidate(db, { projectId: "project-a", videoProjectId: "video-a" }, "shot-a", candidate.id, "version-a", { id: "operator" });
  };
  const cases = [
    ["asset version", (db) => { db.assets[0].version = 2; }],
    ["candidate authorization", (db) => { db.assetCandidates[0].status = "superseded"; }],
    ["source identity", (db) => { db.assetConfirmations[0].assetSource = "account_asset"; }],
    ["unique confirmation", (db) => { db.assetConfirmations.push({ ...db.assetConfirmations[0], id: "duplicate-confirmation" }); }]
  ];
  const valid = await startApi(t, { seedMutator: withConfirmedReference });
  const validResponse = await call(valid.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "operator-token");
  assert.equal(validResponse.body.item.shots[0].videoGeneration.ready, true, JSON.stringify(validResponse.body));
  for (const [name, mutate] of cases) await t.test(name, async (st) => {
    const server = await startApi(st, { seedMutator: (db) => { withConfirmedReference(db); mutate(db); } });
    const response = await call(server.baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "operator-token");
    assert.equal(response.body.item.shots[0].videoGeneration.ready, false, JSON.stringify(response.body));
    const queued = await call(server.baseUrl, "POST", "/api/projects/project-a/video-projects/video-a/shots/shot-a/video-tasks", "operator-token", {
      accountId: "account-a", expectedRevision: 4, expectedShotVersionId: "version-a"
    });
    assert.equal(queued.status, 409, `${name}: ${JSON.stringify(queued.body)}`);
  });
});

test("cancel and regenerate require exact live ownership and immutable version tokens", async (t) => {
  const { baseUrl, temp } = await startApi(t);
  const root = "/api/projects/project-a/video-projects/video-a/shots/shot-a/video-tasks";
  const tokens = { accountId: "account-a", expectedRevision: 4, expectedShotVersionId: "version-a" };
  const queued = await call(baseUrl, "POST", root, "operator-token", tokens);
  assert.equal(queued.status, 202);
  assert.equal((await call(baseUrl, "POST", `${root}/${queued.body.task.id}/cancel`, "reader-token", tokens)).status, 403);
  assert.equal((await call(baseUrl, "POST", `${root}/${queued.body.task.id}/cancel`, "operator-token", { ...tokens, expectedShotVersionId: "stale" })).status, 409);
  const cancelled = await call(baseUrl, "POST", `${root}/${queued.body.task.id}/cancel`, "operator-token", tokens);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.task.status, "CANCEL_REQUESTED");
  assert.equal((await call(baseUrl, "POST", `${root}/regenerate`, "operator-token", tokens)).status, 409);
  const regenServer = await startApi(t);
  const regenerated = await call(regenServer.baseUrl, "POST", `${root}/regenerate`, "operator-token", tokens);
  assert.equal(regenerated.status, 202, JSON.stringify(regenerated.body));
  assert.notEqual(regenerated.body.task.shotVersionId, "version-a");
  assert.equal((await call(regenServer.baseUrl, "POST", `${root}/regenerate`, "operator-token", tokens)).status, 409);
});

test("playback signs only a live owned generated COS asset and rechecks revoked access", async (t) => {
  const { baseUrl, temp } = await startApi(t, { playbackReady: true });
  const dbPath = path.join(temp.dataDir, "ops-platform-db.json");
  const playback = await call(baseUrl, "GET", "/api/projects/project-a/video-assets/generated-a/playback", "operator-token");
  assert.equal(playback.status, 200, JSON.stringify(playback.body));
  assert.match(playback.body.url, /^https:\/\//);
  assert.match(playback.body.expiresAt, /^\d{4}-/);
  assert.deepEqual(Object.keys(playback.body), ["url", "expiresAt"]);
  const persisted = fs.readFileSync(dbPath, "utf8");
  assert.equal(persisted.includes("q-sign-algorithm"), false, "signed URLs must not be persisted");
  assert.equal((await call(baseUrl, "GET", "/api/projects/project-a/video-assets/generated-a/playback", "reader-token")).status, 403);
  const revokedServer = await startApi(t, { revoked: true, playbackReady: true });
  assert.equal((await call(revokedServer.baseUrl, "GET", "/api/projects/project-a/video-assets/generated-a/playback", "operator-token")).status, 403);
});

test("playback requires the current version link, succeeded task, live character and parsed object identity", async (t) => {
  const cases = [
    ["version link", (db) => { delete db.shotVersions[0].generatedVideoAssetId; }],
    ["task result", (db) => { db.videoGenerationTasks[0].resultAssetId = "other-asset"; }],
    ["character authorization", (db) => { db.characters[0].status = "inactive"; }],
    ["object identity", (db) => { db.assets[0].storageObjectKey = db.assets[0].storageObjectKey.replace("shots/shot-a", "shots/shot-other"); }]
  ];
  for (const [name, seedMutator] of cases) await t.test(name, async (st) => {
    const { baseUrl } = await startApi(st, { playbackReady: true, seedMutator });
    const response = await call(baseUrl, "GET", "/api/projects/project-a/video-assets/generated-a/playback", "operator-token");
    assert.equal(response.status >= 400 && response.status < 500, true, JSON.stringify(response.body));
  });
});
