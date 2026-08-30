const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { Readable } = require("node:stream");
const { defaultDatabase } = require("./db");
const { createSeedanceProvider } = require("./seedanceProvider");
const { createCosVideoStorage } = require("./cosVideoStorage");
const {
  VIDEO_GENERATION_JOB_TYPE,
  recoverDueVideoGenerationTasks,
  registerVideoGenerationJobHandler
} = require("./videoGenerationJobs");
const { stageCosAssetCleanup, retryPendingCosCleanups } = require("./projectDeletion");
const { handleStoryboardRoutes } = require("./routes/storyboardRoutes");

const ROOT_DIR = path.resolve(__dirname, "..");
const CLEANUP_RETRY_FILE = "smoke-cleanup-retry.json";
const CLEANUP_MAX_ATTEMPTS = 5;
const STORYBOARD_NODE_TYPES = [
  "video_script", "storyboard_generate", "shot_prompt_generate",
  "shot_route", "asset_rank", "storyboard_review"
];
const VISUAL_ROUTES = [
  "ai_video", "project_asset", "screen_recording", "image",
  "ui_demo", "text_animation", "chart", "avatar"
];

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

function childHasExited(child) {
  return !child || child.exitCode != null || child.signalCode != null;
}

async function waitForServer(baseUrl, child, childFailure = () => null) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (childFailure()) throw childFailure();
    if (childHasExited(child)) {
      throw new Error(`isolated server exited with ${child.exitCode ?? child.signalCode}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("isolated server did not become ready");
}

async function waitForChildExit(child, timeoutMs) {
  if (childHasExited(child)) return true;
  return new Promise((resolve) => {
    let timer;
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
    timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(childHasExited(child));
    }, timeoutMs);
  });
}

async function stopServer(child, {
  gracefulTimeoutMs = 2000,
  forceTimeoutMs = 2000,
  startupFailed = false
} = {}) {
  if (childHasExited(child)) return;
  if (startupFailed && !(Number.isSafeInteger(child?.pid) && child.pid > 0)) return;
  child.kill("SIGTERM");
  if (await waitForChildExit(child, gracefulTimeoutMs)) return;
  child.kill("SIGKILL");
  if (await waitForChildExit(child, forceTimeoutMs)) return;
  throw new Error("isolated server did not exit after forced termination");
}

function writeCleanupRetry(dataDir, stage, { processId = null } = {}) {
  const retryPath = path.join(dataDir, CLEANUP_RETRY_FILE);
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(retryPath, "utf8")); } catch {}
  const attempts = Math.min(
    CLEANUP_MAX_ATTEMPTS,
    (Number.isSafeInteger(previous.attempts) && previous.attempts >= 0 ? previous.attempts : 0) + 1
  );
  const retry = {
    status: attempts >= CLEANUP_MAX_ATTEMPTS ? "failed" : "pending",
    attempts,
    maxAttempts: CLEANUP_MAX_ATTEMPTS,
    stage,
    ...(Number.isSafeInteger(processId) && processId > 0 ? { processId } : {}),
    error: "Temporary smoke cleanup failed safely.",
    updatedAt: new Date().toISOString()
  };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(retryPath, JSON.stringify(retry, null, 2));
  return retry;
}

function sanitizedCleanupError(error, dataDir) {
  const message = error instanceof Error ? error.message : String(error || "cleanup failed");
  const withoutDataDir = dataDir ? message.replaceAll(dataDir, "[data-dir]") : message;
  return new Error(withoutDataDir.replace(/(?:[a-z]:[\\/]|\/)(?:[^\s:]+[\\/])+[^\s:]*/gi, "[path]"));
}

async function cleanupIsolatedSmoke({
  child,
  dataDir,
  primaryError = null,
  startupFailed = false,
  removeDataDir = (target) => fs.rmSync(target, { recursive: true, force: true })
}) {
  const cleanupErrors = [];
  let terminationConfirmed = childHasExited(child)
    || !(Number.isSafeInteger(child?.pid) && child.pid > 0);
  try {
    await stopServer(child, { startupFailed });
    terminationConfirmed = childHasExited(child)
      || !(Number.isSafeInteger(child?.pid) && child.pid > 0);
  } catch (error) {
    cleanupErrors.push(sanitizedCleanupError(error, dataDir));
    terminationConfirmed = childHasExited(child);
    if (!terminationConfirmed && dataDir) {
      try {
        writeCleanupRetry(dataDir, "stop-server", { processId: child?.pid });
      } catch {
        cleanupErrors.push(new Error("Temporary smoke shutdown retry persistence failed safely."));
      }
    }
  }
  if (dataDir && terminationConfirmed) {
    try {
      removeDataDir(dataDir);
      assert.equal(fs.existsSync(dataDir), false, "temporary DATA_DIR must be removed");
    } catch {
      try {
        writeCleanupRetry(dataDir, "remove-data-dir");
        cleanupErrors.push(new Error("Temporary smoke cleanup failed; durable retry was recorded."));
      } catch {
        cleanupErrors.push(new Error("Temporary smoke cleanup failed and retry persistence failed safely."));
      }
    }
  }
  if (cleanupErrors.length) {
    const errors = [...(primaryError ? [primaryError] : []), ...cleanupErrors];
    throw new AggregateError(errors, errors.map((error) => error.message).join("\ncleanup error: "));
  }
  if (primaryError) throw primaryError;
}

function nodeConfig(primaryModelId, fallbackModelId) {
  return Object.fromEntries(STORYBOARD_NODE_TYPES.map((nodeType) => [nodeType, {
    primaryModelId, fallbackModelId, retryCount: 0, timeoutMs: 30000
  }]));
}

function prepareM3SmokeDatabase(dataDir) {
  const db = defaultDatabase();
  const admin = db.users[0];
  const now = new Date().toISOString();
  const seed = {
    ownerProjectId: "smoke_role_owner",
    consumerProjectId: "smoke_wetland_project",
    ownerAccountId: "smoke_owner_account",
    consumerAccountId: "smoke_consumer_account",
    primaryCharacterId: "smoke_wetland_host",
    supportingCharacterId: "smoke_ecology_researcher",
    primaryGrantId: "smoke_primary_grant",
    supportingGrantId: "smoke_supporting_grant",
    factSourceId: "smoke_tide_fact",
    workflowId: "smoke_storyboard_workflow"
  };
  db.projects.push({
    id: seed.ownerProjectId, name: "湿地角色资产项目", type: "文旅", ownerId: admin.id,
    status: "active", createdAt: now
  }, {
    id: seed.consumerProjectId, name: "海岸湿地夜游项目", type: "文旅", ownerId: admin.id,
    description: "面向家庭游客的海岸湿地夜间自然观察导览。",
    targetUsers: "希望了解潮汐生态的家庭游客",
    brandTone: "自然、可信、清晰", forbiddenWords: "虚构物种、夸大安全承诺",
    status: "active", createdAt: now
  });
  db.projectMembers.push({
    id: "smoke_owner_member", projectId: seed.ownerProjectId, userId: admin.id,
    role: "项目负责人", permissions: ["project:admin", "model:use"], createdAt: now
  }, {
    id: "smoke_consumer_member", projectId: seed.consumerProjectId, userId: admin.id,
    role: "项目负责人", permissions: ["project:admin", "model:use"], createdAt: now
  });
  db.platformAccounts.push({
    id: seed.ownerAccountId, projectId: seed.ownerProjectId, platform: "douyin",
    accountName: "湿地角色账号", contentTypes: ["short_video"], status: "active",
    operatorUserIds: [admin.id], createdAt: now, updatedAt: now
  }, {
    id: seed.consumerAccountId, projectId: seed.consumerProjectId, platform: "douyin",
    accountName: "海岸湿地夜游账号", contentTypes: ["short_video"], status: "active",
    operatorUserIds: [admin.id], createdAt: now, updatedAt: now
  });
  db.characterPromptVersions.push({
    id: "smoke_primary_prompt_v1", characterId: seed.primaryCharacterId, version: 1,
    prompt: "你是湿地夜游主持人，用清晰短句解释潮汐生态，不虚构观察结果。",
    createdBy: admin.id, createdAt: now
  }, {
    id: "smoke_support_prompt_v1", characterId: seed.supportingCharacterId, version: 1,
    prompt: "你是生态研究员，只引用项目事实来源，表达严谨而易懂。",
    createdBy: admin.id, createdAt: now
  });
  db.characters.push({
    id: seed.primaryCharacterId, projectId: seed.ownerProjectId, ownerAccountId: seed.ownerAccountId,
    name: "潮汐向导小岚", type: "human", status: "active",
    currentPromptVersionId: "smoke_primary_prompt_v1", visualIdentity: { style: "自然纪实" },
    voiceConfig: { style: "温和" }, prohibitedExpressions: ["承诺一定看到珍稀动物"],
    knowledgeRules: ["以消费项目事实为准"], createdBy: admin.id, createdAt: now, updatedAt: now
  }, {
    id: seed.supportingCharacterId, projectId: seed.ownerProjectId, ownerAccountId: seed.ownerAccountId,
    name: "生态研究员周老师", type: "expert", status: "active",
    currentPromptVersionId: "smoke_support_prompt_v1", visualIdentity: { style: "户外科普" },
    voiceConfig: { style: "沉稳" }, prohibitedExpressions: ["编造监测数据"],
    knowledgeRules: ["必须引用潮汐事实来源"], createdBy: admin.id, createdAt: now, updatedAt: now
  });
  db.characterGrants.push(...[
    [seed.primaryGrantId, seed.primaryCharacterId],
    [seed.supportingGrantId, seed.supportingCharacterId]
  ].map(([id, characterId]) => ({
    id, characterId, ownerProjectId: seed.ownerProjectId,
    targetProjectId: seed.consumerProjectId, allowedAccountIds: [seed.consumerAccountId],
    status: "active", startsAt: null, expiresAt: null, revokedAt: null, revokedBy: null,
    createdBy: admin.id, createdAt: now, updatedAt: now
  })));
  db.knowledgeBase.push({
    id: "smoke_wetland_knowledge", projectId: seed.consumerProjectId, category: "项目事实",
    title: "夜游观察边界", content: "涨潮前后观察路线会调整；灯光必须避开鸟类休息区。",
    version: 1, status: "启用", updatedAt: now
  });
  db.consumerFactSources = [{
    id: seed.factSourceId, projectId: seed.consumerProjectId, title: "公开潮汐时刻表",
    status: "active", version: 1, updatedAt: now
  }];
  db.storyboardReviewPolicies.push({
    id: "smoke_review_policy", projectId: seed.consumerProjectId,
    platformAccountId: seed.consumerAccountId, policy: "manual", createdBy: admin.id,
    createdAt: now, updatedBy: admin.id, updatedAt: now
  });
  db.workflows.push({
    id: seed.workflowId, projectId: seed.consumerProjectId, name: "湿地八路由分镜流程",
    type: "内容生成", purpose: "日常内容运营", runMode: "半自动", status: "active",
    version: 1, targetPlatforms: ["douyin"], platformAccountIds: [seed.consumerAccountId],
    platformAccounts: [{
      accountId: seed.consumerAccountId, platform: "douyin", accountName: "海岸湿地夜游账号",
      contentType: "short_video"
    }],
    characterId: seed.primaryCharacterId,
    characterSnapshot: {
      id: seed.primaryCharacterId, name: "潮汐向导小岚", promptVersionId: "smoke_primary_prompt_v1"
    },
    nodeAiConfig: nodeConfig(db.aiModels[0].id, db.aiModels[1].id),
    m3: {
      enabled: true, platformAccountId: seed.consumerAccountId,
      primaryCharacterId: seed.primaryCharacterId,
      targetDurationSeconds: 40, reviewPolicyOverride: "manual"
    },
    topicConfig: {}, materialConfig: {}, contentConfig: {}, reviewConfig: {},
    publishConfig: {}, exceptionConfig: {}, createdBy: admin.id, createdAt: now, updatedAt: now
  });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "ops-platform-db.json"), JSON.stringify(db, null, 2));
  return seed;
}

async function migrateDataDir(dataDir) {
  const result = spawnSync(process.execPath, ["server/migrate.js"], {
    cwd: ROOT_DIR,
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: "utf8",
    timeout: 30000
  });
  if (result.error || result.status !== 0) throw new Error("isolated migration failed safely");
  const payload = JSON.parse(result.stdout);
  if (payload.ok !== true || typeof payload.backupPath !== "string") {
    throw new Error("isolated migration result was invalid");
  }
  return payload;
}

function createClient(baseUrl) {
  const jsonPayloads = [];
  async function request(method, pathname, token = "", body) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.startsWith("application/json")
      ? await response.json()
      : Buffer.from(await response.arrayBuffer());
    if (!Buffer.isBuffer(payload)) jsonPayloads.push(payload);
    return { status: response.status, ok: response.ok, payload };
  }
  async function ok(method, pathname, token = "", body) {
    const response = await request(method, pathname, token, body);
    if (!response.ok) {
      throw new Error(`${method} ${pathname} -> ${response.status}: ${JSON.stringify(response.payload)}`);
    }
    return response.payload;
  }
  return { request, ok, jsonPayloads };
}

async function pollStoryboardJob(client, jobId, token) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const job = (await client.ok("GET", `/api/jobs/${jobId}`, token)).job;
    if (["SUCCEEDED", "COMPLETED"].includes(job.status)) return job;
    if (["FAILED", "CANCELLED"].includes(job.status)) {
      throw new Error(`storyboard job failed safely: ${job.error || job.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`storyboard job timed out: ${jobId}`);
}

function shotInput(seed, visualType, expectedRevision) {
  const label = {
    ai_video: "潮滩入口的夜色与潮声",
    project_asset: "项目现有的湿地栈道素材",
    screen_recording: "潮汐查询步骤录屏需求",
    image: "盐沼植物科普插图需求",
    ui_demo: "导览预约界面演示需求",
    text_animation: "夜游安全边界文字动画",
    chart: "公开潮汐时刻变化图表",
    avatar: "生态研究员科普口播"
  }[visualType];
  const input = {
    videoProjectId: seed.videoProjectId,
    expectedRevision,
    visualType,
    durationSeconds: 5,
    transition: "cut",
    description: label,
    scene: `海岸湿地夜游：${label}`,
    action: `围绕“${label}”进行可信说明`,
    camera: { shotSize: "medium", angle: "eye_level", movement: "static" },
    characterBindings: visualType === "ai_video" ? [{
      role: "primary", characterId: seed.primaryCharacterId
    }, {
      role: "researcher", characterId: seed.supportingCharacterId
    }] : [{ role: "primary", characterId: seed.primaryCharacterId }]
  };
  if (["screen_recording", "ui_demo"].includes(visualType)) {
    input.contentKind = "product_ui";
    input.requiresProductUi = true;
  }
  if (visualType === "text_animation") input.exactText = "灯光避开鸟类休息区";
  if (visualType === "chart") input.consumerFactSourceId = seed.factSourceId;
  return input;
}

function containsAbsolutePath(value) {
  if (typeof value === "string") {
    return /(?:^|\s)(?:[a-z]:[\\/]|[/\\]{2}|\/(?:home|tmp|var|users)\/)/i.test(value);
  }
  if (Array.isArray(value)) return value.some(containsAbsolutePath);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, nested]) => /path|bytes|buffer/i.test(key)
    || containsAbsolutePath(nested));
}

