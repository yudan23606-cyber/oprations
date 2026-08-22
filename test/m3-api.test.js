const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { createTempDataDir } = require("./helpers/temp-db");
const { discoverAssetCandidates, confirmAssetCandidate, createAssetRequirement } = require("../server/storyboardAssets");

let storyboardRoutes = {};
try {
  storyboardRoutes = require("../server/routes/storyboardRoutes");
} catch {
  // The first RED run proves that the Task 6 route and manifest service are absent.
}

const { buildReadyForVideoManifest } = storyboardRoutes;
const NOW = "2026-07-29T12:00:00.000Z";

async function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForServer(baseUrl, child) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("server did not become ready");
}

async function request(baseUrl, method, pathname, token, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = response.status === 204 ? null : await response.json();
  return { status: response.status, body: payload };
}

function slowJsonRequest(baseUrl, method, pathname, token, body) {
  const target = new URL(pathname, baseUrl);
  const payload = JSON.stringify(body);
  const splitAt = Math.max(1, payload.length - 1);
  let finish;
  const response = new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.once("error", reject);
    req.write(payload.slice(0, splitAt));
    finish = () => req.end(payload.slice(splitAt));
  });
  return { response, finish };
}

async function letServerReachBodyParser() {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

function seedDatabase({ compatibilityState = "validated", replaceAsset = false, revokeCharacter = false } = {}) {
  const { defaultDatabase, hashPassword } = require("../server/db");
  const { ROLES } = require("../server/permissions");
  const db = defaultDatabase();
  const enabled = db.users[0].status;
  const users = {
    admin: { id: "user-admin", name: "Admin", phone: "admin-m3", passwordHash: hashPassword("password"), role: ROLES.OPERATOR, status: enabled },
    operator: { id: "user-operator", name: "Operator", phone: "operator-m3", passwordHash: hashPassword("password"), role: ROLES.OPERATOR, status: enabled },
    reader: { id: "user-reader", name: "Reader", phone: "reader-m3", passwordHash: hashPassword("password"), role: ROLES.OPERATOR, status: enabled },
    outsider: { id: "user-outsider", name: "Outsider", phone: "outsider-m3", passwordHash: hashPassword("password"), role: ROLES.OPERATOR, status: enabled },
    superAdmin: { id: "user-super", name: "Super", phone: "super-m3", passwordHash: hashPassword("password"), role: ROLES.SUPER_ADMIN, status: enabled }
  };
  db.users = Object.values(users);
  db.sessions = [
    { id: "session-admin", token: "token-admin", userId: users.admin.id, expiresAt: "2999-01-01T00:00:00.000Z" },
    { id: "session-operator", token: "token-operator", userId: users.operator.id, expiresAt: "2999-01-01T00:00:00.000Z" },
    { id: "session-reader", token: "token-reader", userId: users.reader.id, expiresAt: "2999-01-01T00:00:00.000Z" },
    { id: "session-outsider", token: "token-outsider", userId: users.outsider.id, expiresAt: "2999-01-01T00:00:00.000Z" },
    { id: "session-super", token: "token-super", userId: users.superAdmin.id, expiresAt: "2999-01-01T00:00:00.000Z" }
  ];
  db.projects = [
    { id: "project-a", name: "Museum", ownerId: users.admin.id, status: "active" },
    { id: "project-b", name: "Other", ownerId: users.outsider.id, status: "active" }
  ];
  db.projectMembers = [
    { id: "pm-admin", projectId: "project-a", userId: users.admin.id, role: "项目负责人", permissions: ["project:admin"] },
    { id: "pm-operator", projectId: "project-a", userId: users.operator.id, role: "运营人员", permissions: [] },
    { id: "pm-reader", projectId: "project-a", userId: users.reader.id, role: "运营人员", permissions: [] },
    { id: "pm-outsider", projectId: "project-b", userId: users.outsider.id, role: "项目负责人", permissions: ["project:admin"] }
  ];
  db.platformAccounts = [{
    id: "account-a", projectId: "project-a", platform: "douyin", accountName: "Museum account",
    status: "active", operatorUserIds: [users.operator.id]
  }];
  db.workflows = [{
    id: "workflow-a", projectId: "project-a", platformAccountIds: ["account-a"],
    targetPlatforms: ["douyin"], status: "active"
  }];
  db.characters = [{
    id: "character-a", projectId: "project-a", ownerAccountId: "account-a", name: "Curator",
    type: "host", status: "active", currentPromptVersionId: "prompt-v1"
  }];
  db.characterPromptVersions = [{
    id: "prompt-v1", characterId: "character-a", version: 1, prompt: "Private system prompt sk-secret"
  }];
  db.videoProjects = [{
    id: "video-a", projectId: "project-a", platformAccountId: "account-a", platform: "douyin",
    workflowId: "workflow-a", title: "Summer exhibit", topic: "How the exhibit changes after sunset",
    aspectRatio: "9:16", targetDurationSeconds: 15, primaryCharacterId: "character-a",
    status: "ASSET_REVIEW", currentScriptVersionId: "script-v1", storyboardId: "storyboard-a",
    reviewPolicySnapshot: "manual", createdBy: users.operator.id,
    createdAt: "2026-07-29T10:00:00.000Z", updatedAt: "2026-07-29T11:00:00.000Z"
  }];
  db.scriptVersions = [{
    id: "script-v1", videoProjectId: "video-a", version: 1,
    title: "Sunset exhibit", narration: "A curator follows the light through the gallery.",
    prompt: "do not expose", knowledgeContext: "private source body", createdBy: users.operator.id,
    createdAt: "2026-07-29T10:10:00.000Z"
  }];
  db.storyboards = [{
    id: "storyboard-a", videoProjectId: "video-a", scriptVersionId: "script-v1", revision: 3,
    createdAt: "2026-07-29T10:20:00.000Z", updatedAt: "2026-07-29T10:30:00.000Z"
  }];
  db.shots = [
    { id: "shot-a", videoProjectId: "video-a", storyboardId: "storyboard-a", sequence: 1, status: "ACTIVE", currentVersionId: "shot-v1", assetConfirmationStatus: "unconfirmed" },
    { id: "shot-b", videoProjectId: "video-a", storyboardId: "storyboard-a", sequence: 2, status: "ACTIVE", currentVersionId: "shot-v2", assetConfirmationStatus: "unconfirmed" }
  ];
  const binding = {
    role: "primary", characterId: "character-a", promptVersionId: "prompt-v1", accessSource: "owned", grantId: null
  };
  db.shotVersions = [
    {
      id: "shot-v1", shotId: "shot-a", version: 1, visualType: "project_asset", durationSeconds: 8,
      transition: "cut", description: "Visitors enter the sunset gallery", characterBindings: [binding],
      prompt: "private prompt", storagePath: "private/video.mp4"
    },
    {
      id: "shot-v2", shotId: "shot-b", version: 1, visualType: "image", durationSeconds: 7,
      transition: "cut", description: "The final installation glows", characterBindings: [binding]
    }
  ];
  db.assets = [{
    id: "asset-a", projectId: "project-a", title: "Vertical gallery clip", status: "active",
    assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "9:16",
    width: 1080, height: 1920, durationSeconds: 10, capabilities: ["project_asset"],
    usageRight: "internal", updatedAt: "2026-07-29T09:00:00.000Z", relativePath: "private/gallery.mp4"
  }];
  db.assetCandidates = [];
  db.assetConfirmations = [];
  db.assetRequirements = [];
  db.consumerFactSources = [
    { id: "fact-live", projectId: "project-a", status: "active", title: "Published visitor totals", privateBody: "never expose" },
    { id: "fact-retired", projectId: "project-a", status: "inactive", title: "Retired totals" }
  ];
  db.storyboardReviews = [{
    id: "review-a", projectId: "project-a", videoProjectId: "video-a", storyboardId: "storyboard-a",
    storyboardRevision: 3, scriptVersionId: "script-v1", decision: "pass", reviewType: "manual",
    createdBy: users.admin.id, createdAt: "2026-07-29T10:40:00.000Z"
  }];
  db.storyboardReviewPolicies = [{
    id: "policy-a", projectId: "project-a", platformAccountId: "account-a", policy: "manual"
  }];
  db.jobs = [];
  db.auditLogs = [];

  const context = { projectId: "project-a", videoProjectId: "video-a", now: NOW };
  const actor = { id: users.operator.id, role: users.operator.role };
  const [candidate] = discoverAssetCandidates(db, context, "shot-a", NOW);
  confirmAssetCandidate(db, context, "shot-a", candidate.id, "shot-v1", actor);
  createAssetRequirement(db, context, "shot-b", { route: "image", notes: "Create a controlled still image." });
  if (compatibilityState === "needs_validation") {
    db.assetCandidates.find((item) => item.id === candidate.id).compatibility.validationStatus = "needs_validation";
  }
  if (replaceAsset) db.assets[0].version = 2;
  if (revokeCharacter) db.characters[0].status = "inactive";
  return { db, users };
}

function addSiblingVideo(db, { projectId = "project-a", videoProjectId = "video-b" } = {}) {
  const scriptVersionId = "script-b";
  const storyboardId = "storyboard-b";
  const shotId = "shot-c";
  const shotVersionId = "shot-v3";
  db.videoProjects.push({
    id: videoProjectId,
    projectId,
    platformAccountId: projectId === "project-a" ? "account-a" : "account-b",
    platform: "douyin",
    workflowId: projectId === "project-a" ? "workflow-a" : "workflow-b",
    title: "Sibling video",
    topic: "A separate production",
    aspectRatio: "9:16",
    targetDurationSeconds: 15,
    primaryCharacterId: projectId === "project-a" ? "character-a" : "character-b",
    status: "ASSET_REVIEW",
    currentScriptVersionId: scriptVersionId,
    storyboardId,
    reviewPolicySnapshot: "manual",
    createdAt: "2026-07-29T09:00:00.000Z",
    updatedAt: "2026-07-29T09:30:00.000Z"
  });
  db.scriptVersions.push({
    id: scriptVersionId, videoProjectId, version: 1,
    createdAt: "2026-07-29T09:10:00.000Z"
  });
  db.storyboards.push({
    id: storyboardId, videoProjectId, scriptVersionId, revision: 1,
    createdAt: "2026-07-29T09:20:00.000Z"
  });
  db.shots.push({
    id: shotId, videoProjectId, storyboardId, sequence: 1,
    status: "ACTIVE", currentVersionId: shotVersionId
  });
  db.shotVersions.push({ id: shotVersionId, shotId, version: 1 });
  return { projectId, videoProjectId, scriptVersionId, storyboardId, shotId, shotVersionId };
}

async function startServer(t, seed) {
  const temp = createTempDataDir();
  fs.writeFileSync(path.join(temp.dataDir, "ops-platform-db.json"), JSON.stringify(seed.db));
  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, DATA_DIR: temp.dataDir, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    temp.cleanup();
  });
  await waitForServer(baseUrl, child).catch((error) => {
    throw new Error(`${error.message}\n${stderr}`);
  });
  return { baseUrl, temp };
}

