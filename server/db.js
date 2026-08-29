const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { config } = require("./config");
const { id } = require("./id");
const { normalizeCharacterReferenceCleanupTask } = require("./characterReferenceCleanupPolicy");

const dbPath = path.join(config.dataDir, "ops-platform-db.json");

const DEFAULT_CONTENT_TYPES = {
  微信公众号: "图文文章",
  小红书: "短图文",
  抖音: "短视频",
  视频号: "短视频",
  今日头条: "图文文章",
  知乎: "问答/长文",
  微博: "短图文",
  网站: "网页文章"
};

function defaultDatabase() {
  const now = new Date().toISOString();
  const adminId = id("user");
  const projectId = id("project");
  return {
    meta: { version: 1, createdAt: now, updatedAt: now },
    users: [
      {
        id: adminId,
        name: "超级管理员",
        phone: "admin",
        passwordHash: hashPassword("admin123"),
        role: "超级管理员",
        status: "启用",
        createdAt: now
      }
    ],
    sessions: [],
    projects: [
      {
        id: projectId,
        name: "AI 面试陪练",
        type: "教育",
        description: "结构化模拟面试、回答分析和复盘训练计划。",
        targetUsers: "国央企银行、考公考编、考研复试、校招面试用户",
        businessGoal: "咨询",
        businessGoals: ["增加关注", "咨询", "留资", "成交/订单"],
        stageFocus: "咨询",
        brandTone: "专业、克制、鼓励、可执行",
        forbiddenWords: "包过、保证录取、必上岸、官方指定、内部渠道",
        ownerId: adminId,
        status: "运营中",
        createdAt: now
      }
    ],
    projectMembers: [
      { id: id("pm"), projectId, userId: adminId, role: "项目负责人", permissions: ["project:admin", "content:review", "model:use"], createdAt: now }
    ],
    platformAccounts: [],
    characters: [],
    characterPromptVersions: [],
    characterReferences: [],
    characterGrants: [],
    characterUsageLogs: [],
    characterReferenceCleanupTasks: [],
    videoProjects: [],
    scriptVersions: [],
    storyboards: [],
    shots: [],
    shotVersions: [],
    videoGenerationTasks: [],
    assetCandidates: [],
    assetConfirmations: [],
    assetRequirements: [],
    storyboardReviews: [],
    storyboardReviewPolicies: [],
    assetCleanupTasks: [],
    cosCleanupTasks: [],
    projectAiConfigs: [],
    accountAiConfigs: [],
    aiExecutionLogs: [],
    knowledgeBase: [
      { id: id("kb"), projectId, category: "风险规则", title: "内容禁区", content: "不得承诺包过、保证录取、内部渠道、官方合作；不能虚构价格和服务规则。", version: 1, status: "启用", updatedAt: now }
    ],
    topics: [],
    contentItems: [],
    assets: [],
    sourceDocuments: [],
    pendingKnowledgeItems: [],
    materialPacks: [],
    reviewRecords: [],
    exceptionTasks: [],
    agents: [],
    aiModels: defaultMockModels(now),
    aiProviders: [],
    promptTemplates: [],
    templates: [],
    workflows: [],
    workflowRuns: [],
    modelRoutes: [
      { id: id("route"), taskType: "选题生成", modelName: "mock-topic-planner", provider: "mock", policy: "标准", unitCost: 0.012, status: "启用" },
      { id: id("route"), taskType: "文案生成", modelName: "mock-copywriter", provider: "mock", policy: "标准", unitCost: 0.012, status: "启用" },
      { id: id("route"), taskType: "风险审核", modelName: "mock-risk-auditor", provider: "mock", policy: "严格", unitCost: 0.008, status: "启用" },
      { id: id("route"), taskType: "数据复盘", modelName: "mock-analyst", provider: "mock", policy: "标准", unitCost: 0.018, status: "启用" }
    ],
    settings: defaultSettings(),
    aiCostLogs: [],
    leads: [],
    ingestKeys: [],
    auditLogs: []
  };
}