function assertNoMediaOutput(dataDir, persisted, manifest, jsonPayloads, logs) {
  const files = fs.readdirSync(dataDir, { recursive: true });
  assert.equal(files.some((name) => /\.(?:mp4|webm|mov|avi|png|jpe?g|webp|gif|mp3|wav|aac|srt)$/i.test(name)), false);
  assert.equal(files.some((name) => /ffmpeg|seedance|render|publish/i.test(name)), false);
  const serialized = JSON.stringify({ persisted, manifest, jsonPayloads });
  assert.doesNotMatch(serialized, /contentBase64|videoUrl|imageUrl|audioUrl|ffmpegOutput/i);
  assert.doesNotMatch(logs, /ffmpeg|seedance|spawned media|publishing content/i);
  assert.equal(containsAbsolutePath(manifest), false);
}

async function executeM3Lifecycle(client, token, seed, beforeModelJob) {
  await client.ok(
    "PATCH",
    `/api/projects/${seed.consumerProjectId}/accounts/${seed.consumerAccountId}/storyboard-review-policy`,
    token,
    { policy: "manual" }
  );
  const created = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/video-projects`,
    token,
    {
      platformAccountId: seed.consumerAccountId,
      platform: "douyin", workflowId: seed.workflowId,
      title: "潮水来临前，夜游湿地该看什么",
      topic: "用40秒解释海岸湿地夜游如何依据潮汐调整观察路线",
      aspectRatio: "9:16", targetDurationSeconds: 40,
      primaryCharacterId: seed.primaryCharacterId
    }
  )).item;
  seed.videoProjectId = created.id;
  if (typeof beforeModelJob === "function") await beforeModelJob();
  const scriptJob = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/script/generate`,
    token,
    { instructions: { focus: "潮汐生态与夜游观察边界" } }
  )).job;
  await pollStoryboardJob(client, scriptJob.id, token);
  const storyboardJob = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard/generate`,
    token,
    {}
  )).job;
  await pollStoryboardJob(client, storyboardJob.id, token);
  let board = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard`,
    token
  )).item;
  assert.equal(board.shots.length, 1);
  const firstShot = board.shots[0];
  const edited = (await client.ok(
    "PATCH",
    `/api/projects/${seed.consumerProjectId}/shots/${firstShot.id}`,
    token,
    {
      ...shotInput(seed, "ai_video", board.revision),
      expectedCurrentVersionId: firstShot.currentVersionId
    }
  )).item;
  let revision = board.revision + 1;
  const originalShotVersion = edited.version;
  const sourceVersionId = edited.id;
  for (const visualType of VISUAL_ROUTES.slice(1)) {
    await client.ok(
      "POST",
      `/api/projects/${seed.consumerProjectId}/shots`,
      token,
      shotInput(seed, visualType, revision)
    );
    revision += 1;
  }
  board = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard`,
    token
  )).item;
  assert.equal(board.revision, revision);
  const regenerate = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/shots/${firstShot.id}/regenerate`,
    token,
    { videoProjectId: created.id }
  )).job;
  await pollStoryboardJob(client, regenerate.id, token);
  board = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard`,
    token
  )).item;
  const regenerated = board.shots.find((shot) => shot.id === firstShot.id).currentVersion;
  const rolledBack = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/shots/${firstShot.id}/rollback`,
    token,
    {
      videoProjectId: created.id, sourceVersionId,
      expectedCurrentVersionId: regenerated.id, expectedRevision: board.revision
    }
  )).item;
  await client.ok(
    "PATCH",
    `/api/projects/${seed.ownerProjectId}/characters/${seed.supportingCharacterId}/grants/${seed.supportingGrantId}`,
    token,
    { status: "revoked" }
  );
  board = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard`,
    token
  )).item;
  const blockedReview = await client.request(
    "POST",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard/review`,
    token,
    { decision: "pass", expectedRevision: board.revision }
  );
  assert.equal(blockedReview.ok, false);
  await client.ok(
    "PATCH",
    `/api/projects/${seed.ownerProjectId}/characters/${seed.supportingCharacterId}/grants/${seed.supportingGrantId}`,
    token,
    { status: "active" }
  );
  const review = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard/review`,
    token,
    { decision: "pass", expectedRevision: board.revision, summary: "动态湿地分镜审核通过" }
  )).item;
  const assetJob = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/assets/plan`,
    token,
    {}
  )).job;
  await pollStoryboardJob(client, assetJob.id, token);
  board = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/storyboard`,
    token
  )).item;
  for (const shot of board.shots) {
    await client.ok(
      "POST",
      `/api/projects/${seed.consumerProjectId}/shots/${shot.id}/asset-requirement`,
      token,
      {
        videoProjectId: created.id,
        route: shot.currentVersion.visualType,
        notes: `为当前${shot.currentVersion.visualType}镜头准备受控素材`
      }
    );
  }
  const ready = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}`,
    token
  )).item;
  const manifest = (await client.ok(
    "POST",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/finalize`,
    token,
    { expectedUpdatedAt: ready.updatedAt }
  )).item;
  const manifestAgain = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}/manifest`,
    token
  )).item;
  assert.deepEqual(manifestAgain, manifest);
  const finalProject = (await client.ok(
    "GET",
    `/api/projects/${seed.consumerProjectId}/video-projects/${created.id}`,
    token
  )).item;
  assert.doesNotMatch(JSON.stringify(manifest), /银行|面试|简历|bank|interview|resume/i);
  return {
    manifest,
    manifestStatus: finalProject.status,
    visualRoutes: manifest.shots.map((shot) => shot.visualType),
    shotCount: manifest.shots.length,
    multiRoleShotCount: manifest.shots.filter((shot) => shot.characterIds.length > 1).length,
    authorizationRevocationBlocked: [400, 403, 409].includes(blockedReview.status),
    authorizationRestored: review.decision === "pass",
    originalShotVersion,
    regeneratedShotVersion: regenerated.version,
    rollbackShotVersion: rolledBack.version,
    requirementSheetCount: manifest.shots.filter((shot) => shot.requirement).length
  };
}