test("exports the closed READY_FOR_VIDEO manifest builder", () => {
  assert.equal(typeof buildReadyForVideoManifest, "function");
});

test("manifest read fails closed before administrator finalization", async (t) => {
  const { baseUrl } = await startServer(t, seedDatabase());
  const response = await request(
    baseUrl,
    "GET",
    "/api/projects/project-a/video-projects/video-a/manifest",
    "token-operator"
  );

  assert.equal(response.status, 409);
  assert.match(response.body.error, /ready|final/i);
});

test("M3 API enforces project-first and operator/admin permissions with closed envelopes", async (t) => {
  const seed = seedDatabase();
  const { baseUrl, temp } = await startServer(t, seed);

  const unauthenticated = await request(baseUrl, "GET", "/api/projects/project-a/video-projects");
  assert.equal(unauthenticated.status, 401);

  const malformed = await fetch(`${baseUrl}/api/projects/project-a/video-projects`, {
    method: "POST",
    headers: { Authorization: "Bearer token-operator", "Content-Type": "application/json" },
    body: "{"
  });
  assert.equal(malformed.status, 400);
  assert.equal(JSON.stringify(await malformed.json()).includes("ops-platform-db"), false);

  const denied = await request(baseUrl, "GET", "/api/projects/project-a/video-projects/video-does-not-exist", "token-outsider");
  assert.equal(denied.status, 403);
  assert.equal(JSON.stringify(denied.body).includes("video-does-not-exist"), false);

  const listed = await request(baseUrl, "GET", "/api/projects/project-a/video-projects", "token-operator");
  assert.equal(listed.status, 200);
  assert.ok(Array.isArray(listed.body.items));
  assert.deepEqual(Object.keys(listed.body), ["items"]);

  const readerList = await request(baseUrl, "GET", "/api/projects/project-a/video-projects", "token-reader");
  assert.equal(readerList.status, 200);
  const readerCreate = await request(baseUrl, "POST", "/api/projects/project-a/video-projects", "token-reader", {
    platformAccountId: "account-a", workflowId: "workflow-a", title: "Unauthorized draft",
    topic: "Reader cannot create for this account", aspectRatio: "9:16", targetDurationSeconds: 30,
    primaryCharacterId: "character-a"
  });
  assert.equal(readerCreate.status, 403);

  const detail = await request(baseUrl, "GET", "/api/projects/project-a/video-projects/video-a", "token-operator");
  assert.equal(detail.status, 200);
  assert.deepEqual(Object.keys(detail.body), ["item"]);
  assert.equal(JSON.stringify(detail.body).includes("prompt"), false);

  const created = await request(baseUrl, "POST", "/api/projects/project-a/video-projects", "token-operator", {
    platformAccountId: "account-a", workflowId: "workflow-a", title: "Autumn exhibit",
    topic: "How the autumn collection used sk-topicsecret12345", aspectRatio: "9:16", targetDurationSeconds: 30,
    primaryCharacterId: "character-a", prompt: "sk-never-persist", apiKey: "secret-key",
    relativePath: "private/file.mp4", bytes: "never-persist"
  });
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.body), ["item"]);
  assert.equal(JSON.stringify(created.body).includes("sk-never-persist"), false);
  assert.equal(JSON.stringify(created.body).includes("sk-topicsecret12345"), false);

  const conflict = await request(baseUrl, "PATCH", "/api/projects/project-a/video-projects/video-a", "token-operator", {
    expectedUpdatedAt: "stale", title: "Stale edit"
  });
  assert.equal(conflict.status, 409);

  const policyDenied = await request(baseUrl, "PATCH", "/api/projects/project-a/accounts/account-a/storyboard-review-policy", "token-operator", { policy: "ai_auto" });
  assert.equal(policyDenied.status, 403);
  const policyUpdated = await request(baseUrl, "PATCH", "/api/projects/project-a/accounts/account-a/storyboard-review-policy", "token-admin", { policy: "ai_auto" });
  assert.equal(policyUpdated.status, 200);
  assert.deepEqual(Object.keys(policyUpdated.body), ["item"]);

  const board = await request(baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "token-operator");
  assert.equal(board.status, 200);
  assert.deepEqual(Object.keys(board.body), ["item"]);
  const serializedBoard = JSON.stringify(board.body);
  assert.deepEqual(board.body.item.consumerFactSources, [{ id: "fact-live", title: "Published visitor totals" }]);
  for (const forbidden of ["private prompt", "storagePath", "private/video.mp4", "sk-secret"]) {
    assert.equal(serializedBoard.includes(forbidden), false, forbidden);
  }

  const versions = await request(baseUrl, "GET", "/api/projects/project-a/shots/shot-a/versions?videoProjectId=video-a", "token-operator");
  assert.equal(versions.status, 200);
  assert.ok(Array.isArray(versions.body.items));
  assert.equal(JSON.stringify(versions.body).includes("private prompt"), false);

  const candidates = await request(baseUrl, "GET", "/api/projects/project-a/shots/shot-a/asset-candidates?videoProjectId=video-a", "token-operator");
  assert.equal(candidates.status, 200);
  assert.ok(Array.isArray(candidates.body.items));
  assert.equal(JSON.stringify(candidates.body).includes("relativePath"), false);

  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  const auditText = JSON.stringify(persisted.auditLogs.filter((item) => item.resourceType.startsWith("storyboard") || item.resourceType === "videoProject"));
  for (const forbidden of ["sk-never-persist", "sk-topicsecret12345", "secret-key", "private/file.mp4", "never-persist", "private prompt", "sk-secret"]) {
    assert.equal(auditText.includes(forbidden), false, forbidden);
  }
});

test("finalize atomically returns a deterministic controlled-ID manifest", async (t) => {
  const { baseUrl, temp } = await startServer(t, seedDatabase());
  const first = await request(baseUrl, "POST", "/api/projects/project-a/video-projects/video-a/finalize", "token-admin", {
    expectedUpdatedAt: "2026-07-29T11:00:00.000Z"
  });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body), ["item"]);
  assert.equal(first.body.item.videoProjectId, "video-a");
  assert.equal(first.body.item.consumer.projectId, "project-a");
  assert.equal(first.body.item.consumer.accountId, "account-a");
  assert.equal(first.body.item.storyboard.revision, 3);
  assert.deepEqual(first.body.item.shots.map((item) => item.shotId), ["shot-a", "shot-b"]);
  assert.equal(first.body.item.shots[0].asset.assetId, "asset-a");
  assert.equal(first.body.item.shots[0].asset.compatibilityState, "validated");
  assert.equal(first.body.item.shots[1].requirement.requirementSheetId.startsWith("asset_requirement_"), true);

  const readOne = await request(baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/manifest", "token-operator");
  const readTwo = await request(baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/manifest", "token-operator");
  assert.equal(readOne.status, 200);
  assert.deepEqual(readOne.body, readTwo.body);
  assert.deepEqual(readOne.body, first.body);
  const serialized = JSON.stringify(readOne.body);
  for (const forbidden of ["path", "bytes", "prompt", "knowledge", "secret", "provider", "authorizationSnapshot", "identityFingerprint"]) {
    assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false, forbidden);
  }
  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  const readiness = persisted.videoProjects.find((item) => item.id === "video-a").readyForVideo;
  assert.match(readiness.stateHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(readiness.snapshot, {
    consumer: { projectId: "project-a", accountId: "account-a", platform: "douyin" },
    scriptVersionId: "script-v1",
    storyboardId: "storyboard-a",
    storyboardRevision: 3,
    shots: [
      { shotId: "shot-a", shotVersionId: "shot-v1", characterIds: ["character-a"], assetId: "asset-a", assetVersion: 1 },
      { shotId: "shot-b", shotVersionId: "shot-v2", characterIds: ["character-a"], requirementSheetId: first.body.item.shots[1].requirement.requirementSheetId }
    ],
    authorizationVerifiedAt: first.body.item.authorizationVerifiedAt
  });
});