function defaultReviewGates() {
  return { topic: true, material: true, content: true, publish: true, retro: true };
}

function defaultSettings() {
  return {
    apiMode: "mock",
    activeProvider: "mock",
    // autoMode=false 即手动模式：AI 产出后停在各审核环节等待人工。
    // autoMode=true 即全自动：所有环节自动流转（高风险内容仍强制人工）。
    autoMode: false,
    // 手动模式下，逐环节控制是否需要人工审核。
    reviewGates: defaultReviewGates(),
    providers: {
      mock: { enabled: true, label: "内置 Mock", baseUrl: "", keyEnv: "", maskedKey: "无需配置" },
      openai: { enabled: false, label: "OpenAI", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", maskedKey: "" },
      deepseek: { enabled: false, label: "DeepSeek", baseUrl: "https://api.deepseek.com", keyEnv: "DEEPSEEK_API_KEY", maskedKey: "" },
      doubao: { enabled: false, label: "豆包", baseUrl: "", keyEnv: "DOUBAO_API_KEY", maskedKey: "" }
    },
    featureFlags: {
      markdownImport: true,
      realAiGateway: false,
      auditLog: true,
      requireHumanReview: true,
      userManagement: true
    }
  };
}

function ensureDatabase() {
  fs.mkdirSync(config.dataDir, { recursive: true });
  if (!fs.existsSync(dbPath)) {
    writeDatabase(defaultDatabase());
  }
}

let cachedDb = null;

function readDatabase() {
  ensureDatabase();
  if (cachedDb) return cachedDb;
  cachedDb = normalizeDatabase(JSON.parse(fs.readFileSync(dbPath, "utf8")));
  return cachedDb;
}

function writeDatabase(db) {
  normalizeDatabase(db);
  fs.mkdirSync(config.dataDir, { recursive: true });
  db.meta ||= {};
  db.meta.updatedAt = new Date().toISOString();
  const tmpPath = `${dbPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2));
    fs.renameSync(tmpPath, dbPath);
    cachedDb = db;
  } catch (error) {
    cachedDb = null;
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw error;
  }
}

function transaction(mutator) {
  const db = structuredClone(readDatabase());
  let result;
  try {
    result = mutator(db);
  } catch (error) {
    throw error;
  }
  writeDatabase(db);
  return result;
}

function backupDatabase() {
  if (!fs.existsSync(dbPath)) return null;
  const backupsDir = path.join(config.dataDir, "backups");
  fs.mkdirSync(backupsDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupsDir, `db-${timestamp}.json`);
  fs.copyFileSync(dbPath, backupPath);
  const files = fs.readdirSync(backupsDir)
    .filter((name) => name.startsWith("db-") && name.endsWith(".json"))
    .sort();
  const excess = files.length - 20;
  if (excess > 0) {
    files.slice(0, excess).forEach((name) => fs.unlinkSync(path.join(backupsDir, name)));
  }
  return backupPath;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function isLegacyHash(storedHash) {
  return typeof storedHash === "string" && !storedHash.startsWith("scrypt$");
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string") return false;
  if (storedHash.startsWith("scrypt$")) {
    const [, saltHex, hashHex] = storedHash.split("$");
    if (!saltHex || !hashHex) return false;
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    const actual = crypto.scryptSync(String(password), salt, 64);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  // 旧版无盐 SHA-256 哈希，验证成功后由调用方升级为 scrypt。
  return fallbackHash(password) === storedHash;
}

function normalizeDatabase(db) {
  db.settings ||= defaultSettings();
  const defaults = defaultSettings();
  const productionMigrated = db.settings.productionModelMigrationCompleted === true;
  const defaultProviders = { ...defaults.providers };
  if (productionMigrated) delete defaultProviders.mock;
  db.settings.providers = {
    ...defaultProviders,
    ...(db.settings.providers || {})
  };
  Object.keys(defaultProviders).forEach((key) => {
    db.settings.providers[key] = { ...defaultProviders[key], ...(db.settings.providers[key] || {}) };
  });
  if (productionMigrated) {
    Object.keys(db.settings.providers).forEach((provider) => {
      if (String(provider).trim().toLowerCase() === "mock") delete db.settings.providers[provider];
    });
    db.settings.apiMode = "real";
    if (String(db.settings.activeProvider || "").trim().toLowerCase() === "mock") db.settings.activeProvider = "doubao";
  }
  db.settings.featureFlags ||= defaultSettings().featureFlags;
  db.settings.autoMode = db.settings.autoMode === true;
  db.settings.reviewGates = { ...defaultReviewGates(), ...(db.settings.reviewGates || {}) };
  db.templates ||= [];
  db.workflows ||= [];
  db.workflowRuns ||= [];
  db.assets ||= [];
  db.sourceDocuments ||= [];
  db.pendingKnowledgeItems ||= [];
  db.materialPacks ||= [];
  db.reviewRecords ||= [];
  db.exceptionTasks ||= [];
  db.agents ||= [];
  db.aiModels ||= [];
  seedLegacyMockModels(db);
  db.aiModels.forEach((model) => {
    model.capabilities ||= ["text_generation"];
    model.status ||= "启用";
  });
  db.aiProviders ||= [];
  db.promptTemplates ||= [];
  db.leads ||= [];
  db.auditLogs ||= [];
  db.aiCostLogs ||= [];
  db.platformAccounts ||= [];
  db.characters ||= [];
  db.characterPromptVersions ||= [];
  db.characterReferences ||= [];
  db.characterGrants ||= [];
  db.characterUsageLogs ||= [];
  db.characterReferenceCleanupTasks ||= [];
  db.videoProjects ||= [];
  db.scriptVersions ||= [];
  db.storyboards ||= [];
  db.shots ||= [];
  db.shotVersions ||= [];
  db.videoGenerationTasks = normalizeVideoGenerationTasks(db.videoGenerationTasks);
  db.assetCandidates ||= [];
  db.assetConfirmations ||= [];
  db.assetRequirements ||= [];
  db.storyboardReviews ||= [];
  db.storyboardReviewPolicies ||= [];
  if (Array.isArray(db.characterReferenceCleanupTasks)) {
    for (const task of db.characterReferenceCleanupTasks) {
      if (!task || typeof task !== "object" || Array.isArray(task)) continue;
      Object.assign(task, normalizeCharacterReferenceCleanupTask(task));
    }
  }
  db.projectAiConfigs ||= [];
  db.accountAiConfigs ||= [];
  db.aiExecutionLogs ||= [];
  db.assetCleanupTasks ||= [];
  db.cosCleanupTasks = (Array.isArray(db.cosCleanupTasks) ? db.cosCleanupTasks : [])
    .map(require("./projectDeletion").normalizeCosCleanupTask).filter(Boolean);
  db.jobs ||= [];
  db.ingestKeys ||= [];
  db.metricSnapshots ||= [];
  db.publishRecords ||= [];
  db.retroReports ||= [];
  db.projects.forEach((project) => {
    project.businessGoals = Array.isArray(project.businessGoals) && project.businessGoals.length
      ? project.businessGoals
      : String(project.businessGoal || "咨询").split(/[、,，/]/).map((item) => item.trim()).filter(Boolean);
    if (!project.businessGoals.length) project.businessGoals = ["咨询"];
    project.stageFocus ||= project.businessGoals[0] || project.businessGoal || "咨询";
    project.businessGoal = project.stageFocus;
    project.trackingId ||= id("trk");
    // 本阶段短期目标：由用户（决策者）在项目上挑选，驱动 AI 选题/文案方向。
    if (!project.shortTermGoal) project.shortTermGoal = "获取用户";
  });
  db.workflows.forEach((workflow) => {
    workflow.version ||= 1;
    workflow.purpose ||= workflow.type === "数据复盘" ? "数据复盘" : "日常内容运营";
    workflow.runMode ||= "半自动";
    workflow.platformAccounts ||= [];
    workflow.platformAccounts = workflow.platformAccounts.map((account) => ({
      ...account,
      contentType: account.contentType || DEFAULT_CONTENT_TYPES[account.platform] || "图文文章"
    }));
    workflow.topicConfig ||= {};
    workflow.materialConfig ||= {};
    workflow.contentConfig ||= {};
    workflow.reviewConfig ||= {};
    workflow.publishConfig ||= {};
    workflow.exceptionConfig ||= {};
    workflow.nodeAiConfig ||= {};
  });
  require("./platformAccounts").migrateLegacyPlatformAccounts(db);
  return db;
}

const VIDEO_TASK_STATUSES = new Set([
  "QUEUED", "SUBMITTING", "GENERATING", "TRANSFERRING", "CANCEL_REQUESTED", "SUCCEEDED", "FAILED", "CANCELLED"
]);
const VIDEO_TASK_COPY_FIELDS = Object.freeze([
  "id", "projectId", "accountId", "videoProjectId", "storyboardId", "shotId", "shotVersionId",
  "modelId", "provider", "actorId", "controlledInput", "controlledInputHash", "idempotencyKey",
  "characterSnapshots", "assetSnapshots", "providerTaskId", "resultAssetId", "storageProvider",
  "storageBucket", "storageRegion", "storageObjectKey", "contentHash", "contentType", "contentLength",
  "durationSeconds", "cancelOriginStatus", "cancellationStorage", "transferStorageIntent"
]);
const TERMINAL_VIDEO_TASK_STATUSES = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);
const VIDEO_TASK_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const VIDEO_TASK_HASH = /^[a-f0-9]{64}$/;

function normalizedVideoTaskTime(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function normalizedVideoTaskCount(value) {
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function invalidVideoTaskRecord(record) {
  return {
    ...(typeof record?.id === "string" && VIDEO_TASK_SAFE_ID.test(record.id) ? { id: record.id } : {}),
    status: "FAILED",
    attemptCount: normalizedVideoTaskCount(record?.attemptCount),
    pollCount: normalizedVideoTaskCount(record?.pollCount),
    nextPollAt: null,
    leaseToken: null,
    leaseExpiresAt: null,
    safeErrorCode: "INVALID_TASK_RECORD",
    safeErrorMessage: "Video generation task record was invalid.",
    submittedAt: null,
    completedAt: null,
    createdAt: null,
    updatedAt: null
  };
}

function validVideoTaskStructure(record, status) {
  const ids = [
    "id", "projectId", "accountId", "videoProjectId", "storyboardId", "shotId", "shotVersionId",
    "modelId", "actorId"
  ];
  if (!ids.every((field) => typeof record[field] === "string" && VIDEO_TASK_SAFE_ID.test(record[field]))) return false;
  if (record.provider !== "seedance") return false;
  if (!VIDEO_TASK_HASH.test(record.controlledInputHash || "") || !VIDEO_TASK_HASH.test(record.idempotencyKey || "")) return false;
  if (!record.controlledInput || typeof record.controlledInput !== "object" || Array.isArray(record.controlledInput)) return false;
  if (!Array.isArray(record.characterSnapshots) || !Array.isArray(record.assetSnapshots)) return false;
  if (["GENERATING", "TRANSFERRING", "SUCCEEDED"].includes(status)
    && (typeof record.providerTaskId !== "string" || !VIDEO_TASK_SAFE_ID.test(record.providerTaskId))) return false;
  if (record.providerTaskId != null
    && (typeof record.providerTaskId !== "string" || !VIDEO_TASK_SAFE_ID.test(record.providerTaskId))) return false;
  for (const storage of [record.cancellationStorage, record.transferStorageIntent].filter((item) => item != null)) {
    const expectedPrefix = `projects/${record.projectId}/videos/${record.videoProjectId}/shots/${record.shotId}/versions/${record.shotVersionId}/`;
    if (!storage || typeof storage !== "object" || Array.isArray(storage)
      || !VIDEO_TASK_SAFE_ID.test(storage.bucket || "") || !VIDEO_TASK_SAFE_ID.test(storage.region || "")
      || !VIDEO_TASK_HASH.test(storage.contentHash || "")
      || storage.objectKey !== `${expectedPrefix}${storage.contentHash}.mp4`) return false;
  }
  return record.cancelOriginStatus == null || ["QUEUED", "SUBMITTING", "GENERATING", "TRANSFERRING"].includes(record.cancelOriginStatus);
}

function normalizeVideoGenerationTask(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const rawStatus = typeof record.status === "string" ? record.status.trim().toUpperCase() : "";
  const validStatus = VIDEO_TASK_STATUSES.has(rawStatus);
  if (!validStatus || !validVideoTaskStructure(record, rawStatus)) return invalidVideoTaskRecord(record);
  const normalized = {};
  for (const field of VIDEO_TASK_COPY_FIELDS) {
    if (Object.hasOwn(record, field)) normalized[field] = structuredClone(record[field]);
  }
  normalized.status = rawStatus;
  normalized.attemptCount = normalizedVideoTaskCount(record.attemptCount);
  normalized.pollCount = normalizedVideoTaskCount(record.pollCount);
  normalized.nextPollAt = normalizedVideoTaskTime(record.nextPollAt);
  const leaseToken = typeof record.leaseToken === "string" && /^[A-Za-z0-9_-]{16,200}$/.test(record.leaseToken)
    ? record.leaseToken : null;
  const leaseExpiresAt = normalizedVideoTaskTime(record.leaseExpiresAt);
  normalized.leaseToken = TERMINAL_VIDEO_TASK_STATUSES.has(normalized.status) ? null : leaseToken;
  normalized.leaseExpiresAt = normalized.leaseToken ? leaseExpiresAt : null;
  normalized.safeErrorCode = typeof record.safeErrorCode === "string"
    ? record.safeErrorCode.slice(0, 100) : null;
  normalized.safeErrorMessage = typeof record.safeErrorMessage === "string"
    ? record.safeErrorMessage.slice(0, 300) : null;
  normalized.submittedAt = normalizedVideoTaskTime(record.submittedAt);
  normalized.cancelRequestedAt = normalizedVideoTaskTime(record.cancelRequestedAt);
  normalized.completedAt = normalizedVideoTaskTime(record.completedAt);
  normalized.createdAt = normalizedVideoTaskTime(record.createdAt);
  normalized.updatedAt = normalizedVideoTaskTime(record.updatedAt);
  return normalized;
}

function normalizeVideoGenerationTasks(value) {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeVideoGenerationTask).filter(Boolean);
}

function defaultMockModels(now = new Date().toISOString()) {
  return ["mock-topic-planner", "mock-copywriter", "mock-risk-auditor", "mock-analyst"]
    .map((modelName) => mockModel(modelName, now));
}

function seedLegacyMockModels(db) {
  const routes = Array.isArray(db.modelRoutes) ? db.modelRoutes : [];
  for (const route of routes) {
    if ((route.provider || "mock") !== "mock" || !route.modelName) continue;
    const exists = db.aiModels.some((model) => model.modelName === route.modelName
      && (model.provider || "mock") === "mock");
    if (!exists) db.aiModels.push(mockModel(route.modelName));
  }
}

function mockModel(modelName, now = new Date().toISOString()) {
  const suffix = crypto.createHash("sha256").update(modelName).digest("hex").slice(0, 16);
  return {
    id: `model_${suffix}`,
    provider: "mock",
    modelName,
    displayName: modelName,
    capabilities: ["text_generation", "reasoning", "vision", "image_generation", "video_generation", "review"],
    status: "启用",
    unitCost: 0,
    createdAt: now,
    updatedAt: now
  };
}

function fallbackHash(value) {
  return require("node:crypto").createHash("sha256").update(String(value)).digest("hex");
}

module.exports = {
  dbPath,
  id,
  readDatabase,
  writeDatabase,
  transaction,
  backupDatabase,
  hashPassword,
  verifyPassword,
  isLegacyHash,
  defaultDatabase,
  defaultSettings,
  normalizeDatabase
};