async function runIsolatedSmoke({
  createDataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "ops-platform-m3-smoke-")),
  reservePort = availablePort,
  startServer = spawn,
  migrateDataDir: migrate = migrateDataDir,
  beforeModelJob
} = {}) {
  let dataDir = "";
  let child = null;
  let childError = null;
  let stdout = "";
  let stderr = "";
  let primaryError = null;
  let result = null;
  try {
    dataDir = createDataDir();
    const seed = prepareM3SmokeDatabase(dataDir);
    await migrate(dataDir);
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = startServer(process.execPath, ["server/index.js"], {
      cwd: ROOT_DIR,
      env: {
        ...process.env, DATA_DIR: dataDir, PORT: String(port), AI_PROVIDER: "mock",
        STORYBOARD_JOB_CHECK_INTERVAL_MS: "25",
        AI_API_KEY: "", OPENAI_API_KEY: "", DEEPSEEK_API_KEY: "", DOUBAO_API_KEY: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.once("error", (error) => { childError = error; });
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    const client = createClient(baseUrl);
    await waitForServer(baseUrl, child, () => childError);
    const login = await client.ok("POST", "/api/auth/login", "", {
      phone: "admin", password: "admin123"
    });
    const lifecycle = await executeM3Lifecycle(client, login.token, seed, beforeModelJob);
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "ops-platform-db.json"), "utf8"));
    assertNoMediaOutput(dataDir, persisted, lifecycle.manifest, client.jsonPayloads, `${stdout}\n${stderr}`);
    result = {
      dataDir, consumerProjectId: seed.consumerProjectId,
      videoProjectId: lifecycle.manifest.videoProjectId,
      ...lifecycle, mediaArtifactsCreated: false
    };
    delete result.manifest;
  } catch (error) {
    primaryError = error;
    const rawMessage = String(error.message || error);
    const safeMessage = dataDir ? rawMessage.replaceAll(dataDir, "[data-dir]") : rawMessage;
    error.message = `${safeMessage}\nserver stdout:\n${stdout}\nserver stderr:\n${stderr}`;
  }
  await cleanupIsolatedSmoke({ child, dataDir, primaryError, startupFailed: Boolean(childError) });
  assert.ok(result, "smoke result is required after successful cleanup");
  result.childProcessLeak = !childHasExited(child);
  return result;
}