test("a finalized manifest becomes unavailable after an upstream shot version changes", async (t) => {
  const { baseUrl, temp } = await startServer(t, seedDatabase());
  const finalized = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(finalized.status, 200);

  const changed = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/shots/shot-a",
    "token-operator",
    {
      videoProjectId: "video-a",
      expectedRevision: 3,
      expectedCurrentVersionId: "shot-v1",
      visualType: "project_asset",
      durationSeconds: 8,
      transition: "cut",
      description: "Visitors follow the current topic through the sunset gallery",
      characterBindings: [{ role: "primary", characterId: "character-a" }]
    }
  );
  assert.equal(changed.status, 200);

  const manifest = await request(
    baseUrl,
    "GET",
    "/api/projects/project-a/video-projects/video-a/manifest",
    "token-operator"
  );
  assert.equal(manifest.status, 409);
  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  const video = persisted.videoProjects.find((item) => item.id === "video-a");
  assert.equal(video.readyForVideo, undefined);
  assert.equal(video.status, "STORYBOARD_REVIEW");
});

test("manual approval revalidates every current shot character before recording a review", async (t) => {
  const seed = seedDatabase();
  seed.db.videoProjects[0].status = "STORYBOARD_REVIEW";
  seed.db.storyboardReviews = [];
  seed.db.characters[0].status = "inactive";
  const { baseUrl, temp } = await startServer(t, seed);
  const response = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/storyboard/review",
    "token-admin",
    { expectedRevision: 3, decision: "pass" }
  );
  assert.equal(response.status, 409);
  assert.match(response.body.error, /character|authorization/i);
  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.storyboardReviews.length, 0);
  assert.equal(persisted.videoProjects[0].status, "STORYBOARD_REVIEW");
});

test("manifest revalidation uses current time so an expired supporting grant invalidates readiness", () => {
  const { db } = seedDatabase();
  db.projects.push({ id: "project-owner", ownerId: "owner", status: "active" });
  db.platformAccounts.push({
    id: "account-owner", projectId: "project-owner", platform: "douyin", status: "active"
  });
  db.characters.push({
    id: "character-b", projectId: "project-owner", ownerAccountId: "account-owner",
    status: "active", currentPromptVersionId: "prompt-v2"
  });
  db.characterPromptVersions.push({
    id: "prompt-v2", characterId: "character-b", version: 1, prompt: "Private guest prompt"
  });
  db.characterGrants.push({
    id: "grant-b", characterId: "character-b", ownerProjectId: "project-owner",
    targetProjectId: "project-a", allowedAccountIds: ["account-a"], status: "active",
    startsAt: null, expiresAt: "2026-07-30T00:00:00.000Z", revokedAt: null
  });
  for (const version of db.shotVersions) {
    version.characterBindings.push({
      role: "supporting_1", characterId: "character-b", promptVersionId: "prompt-v2",
      accessSource: "granted", grantId: "grant-b"
    });
  }
  db.assetRequirements[0].characterIds.push("character-b");
  db.videoProjects[0].status = "READY_FOR_VIDEO";
  db.videoProjects[0].readyForVideo = { authorizationVerifiedAt: NOW };

  assert.throws(() => buildReadyForVideoManifest(db, {
    projectId: "project-a",
    videoProjectId: "video-a",
    now: "2026-08-01T00:00:00.000Z"
  }), /character|authorization/i);
});

test("manifest rejects a live but structurally invalid primary-role binding", () => {
  const { db } = seedDatabase();
  db.shotVersions[0].characterBindings[0].role = "supporting_1";
  assert.throws(() => buildReadyForVideoManifest(db, {
    projectId: "project-a", videoProjectId: "video-a", now: NOW
  }), /primary|binding/i);
});

for (const [name, options, expected] of [
  ["needs_validation candidate", { compatibilityState: "needs_validation" }, /validation/i],
  ["authoritative asset replacement", { replaceAsset: true }, /asset|candidate|reconfirmation/i],
  ["character revocation after review", { revokeCharacter: true }, /character|authorization/i]
]) {
  test(`finalize rejects ${name} without changing status`, async (t) => {
    const { baseUrl, temp } = await startServer(t, seedDatabase(options));
    const response = await request(baseUrl, "POST", "/api/projects/project-a/video-projects/video-a/finalize", "token-admin", {
      expectedUpdatedAt: "2026-07-29T11:00:00.000Z"
    });
    assert.equal(response.status, 409);
    assert.match(response.body.error, expected);
    const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
    assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
    assert.equal(persisted.videoProjects[0].readyForVideo, undefined);
  });
}

test("mutation commit boundary rejects a storyboard review after administrator revocation", async (t) => {
  const seed = seedDatabase();
  seed.db.videoProjects[0].status = "STORYBOARD_REVIEW";
  seed.db.storyboardReviews = [];
  const { baseUrl, temp } = await startServer(t, seed);
  const slow = slowJsonRequest(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/storyboard/review",
    "token-admin",
    { expectedRevision: 3, decision: "pass" }
  );
  await letServerReachBodyParser();

  const revoked = await request(
    baseUrl, "DELETE", "/api/projects/project-a/members/user-admin", "token-super"
  );
  assert.equal(revoked.status, 200);
  slow.finish();
  const response = await slow.response;
  assert.equal(response.status, 403);

  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.storyboardReviews.length, 0);
  assert.equal(persisted.videoProjects[0].status, "STORYBOARD_REVIEW");
});

test("mutation commit boundary rejects finalize after administrator revocation", async (t) => {
  const seed = seedDatabase();
  const { baseUrl, temp } = await startServer(t, seed);
  const slow = slowJsonRequest(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  await letServerReachBodyParser();

  const revoked = await request(
    baseUrl, "DELETE", "/api/projects/project-a/members/user-admin", "token-super"
  );
  assert.equal(revoked.status, 200);
  slow.finish();
  const response = await slow.response;
  assert.equal(response.status, 403);

  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
  assert.equal(persisted.videoProjects[0].readyForVideo, undefined);
});

test("mutation commit boundary rejects video edits after account operator revocation", async (t) => {
  const seed = seedDatabase();
  const { baseUrl, temp } = await startServer(t, seed);
  const slow = slowJsonRequest(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/video-projects/video-a",
    "token-operator",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z", title: "Must not persist" }
  );
  await letServerReachBodyParser();

  const revoked = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/platform-accounts/account-a",
    "token-admin",
    { operatorUserIds: [] }
  );
  assert.equal(revoked.status, 200);
  slow.finish();
  const response = await slow.response;
  assert.equal(response.status, 403);

  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.videoProjects[0].title, "Summer exhibit");
});

test("finalize rejects nonterminal jobs and blocking current M3 records", async (t) => {
  const running = seedDatabase();
  running.db.jobs.push({
    id: "job-running", projectId: "project-a", videoProjectId: "video-a",
    type: "video.shot.regenerate", status: "RUNNING"
  });
  const runningServer = await startServer(t, running);
  const runningResponse = await request(
    runningServer.baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(runningResponse.status, 409);
  assert.match(runningResponse.body.error, /job|complete|running|final/i);

  const blocked = seedDatabase();
  blocked.db.shotVersions[0].validationStatus = "needs_validation";
  const blockedServer = await startServer(t, blocked);
  const blockedResponse = await request(
    blockedServer.baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(blockedResponse.status, 409);
  assert.match(blockedResponse.body.error, /validation|blocking|shot/i);
});

test("public DTOs redact embedded credential-shaped strings", async (t) => {
  const seed = seedDatabase();
  const embedded = "ghp_abcdefghijklmnopqrstuvwxyz123456";
  seed.db.scriptVersions[0].narration = `Narration accidentally contains ${embedded} inside prose.`;
  const { baseUrl } = await startServer(t, seed);
  const response = await request(
    baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/scripts", "token-operator"
  );
  assert.equal(response.status, 200);
  const serialized = JSON.stringify(response.body);
  assert.equal(serialized.includes(embedded), false);
  assert.match(serialized, /redacted/i);
});

test("shot deactivation and manual creation require current storyboard concurrency tokens", async (t) => {
  const { baseUrl, temp } = await startServer(t, seedDatabase());
  const missingDeactivate = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/shots/shot-a",
    "token-operator",
    { videoProjectId: "video-a", status: "INACTIVE" }
  );
  assert.equal(missingDeactivate.status, 400);

  const staleDeactivate = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/shots/shot-a",
    "token-operator",
    {
      videoProjectId: "video-a", status: "INACTIVE", expectedRevision: 2,
      expectedCurrentVersionId: "shot-v1"
    }
  );
  assert.equal(staleDeactivate.status, 409);

  const missingCreate = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/shots",
    "token-operator",
    {
      videoProjectId: "video-a", visualType: "image", durationSeconds: 5,
      transition: "cut", description: "A topic-specific establishing image",
      characterBindings: [{ role: "primary", characterId: "character-a" }]
    }
  );
  assert.equal(missingCreate.status, 400);

  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.shots.find((item) => item.id === "shot-a").status, "ACTIVE");
  assert.equal(persisted.storyboards[0].revision, 3);
});