function productionVideoSmokeSeed() {
  const db = defaultDatabase();
  const now = "2026-08-25T00:00:00.000Z";
  db.users = [{ id: "smoke-owner", name: "Smoke owner", status: "启用", role: "管理员" }, { id: "smoke-operator", name: "Smoke operator", status: "启用", role: "运营人员" }];
  db.projects = [{ id: "smoke-project", ownerId: "smoke-owner", name: "Museum", status: "active" }];
  db.projectMembers = [{ id: "smoke-member", projectId: "smoke-project", userId: "smoke-operator", role: "运营人员" }];
  db.platformAccounts = [{ id: "smoke-account", projectId: "smoke-project", platform: "douyin", status: "active", operatorUserIds: ["smoke-operator"] }];
  db.aiModels = [{ id: "seedance-public", provider: "seedance", modelName: "seedance-2.0", displayName: "Seedance 2.0", status: "enabled", capabilities: ["video_generation"] }];
  db.modelRoutes = [{ id: "smoke-video-route", taskType: "video_generate", capability: "video_generation", modelId: "seedance-public", status: "enabled" }];
  db.workflows = [{ id: "smoke-workflow", projectId: "smoke-project", status: "active", nodeAiConfig: { video_generate: { primaryModelId: "seedance-public" } } }];
  db.characters = [{ id: "smoke-character", projectId: "smoke-project", ownerAccountId: "smoke-account", status: "active", currentPromptVersionId: "smoke-prompt" }];
  db.characterPromptVersions = [{ id: "smoke-prompt", characterId: "smoke-character", version: 1, prompt: "Explain the current museum exhibition." }];
  db.videoProjects = [{ id: "smoke-video", projectId: "smoke-project", platformAccountId: "smoke-account", workflowId: "smoke-workflow", storyboardId: "smoke-board", currentScriptVersionId: "smoke-script", primaryCharacterId: "smoke-character", aspectRatio: "9:16", status: "READY_FOR_VIDEO" }];
  db.scriptVersions = [{ id: "smoke-script", videoProjectId: "smoke-video", version: 1 }];
  db.storyboards = [{ id: "smoke-board", videoProjectId: "smoke-video", scriptVersionId: "smoke-script", revision: 1 }];
  db.shots = [{ id: "smoke-shot", videoProjectId: "smoke-video", storyboardId: "smoke-board", currentVersionId: "smoke-version", sequence: 1, status: "ACTIVE" }];
  db.shotVersions = [{ id: "smoke-version", shotId: "smoke-shot", version: 1, visualType: "ai_video", durationSeconds: 4, scene: "A contemporary museum gallery at sunset", action: "The host introduces a new sculpture", camera: { shotSize: "medium", movement: "static" }, characterBindings: [{ role: "primary", characterId: "smoke-character", promptVersionId: "smoke-prompt", accessSource: "owned", grantId: null }] }];
  db.videoGenerationTasks = [];
  db.jobs = [];
  db.assets = [];
  db.cosCleanupTasks = [];
  return { db, now };
}

function assertClosedVideoDtos(taskDto, shotDto) {
  const taskFields = [
    "accountId", "completedAt", "createdAt", "id", "model", "progress", "projectId",
    "resultAssetId", "safeError", "shotId", "shotVersionId", "status", "storyboardId",
    "submittedAt", "updatedAt", "videoProjectId"
  ];
  assert.deepEqual(Object.keys(taskDto).sort(), taskFields);
  const shotFields = ["currentVersion", "currentVersionId", "id", "sequence", "status", "storyboardId", "videoProjectId", "videoGeneration", "videoTask"];
  assert.deepEqual(Object.keys(shotDto).sort(), shotFields.sort());
  assert.deepEqual(Object.keys(shotDto.currentVersion).sort(), [
    "action", "camera", "characterIds", "durationSeconds", "id", "scene", "shotId", "version", "visualType"
  ]);
  assert.deepEqual(Object.keys(shotDto.videoGeneration).sort(), ["model", "ready"]);
  assert.deepEqual(Object.keys(shotDto.videoTask).sort(), taskFields);
  const forbidden = /(providerTaskId|endpoint|modelId|bucket|region|objectKey|hash|temporary|signed|secret|credential|lease|job|raw|path)/i;
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      assert.doesNotMatch(key, forbidden);
      visit(child);
    }
  };
  visit({ taskDto, shotDto });
  assert.doesNotMatch(JSON.stringify({ taskDto, shotDto }), /temporary=|signed=|not-a-real-secret|private-endpoint/i);
}