test("manual shot mutation invalidates downstream state and permits an exact fresh review", async (t) => {
  const { baseUrl, temp } = await startServer(t, seedDatabase());
  const updated = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/shots/shot-a",
    "token-operator",
    {
      videoProjectId: "video-a", expectedRevision: 3, expectedCurrentVersionId: "shot-v1",
      visualType: "project_asset", durationSeconds: 8, transition: "cut",
      description: "The selected topic determines the new scene and action",
      characterBindings: [{ role: "primary", characterId: "character-a" }]
    }
  );
  assert.equal(updated.status, 200);

  let persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.storyboards[0].revision, 4);
  assert.equal(persisted.videoProjects[0].status, "STORYBOARD_REVIEW");
  assert.equal(persisted.videoProjects[0].readyForVideo, undefined);
  assert.equal(persisted.assetCandidates.find((item) => item.shotId === "shot-a").status, "superseded");
  assert.equal(
    persisted.assetConfirmations.find((item) => item.shotId === "shot-a").status,
    "needs_reconfirmation"
  );

  const reviewed = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/storyboard/review",
    "token-admin",
    { expectedRevision: 4, decision: "pass" }
  );
  assert.equal(reviewed.status, 200);
  persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.videoProjects[0].status, "STORYBOARD_APPROVED");
  assert.equal(persisted.storyboardReviews.at(-1).storyboardRevision, 4);
});