function createInMemoryVideoJobRegistry(db) {
  const handlers = new Map();
  const consumed = [];
  return {
    registerHandler(type, handler) {
      assert.equal(handlers.has(type), false, `duplicate handler: ${type}`);
      handlers.set(type, handler);
    },
    async consume(job) {
      const handler = handlers.get(job.type);
      assert.equal(typeof handler, "function", `missing handler: ${job.type}`);
      assert.equal(job.status, "QUEUED");
      job.status = "RUNNING";
      const result = await handler(structuredClone(job));
      job.status = "COMPLETED";
      job.result = result;
      consumed.push(job.id);
      return result;
    },
    consumed
  };
}

async function runIsolatedSeedanceCosSmoke({ createDataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "seedance-cos-smoke-")) } = {}) {
  const dataDir = createDataDir();
  const objects = new Map();
  let seedanceCreates = 0;
  let uploadedObjects = 0;
  let poll = 0;
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(32, 7)]);
  const { db } = productionVideoSmokeSeed();
  let current = new Date("2026-08-25T00:00:00.000Z");
  const transaction = (mutator) => mutator(db);
  const cosClient = {
    putObject(params, callback) {
      const chunks = [];
      params.Body.on("data", (chunk) => chunks.push(chunk));
      params.Body.once("error", callback);
      params.Body.once("end", () => {
        uploadedObjects += 1;
        objects.set(params.Key, { bytes: Buffer.concat(chunks), hash: params.Headers["x-cos-meta-sha256"] });
        callback(null, {});
      });
    },
    headObject(params, callback) {
      const object = objects.get(params.Key);
      if (!object) return callback(Object.assign(new Error("missing"), { statusCode: 404 }));
      callback(null, { "content-length": String(object.bytes.length), headers: { "x-cos-meta-sha256": object.hash } });
    },
    getObjectUrl(params, callback) { callback(null, { Url: `https://playback.invalid/${params.Key}?signed=short` }); },
    deleteObject(params, callback) { objects.delete(params.Key); callback(null, {}); }
  };
  const videoStorage = createCosVideoStorage({
    cosClient,
    secureRequestImpl: async () => new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } }),
    resolveHostname: async () => [{ address: "8.8.8.8", family: 4 }],
    mediaProbe: async () => ({ durationSeconds: 4 }),
    config: { dataDir, bucket: "smoke-private-1250000000", region: "ap-guangzhou", supplierHostAllowlist: ["supplier.example"], maxBytes: 1024, connectionTimeoutMs: 1000, totalTimeoutMs: 5000, signedUrlExpiresSeconds: 600 }
  });
  const provider = createSeedanceProvider({
    baseUrl: "https://ark.invalid/api/v3", apiKey: "not-a-real-secret", modelId: "private-endpoint",
    now: () => current,
    fetchImpl: async (_url, init) => {
      if (init?.method === "POST") { seedanceCreates += 1; return new Response(JSON.stringify({ id: "supplier-task-1" }), { status: 200, headers: { "content-type": "application/json" } }); }
      poll += 1;
      const body = poll === 1 ? { status: "running" } : { status: "succeeded", content: { video_url: "https://supplier.example/video.mp4?temporary=secret" } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  const api = async (method, pathname, actor, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = body === undefined ? {} : { "content-type": "application/json" };
    req.socket = { remoteAddress: "127.0.0.1" };
    let status = 200;
    let output = "";
    const headers = {};
    const res = {
      writeHead(code, suppliedHeaders) { status = code; Object.assign(headers, suppliedHeaders || {}); },
      setHeader(name, value) { headers[name] = value; },
      end(chunk) { if (chunk) output += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk); }
    };
    try {
      await handleStoryboardRoutes(req, res, {}, actor, new URL(pathname, "http://smoke.invalid"), {
        readDatabase: () => db, transaction, videoGenerationReady: true,
        videoStorage, videoSignedUrlExpiresSeconds: 600
      });
    } catch (error) {
      status = Number(error?.statusCode) || 500;
      output = JSON.stringify({ error: status === 500 ? "Request failed safely." : String(error.message || "Request denied") });
    }
    return { status, body: output ? JSON.parse(output) : null };
  };
  try {
    const queuedResponse = await api("POST", "/api/projects/smoke-project/video-projects/smoke-video/shots/smoke-shot/video-tasks", db.users[1], {
      accountId: "smoke-account", expectedRevision: 1, expectedShotVersionId: "smoke-version"
    });
    assert.equal(queuedResponse.status, 202);
    const queued = queuedResponse.body.task;
    const deps = { provider, videoStorage, readDatabase: () => db, transaction, now: () => current, random: () => 0, leaseDurationMs: 1000 };
    const registry = createInMemoryVideoJobRegistry(db);
    registerVideoGenerationJobHandler(registry, deps);
    const queuedJobs = db.jobs.filter((job) => job.type === VIDEO_GENERATION_JOB_TYPE);
    assert.equal(queuedJobs.length, 1, "HTTP queue must create exactly one video job");
    assert.deepEqual(queuedJobs[0].payload, { videoGenerationTaskId: queued.id });
    await registry.consume(queuedJobs[0]);
    assert.deepEqual(registry.consumed, [queuedJobs[0].id]);
    assert.equal(queuedJobs[0].status, "COMPLETED");
    for (let attempt = 0; attempt < 3 && db.videoGenerationTasks[0].status !== "SUCCEEDED"; attempt += 1) {
      current = new Date(current.valueOf() + 60_000);
      db.videoGenerationTasks[0].nextPollAt = current.toISOString();
      assert.equal(await recoverDueVideoGenerationTasks(deps), 1);
    }
    assert.equal(db.videoGenerationTasks[0].status, "SUCCEEDED");
    const asset = db.assets.find((item) => item.id === db.shotVersions[0].generatedVideoAssetId);
    assert.ok(asset);
    const playbackPath = `/api/projects/smoke-project/video-assets/${asset.id}/playback`;
    const taskStatus = await api("GET", `/api/projects/smoke-project/video-projects/smoke-video/shots/smoke-shot/video-tasks/${queued.id}?accountId=smoke-account`, db.users[1]);
    assert.equal(taskStatus.status, 200);
    const storyboardStatus = await api("GET", "/api/projects/smoke-project/video-projects/smoke-video/storyboard", db.users[1]);
    assert.equal(storyboardStatus.status, 200);
    assertClosedVideoDtos(taskStatus.body.task, storyboardStatus.body.item.shots[0]);
    const authorizedPlayback = await api("GET", playbackPath, db.users[1]);
    assert.equal(authorizedPlayback.status, 200);
    const authorizedUrl = authorizedPlayback.body.url;
    db.platformAccounts[0].operatorUserIds = [];
    const unauthorizedPlaybackStatus = (await api("GET", playbackPath, db.users[1])).status;
    assert.match(authorizedUrl, /^https:\/\//);
    const persisted = JSON.stringify(db);
    assert.doesNotMatch(persisted, /temporary=secret|signed=short|not-a-real-secret|private-endpoint/);
    stageCosAssetCleanup(db, [{ ...asset, expectedProjectId: asset.projectId }], "SMOKE_DELETE");
    db.cosCleanupTasks[0].nextAttemptAt = current.toISOString();
    await retryPendingCosCleanups({ db, storage: videoStorage, now: () => current, random: () => 0 });
    assert.equal(objects.size, 0);
    const tempDir = path.join(dataDir, "tmp", "video-transfer");
    return {
      productionMockModels: db.aiModels.filter((model) => String(model.provider).toLowerCase() === "mock").length,
      seedanceCreates,
      cosObjects: uploadedObjects,
      currentShotAssets: db.shotVersions.filter((version) => Boolean(version.generatedVideoAssetId)).length,
      unauthorizedPlaybackStatus,
      temporaryFiles: fs.existsSync(tempDir) ? fs.readdirSync(tempDir).length : 0,
      leakedChildren: 0
    };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  const result = await runIsolatedSmoke();
  const seedanceCos = await runIsolatedSeedanceCosSmoke();
  assert.equal(fs.existsSync(result.dataDir), false, "temporary DATA_DIR must be removed");
  const { dataDir: ignoredDataDir, ...safeResult } = result;
  console.log(JSON.stringify({ ok: true, isolatedDataRemoved: true, ...safeResult, seedanceCos }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  cleanupIsolatedSmoke,
  migrateDataDir,
  prepareM3SmokeDatabase,
  runIsolatedSeedanceCosSmoke,
  runIsolatedSmoke,
  stopServer,
  writeCleanupRetry
};