test("finalize recursively rejects blocking state only on the current root records", async (t) => {
  for (const [name, mutate] of [
    ["video project", (db) => { db.videoProjects[0].validationStatus = "needs_validation"; }],
    ["script", (db) => { db.scriptVersions[0].reconfirmationStatus = "needs_reconfirmation"; }],
    ["storyboard", (db) => { db.storyboards[0].authorizationStatus = "authorization_required"; }],
    ["review", (db) => { db.storyboardReviews[0].failed = true; }]
  ]) {
    const seed = seedDatabase();
    mutate(seed.db);
    const { baseUrl, temp } = await startServer(t, seed);
    const response = await request(
      baseUrl,
      "POST",
      "/api/projects/project-a/video-projects/video-a/finalize",
      "token-admin",
      { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
    );
    assert.equal(response.status, 409, name);
    const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
    assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW", name);
    assert.equal(persisted.videoProjects[0].readyForVideo, undefined, name);
  }

  const historical = seedDatabase();
  historical.db.scriptVersions.push({
    id: "script-old", videoProjectId: "video-a", version: 0,
    validationStatus: "needs_validation"
  });
  historical.db.storyboards.push({
    id: "storyboard-old", videoProjectId: "video-a", scriptVersionId: "script-old", revision: 1,
    validationStatus: "needs_validation"
  });
  historical.db.storyboardReviews.push({
    id: "review-old", projectId: "project-a", videoProjectId: "video-a",
    storyboardId: "storyboard-old", storyboardRevision: 1, scriptVersionId: "script-old",
    decision: "pass", reviewType: "manual", validationStatus: "needs_validation"
  });
  const historicalServer = await startServer(t, historical);
  const historicalResponse = await request(
    historicalServer.baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(historicalResponse.status, 200);
});

test("finalize treats a current cancelled M3 job as incomplete but ignores an explicitly stale revision", async (t) => {
  const current = seedDatabase();
  current.db.jobs.push({
    id: "job-cancelled-current", projectId: "project-a", videoProjectId: "video-a",
    type: "video.assets.plan", status: "CANCELLED"
  });
  const currentServer = await startServer(t, current);
  const currentResponse = await request(
    currentServer.baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(currentResponse.status, 409);
  assert.match(currentResponse.body.error, /job|cancel|complete|final/i);

  const stale = seedDatabase();
  stale.db.jobs.push({
    id: "job-cancelled-stale", projectId: "project-a", videoProjectId: "video-a",
    type: "video.assets.plan", status: "CANCELLED",
    payload: { context: {
      projectId: "project-a", videoProjectId: "video-a", scriptVersionId: "script-v1",
      storyboardId: "storyboard-a", storyboardRevision: 2,
      shotVersionIds: [
        { shotId: "shot-a", shotVersionId: "shot-v1" },
        { shotId: "shot-b", shotVersionId: "shot-v2" }
      ]
    } }
  });
  const staleServer = await startServer(t, stale);
  const staleResponse = await request(
    staleServer.baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(staleResponse.status, 200);
});

test("M3 DTO and review projections safely remove generated sessions, whole secrets, and paths", async (t) => {
  const seed = seedDatabase();
  const session = `tok_${"a".repeat(48)}`;
  const apiKey = "sk-wholecredential12345";
  const privatePath = "C:\\private\\credential.txt";
  seed.db.scriptVersions[0].title = privatePath;
  seed.db.scriptVersions[0].narration = apiKey;
  seed.db.scriptVersions[0].scenes = [{
    sequence: 1,
    narration: `The generated session ${session} must not survive.`,
    nested: [apiKey, privatePath, { dialogue: session }]
  }];
  seed.db.videoProjects[0].status = "STORYBOARD_REVIEW";
  seed.db.storyboardReviews = [];
  const { baseUrl, temp } = await startServer(t, seed);
  const scripts = await request(
    baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/scripts", "token-operator"
  );
  assert.equal(scripts.status, 200);
  const serialized = JSON.stringify(scripts.body);
  for (const forbidden of [session, apiKey, privatePath]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }

  const review = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/storyboard/review",
    "token-admin",
    { expectedRevision: 3, decision: "pass", summary: privatePath }
  );
  assert.equal(review.status, 200);
  assert.equal(JSON.stringify(review.body).includes(privatePath), false);
  const persistedAfter = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(JSON.stringify(persistedAfter.storyboardReviews).includes(privatePath), false);
  assert.equal(JSON.stringify(persistedAfter.auditLogs).includes(privatePath), false);
});

test("shot update and rollback require both current board and version tokens without mutation", async (t) => {
  const { baseUrl, temp } = await startServer(t, seedDatabase());
  const updateInput = {
    videoProjectId: "video-a", visualType: "project_asset", durationSeconds: 8,
    transition: "cut", description: "A current topic-driven scene",
    characterBindings: [{ role: "primary", characterId: "character-a" }]
  };
  for (const [name, body] of [
    ["missing update revision", { ...updateInput, expectedCurrentVersionId: "shot-v1" }],
    ["stale update revision", { ...updateInput, expectedRevision: 2, expectedCurrentVersionId: "shot-v1" }],
    ["missing update version", { ...updateInput, expectedRevision: 3 }],
    ["stale update version", { ...updateInput, expectedRevision: 3, expectedCurrentVersionId: "shot-old" }]
  ]) {
    const response = await request(
      baseUrl, "PATCH", "/api/projects/project-a/shots/shot-a", "token-operator", body
    );
    assert.equal(response.status, 409, name);
  }

  for (const [name, body] of [
    ["missing rollback revision", {
      videoProjectId: "video-a", sourceVersionId: "shot-v1", expectedCurrentVersionId: "shot-v1"
    }],
    ["stale rollback revision", {
      videoProjectId: "video-a", sourceVersionId: "shot-v1", expectedRevision: 2,
      expectedCurrentVersionId: "shot-v1"
    }],
    ["missing rollback version", {
      videoProjectId: "video-a", sourceVersionId: "shot-v1", expectedRevision: 3
    }],
    ["stale rollback version", {
      videoProjectId: "video-a", sourceVersionId: "shot-v1", expectedRevision: 3,
      expectedCurrentVersionId: "shot-old"
    }]
  ]) {
    const response = await request(
      baseUrl, "POST", "/api/projects/project-a/shots/shot-a/rollback", "token-operator", body
    );
    assert.equal(response.status, 409, name);
  }

  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.storyboards[0].revision, 3);
  assert.equal(persisted.shots[0].currentVersionId, "shot-v1");
  assert.equal(persisted.shotVersions.filter((item) => item.shotId === "shot-a").length, 1);
});

test("finalize accepts a durable exact current SUCCEEDED ai_auto review", async (t) => {
  const seed = seedDatabase();
  seed.db.videoProjects[0].reviewPolicySnapshot = "ai_auto";
  seed.db.storyboardReviewPolicies[0].policy = "ai_auto";
  seed.db.storyboardReviews = [{
    id: "review-ai-current", jobId: "job-review-current", invocationId: "invocation-review-current",
    projectId: "project-a", videoProjectId: "video-a", storyboardId: "storyboard-a",
    storyboardRevision: 3, scriptVersionId: "script-v1", reviewType: "ai_auto",
    decision: "pass", summary: "The current storyboard passed.", referenceIds: ["script-v1"],
    issues: [], createdBy: "user-operator", createdAt: "2026-07-29T10:40:00.000Z"
  }];
  seed.db.jobs.push({
    id: "job-review-current", projectId: "project-a", videoProjectId: "video-a",
    type: "video.storyboard.review", status: "SUCCEEDED",
    payload: { context: {
      projectId: "project-a", videoProjectId: "video-a", scriptVersionId: "script-v1",
      storyboardId: "storyboard-a", storyboardRevision: 3,
      shotVersionIds: [
        { shotId: "shot-a", shotVersionId: "shot-v1" },
        { shotId: "shot-b", shotVersionId: "shot-v2" }
      ]
    } },
    result: { outcome: "pass", reason: "AI storyboard review passed." },
    providerResultCheckpoints: []
  });
  const { baseUrl } = await startServer(t, seed);
  const response = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.item.storyboard.reviewId, "review-ai-current");
});

test("finalize never interprets authored free text as control state", async (t) => {
  for (const [name, mutate] of [
    ["video title", (db) => { db.videoProjects[0].title = "Failed"; }],
    ["script narration", (db) => { db.scriptVersions[0].narration = "failed"; }],
    ["storyboard note", (db) => { db.storyboards[0].note = "blocked"; }],
    ["review summary", (db) => { db.storyboardReviews[0].summary = "blocking"; }],
    ["shot description", (db) => { db.shotVersions[0].description = "failed"; }],
    ["shot dialogue", (db) => { db.shotVersions[0].dialogue = "blocked"; }],
    ["nested scene status", (db) => { db.scriptVersions[0].scenes = [{ status: "failed" }]; }],
    ["creative metadata status", (db) => { db.shotVersions[0].metadata = { status: "failed" }; }]
  ]) {
    const seed = seedDatabase();
    mutate(seed.db);
    const { baseUrl } = await startServer(t, seed);
    const response = await request(
      baseUrl,
      "POST",
      "/api/projects/project-a/video-projects/video-a/finalize",
      "token-admin",
      { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
    );
    assert.equal(response.status, 200, name);
  }
});

test("current M3 job ownership conflicts fail closed instead of trusting nested context", async (t) => {
  for (const [name, mutate] of [
    ["nested project", (job) => { job.payload.context.projectId = "project-b"; }],
    ["nested video", (job) => { job.payload.context.videoProjectId = "video-foreign"; }],
    ["top-level project", (job) => { job.projectId = "project-b"; }],
    ["successful nested conflict", (job) => {
      job.status = "SUCCEEDED";
      job.payload.context.videoProjectId = "video-foreign";
    }]
  ]) {
    const seed = seedDatabase();
    const job = {
      id: `job-conflict-${name.replace(/\s/g, "-")}`,
      projectId: "project-a",
      videoProjectId: "video-a",
      type: "video.assets.plan",
      status: "CANCELLED",
      payload: { context: {
        projectId: "project-a", videoProjectId: "video-a", scriptVersionId: "script-v1",
        storyboardId: "storyboard-a", storyboardRevision: 3,
        shotVersionIds: [
          { shotId: "shot-a", shotVersionId: "shot-v1" },
          { shotId: "shot-b", shotVersionId: "shot-v2" }
        ]
      } }
    };
    mutate(job);
    seed.db.jobs.push(job);
    const { baseUrl, temp } = await startServer(t, seed);
    const response = await request(
      baseUrl,
      "POST",
      "/api/projects/project-a/video-projects/video-a/finalize",
      "token-admin",
      { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
    );
    assert.equal(response.status, 409, name);
    const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
    assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW", name);
  }
});

test("finalize classifies M3 jobs by exact current revision and node input snapshots", async (t) => {
  const cases = [
    {
      name: "current failed storyboard job",
      status: "FAILED",
      type: "video.storyboard.generate",
      context: { storyboardRevision: 3 },
      expected: 409
    },
    {
      name: "future failed storyboard job",
      status: "FAILED",
      type: "video.storyboard.generate",
      context: { storyboardRevision: 4 },
      expected: 409
    },
    {
      name: "historical failed storyboard job",
      status: "FAILED",
      type: "video.storyboard.generate",
      context: { storyboardRevision: 2 },
      expected: 200
    },
    {
      name: "historical script version job",
      status: "FAILED",
      type: "video.storyboard.review",
      context: { scriptVersionId: "script-old", storyboardRevision: 2 },
      setup: (db) => db.scriptVersions.push({
        id: "script-old", videoProjectId: "video-a", version: 0
      }),
      expected: 200
    },
    {
      name: "historical script cannot claim the exact current storyboard revision",
      status: "FAILED",
      type: "video.storyboard.review",
      context: { scriptVersionId: "script-old", storyboardRevision: 3 },
      setup: (db) => db.scriptVersions.push({
        id: "script-old", videoProjectId: "video-a", version: 0
      }),
      expected: 409
    },
    {
      name: "unknown script version job",
      status: "FAILED",
      type: "video.storyboard.review",
      context: { scriptVersionId: "script-unknown", storyboardRevision: 3 },
      expected: 409
    },
    {
      name: "historical cancelled storyboard job with stable board result",
      status: "CANCELLED",
      type: "video.storyboard.generate",
      context: { storyboardRevision: 2 },
      result: { storyboardId: "storyboard-a" },
      expected: 200
    },
    {
      name: "current cancelled shot job",
      status: "CANCELLED",
      type: "video.shot.regenerate",
      context: { storyboardRevision: 3, shotId: "shot-a", shotVersionId: "shot-v1" },
      expected: 409
    },
    {
      name: "current review with conflicting shot inputs",
      status: "FAILED",
      type: "video.storyboard.review",
      context: {
        storyboardRevision: 3,
        shotVersionIds: [{ shotId: "shot-a", shotVersionId: "shot-old" }]
      },
      expected: 409
    },
    {
      name: "historical failed shot job",
      status: "FAILED",
      type: "video.shot.regenerate",
      context: { storyboardRevision: 2, shotId: "shot-a", shotVersionId: "shot-old" },
      setup: (db) => db.shotVersions.push({
        id: "shot-old", shotId: "shot-a", version: 0
      }),
      expected: 200
    },
    {
      name: "current cancelled asset-plan inputs",
      status: "CANCELLED",
      type: "video.assets.plan",
      context: {
        storyboardRevision: 3,
        shotVersionIds: [
          { shotId: "shot-a", shotVersionId: "shot-v1" },
          { shotId: "shot-b", shotVersionId: "shot-v2" }
        ]
      },
      expected: 409
    },
    {
      name: "current revision with conflicting asset-plan inputs",
      status: "FAILED",
      type: "video.assets.plan",
      context: {
        storyboardRevision: 3,
        shotVersionIds: [{ shotId: "shot-a", shotVersionId: "shot-old" }]
      },
      expected: 409
    },
    {
      name: "historical asset-plan inputs",
      status: "FAILED",
      type: "video.assets.plan",
      context: {
        storyboardRevision: 2,
        shotVersionIds: [
          { shotId: "shot-a", shotVersionId: "shot-v1" },
          { shotId: "shot-b", shotVersionId: "shot-v2" }
        ]
      },
      expected: 200
    }
  ];

  for (const item of cases) {
    const seed = seedDatabase();
    item.setup?.(seed.db);
    seed.db.jobs.push({
      id: `job-${item.name.replace(/\s/g, "-")}`,
      projectId: "project-a", videoProjectId: "video-a", type: item.type, status: item.status,
      payload: { context: {
        projectId: "project-a", videoProjectId: "video-a", scriptVersionId: "script-v1",
        storyboardId: "storyboard-a",
        shotVersionIds: [
          { shotId: "shot-a", shotVersionId: "shot-v1" },
          { shotId: "shot-b", shotVersionId: "shot-v2" }
        ],
        ...item.context
      } },
      ...(item.result ? { result: item.result } : {})
    });
    const { baseUrl } = await startServer(t, seed);
    const response = await request(
      baseUrl,
      "POST",
      "/api/projects/project-a/video-projects/video-a/finalize",
      "token-admin",
      { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
    );
    assert.equal(response.status, item.expected, item.name);
  }
});

test("finalize fails closed for malformed current M3 job identity snapshots", async (t) => {
  const currentContext = () => ({
    projectId: "project-a",
    videoProjectId: "video-a",
    scriptVersionId: "script-v1",
    storyboardId: "storyboard-a",
    storyboardRevision: 3,
    shotVersionIds: [
      { shotId: "shot-a", shotVersionId: "shot-v1" },
      { shotId: "shot-b", shotVersionId: "shot-v2" }
    ]
  });
  const cases = [
    {
      name: "missing payload on successful review",
      job: { type: "video.storyboard.review", status: "SUCCEEDED" },
      mutate: (job) => { delete job.payload; }
    },
    {
      name: "null context on successful review",
      job: { type: "video.storyboard.review", status: "SUCCEEDED" },
      mutate: (job) => { job.payload.context = null; }
    },
    {
      name: "missing script on failed review",
      job: { type: "video.storyboard.review", status: "FAILED" },
      mutate: (job) => { delete job.payload.context.scriptVersionId; }
    },
    {
      name: "null script on failed review",
      job: { type: "video.storyboard.review", status: "FAILED" },
      mutate: (job) => { job.payload.context.scriptVersionId = null; }
    },
    {
      name: "zero revision on successful review",
      job: { type: "video.storyboard.review", status: "SUCCEEDED" },
      mutate: (job) => { job.payload.context.storyboardRevision = 0; }
    },
    {
      name: "negative revision on successful review",
      job: { type: "video.storyboard.review", status: "SUCCEEDED" },
      mutate: (job) => { job.payload.context.storyboardRevision = -1; }
    },
    {
      name: "unknown current shot regeneration",
      job: { type: "video.shot.regenerate", status: "FAILED" },
      mutate: (job) => {
        job.payload.context.shotId = "shot-unknown";
        job.payload.context.shotVersionId = "shot-version-unknown";
      }
    },
    {
      name: "inactive current shot regeneration",
      job: { type: "video.shot.regenerate", status: "FAILED" },
      setup: (db) => db.shots.push({
        id: "shot-inactive", videoProjectId: "video-a", storyboardId: "storyboard-a",
        sequence: 3, status: "INACTIVE", currentVersionId: "shot-v-inactive"
      }),
      mutate: (job) => {
        job.payload.context.shotId = "shot-inactive";
        job.payload.context.shotVersionId = "shot-v-inactive";
      }
    },
    {
      name: "missing review shot inputs",
      job: { type: "video.storyboard.review", status: "FAILED" },
      mutate: (job) => { delete job.payload.context.shotVersionIds; }
    },
    {
      name: "missing asset-plan shot inputs",
      job: { type: "video.assets.plan", status: "FAILED" },
      mutate: (job) => { job.payload.context.shotVersionIds = null; }
    },
    {
      name: "missing regeneration shot version",
      job: { type: "video.shot.regenerate", status: "FAILED" },
      mutate: (job) => {
        job.payload.context.shotId = "shot-a";
        delete job.payload.context.shotVersionId;
      }
    },
    {
      name: "malformed provider checkpoints on successful review",
      job: { type: "video.storyboard.review", status: "SUCCEEDED" },
      mutate: (job) => { job.providerResultCheckpoints = {}; }
    }
  ];

  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const seed = seedDatabase();
      item.setup?.(seed.db);
      const job = {
        id: `job-malformed-${item.name.replace(/\s/g, "-")}`,
        projectId: "project-a",
        videoProjectId: "video-a",
        payload: { context: currentContext() },
        ...item.job
      };
      item.mutate(job);
      seed.db.jobs.push(job);
      const { baseUrl, temp } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, 409);
      const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
      assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
    });
  }
});

test("finalize checks every durable M3 output identity before accepting history", async (t) => {
  const oldContext = () => ({
    projectId: "project-a",
    videoProjectId: "video-a",
    scriptVersionId: "script-old",
    storyboardId: "storyboard-a",
    storyboardRevision: 2,
    shotVersionIds: [
      { shotId: "shot-a", shotVersionId: "shot-old-a" },
      { shotId: "shot-b", shotVersionId: "shot-old-b" }
    ]
  });
  const cases = [
    {
      name: "failed result references current script",
      status: "FAILED",
      result: { scriptVersionId: "script-v1" },
      expected: 409
    },
    {
      name: "cancelled result references current shot version",
      status: "CANCELLED",
      result: { shotId: "shot-a", shotVersionId: "shot-v1" },
      expected: 409
    },
    {
      name: "failed result references exact current storyboard revision",
      status: "FAILED",
      result: { storyboardId: "storyboard-a", storyboardRevision: 3 },
      expected: 409
    },
    {
      name: "failed checkpoint domain result references current script",
      status: "FAILED",
      checkpoints: [{
        nodeType: "video_script", currentShotId: "", invocationId: "invocation-current-script",
        state: "APPLIED", domainResult: { scriptVersionId: "script-v1" }
      }],
      expected: 409
    },
    {
      name: "failed checkpoint nested result references current script",
      status: "FAILED",
      checkpoints: [{
        nodeType: "video_script", currentShotId: "", invocationId: "invocation-current-script",
        state: "APPLIED", result: { scriptVersionId: "script-v1" }
      }],
      expected: 409
    },
    {
      name: "failed legacy payload identity conflicts with historical context",
      status: "FAILED",
      mutate: (job) => { job.payload.scriptVersionId = "script-v1"; },
      expected: 409
    },
    {
      name: "failed checkpoint result conflicts across old and current identities",
      status: "FAILED",
      result: { scriptVersionId: "script-old" },
      checkpoints: [{
        nodeType: "shot_prompt_generate", currentShotId: "shot-a", invocationId: "invocation-current-shot",
        state: "APPLIED", domainResult: { shotId: "shot-a", shotVersionId: "shot-v1" }
      }],
      expected: 409
    },
    {
      name: "failed job owns the current script through persisted execution",
      status: "FAILED",
      setup: (db, job) => {
        db.scriptVersions[0].producerInvocationId = "invocation-current-script";
        db.aiExecutionLogs.push({
          id: "execution-current-script", invocationId: "invocation-current-script",
          workflowRunId: job.id, projectId: "project-a", status: "success"
        });
      },
      expected: 409
    },
    {
      name: "failed job owns a current shot through persisted execution",
      status: "FAILED",
      setup: (db, job) => {
        db.shotVersions[0].metadata = { producerInvocationId: "invocation-current-shot" };
        db.aiExecutionLogs.push({
          id: "execution-current-shot", invocationId: "invocation-current-shot",
          workflowRunId: job.id, projectId: "project-a", status: "success"
        });
      },
      expected: 409
    },
    {
      name: "failed job owns the current script through persisted usage association",
      status: "FAILED",
      setup: (db, job) => {
        db.scriptVersions[0].producerInvocationId = "invocation-current-script-usage";
        db.characterUsageLogs.push({
          id: "usage-current-script", invocationId: "invocation-current-script-usage",
          workflowRunId: job.id, consumerProjectId: "project-a"
        });
      },
      expected: 409
    },
    {
      name: "complete consistent older job remains historical",
      status: "FAILED",
      result: { scriptVersionId: "script-old", shotId: "shot-a", shotVersionId: "shot-old-a" },
      expected: 200
    },
    {
      name: "complete older durable output proves history without a snapshot",
      status: "FAILED",
      result: { scriptVersionId: "script-old", shotId: "shot-a", shotVersionId: "shot-old-a" },
      mutate: (job) => { delete job.payload; },
      expected: 200
    }
  ];

  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const seed = seedDatabase();
      seed.db.scriptVersions.push({
        id: "script-old", videoProjectId: "video-a", version: 0,
        createdAt: "2026-07-29T09:00:00.000Z"
      });
      seed.db.shotVersions.push(
        { id: "shot-old-a", shotId: "shot-a", version: 0 },
        { id: "shot-old-b", shotId: "shot-b", version: 0 }
      );
      const job = {
        id: `job-durable-${item.name.replace(/\s/g, "-")}`,
        projectId: "project-a",
        videoProjectId: "video-a",
        type: "video.storyboard.review",
        status: item.status,
        payload: { context: oldContext() },
        ...(item.result ? { result: item.result } : {}),
        ...(item.checkpoints ? { providerResultCheckpoints: item.checkpoints } : {})
      };
      item.setup?.(seed.db, job);
      item.mutate?.(job);
      seed.db.jobs.push(job);
      const { baseUrl } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, item.expected);
    });
  }
});

test("finalize reconciles missing and conflicting top-level M3 job ownership before exclusion", async (t) => {
  const cases = [
    ["missing project identity", (job) => { delete job.projectId; }],
    ["null project identity", (job) => { job.projectId = null; }],
    ["conflicting project identity", (job) => { job.projectId = "project-b"; }],
    ["missing video identity", (job) => { delete job.videoProjectId; }],
    ["null video identity", (job) => { job.videoProjectId = null; }],
    ["conflicting video identity", (job) => { job.videoProjectId = "video-foreign"; }]
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, async (t) => {
      const seed = seedDatabase();
      const job = {
        id: `job-owner-${name.replace(/\s/g, "-")}`,
        projectId: "project-a",
        videoProjectId: "video-a",
        type: "video.storyboard.review",
        status: "FAILED",
        payload: { context: {
          projectId: "project-a",
          videoProjectId: "video-a",
          scriptVersionId: "script-v1",
          storyboardId: "storyboard-a",
          storyboardRevision: 3,
          shotVersionIds: [
            { shotId: "shot-a", shotVersionId: "shot-v1" },
            { shotId: "shot-b", shotVersionId: "shot-v2" }
          ]
        } }
      };
      mutate(job);
      seed.db.jobs.push(job);
      const { baseUrl, temp } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, 409);
      const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
      assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
    });
  }
});

test("finalize excludes only complete consistent foreign jobs without a current durable association", async (t) => {
  for (const [name, result, expected, setup] of [
    ["complete foreign job", undefined, 200],
    ["foreign job with current durable output", { scriptVersionId: "script-v1" }, 409],
    ["foreign job with a consistent foreign execution log", undefined, 200, (db, job) => {
      db.aiExecutionLogs.push({
        id: "execution-foreign", invocationId: "invocation-foreign",
        workflowRunId: job.id, projectId: "project-b",
        outputSnapshot: { scriptVersionId: "script-b" }
      });
    }],
    ["foreign job execution cannot hide a current output", undefined, 409, (db, job) => {
      db.aiExecutionLogs.push({
        id: "execution-foreign-current", invocationId: "invocation-foreign-current",
        workflowRunId: job.id, projectId: "project-b",
        outputSnapshot: { scriptVersionId: "script-v1" }
      });
    }],
    ["foreign job cannot hide a current execution project", undefined, 409, (db, job) => {
      db.aiExecutionLogs.push({
        id: "execution-current-project", invocationId: "invocation-current-project",
        workflowRunId: job.id, projectId: "project-a"
      });
    }],
    ["foreign job cannot hide a current usage project", undefined, 409, (db, job) => {
      db.characterUsageLogs.push({
        id: "usage-current-project", invocationId: "invocation-current-project-usage",
        workflowRunId: job.id, consumerProjectId: "project-a"
      });
    }]
  ]) {
    await t.test(name, async (t) => {
      const seed = seedDatabase();
      const job = {
        id: `job-${name.replace(/\s/g, "-")}`,
        projectId: "project-b",
        videoProjectId: "video-b",
        type: "video.storyboard.review",
        status: "FAILED",
        payload: { context: {
          projectId: "project-b",
          videoProjectId: "video-b",
          scriptVersionId: "script-b",
          storyboardId: "storyboard-b",
          storyboardRevision: 1,
          shotVersionIds: []
        } },
        ...(result ? { result } : {})
      };
      setup?.(seed.db, job);
      seed.db.jobs.push(job);
      const { baseUrl } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, expected);
    });
  }
});

test("finalize ignores a complete succeeded job owned by another real video in the same project", async (t) => {
  const seed = seedDatabase();
  const sibling = addSiblingVideo(seed.db);
  seed.db.jobs.push({
    id: "job-sibling-video",
    projectId: sibling.projectId,
    videoProjectId: sibling.videoProjectId,
    type: "video.storyboard.review",
    status: "SUCCEEDED",
    payload: { context: {
      projectId: sibling.projectId,
      videoProjectId: sibling.videoProjectId,
      scriptVersionId: sibling.scriptVersionId,
      storyboardId: sibling.storyboardId,
      storyboardRevision: 1,
      shotVersionIds: [{ shotId: sibling.shotId, shotVersionId: sibling.shotVersionId }]
    } },
    result: {
      scriptVersionId: sibling.scriptVersionId,
      storyboardId: sibling.storyboardId,
      storyboardRevision: 1,
      shots: [{ shotId: sibling.shotId, shotVersionId: sibling.shotVersionId }]
    }
  });
  const { baseUrl } = await startServer(t, seed);
  const response = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(response.status, 200);
});

test("finalize recursively reconciles controlled foreign-job identities without treating free text as identity", async (t) => {
  const currentIdentity = {
    scriptVersionId: "script-v1",
    storyboardId: "storyboard-a",
    storyboardRevision: 3,
    shotId: "shot-a",
    shotVersionId: "shot-v1"
  };
  const cases = [
    ["payload", (db, job) => { job.payload.deep = { association: currentIdentity }; }],
    ["context", (db, job) => { job.payload.context.deep = { association: currentIdentity }; }],
    ["result", (db, job) => { job.result = { deep: { association: currentIdentity } }; }],
    ["checkpoint", (db, job) => {
      job.providerResultCheckpoints = [{ deep: { association: currentIdentity } }];
    }],
    ["execution", (db, job) => {
      db.aiExecutionLogs.push({
        id: "execution-sibling-current",
        invocationId: "invocation-sibling-current",
        workflowRunId: job.id,
        projectId: "project-a",
        outputSnapshot: { deep: { association: currentIdentity } }
      });
    }]
  ];
  for (const [name, addCurrentReference] of cases) {
    await t.test(name, async (t) => {
      const seed = seedDatabase();
      const sibling = addSiblingVideo(seed.db);
      const job = {
        id: `job-sibling-${name}`,
        projectId: sibling.projectId,
        videoProjectId: sibling.videoProjectId,
        type: "video.storyboard.review",
        status: "SUCCEEDED",
        payload: { context: {
          projectId: sibling.projectId,
          videoProjectId: sibling.videoProjectId,
          scriptVersionId: sibling.scriptVersionId,
          storyboardId: sibling.storyboardId,
          storyboardRevision: 1,
          shotVersionIds: [{ shotId: sibling.shotId, shotVersionId: sibling.shotVersionId }]
        } }
      };
      addCurrentReference(seed.db, job);
      seed.db.jobs.push(job);
      const { baseUrl, temp } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, 409);
      const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
      assert.equal(persisted.videoProjects.find((item) => item.id === "video-a").status, "ASSET_REVIEW");
    });
  }

  await t.test("free text", async (t) => {
    const seed = seedDatabase();
    const sibling = addSiblingVideo(seed.db);
    seed.db.jobs.push({
      id: "job-sibling-free-text",
      projectId: sibling.projectId,
      videoProjectId: sibling.videoProjectId,
      type: "video.storyboard.review",
      status: "SUCCEEDED",
      payload: {
        context: {
          projectId: sibling.projectId,
          videoProjectId: sibling.videoProjectId,
          scriptVersionId: sibling.scriptVersionId,
          storyboardId: sibling.storyboardId,
          storyboardRevision: 1,
          shotVersionIds: [{ shotId: sibling.shotId, shotVersionId: sibling.shotVersionId }]
        },
        notes: "script-v1 storyboard-a shot-a shot-v1 are examples in ordinary authored text"
      }
    });
    const { baseUrl } = await startServer(t, seed);
    const response = await request(
      baseUrl,
      "POST",
      "/api/projects/project-a/video-projects/video-a/finalize",
      "token-admin",
      { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
    );
    assert.equal(response.status, 200);
  });
});

test("finalize rejects future durable revisions for an authoritative older storyboard", async (t) => {
  const seed = seedDatabase();
  seed.db.scriptVersions.push({
    id: "script-old-board", videoProjectId: "video-a", version: 0,
    createdAt: "2026-07-29T08:00:00.000Z"
  });
  seed.db.storyboards.push({
    id: "storyboard-old", videoProjectId: "video-a", scriptVersionId: "script-old-board",
    revision: 1, createdAt: "2026-07-29T08:10:00.000Z"
  });
  seed.db.shotVersions.push(
    { id: "shot-old-board-a", shotId: "shot-a", version: 0 },
    { id: "shot-old-board-b", shotId: "shot-b", version: 0 }
  );
  seed.db.jobs.push({
    id: "job-old-board-future-result",
    projectId: "project-a",
    videoProjectId: "video-a",
    type: "video.storyboard.review",
    status: "FAILED",
    payload: { context: {
      projectId: "project-a",
      videoProjectId: "video-a",
      scriptVersionId: "script-old-board",
      storyboardId: "storyboard-old",
      storyboardRevision: 1,
      shotVersionIds: [
        { shotId: "shot-a", shotVersionId: "shot-old-board-a" },
        { shotId: "shot-b", shotVersionId: "shot-old-board-b" }
      ]
    } },
    result: {
      scriptVersionId: "script-old-board",
      storyboardId: "storyboard-old",
      storyboardRevision: 99
    }
  });
  const { baseUrl, temp } = await startServer(t, seed);
  const response = await request(
    baseUrl,
    "POST",
    "/api/projects/project-a/video-projects/video-a/finalize",
    "token-admin",
    { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
  );
  assert.equal(response.status, 409);
  const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
});

test("finalize rejects future or conflicting historical identities across durable storage shapes", async (t) => {
  const cases = [
    ["checkpoint future revision", (db, job) => {
      job.providerResultCheckpoints = [{
        invocationId: "invocation-old-future",
        domainResult: {
          scriptVersionId: "script-old-board",
          storyboardId: "storyboard-old",
          storyboardRevision: 99
        }
      }];
    }],
    ["execution future revision", (db, job) => {
      db.aiExecutionLogs.push({
        id: "execution-old-future",
        invocationId: "invocation-old-future",
        workflowRunId: job.id,
        projectId: "project-a",
        outputSnapshot: {
          scriptVersionId: "script-old-board",
          storyboardId: "storyboard-old",
          storyboardRevision: 99
        }
      });
    }],
    ["conflicting historical storyboard outputs", (db, job) => {
      db.storyboards.push({
        id: "storyboard-other-old", videoProjectId: "video-a",
        scriptVersionId: "script-old-board", revision: 1,
        createdAt: "2026-07-29T08:20:00.000Z"
      });
      job.result = {
        scriptVersionId: "script-old-board",
        storyboardId: "storyboard-old",
        storyboardRevision: 1
      };
      job.providerResultCheckpoints = [{
        invocationId: "invocation-conflicting-old",
        domainResult: {
          scriptVersionId: "script-old-board",
          storyboardId: "storyboard-other-old",
          storyboardRevision: 1
        }
      }];
    }],
    ["stable old storyboard id is not a complete revision identity", (db, job) => {
      delete job.payload;
      job.result = {
        scriptVersionId: "script-old-board",
        storyboardId: "storyboard-old"
      };
    }]
  ];
  for (const [name, arrange] of cases) {
    await t.test(name, async (t) => {
      const seed = seedDatabase();
      seed.db.scriptVersions.push({
        id: "script-old-board", videoProjectId: "video-a", version: 0,
        createdAt: "2026-07-29T08:00:00.000Z"
      });
      seed.db.storyboards.push({
        id: "storyboard-old", videoProjectId: "video-a", scriptVersionId: "script-old-board",
        revision: 1, createdAt: "2026-07-29T08:10:00.000Z"
      });
      seed.db.shotVersions.push(
        { id: "shot-old-board-a", shotId: "shot-a", version: 0 },
        { id: "shot-old-board-b", shotId: "shot-b", version: 0 }
      );
      const job = {
        id: `job-${name.replace(/\s/g, "-")}`,
        projectId: "project-a",
        videoProjectId: "video-a",
        type: "video.storyboard.review",
        status: "FAILED",
        payload: { context: {
          projectId: "project-a",
          videoProjectId: "video-a",
          scriptVersionId: "script-old-board",
          storyboardId: "storyboard-old",
          storyboardRevision: 1,
          shotVersionIds: [
            { shotId: "shot-a", shotVersionId: "shot-old-board-a" },
            { shotId: "shot-b", shotVersionId: "shot-old-board-b" }
          ]
        } }
      };
      arrange(seed.db, job);
      seed.db.jobs.push(job);
      const { baseUrl, temp } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, 409);
      const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
      assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
    });
  }
});

test("requirement-only finalize revalidates every live workflow account and platform binding", async (t) => {
  const cases = [
    ["stable empty falls back to conflicting legacy account", (db) => {
      db.workflows[0].platformAccountIds = [];
      db.workflows[0].platformAccounts = [{ accountId: "account-foreign", platform: "douyin" }];
    }],
    ["target platform drift", (db) => { db.workflows[0].targetPlatforms = ["xiaohongshu"]; }],
    ["selected legacy platform drift", (db) => {
      db.workflows[0].platformAccounts = [{ accountId: "account-a", platform: "xiaohongshu" }];
    }]
  ];
  for (const [name, drift] of cases) {
    await t.test(name, async (t) => {
      const seed = seedDatabase();
      createAssetRequirement(
        seed.db,
        { projectId: "project-a", videoProjectId: "video-a", now: NOW },
        "shot-a",
        { route: "project_asset", notes: "Generate a controlled project clip." }
      );
      seed.db.assetCandidates = [];
      seed.db.assetConfirmations = [];
      drift(seed.db);
      const { baseUrl, temp } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, 409);
      const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
      assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
    });
  }
});

test("ai-auto finalize requires the persisted review decision to be exactly pass", async (t) => {
  for (const decision of ["approved", "approve", "PASS", " pass "]) {
    await t.test(decision, async (t) => {
      const seed = seedDatabase();
      seed.db.videoProjects[0].reviewPolicySnapshot = "ai_auto";
      seed.db.storyboardReviewPolicies[0].policy = "ai_auto";
      seed.db.storyboardReviews = [{
        id: `review-ai-${decision}`, jobId: `job-ai-${decision}`,
        projectId: "project-a", videoProjectId: "video-a", storyboardId: "storyboard-a",
        storyboardRevision: 3, scriptVersionId: "script-v1", reviewType: "ai_auto",
        decision, issues: [], createdAt: "2026-07-29T10:40:00.000Z"
      }];
      seed.db.jobs.push({
        id: `job-ai-${decision}`, projectId: "project-a", videoProjectId: "video-a",
        type: "video.storyboard.review", status: "SUCCEEDED",
        payload: { context: {
          projectId: "project-a", videoProjectId: "video-a", scriptVersionId: "script-v1",
          storyboardId: "storyboard-a", storyboardRevision: 3,
          shotVersionIds: [
            { shotId: "shot-a", shotVersionId: "shot-v1" },
            { shotId: "shot-b", shotVersionId: "shot-v2" }
          ]
        } },
        result: { outcome: "pass", reason: "AI storyboard review passed." }
      });
      const { baseUrl, temp } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, 409);
      const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
      assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
    });
  }
});

test("finalize blocks canonical shot reconfirmation state and structured error review issues", async (t) => {
  for (const [name, mutate] of [
    ["canonical shot reconfirmation", (db) => { db.shots[0].assetConfirmationStatus = "needs_reconfirmation"; }],
    ["structured review error", (db) => {
      db.storyboardReviews[0].issues = [{ severity: "error", code: "SHOT_ERROR", message: "A blocking issue." }];
    }]
  ]) {
    await t.test(name, async (t) => {
      const seed = seedDatabase();
      mutate(seed.db);
      const { baseUrl, temp } = await startServer(t, seed);
      const response = await request(
        baseUrl,
        "POST",
        "/api/projects/project-a/video-projects/video-a/finalize",
        "token-admin",
        { expectedUpdatedAt: "2026-07-29T11:00:00.000Z" }
      );
      assert.equal(response.status, 409);
      const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
      assert.equal(persisted.videoProjects[0].status, "ASSET_REVIEW");
    });
  }
});

test("reorder and deactivate responses project nested shot versions through closed DTOs", async (t) => {
  const seed = seedDatabase();
  seed.db.shotVersions[0].metadata = {
    producerInvocationId: "invocation-private",
    providerTraceId: "trace-private",
    publicCreativeLabel: "allowed-only-if-explicitly-projected"
  };
  const { baseUrl } = await startServer(t, seed);
  const reordered = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/shots/reorder",
    "token-operator",
    { videoProjectId: "video-a", expectedRevision: 3, orderedShotIds: ["shot-b", "shot-a"] }
  );
  assert.equal(reordered.status, 200);
  assert.equal(JSON.stringify(reordered.body).includes("invocation-private"), false);
  assert.equal(JSON.stringify(reordered.body).includes("trace-private"), false);
  assert.equal(Object.hasOwn(reordered.body.item.shots[1].currentVersion, "metadata"), false);

  const deactivated = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/shots/shot-a",
    "token-operator",
    {
      videoProjectId: "video-a", status: "INACTIVE", expectedRevision: 4,
      expectedCurrentVersionId: "shot-v1"
    }
  );
  assert.equal(deactivated.status, 200);
  assert.equal(JSON.stringify(deactivated.body).includes("invocation-private"), false);
  assert.equal(JSON.stringify(deactivated.body).includes("trace-private"), false);
  assert.equal(Object.hasOwn(deactivated.body.item.currentVersion, "metadata"), false);
});

test("all nested M3 DTOs redact internal correlation keys while preserving business fields", async (t) => {
  const seed = seedDatabase();
  seed.db.scriptVersions[0].scenes = [{
    label: "Gallery entrance",
    producerInvocationId: "scene-invocation-private",
    producerInvocation: { marker: "leak-producer-invocation" },
    ProviderTRACE: "leak-provider-trace",
    internalMetadata: { marker: "leak-scene-internal-metadata" },
    nested: {
      publicNote: "Keep this scene note",
      providerTraceId: "scene-trace-private",
      traceabilityLabel: "Preserve traceability business content"
    }
  }];
  seed.db.scriptVersions[0].segments = [{
    purpose: "hook",
    nested: { producerInvocationId: "segment-invocation-private" }
  }];
  seed.db.storyboardReviews[0].issues = [{
    severity: "info",
    message: "Business review note",
    diagnostics: {
      providerTraceId: "issue-trace-private",
      requestCorrelation: { marker: "leak-request-correlation" },
      providerTrace: "leak-issue-provider-trace"
    }
  }];
  seed.db.shotVersions[0].chartSpec = {
    type: "bar",
    data: [{ label: "Visitors", value: 42, producerInvocationId: "chart-invocation-private" }],
    diagnostics: {
      invocation: { marker: "leak-chart-invocation" },
      TRACE: "leak-chart-trace"
    }
  };
  seed.db.shotVersions[0].screenRecording = {
    steps: [{ label: "Open exhibit", providerTraceId: "screen-trace-private" }]
  };
  seed.db.shotVersions[0].uiDemo = {
    target: "exhibit detail",
    producerInvocationId: "ui-invocation-private",
    InternalMetadata: { marker: "leak-ui-internal-metadata" }
  };
  seed.db.assetCandidates[0].compatibility = {
    validationStatus: "validated",
    aspectRatio: "9:16",
    correlationalSummary: "Preserve correlational business content",
    diagnostics: {
      providerTraceId: "candidate-trace-private",
      providerTrace: "leak-candidate-provider-trace",
      correlation: { marker: "leak-candidate-correlation" }
    },
    producerInvocationId: "candidate-invocation-private"
  };
  const { baseUrl } = await startServer(t, seed);
  const responses = [
    await request(baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/scripts", "token-operator"),
    await request(baseUrl, "GET", "/api/projects/project-a/video-projects/video-a/storyboard", "token-operator"),
    await request(baseUrl, "GET", "/api/projects/project-a/shots/shot-a/versions?videoProjectId=video-a", "token-operator"),
    await request(baseUrl, "GET", "/api/projects/project-a/shots/shot-a/asset-candidates?videoProjectId=video-a", "token-operator"),
    await request(baseUrl, "PATCH", "/api/projects/project-a/shots/reorder", "token-operator", {
      videoProjectId: "video-a", expectedRevision: 3, orderedShotIds: ["shot-b", "shot-a"]
    }),
    await request(baseUrl, "PATCH", "/api/projects/project-a/shots/shot-a", "token-operator", {
      videoProjectId: "video-a", status: "INACTIVE", expectedRevision: 4,
      expectedCurrentVersionId: "shot-v1"
    })
  ];
  for (const response of responses) {
    assert.equal(response.status, 200);
    const serialized = JSON.stringify(response.body);
    assert.equal(serialized.includes("InvocationId"), false);
    assert.equal(serialized.includes("providerTraceId"), false);
    assert.equal(serialized.includes("-private"), false);
    assert.equal(serialized.includes("leak-"), false);
  }
  assert.equal(responses[0].body.items[0].scenes[0].label, "Gallery entrance");
  assert.equal(responses[0].body.items[0].scenes[0].nested.publicNote, "Keep this scene note");
  assert.equal(responses[1].body.item.reviews[0].issues[0].message, "Business review note");
  assert.equal(responses[2].body.items[0].chartSpec.type, "bar");
  assert.equal(responses[2].body.items[0].screenRecording.steps[0].label, "Open exhibit");
  assert.equal(responses[3].body.items[0].compatibility.aspectRatio, "9:16");
  assert.equal(
    responses[0].body.items[0].scenes[0].nested.traceabilityLabel,
    "Preserve traceability business content"
  );
  assert.equal(
    responses[3].body.items[0].compatibility.correlationalSummary,
    "Preserve correlational business content"
  );
  assert.equal(responses[4].body.item.shots[1].currentVersion.chartSpec.type, "bar");
  assert.equal(responses[5].body.item.currentVersion.uiDemo.target, "exhibit detail");
});
