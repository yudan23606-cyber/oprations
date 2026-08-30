const http = require("node:http");
const { config } = require("./config");
const { createCorsHeaders, notFound, parseBody, sendJson, sendNoContent } = require("./http");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { id, readDatabase, transaction, backupDatabase, verifyPassword, hashPassword } = require("./db");
const { createUser, login, logout, publicUser, requireAuth, tokenFromRequest, updateUser } = require("./auth");
const { auditLog } = require("./audit");
const { extractDocxText } = require("./docx");
const { buildModelResult, costLogFromResult, runModel } = require("./modelGateway");
const { assessContentRisk, forbiddenWordHits } = require("./risk");
const rateLimit = require("./rateLimit");
const { ROLES, requireRole, canAccessProject, accessibleProjectIds } = require("./permissions");
const jobs = require("./jobs");
const scheduler = require("./scheduler");
const {
  STORYBOARD_JOB_TYPES,
  registerStoryboardJobHandlers,
  storyboardJobDto
} = require("./storyboardJobs");
const { createSeedanceProvider } = require("./seedanceProvider");
const { createVideoReferenceAssetResolver, serveVideoReferenceAsset } = require("./videoReferenceAssets");
const { createCosVideoCleanupStorage, createCosVideoStorage } = require("./cosVideoStorage");
const {
  recoverDueVideoGenerationTasks,
  registerVideoGenerationJobHandler
} = require("./videoGenerationJobs");
const gates = require("./gates");
const { goalValues, DEFAULT_GOAL } = require("./goals-catalog");
const { handlePlatformAccountRoutes } = require("./routes/platformAccountRoutes");
const { handleAiConfigRoutes } = require("./routes/aiConfigRoutes");
const { handleCharacterRoutes } = require("./routes/characterRoutes");
const { handleStoryboardRoutes } = require("./routes/storyboardRoutes");
const {
  M3_WORKFLOW_RUN_JOB_TYPE,
  M3_WORKFLOW_NODES,
  buildWorkflowRunDelivery,
  executeM3WorkflowDelivery,
  executeWorkflowNode,
  normalizeM3WorkflowConfiguration,
  resolveWorkflowAccounts,
  validateM3WorkflowActorAccount,
  validateM3WorkflowRuntime,
  validateWorkflowExecutionAccounts
} = require("./workflowAi");
const {
  resolveWorkflowCharacterSelection,
  validateWorkflowExecutionCharacter
} = require("./characterPrompt");
const {
  attachRawSensitiveNumericLexemes,
  collectRawSensitiveNumericLexemes
} = require("./characterSnapshot");
const { sanitizeSensitive } = require("./sanitize");
const { runContentRevision } = require("./contentRevision");
const { resumePendingCharacterReferenceCleanups } = require("./characterReferences");
const {
  cascadeProjectData,
  compensateProjectAssetCleanup,
  finalizeProjectAssetCleanupDurably,
  MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
  retryPendingCosCleanups,
  retryPendingProjectAssetCleanups,
  stageProjectAssetCleanup
} = require("./projectDeletion");

const IMPORT_MAX_BODY_BYTES = 15 * 1024 * 1024;
const RESTRICTED_CONTENT_STATUSES = ["审核通过", "已发布", "拒绝"];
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

function isMockProvider(provider) {
  return String(provider || "").trim().toLowerCase() === "mock";
}

function forbidden(res, cors, user, action, resourceType, projectId, ip) {
  auditLog({ userId: user.id, action: "denied", resourceType, projectId: projectId || "", detail: { attempted: action }, ip: ip || "" });
  sendJson(res, 403, { error: "无权限执行该操作" }, cors);
}

function makePublishRecord(content) {
  return {
    id: id("publish"),
    projectId: content.projectId,
    contentId: content.id,
    platform: content.platform,
    publishedAt: new Date().toISOString(),
    method: "manual",
    externalUrl: "",
    status: "等待人工发布"
  };
}

// 若内容已到达“审核通过”且发布环节关闭，则自动置为“已发布”，返回需要写入的发布记录。
function applyPublishGate(settings, content) {
  if (gates.shouldAutoPublish(settings, content)) {
    content.status = "已发布";
    return { ...makePublishRecord(content), status: "发布成功", method: "auto" };
  }
  return null;
}

// 复盘报告的建议选题转成新选题；新选题按选题环节开关决定初始状态。
function retroTopicsFromReport(settings, report) {
  return (report.nextTopics || []).map((suggestion) => ({
    id: id("topic"),
    projectId: report.projectId,
    title: String(suggestion).slice(0, 120),
    targetUser: "",
    goal: "咨询",
    platform: "小红书",
    painPoint: "",
    hook: "",
    cta: "",
    priority: "中",
    status: gates.initialTopicStatus(settings),
    source: "real",
    fromRetroReportId: report.id,
    createdAt: new Date().toISOString()
  }));
}

function scopedAuditLogs(user, db) {
  const allowed = accessibleProjectIds(user, db);
  if (allowed === null) return db.auditLogs;
  return db.auditLogs.filter((log) => log.userId === user.id || (log.projectId && allowed.has(log.projectId)));
}

function recordExceptionTask({ projectId, workflowId, workflowRunId, node, type, error }) {
  transaction((db) => {
    db.exceptionTasks ||= [];
    db.exceptionTasks.unshift({
      id: id("ex"),
      projectId,
      workflowId,
      workflowRunId,
      node,
      type,
      error,
      retryCount: 0,
      recoverable: true,
      status: "待处理",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  });
}

async function assessWorkflowContentRisk({ db, workflow, workflowRunId, accountId, project, text }) {
  const modelResult = await executeWorkflowNode({
    db,
    workflow,
    workflowRunId,
    accountId,
    nodeKey: "review",
    taskType: "风险审核",
    capability: "review",
    input: text
  });
  const hits = forbiddenWordHits(project, text);
  const output = modelResult.output || {};
  return {
    risk: {
      level: hits.length ? "高风险" : (output.riskLevel || "低风险"),
      summary: hits.length ? `命中禁词：${hits.join("、")}。${output.summary || ""}`.trim() : (output.summary || "未发现明显风险"),
      hits,
      suggestions: output.suggestions || []
    },
    modelResult
  };
}

const server = http.createServer(async (req, res) => {
  const cors = createCorsHeaders(config.corsOrigin);
  if (req.method === "OPTIONS") {
    sendNoContent(res, cors);
    return;
  }

  try {
    await route(req, res, cors);
  } catch (error) {
    const status = error.statusCode || 500;
    sendJson(res, status, { error: error.message || "Internal Server Error" }, cors);
  }
});

async function route(req, res, cors) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  if (videoReferenceResolver
    && await serveVideoReferenceAsset(req, res, videoReferenceResolver, pathname)) return;

  if ((req.method === "GET" || req.method === "HEAD") && pathname === "/") {
    sendBackendHome(res, cors);
    return;
  }

  if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/admin" || pathname === "/admin/")) {
    sendAdminPage(res, cors);
    return;
  }

  if (req.method === "GET" && pathname === "/api/health") {
    sendJson(res, 200, { ok: true, service: "multi-project-ai-ops-api", time: new Date().toISOString() }, cors);
    return;
  }

  if (req.method === "GET" && pathname === "/api/collect.js") {
    sendCollectScript(req, res, url);
    return;
  }

  if (req.method === "POST" && pathname === "/api/collect/event") {
    await routeCollectEvent(req, res);
    return;
  }

  if (req.method === "POST" && pathname === "/api/auth/login") {
    const ip = req.socket.remoteAddress || "unknown";
    if (rateLimit.isRateLimited(ip)) {
      sendJson(res, 429, { error: "登录尝试过多，请 15 分钟后再试" }, cors);
      return;
    }
    const body = await parseBody(req);
    const result = login(body.phone, body.password);
    if (!result) {
      rateLimit.recordFailure(ip);
      sendJson(res, 401, { error: "手机号或密码错误" }, cors);
      return;
    }
    rateLimit.recordSuccess(ip);
    auditLog({ userId: result.user.id, action: "login", resourceType: "session", ip });
    sendJson(res, 200, result, cors);
    return;
  }

  // 数据回传接口：用项目接口密钥认证（X-Ingest-Key），不走用户登录 token。
  if (req.method === "POST" && pathname === "/api/ingest/metrics") {
    await routeIngestMetrics(req, res, cors);
    return;
  }
  if (req.method === "POST" && pathname === "/api/ingest/leads") {
    await routeIngestLeads(req, res, cors);
    return;
  }

  const user = requireAuth(req, res, (response, status, payload) => sendJson(response, status, payload, cors));
  if (!user) return;

  if (req.method === "GET" && pathname === "/api/me") {
    sendJson(res, 200, { user }, cors);
    return;
  }

  if (req.method === "POST" && pathname === "/api/auth/logout") {
    logout(tokenFromRequest(req));
    auditLog({ userId: user.id, action: "logout", resourceType: "session", ip: req.socket.remoteAddress });
    sendJson(res, 200, { ok: true }, cors);
    return;
  }

  if (await handleAiConfigRoutes(req, res, cors, user, url)) return;
  if (await handlePlatformAccountRoutes(req, res, cors, user, pathname)) return;
  if (await handleCharacterRoutes(req, res, cors, user, url)) return;
  if (await handleStoryboardRoutes(req, res, cors, user, url, storyboardVideoDependencies)) return;

  // 任何登录用户都能改自己的密码：校验旧密码 + 新密码强度。
  if (req.method === "POST" && pathname === "/api/me/password") {
    const body = await parseBody(req);
    const current = String(body.currentPassword || "");
    const next = String(body.newPassword || "");
    if (next.length < 8) {
      sendJson(res, 400, { error: "新密码至少 8 位" }, cors);
      return;
    }
    const dbUser = readDatabase().users.find((item) => item.id === user.id);
    if (!dbUser || !verifyPassword(current, dbUser.passwordHash)) {
      sendJson(res, 400, { error: "当前密码不正确" }, cors);
      return;
    }
    if (next === current) {
      sendJson(res, 400, { error: "新密码不能与当前密码相同" }, cors);
      return;
    }
    transaction((db) => {
      const target = db.users.find((item) => item.id === user.id);
      target.passwordHash = hashPassword(next);
      target.passwordUpdatedAt = new Date().toISOString();
    });
    auditLog({ userId: user.id, action: "password.change", resourceType: "user", resourceId: user.id, ip: req.socket.remoteAddress });
    sendJson(res, 200, { ok: true }, cors);
    return;
  }

  if (req.method === "GET" && pathname === "/api/bootstrap") {
    const db = readDatabase();
    const allowed = accessibleProjectIds(user, db);
    const inScope = (item) => allowed === null || allowed.has(item.projectId);
    sendJson(res, 200, {
      user,
      projects: allowed === null ? db.projects : db.projects.filter((item) => allowed.has(item.id)),
      users: db.users.map(publicUser),
      projectMembers: allowed === null ? db.projectMembers : db.projectMembers.filter((pm) => allowed.has(pm.projectId)),
      knowledgeBase: db.knowledgeBase.filter(inScope),
      topics: db.topics.filter(inScope),
      contentItems: db.contentItems.filter(inScope),
      assets: db.assets.filter(inScope),
      sourceDocuments: db.sourceDocuments.filter(inScope),
      pendingKnowledgeItems: db.pendingKnowledgeItems.filter(inScope),
      materialPacks: db.materialPacks.filter(inScope),
      workflows: db.workflows.filter(inScope),
      workflowRuns: db.workflowRuns.filter(inScope),
      reviewRecords: db.reviewRecords.filter(inScope),
      exceptionTasks: db.exceptionTasks.filter(inScope),
      aiCostLogs: db.aiCostLogs.filter(inScope),
      leads: db.leads.filter(inScope),
      metricSnapshots: db.metricSnapshots.filter(inScope),
      publishRecords: db.publishRecords.filter(inScope),
      retroReports: db.retroReports.filter(inScope),
      auditLogs: scopedAuditLogs(user, db).slice(0, 200),
      modelRoutes: requireRole(user, ROLES.SUPER_ADMIN) ? db.modelRoutes.filter((route) => !isMockProvider(route.provider)) : [],
      agents: db.agents.filter((item) => !item.projectId || allowed === null || allowed.has(item.projectId)),
      platformAccounts: db.platformAccounts.filter(inScope),
      aiModels: db.aiModels.filter((model) => !isMockProvider(model.provider)).map(sanitizeSensitive),
      templates: db.templates,
      settings: publicSettings(db.settings),
      goalOptions: goalValues()
    }, cors);
    return;
  }

  if (req.method === "GET" && pathname === "/api/projects") {
    const db = readDatabase();
    const allowed = accessibleProjectIds(user, db);
    sendJson(res, 200, { projects: allowed === null ? db.projects : db.projects.filter((item) => allowed.has(item.id)) }, cors);
    return;
  }

  if (req.method === "POST" && pathname === "/api/projects") {
    const body = await parseBody(req);
    const project = transaction((db) => {
      const item = {
        id: id("project"),
        name: required(body.name, "name"),
        type: body.type || "服务平台",
        description: body.description || "",
        targetUsers: body.targetUsers || "",
        businessGoal: body.stageFocus || body.businessGoal || "咨询",
        businessGoals: Array.isArray(body.businessGoals) && body.businessGoals.length ? body.businessGoals : [body.stageFocus || body.businessGoal || "咨询"],
        stageFocus: body.stageFocus || body.businessGoal || "咨询",
        shortTermGoal: body.shortTermGoal || DEFAULT_GOAL,
        brandTone: body.brandTone || "专业、真实、克制",
        forbiddenWords: body.forbiddenWords || "包过、保证、最低价、官方指定",
        ownerId: user.id,
        status: body.status || "筹备中",
        createdAt: new Date().toISOString()
      };
      db.projects.unshift(item);
      db.projectMembers.unshift({ id: id("pm"), projectId: item.id, userId: user.id, role: "项目负责人", permissions: ["project:admin"], createdAt: new Date().toISOString() });
      return item;
    });
    auditLog({ userId: user.id, action: "create", resourceType: "project", resourceId: project.id, projectId: project.id, detail: { name: project.name }, ip: req.socket.remoteAddress });
    sendJson(res, 201, { project }, cors);
    return;
  }

  const projectDetailMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (projectDetailMatch) {
    await routeProjectDetail(req, res, cors, user, projectDetailMatch[1]);
    return;
  }

  const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)\/(knowledge|topics|contents|leads|assets|costs|workflows|metrics|materials|source-documents|pending-knowledge|exceptions)$/);
  if (projectMatch) {
    await routeProjectCollection(req, res, cors, user, projectMatch[1], projectMatch[2]);
    return;
  }

  const projectItemMatch = pathname.match(/^\/api\/projects\/([^/]+)\/(knowledge|topics|contents|leads|assets|costs|workflows|metrics|materials|source-documents|pending-knowledge|exceptions)\/([^/]+)$/);
  if (projectItemMatch) {
    await routeProjectItem(req, res, cors, user, projectItemMatch[1], projectItemMatch[2], projectItemMatch[3]);
    return;
  }

  const projectMembersMatch = pathname.match(/^\/api\/projects\/([^/]+)\/members$/);
  if (projectMembersMatch) {
    await routeProjectMembers(req, res, cors, user, projectMembersMatch[1]);
    return;
  }

  const projectMemberItemMatch = pathname.match(/^\/api\/projects\/([^/]+)\/members\/([^/]+)$/);
  if (projectMemberItemMatch && req.method === "DELETE") {
    await routeProjectMemberDelete(req, res, cors, user, projectMemberItemMatch[1], projectMemberItemMatch[2]);
    return;
  }

  const ingestKeysMatch = pathname.match(/^\/api\/projects\/([^/]+)\/ingest-keys$/);
  if (ingestKeysMatch) {
    await routeIngestKeys(req, res, cors, user, ingestKeysMatch[1]);
    return;
  }

  const ingestKeyItemMatch = pathname.match(/^\/api\/projects\/([^/]+)\/ingest-keys\/([^/]+)$/);
  if (ingestKeyItemMatch && req.method === "DELETE") {
    await routeIngestKeyDelete(req, res, cors, user, ingestKeyItemMatch[1], ingestKeyItemMatch[2]);
    return;
  }

  const workflowRunMatch = pathname.match(/^\/api\/workflows\/([^/]+)\/run$/);
  if (workflowRunMatch && req.method === "POST") {
    await routeWorkflowRun(req, res, cors, user, workflowRunMatch[1]);
    return;
  }

  const jobDetailMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (jobDetailMatch && req.method === "GET") {
    const job = jobs.getJob(jobDetailMatch[1]);
    if (!job) {
      notFound(res, cors);
      return;
    }
    if (!canAccessProject(user, job.projectId, readDatabase())) {
      forbidden(res, cors, user, "job:view", "job", job.projectId, req.socket.remoteAddress);
      return;
    }
    sendJson(res, 200, {
      job: STORYBOARD_JOB_TYPES.includes(job.type) ? storyboardJobDto(job) : jobs.workflowJobDto(job)
    }, cors);
    return;
  }

  if (req.method === "GET" && pathname === "/api/review-queue") {
    routeReviewQueue(req, res, cors, user, url);
    return;
  }

  const reviewDecisionMatch = pathname.match(/^\/api\/review\/([^/]+)\/([^/]+)\/decision$/);
  if (reviewDecisionMatch && req.method === "POST") {
    await routeReviewDecision(req, res, cors, user, reviewDecisionMatch[1], reviewDecisionMatch[2]);
    return;
  }

  if (req.method === "POST" && pathname === "/api/ai/generate") {
    const body = await parseBody(req);
    const projectId = required(body.projectId, "projectId");
    if (!canAccessProject(user, projectId, readDatabase())) {
      forbidden(res, cors, user, "ai:generate", "model", projectId, req.socket.remoteAddress);
      return;
    }
    const result = await runModel({
      projectId,
      taskType: body.taskType || "文案生成",
      input: body.input || {}
    });
    auditLog({ userId: user.id, action: "ai.generate", resourceType: "model", projectId, detail: { taskType: body.taskType, usage: result.usage } });
    sendJson(res, 200, result, cors);
    return;
  }

  if (req.method === "POST" && pathname === "/api/ai/topics") {
    await routeAiTopics(req, res, cors, user);
    return;
  }

  if (req.method === "POST" && pathname === "/api/import/knowledge-file") {
    await routeKnowledgeFileImport(req, res, cors, user);
    return;
  }

  if (req.method === "GET" && pathname === "/api/model-routes") {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      forbidden(res, cors, user, "modelRoute:view", "modelRoute", "", req.socket.remoteAddress);
      return;
    }
    sendJson(res, 200, { modelRoutes: readDatabase().modelRoutes.filter((route) => !isMockProvider(route.provider)) }, cors);
    return;
  }

  if (req.method === "POST" && pathname === "/api/model-routes") {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      forbidden(res, cors, user, "modelRoute:create", "modelRoute", "", req.socket.remoteAddress);
      return;
    }
    const body = await parseBody(req);
    if (isMockProvider(body.provider)) {
      const error = new Error("Mock AI provider is not available in production");
      error.statusCode = 400;
      throw error;
    }
    const routeItem = transaction((db) => {
      const item = {
        id: id("route"),
        taskType: required(body.taskType, "taskType"),
        modelName: required(body.modelName, "modelName"),
        provider: body.provider || "doubao",
        policy: body.policy || "标准",
        unitCost: Number(body.unitCost || 0.01),
        status: body.status || "启用"
      };
      db.modelRoutes.unshift(item);
      return item;
    });
    auditLog({ userId: user.id, action: "create", resourceType: "modelRoute", resourceId: routeItem.id, detail: routeItem });
    sendJson(res, 201, { modelRoute: routeItem }, cors);
    return;
  }

  if (req.method === "GET" && pathname === "/api/audit-logs") {
    const db = readDatabase();
    sendJson(res, 200, { auditLogs: scopedAuditLogs(user, db).slice(0, 200) }, cors);
    return;
  }

  if (pathname === "/api/users") {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      forbidden(res, cors, user, "users:manage", "user", "", req.socket.remoteAddress);
      return;
    }
    await routeUsers(req, res, cors, user);
    return;
  }

  if (pathname === "/api/admin/settings") {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      forbidden(res, cors, user, "admin:settings", "adminSettings", "", req.socket.remoteAddress);
      return;
    }
    await routeAdminSettings(req, res, cors, user);
    return;
  }

  const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (userMatch) {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      forbidden(res, cors, user, "users:manage", "user", "", req.socket.remoteAddress);
      return;
    }
    await routeUserDetail(req, res, cors, user, userMatch[1]);
    return;
  }

  notFound(res, cors);
}

async function routeKnowledgeFileImport(req, res, cors, user) {
  const body = await parseBody(req, IMPORT_MAX_BODY_BYTES);
  const projectId = required(body.projectId, "projectId");
  if (!canAccessProject(user, projectId, readDatabase())) {
    forbidden(res, cors, user, "knowledge:import", "knowledge", projectId, req.socket.remoteAddress);
    return;
  }
  const filename = required(body.filename, "filename");
  const category = body.category || "文件导入";
  const title = body.title || filename.replace(/\.[^.]+$/, "");
  const extension = filename.split(".").pop().toLowerCase();
  let content = "";

  if (extension === "docx") {
    const buffer = Buffer.from(required(body.contentBase64, "contentBase64"), "base64");
    content = extractDocxText(buffer);
  } else if (extension === "md" || extension === "txt") {
    if (body.contentText) {
      content = String(body.contentText);
    } else {
      content = Buffer.from(required(body.contentBase64, "contentBase64"), "base64").toString("utf8");
    }
  } else {
    sendJson(res, 400, { error: "仅支持 .docx、.md、.txt 文件" }, cors);
    return;
  }

  if (!content.trim()) {
    sendJson(res, 400, { error: "文件内容为空，无法导入知识库" }, cors);
    return;
  }

  const db = readDatabase();
  const project = db.projects.find((item) => item.id === projectId);
  let organize;
  try {
    organize = await buildModelResult({
      taskType: "知识整理",
      input: { project, filename, category, title, rawText: content.trim() }
    });
  } catch (error) {
    organize = fallbackKnowledgeOrganize({ filename, category, title, rawText: content.trim(), error: error.message });
  }
  const sourceDocument = {
    id: id("srcdoc"),
    projectId,
    title,
    fileType: extension,
    source: "file",
    sourceFileName: filename,
    rawText: content.trim(),
    version: 1,
    processingStatus: "已整理待审核",
    organizeModel: organize.route.modelName,
    organizeProvider: organize.route.provider,
    organizeResult: organize.output,
    organizeError: organize.error || "",
    createdBy: user.id,
    createdAt: new Date().toISOString()
  };
  const pendingItems = normalizeKnowledgeCards(organize.output?.items || [], {
    projectId,
    sourceDocumentId: sourceDocument.id,
    fallbackCategory: category
  });

  const result = transaction((nextDb) => {
    nextDb.sourceDocuments.unshift(sourceDocument);
    pendingItems.forEach((item) => nextDb.pendingKnowledgeItems.unshift(item));
    if (!organize.error) nextDb.aiCostLogs.unshift(costLogFromResult(projectId, organize));
    return { sourceDocument, pendingItems };
  });
  auditLog({ userId: user.id, action: "import.organize", resourceType: "knowledge", resourceId: sourceDocument.id, projectId, detail: { filename, cards: pendingItems.length, route: organize.route }, ip: req.socket.remoteAddress });
  sendJson(res, 201, { ...result, ai: organize });
}

function fallbackKnowledgeOrganize({ category, rawText, error }) {
  const sentences = String(rawText || "").split(/\n{2,}|[。！？]\s*/).map((item) => item.trim()).filter(Boolean).slice(0, 10);
  const items = (sentences.length ? sentences : [String(rawText || "").slice(0, 300)]).filter(Boolean).map((text, index) => {
    const highRisk = /价格|收费|退款|保证|承诺|赔付|违约|隐私|处罚|效果/.test(text);
    return {
      title: text.slice(0, 36) || `待整理知识 ${index + 1}`,
      category: highRisk ? "风险规则" : category || "项目介绍",
      knowledgeType: highRisk ? "规则" : "事实",
      question: "",
      answer: text,
      summary: text.slice(0, 120),
      keywords: text.split(/[，、,.\s]/).filter(Boolean).slice(0, 6),
      tags: [],
      riskLevel: highRisk ? "高" : "低",
      importance: highRisk ? "高" : "中",
      sourceLocation: `自动拆分片段 ${index + 1}`
    };
  });
  return {
    source: "fallback",
    error,
    route: { taskType: "知识整理", modelName: "rule-fallback", provider: "local", runtime: { mode: "fallback", message: `AI整理失败，已使用规则兜底：${error}` } },
    usage: { tokens: 0, cost: 0 },
    output: { items, duplicates: [], conflicts: [], missing_information: ["AI整理失败，建议人工复核全部知识卡片"] }
  };
}

function knowledgeNeedsReview(item) {
  return /价格|收费|退款|承诺|保证|赔付|违约|法律|隐私|处罚|效果/.test([item.title, item.answer, item.summary, item.category, item.knowledgeType].filter(Boolean).join(" "));
}

function normalizeKnowledgeCards(items, { projectId, sourceDocumentId, fallbackCategory }) {
  const now = new Date().toISOString();
  return items.map((item, index) => {
    const card = {
      id: id("pki"),
      projectId,
      sourceDocumentId,
      sourceLocation: item.sourceLocation || item.source_location || `片段 ${index + 1}`,
      title: String(item.title || `知识卡片 ${index + 1}`).slice(0, 120),
      category: item.category || item.category_level_1 || fallbackCategory || "项目介绍",
      categoryLevel1: item.category || item.category_level_1 || fallbackCategory || "项目介绍",
      categoryLevel2: item.categoryLevel2 || item.category_level_2 || "",
      knowledgeType: item.knowledgeType || item.knowledge_type || "事实",
      question: item.question || "",
      answer: item.answer || item.content || item.summary || "",
      summary: item.summary || item.answer || "",
      keywords: Array.isArray(item.keywords) ? item.keywords : String(item.keywords || "").split(/[、,，\s]/).filter(Boolean),
      tags: Array.isArray(item.tags) ? item.tags : String(item.tags || "").split(/[、,，\s]/).filter(Boolean),
      riskLevel: item.riskLevel || item.risk_level || "低",
      importance: item.importance || "中",
      allowRewrite: item.allowRewrite !== false,
      allowExpand: item.allowExpand === true,
      mustQuoteOriginal: knowledgeNeedsReview(item),
      duplicateCandidates: item.duplicateCandidates || [],
      conflictCandidates: item.conflictCandidates || [],
      status: "待审核",
      reviewStatus: "待人工审核",
      version: 1,
      createdAt: now,
      updatedAt: now
    };
    if (knowledgeNeedsReview(card)) {
      card.riskLevel = card.riskLevel === "高" ? card.riskLevel : "高";
      card.importance = "高";
    }
    return card;
  });
}

async function routeAiTopics(req, res, cors, user) {
  const body = await parseBody(req);
  const projectId = required(body.projectId, "projectId");
  const db = readDatabase();
  if (!canAccessProject(user, projectId, db)) {
    forbidden(res, cors, user, "ai:topics", "topic", projectId, req.socket.remoteAddress);
    return;
  }
  const project = db.projects.find((item) => item.id === projectId);
  if (!project) {
    notFound(res, cors);
    return;
  }
  const knowledge = db.knowledgeBase.filter((item) => item.projectId === projectId);
  const result = await executeWorkflowNode({
    db,
    workflow: { id: `project-ai-${projectId}`, projectId, nodeAiConfig: {} },
    workflowRunId: "",
    accountId: "",
    nodeKey: "topic",
    capability: "reasoning",
    taskType: "选题生成",
    input: {
      project,
      knowledge,
      count: Number(body.count || 3),
      trigger: body.trigger || "",
      stageFocus: project.stageFocus || project.businessGoal || "咨询",
      goals: project.businessGoals || [project.businessGoal || "咨询"]
    }
  });
  const topicStatus = gates.initialTopicStatus(db.settings);
  const topics = normalizeAiTopics(result.output?.topics || [], projectId, result.source, topicStatus).slice(0, Number(body.count || 3));
  const savedTopics = transaction((nextDb) => {
    topics.forEach((item) => nextDb.topics.unshift(item));
    return topics;
  });
  auditLog({ userId: user.id, action: "ai.topics", resourceType: "topic", projectId, detail: { count: savedTopics.length, route: result.route }, ip: req.socket.remoteAddress });
  sendJson(res, 200, { topics: savedTopics, ai: result }, cors);
}

function normalizeAiTopics(topics, projectId, source = "real", initialStatus = "备选") {
  return topics.map((item) => ({
    id: id("topic"),
    projectId,
    title: required(item.title || "AI 生成选题", "title"),
    targetUser: item.targetUser || item.target_user || "",
    goal: item.goal || "咨询",
    platform: item.platform || "小红书",
    painPoint: item.painPoint || item.pain_point || "",
    hook: item.hook || "",
    cta: item.cta || item.callToAction || "",
    priority: item.priority || "中",
    status: initialStatus,
    source,
    createdAt: new Date().toISOString()
  }));
}

async function routeAdminSettings(req, res, cors, user) {
  if (req.method === "GET") {
    sendJson(res, 200, { settings: publicSettings(readDatabase().settings) }, cors);
    return;
  }

  if (req.method === "PATCH") {
    const body = await parseBody(req);
    if (body.apiMode !== undefined && String(body.apiMode) !== "real") {
      const error = new Error("Production API mode must be real");
      error.statusCode = 400;
      throw error;
    }
    if (body.activeProvider !== undefined
      && !["openai", "deepseek", "doubao"].includes(String(body.activeProvider))) {
      const error = new Error("Unsupported production AI provider");
      error.statusCode = 400;
      throw error;
    }
    if (body.providers && typeof body.providers === "object"
      && Object.keys(body.providers).some((provider) => isMockProvider(provider))) {
      const error = new Error("Mock AI provider is not available in production");
      error.statusCode = 400;
      throw error;
    }
    const settings = transaction((db) => {
      db.settings ||= {};
      if (body.apiMode !== undefined) db.settings.apiMode = String(body.apiMode);
      if (body.activeProvider !== undefined) db.settings.activeProvider = String(body.activeProvider);
      if (body.providers && typeof body.providers === "object") {
        db.settings.providers = { ...(db.settings.providers || {}), ...body.providers };
      }
      if (body.featureFlags && typeof body.featureFlags === "object") {
        db.settings.featureFlags = { ...(db.settings.featureFlags || {}), ...body.featureFlags };
      }
      if (body.autoMode !== undefined) db.settings.autoMode = body.autoMode === true || body.autoMode === "true";
      if (body.reviewGates && typeof body.reviewGates === "object") {
        db.settings.reviewGates = { ...(db.settings.reviewGates || {}), ...body.reviewGates };
      }
      return db.settings;
    });
    auditLog({ userId: user.id, action: "update", resourceType: "adminSettings", detail: body, ip: req.socket.remoteAddress });
    sendJson(res, 200, { settings: publicSettings(settings) }, cors);
    return;
  }

  notFound(res, cors);
}

function publicSettings(settings = {}) {
  const next = JSON.parse(JSON.stringify(settings));
  next.providers ||= {};
  Object.keys(next.providers).forEach((provider) => {
    if (isMockProvider(provider)) delete next.providers[provider];
  });
  next.apiMode = "real";
  if (isMockProvider(next.activeProvider)) next.activeProvider = "doubao";
  Object.entries(next.providers).forEach(([key, provider]) => {
    const configured = providerKeyConfigured(key);
    provider.keyConfigured = configured;
    provider.maskedKey = configured ? "已通过环境变量配置" : "未配置";
  });
  return next;
}

function providerKeyConfigured(provider) {
  if (provider === "openai") return Boolean(config.openaiApiKey);
  if (provider === "deepseek") return Boolean(config.deepseekApiKey);
  if (provider === "doubao") return Boolean(config.doubaoApiKey);
  return Boolean(config.aiApiKey);
}

async function routeProjectDetail(req, res, cors, user, projectId) {
  if (!canAccessProject(user, projectId, readDatabase())) {
    forbidden(res, cors, user, "project:view", "project", projectId, req.socket.remoteAddress);
    return;
  }

  if (req.method === "GET") {
    const project = readDatabase().projects.find((item) => item.id === projectId);
    if (!project) {
      notFound(res, cors);
      return;
    }
    sendJson(res, 200, { project }, cors);
    return;
  }

  if (req.method === "PATCH") {
    const body = await parseBody(req);
    const project = transaction((db) => {
      const item = db.projects.find((projectItem) => projectItem.id === projectId);
      if (!item) return null;
      updateFields(item, body, ["name", "type", "description", "targetUsers", "businessGoal", "businessGoals", "stageFocus", "shortTermGoal", "brandTone", "forbiddenWords", "status"]);
      item.updatedAt = new Date().toISOString();
      return item;
    });
    if (!project) {
      notFound(res, cors);
      return;
    }
    auditLog({ userId: user.id, action: "update", resourceType: "project", resourceId: projectId, projectId, detail: body, ip: req.socket.remoteAddress });
    sendJson(res, 200, { project }, cors);
    return;
  }

  if (req.method === "DELETE") {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      forbidden(res, cors, user, "project:delete", "project", projectId, req.socket.remoteAddress);
      return;
    }
    const cleanupPlan = stageProjectAssetCleanup(projectId);
    let removed;
    try {
      removed = transaction((db) => cascadeProjectData(db, projectId));
    } catch (error) {
      try {
        compensateProjectAssetCleanup(cleanupPlan);
      } catch (compensationError) {
        throw new AggregateError([error, compensationError], "Project deletion failed and asset staging could not be restored");
      }
      throw error;
    }
    if (!removed) {
      compensateProjectAssetCleanup(cleanupPlan);
      notFound(res, cors);
      return;
    }
    const cleanup = finalizeProjectAssetCleanupDurably(cleanupPlan, {
      persistRetry: (retryRecord) => transaction((db) => {
        db.assetCleanupTasks ||= [];
        db.assetCleanupTasks.push(retryRecord);
      })
    });
    const assetCleanupPending = cleanup.pending;
    const cosCleanupPending = readDatabase().cosCleanupTasks.some((task) => task.projectId === projectId
      && ["RETRY_PENDING", "CLAIMED", "MANUAL_REQUIRED"].includes(task.status));
    auditLog({ userId: user.id, action: "delete", resourceType: "project", resourceId: projectId, projectId, ip: req.socket.remoteAddress });
    sendJson(res, 200, { ok: true, assetCleanupPending, cosCleanupPending }, cors);
    return;
  }

  notFound(res, cors);
}

async function routeProjectMembers(req, res, cors, user, projectId) {
  const db = readDatabase();
  const project = db.projects.find((item) => item.id === projectId);
  if (!project) {
    notFound(res, cors);
    return;
  }
  // 成员管理仅超级管理员或该项目负责人可操作。
  const isOwner = db.projectMembers.some((pm) => pm.projectId === projectId && pm.userId === user.id && pm.role === "项目负责人");
  if (!requireRole(user, ROLES.SUPER_ADMIN) && !isOwner) {
    forbidden(res, cors, user, "project:members", "projectMember", projectId, req.socket.remoteAddress);
    return;
  }

  if (req.method === "GET") {
    const members = db.projectMembers
      .filter((pm) => pm.projectId === projectId)
      .map((pm) => {
        const member = db.users.find((u) => u.id === pm.userId);
        return { ...pm, name: member?.name || "", phone: member?.phone || "" };
      });
    sendJson(res, 200, { members }, cors);
    return;
  }

  if (req.method === "POST") {
    const body = await parseBody(req);
    const userId = required(body.userId, "userId");
    const targetUser = db.users.find((u) => u.id === userId);
    if (!targetUser) {
      sendJson(res, 400, { error: "用户不存在" }, cors);
      return;
    }
    const member = transaction((nextDb) => {
      const existing = nextDb.projectMembers.find((pm) => pm.projectId === projectId && pm.userId === userId);
      if (existing) {
        if (body.role) existing.role = String(body.role);
        return existing;
      }
      const created = { id: id("pm"), projectId, userId, role: body.role || "运营人员", permissions: [], createdAt: new Date().toISOString() };
      nextDb.projectMembers.unshift(created);
      return created;
    });
    auditLog({ userId: user.id, action: "create", resourceType: "projectMember", resourceId: member.id, projectId, detail: { userId, role: member.role }, ip: req.socket.remoteAddress });
    sendJson(res, 201, { member }, cors);
    return;
  }

  notFound(res, cors);
}

async function routeProjectMemberDelete(req, res, cors, user, projectId, targetUserId) {
  const db = readDatabase();
  const isOwner = db.projectMembers.some((pm) => pm.projectId === projectId && pm.userId === user.id && pm.role === "项目负责人");
  if (!requireRole(user, ROLES.SUPER_ADMIN) && !isOwner) {
    forbidden(res, cors, user, "project:members", "projectMember", projectId, req.socket.remoteAddress);
    return;
  }
  const removed = transaction((nextDb) => {
    const before = nextDb.projectMembers.length;
    nextDb.projectMembers = nextDb.projectMembers.filter((pm) => !(pm.projectId === projectId && pm.userId === targetUserId));
    return nextDb.projectMembers.length < before;
  });
  if (!removed) {
    notFound(res, cors);
    return;
  }
  auditLog({ userId: user.id, action: "delete", resourceType: "projectMember", resourceId: targetUserId, projectId, ip: req.socket.remoteAddress });
  sendJson(res, 200, { ok: true }, cors);
}

async function routeProjectCollection(req, res, cors, user, projectId, collection) {
  const map = {
    knowledge: "knowledgeBase",
    topics: "topics",
    contents: "contentItems",
    leads: "leads",
    assets: "assets",
    costs: "aiCostLogs",
    workflows: "workflows",
    metrics: "metricSnapshots",
    materials: "materialPacks",
    "source-documents": "sourceDocuments",
    "pending-knowledge": "pendingKnowledgeItems",
    exceptions: "exceptionTasks"
  };
  const dbKey = map[collection];
  if (!dbKey) {
    notFound(res, cors);
    return;
  }

  if (!canAccessProject(user, projectId, readDatabase())) {
    forbidden(res, cors, user, `${collection}:access`, collection, projectId, req.socket.remoteAddress);
    return;
  }

  if (req.method === "GET") {
    const rows = readDatabase()[dbKey].filter((item) => item.projectId === projectId);
    sendJson(res, 200, { [collection]: rows }, cors);
    return;
  }

  if (req.method === "POST") {
    const body = await parseBody(req);
    const item = transaction((db) => {
      const created = createCollectionItem(collection, projectId, body, user, db);
      // 手动新建的选题/内容也遵循环节审核开关。
      if (collection === "topics" && created.status === "备选") {
        created.status = gates.initialTopicStatus(db.settings);
      }
      if (collection === "contents") {
        created.status = gates.initialContentStatus(db.settings, { riskLevel: created.risk?.level, source: created.source });
        const publishRecord = applyPublishGate(db.settings, created);
        if (publishRecord) db.publishRecords.unshift(publishRecord);
      }
      db[dbKey].unshift(created);
      return created;
    });
    auditLog({ userId: user.id, action: "create", resourceType: collection, resourceId: item.id, projectId, detail: item });
    sendJson(res, 201, { item }, cors);
    return;
  }

  notFound(res, cors);
}

async function routeProjectItem(req, res, cors, user, projectId, collection, itemId) {
  const dbKey = collectionToDbKey(collection);
  if (!dbKey) {
    notFound(res, cors);
    return;
  }

  if (!canAccessProject(user, projectId, readDatabase())) {
    forbidden(res, cors, user, `${collection}:access`, collection, projectId, req.socket.remoteAddress);
    return;
  }

  if (req.method === "PATCH") {
    const body = await parseBody(req);
    if (collection === "workflows") {
      const workflowDb = readDatabase();
      const existing = workflowDb.workflows.find((candidate) => candidate.id === itemId && candidate.projectId === projectId);
      if (existing?.m3?.enabled === true) {
        validateM3WorkflowActorAccount(workflowDb, existing, user);
      }
      const requestedCharacterUpdate = Object.hasOwn(body, "characterId");
      delete body.characterSnapshot;
      delete body.promptSnapshot;
      if (body.m3 && typeof body.m3 === "object") {
        delete body.m3.characterSnapshot;
        delete body.m3.platformAccounts;
        delete body.m3.snapshot;
      }
      if (Array.isArray(body.platformAccountIds)) {
        const resolved = resolveWorkflowAccounts(workflowDb, projectId, body.platformAccountIds);
        body.platformAccountIds = resolved.platformAccountIds;
        body.platformAccounts = resolved.platformAccounts;
      }
      if (existing) {
        const prospective = {
          ...existing,
          ...body,
          nodeAiConfig: { ...(existing.nodeAiConfig || {}), ...(body.nodeAiConfig || {}) }
        };
        if (prospective.characterId) {
          Object.assign(body, resolveWorkflowCharacterSelection(workflowDb, prospective));
        } else if (requestedCharacterUpdate) {
          body.characterId = "";
          body.characterSnapshot = null;
        }
        if (prospective.m3) Object.assign(body, normalizeM3WorkflowConfiguration(workflowDb, prospective, { production: true }));
      }
    }
    if (collection === "contents" && RESTRICTED_CONTENT_STATUSES.includes(body.status) && !requireRole(user, [ROLES.SUPER_ADMIN, ROLES.REVIEWER])) {
      forbidden(res, cors, user, "content:review", collection, projectId, req.socket.remoteAddress);
      return;
    }
    if (collection === "contents" && body.status === "审核通过") {
      const existing = readDatabase().contentItems.find((candidate) => candidate.id === itemId && candidate.projectId === projectId);
      if (existing?.source === "mock") {
        sendJson(res, 400, { error: "演示数据（Mock）不可标记为审核通过" }, cors);
        return;
      }
    }
    const item = transaction((db) => {
      const row = db[dbKey].find((candidate) => candidate.id === itemId && candidate.projectId === projectId);
      if (!row) return null;
      let commitBody = body;
      if (collection === "workflows") {
        commitBody = structuredClone(body);
        if (row.m3?.enabled === true) {
          validateM3WorkflowActorAccount(db, row, user);
        }
        if (Array.isArray(commitBody.platformAccountIds)) {
          const resolved = resolveWorkflowAccounts(db, projectId, commitBody.platformAccountIds);
          commitBody.platformAccountIds = resolved.platformAccountIds;
          commitBody.platformAccounts = resolved.platformAccounts;
        }
        const prospective = {
          ...row,
          ...commitBody,
          nodeAiConfig: { ...(row.nodeAiConfig || {}), ...(commitBody.nodeAiConfig || {}) }
        };
        if (prospective.characterId) {
          Object.assign(commitBody, resolveWorkflowCharacterSelection(db, prospective));
        }
        if (prospective.m3) {
          Object.assign(commitBody, normalizeM3WorkflowConfiguration(db, prospective, { production: true }));
          validateM3WorkflowActorAccount(db, { ...prospective, ...commitBody }, user);
        }
      }
      patchCollectionItem(collection, row, commitBody);
      row.updatedAt = new Date().toISOString();
      return row;
    });
    if (!item) {
      notFound(res, cors);
      return;
    }
    auditLog({ userId: user.id, action: "update", resourceType: collection, resourceId: itemId, projectId, detail: body, ip: req.socket.remoteAddress });
    sendJson(res, 200, { item }, cors);
    return;
  }

  if (req.method === "DELETE") {
    if (!requireRole(user, ROLES.SUPER_ADMIN)) {
      forbidden(res, cors, user, "delete", collection, projectId, req.socket.remoteAddress);
      return;
    }
    const deleted = transaction((db) => {
      const before = db[dbKey].length;
      db[dbKey] = db[dbKey].filter((row) => !(row.id === itemId && row.projectId === projectId));
      return db[dbKey].length < before;
    });
    if (!deleted) {
      notFound(res, cors);
      return;
    }
    auditLog({ userId: user.id, action: "delete", resourceType: collection, resourceId: itemId, projectId, ip: req.socket.remoteAddress });
    sendJson(res, 200, { ok: true }, cors);
    return;
  }

  notFound(res, cors);
}

async function routeWorkflowRun(req, res, cors, user, workflowId) {
  const body = await parseBody(req, undefined, {
    captureRawContext: collectRawSensitiveNumericLexemes,
    applyRawContext: (parsed, lexemes) => {
      attachRawSensitiveNumericLexemes(parsed?.instructions, lexemes);
    }
  });
  const db = readDatabase();
  const workflow = db.workflows.find((item) => item.id === workflowId);
  if (!workflow) {
    notFound(res, cors);
    return;
  }
  if (!canAccessProject(user, workflow.projectId, db)) {
    forbidden(res, cors, user, "workflow:run", "workflow", workflow.projectId, req.socket.remoteAddress);
    return;
  }

  const isM3Workflow = workflow.m3?.enabled === true;
  if (isM3Workflow) {
    validateM3WorkflowRuntime(db, workflow, user);
  } else {
    resolveWorkflowAccounts(
      db,
      workflow.projectId,
      Array.isArray(workflow.platformAccountIds) ? workflow.platformAccountIds : undefined,
      Array.isArray(workflow.platformAccounts) ? workflow.platformAccounts : []
    );
    validateWorkflowExecutionCharacter(
      db,
      workflow,
      workflow.platformAccountIds?.[0] || ""
    );
  }

  const job = jobs.createJob(buildWorkflowRunDelivery(db, workflow, {
    platforms: body.platforms,
    userId: user.id,
    reviewerName: user.name,
    videoProjectId: body.videoProjectId,
    jobType: body.jobType,
    shotId: body.shotId,
    instructions: body.instructions
  }, user));

  if (!isM3Workflow) transaction((nextDb) => {
    const nextWorkflow = nextDb.workflows.find((item) => item.id === workflowId);
    if (nextWorkflow) {
      nextWorkflow.status = "排队中";
      nextWorkflow.jobId = job.id;
      nextWorkflow.updatedAt = new Date().toISOString();
    }
  });

  auditLog({ userId: user.id, action: "workflow.run.queue", resourceType: "workflow", resourceId: workflowId, projectId: workflow.projectId, detail: { jobId: job.id }, ip: req.socket.remoteAddress });
  sendJson(res, 202, { jobId: job.id }, cors);
}

jobs.registerHandler("workflow.run", async (job, reportProgress) => {
  if (job.payload?.executionMode && job.payload.executionMode !== "legacy") {
    throw new Error("Queued workflow delivery intent is invalid");
  }
  const { workflowId } = job.payload;
  const db = readDatabase();
  const workflow = db.workflows.find((item) => item.id === workflowId);
  if (!workflow) throw new Error("工作流不存在");
  const hasUnstampedM3Evidence = Object.hasOwn(workflow, "m3")
    || ["m3SnapshotId", "videoProjectId", "storyboardJobType", "storyboardInstructions", "storyboardInput"]
      .some((field) => Object.hasOwn(job.payload, field));
  if (!job.payload?.executionMode && hasUnstampedM3Evidence) {
    throw new Error("Queued workflow delivery intent is ambiguous");
  }
  validateWorkflowExecutionAccounts(db, workflow);
  validateWorkflowExecutionCharacter(
    db,
    workflow,
    workflow.platformAccountIds?.[0] || ""
  );
  const project = db.projects.find((item) => item.id === workflow.projectId);
  const selectedIds = Array.isArray(workflow.topicIds) ? workflow.topicIds : [];
  const topics = selectedIds.length
    // 勾选了具体选题：只做这些（仍存在、未删除的）。
    ? db.topics.filter((item) => item.projectId === workflow.projectId && item.status !== "已删除" && selectedIds.includes(item.id))
    // 没勾选：回退到"取用选题数"，优先"使用中"。
    : db.topics
        .filter((item) => item.projectId === workflow.projectId && item.status !== "已删除")
        .sort((a, b) => Number(b.status === "使用中") - Number(a.status === "使用中"))
        .slice(0, Number(workflow.topicCount || 3));
  const platforms = workflow.targetPlatforms?.length ? workflow.targetPlatforms : job.payload.platforms || ["小红书", "抖音", "视频号"];
  const total = topics.length + (topics.length * platforms.length);
  let done = 0;
  const failures = [];
  const generatedContentIds = [];
  const materialPackIds = [];
  let waitingForMaterialReview = false;

  transaction((nextDb) => {
    const nextWorkflow = nextDb.workflows.find((item) => item.id === workflowId);
    if (!nextWorkflow) return;
    nextWorkflow.status = "执行中";
    nextWorkflow.steps = (nextWorkflow.steps || []).map((step) => ({
      ...step,
      status: ["基础信息", "平台账号", "选题配置"].includes(step.name) ? "完成" : step.name === "素材审核" ? "等待" : "进行中"
    }));
    nextWorkflow.updatedAt = new Date().toISOString();
  });
  reportProgress({ done, total });

  for (const topicItem of topics) {
    let materialPack = readDatabase().materialPacks.find((item) => item.workflowId === workflowId && item.topicId === topicItem.id && item.status === "素材通过");
    if (!materialPack) {
      try {
        const materialAi = await executeWorkflowNode({
          db: readDatabase(),
          workflow,
          workflowRunId: job.id,
          accountId: workflow.platformAccountIds?.[0] || workflow.platformAccounts?.[0]?.accountId || "",
          nodeKey: "material",
          capability: "text_generation",
          taskType: "素材整理",
          input: {
            project,
            workflow,
            topic: topicItem,
            knowledge: db.knowledgeBase.filter((item) => item.projectId === workflow.projectId && item.status === "启用"),
            materialConfig: workflow.materialConfig || {}
          }
        });
        materialPack = {
          id: id("material"),
          projectId: workflow.projectId,
          workflowId,
          workflowRunId: job.id,
          topicId: topicItem.id,
          topicTitle: topicItem.title,
          package: materialAi.output,
          source: materialAi.source,
          route: materialAi.route,
          status: gates.initialMaterialStatus(readDatabase().settings),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        transaction((nextDb) => {
          nextDb.materialPacks.unshift(materialPack);
        });
        materialPackIds.push(materialPack.id);
      } catch (error) {
        failures.push({ topicId: topicItem.id, topicTitle: topicItem.title, node: "素材整理", error: error.message });
        recordExceptionTask({
          projectId: workflow.projectId,
          workflowId,
          workflowRunId: job.id,
          node: "素材整理",
          type: "模型调用失败",
          error: error.message
        });
      }
    } else {
      materialPackIds.push(materialPack.id);
    }
    done += 1;
    reportProgress({ done, total });

    if (!materialPack || materialPack.status !== "素材通过") {
      waitingForMaterialReview = true;
      continue;
    }

    for (const platform of platforms) {
      try {
        const platformAccount = (workflow.platformAccounts || []).find((item) => item.platform === platform) || {};
        const ai = await executeWorkflowNode({
          db: readDatabase(),
          workflow,
          workflowRunId: job.id,
          accountId: platformAccount.accountId || "",
          nodeKey: "content",
          capability: "text_generation",
          taskType: "文案生成",
          input: {
            project,
            topic: topicItem,
            platform,
            contentType: platformAccount.contentType || DEFAULT_CONTENT_TYPES[platform] || "图文文章",
            materialPack: materialPack.package,
            nodeAiConfig: workflow.nodeAiConfig?.content || {},
            platformAccount
          }
        });
        const content = {
          id: id("content"),
          projectId: workflow.projectId,
          topicId: topicItem.id,
          workflowId,
          workflowRunId: job.id,
          materialPackId: materialPack.id,
          platform,
          platformAccount: platformAccount.accountName || "",
          contentType: platformAccount.contentType || DEFAULT_CONTENT_TYPES[platform] || "图文文章",
          title: ai.output.title || `${platform}：${topicItem.title}`,
          body: ai.output.body || "",
          script: ai.output.script || "",
          coverText: ai.output.coverPrompt || ai.output.coverText || "",
          assetSuggestion: ai.output.assetSuggestion || "",
          source: ai.source,
          reviewer: job.payload.reviewerName || "",
          createdAt: new Date().toISOString()
        };
        const riskText = [content.title, content.body, content.script, content.coverText].filter(Boolean).join("\n");
        const { risk } = await assessWorkflowContentRisk({
          db: readDatabase(),
          workflow,
          workflowRunId: job.id,
          accountId: platformAccount.accountId || "",
          project,
          text: riskText
        });
        content.risk = risk;

        transaction((nextDb) => {
          content.status = gates.initialContentStatus(nextDb.settings, { riskLevel: risk.level, source: content.source });
          const publishRecord = applyPublishGate(nextDb.settings, content);
          nextDb.contentItems.unshift(content);
          if (publishRecord) nextDb.publishRecords.unshift(publishRecord);
        });
        generatedContentIds.push(content.id);
      } catch (error) {
        failures.push({ topicId: topicItem.id, topicTitle: topicItem.title, platform, error: error.message });
        recordExceptionTask({
          projectId: workflow.projectId,
          workflowId,
          workflowRunId: job.id,
          node: `成品生成-${platform}`,
          type: "模型调用失败",
          error: error.message
        });
      }
      done += 1;
      reportProgress({ done, total });
    }
  }

  const summary = waitingForMaterialReview
    ? `已生成 ${materialPackIds.length} 个素材包，等待素材审核；审核通过后再次运行将生成成品内容。`
    : `已生成 ${generatedContentIds.length} 条内容${failures.length ? `，${failures.length} 条失败` : ""}，等待成品审核。`;
  const finalStatus = waitingForMaterialReview ? "等待素材审核" : generatedContentIds.length ? "已完成" : "失败";
  const run = transaction((nextDb) => {
    const nextWorkflow = nextDb.workflows.find((item) => item.id === workflowId);
    nextWorkflow.status = finalStatus;
    nextWorkflow.steps = (nextWorkflow.steps || []).map((step) => {
      if (waitingForMaterialReview && step.name === "素材审核") return { ...step, status: "等待" };
      if (waitingForMaterialReview && ["成品生成", "成品审核", "发布任务"].includes(step.name)) return { ...step, status: "等待" };
      return { ...step, status: "完成" };
    });
    nextWorkflow.materialPackIds = Array.from(new Set([...(nextWorkflow.materialPackIds || []), ...materialPackIds]));
    nextWorkflow.generatedContentIds = generatedContentIds;
    nextWorkflow.auditSummary = summary;
    nextWorkflow.updatedAt = new Date().toISOString();

    const workflowRun = {
      id: id("run"),
      workflowId,
      projectId: workflow.projectId,
      status: finalStatus,
      workflowVersion: workflow.version || 1,
      currentNode: waitingForMaterialReview ? "素材审核" : "成品审核",
      materialPackIds,
      generatedContentIds,
      failures,
      summary,
      startedAt: job.createdAt,
      finishedAt: new Date().toISOString(),
      createdAt: new Date().toISOString()
    };
    nextDb.workflowRuns.unshift(workflowRun);
    return workflowRun;
  });

  auditLog({ userId: job.payload.userId, action: "workflow.run", resourceType: "workflow", resourceId: workflowId, projectId: workflow.projectId, detail: run });

  if (!waitingForMaterialReview && !generatedContentIds.length && failures.length) {
    throw new Error(`工作流全部失败：${failures[0].error}`);
  }

  return { generatedContentIds, failures, runId: run.id };
});

jobs.registerHandler(M3_WORKFLOW_RUN_JOB_TYPE, async (job) => transaction((db) => (
  executeM3WorkflowDelivery(db, job)
)));

registerStoryboardJobHandlers(jobs);

const seedanceProvider = config.seedanceApiKey && config.seedanceModelId
  ? createSeedanceProvider({
      fetchImpl: fetch,
      baseUrl: config.seedanceBaseUrl,
      apiKey: config.seedanceApiKey,
      modelId: config.seedanceModelId
    })
  : null;
function probeVideo(filePath) {
  return new Promise((resolve, reject) => execFile("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "json", filePath
  ], { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
    if (error) return reject(new Error("media probe failed"));
    try { resolve({ durationSeconds: Number(JSON.parse(stdout)?.format?.duration) }); }
    catch { reject(new Error("media probe failed")); }
  }));
}
function createLazyCosClient(credentials) {
  let client;
  const getClient = () => {
    if (!client) {
      const COS = require("cos-nodejs-sdk-v5");
      client = new COS(credentials);
    }
    return client;
  };
  return new Proxy({}, {
    get(_target, property) {
      if (typeof property !== "string") return undefined;
      return (...args) => {
        const method = getClient()[property];
        if (typeof method !== "function") throw new Error("COS operation is unavailable");
        return method.apply(getClient(), args);
      };
    }
  });
}
const cosClient = config.cosReady
  ? createLazyCosClient({ SecretId: config.cosSecretId, SecretKey: config.cosSecretKey }) : null;
const cosCleanupStorage = config.cosReady
  ? createCosVideoCleanupStorage({ cosClient, config: { bucket: config.cosBucket, region: config.cosRegion } }) : null;
const cosVideoStorage = config.cosReady && config.videoSupplierHostAllowlist.length
  ? createCosVideoStorage({
      cosClient,
      mediaProbe: probeVideo,
      config: {
        bucket: config.cosBucket, region: config.cosRegion,
        supplierHostAllowlist: config.videoSupplierHostAllowlist,
        maxBytes: config.videoTransferMaxBytes,
        connectionTimeoutMs: config.videoTransferConnectionTimeoutMs,
        totalTimeoutMs: config.videoTransferTotalTimeoutMs,
        signedUrlExpiresSeconds: config.videoSignedUrlExpiresSeconds
      }
    })
  : null;
const videoReferenceResolver = config.videoReferencePublicBaseUrl
  ? createVideoReferenceAssetResolver({
      dataDir: config.dataDir,
      publicBaseUrl: config.videoReferencePublicBaseUrl,
      ttlMs: config.videoReferenceUrlExpiresSeconds * 1000,
      maxBytes: Math.max(config.characterReferenceImageMaxBytes, config.characterReferenceVideoMaxBytes)
    })
  : null;
const videoGenerationDependencies = {
  provider: seedanceProvider,
  videoStorage: cosVideoStorage,
  resolveReferenceAssets: videoReferenceResolver ? (input) => videoReferenceResolver.resolve(input) : undefined,
  revokeReferenceAssets: videoReferenceResolver ? (bindingId) => videoReferenceResolver.revoke(bindingId) : undefined
};
const storyboardVideoDependencies = {
  videoGenerationReady: Boolean(seedanceProvider && cosVideoStorage),
  videoStorage: cosVideoStorage,
  videoSignedUrlExpiresSeconds: config.videoSignedUrlExpiresSeconds
};
registerVideoGenerationJobHandler(jobs, videoGenerationDependencies);

const REVIEW_RISK_WEIGHT = { 高风险: 0, 中风险: 1, 低风险: 2 };

function reviewRiskWeight(card) {
  return REVIEW_RISK_WEIGHT[card.risk?.level] ?? 3;
}

function routeReviewQueue(req, res, cors, user, url) {
  const db = readDatabase();
  const allowed = accessibleProjectIds(user, db);
  const projectFilter = url.searchParams.get("projectId");
  const projectName = (projectId) => db.projects.find((item) => item.id === projectId)?.name || "";
  const inScope = (projectId) => (allowed === null || allowed.has(projectId)) && (!projectFilter || projectId === projectFilter);

  const cards = [];

  db.topics.filter((item) => item.status === "备选" && inScope(item.projectId)).forEach((item) => {
    cards.push({
      id: item.id,
      kind: "topic",
      projectId: item.projectId,
      projectName: projectName(item.projectId),
      title: item.title,
      preview: [item.painPoint, item.hook].filter(Boolean).join(" · "),
      risk: {},
      source: item.source || "real",
      createdAt: item.createdAt
    });
  });

  db.materialPacks.filter((item) => item.status === "等待素材审核" && inScope(item.projectId)).forEach((item) => {
    cards.push({
      id: item.id,
      kind: "material",
      projectId: item.projectId,
      projectName: projectName(item.projectId),
      title: `素材包：${item.topicTitle || item.topicId || "未命名选题"}`,
      preview: [
        ...(item.package?.key_points || []).slice(0, 2),
        ...(item.package?.missing_information || []).slice(0, 1).map((text) => `缺失：${text}`)
      ].join(" · "),
      risk: {},
      source: item.source || "real",
      createdAt: item.createdAt
    });
  });

  db.contentItems.filter((item) => (item.status === "待审核" || item.status === "需修改") && inScope(item.projectId)).forEach((item) => {
    cards.push({
      id: item.id,
      kind: "content",
      projectId: item.projectId,
      projectName: projectName(item.projectId),
      title: item.title,
      preview: String(item.body || item.script || "").slice(0, 160),
      assetSuggestion: item.assetSuggestion || "",
      risk: item.risk || {},
      source: item.source || "real",
      createdAt: item.createdAt
    });
  });

  db.retroReports.filter((item) => item.status === "待审核" && inScope(item.projectId)).forEach((item) => {
    cards.push({
      id: item.id,
      kind: "retro",
      projectId: item.projectId,
      projectName: projectName(item.projectId),
      title: `数据复盘报告（近 ${item.snapshotCount || 0} 条数据）`,
      preview: [
        item.summary || "",
        item.goalSuggestion
          ? `方向建议：${item.goalSuggestion.action === "调整" ? `调整为「${item.goalSuggestion.recommendedGoal}」` : "保持当前方向"}${item.goalSuggestion.reason ? `——${item.goalSuggestion.reason}` : ""}`
          : ""
      ].filter(Boolean).join("　"),
      risk: {},
      source: item.source || "real",
      createdAt: item.createdAt
    });
  });

  db.pendingKnowledgeItems.filter((item) => item.reviewStatus === "待人工审核" && inScope(item.projectId)).forEach((item) => {
    cards.push({
      id: item.id,
      kind: "knowledge",
      projectId: item.projectId,
      projectName: projectName(item.projectId),
      title: `知识审核：${item.title}`,
      preview: [item.category, item.knowledgeType, item.summary || item.answer].filter(Boolean).join(" · ").slice(0, 180),
      risk: { level: item.riskLevel === "高" ? "高风险" : item.riskLevel === "中" ? "中风险" : "低风险" },
      source: "knowledge-organize",
      createdAt: item.createdAt
    });
  });

  cards.sort((a, b) => reviewRiskWeight(a) - reviewRiskWeight(b) || new Date(b.createdAt) - new Date(a.createdAt));

  sendJson(res, 200, { cards }, cors);
}

function findReviewRecord(db, kind, itemId) {
  if (kind === "topic") return db.topics.find((item) => item.id === itemId) || null;
  if (kind === "material") return db.materialPacks.find((item) => item.id === itemId) || null;
  if (kind === "content" || kind === "publish") return db.contentItems.find((item) => item.id === itemId) || null;
  if (kind === "retro") return db.retroReports.find((item) => item.id === itemId) || null;
  if (kind === "knowledge") return db.pendingKnowledgeItems.find((item) => item.id === itemId) || null;
  return null;
}

function reviewCollectionKey(kind) {
  if (kind === "topic") return "topics";
  if (kind === "material") return "materialPacks";
  if (kind === "retro") return "retroReports";
  if (kind === "knowledge") return "pendingKnowledgeItems";
  return "contentItems";
}

function makeReviewRecord({ user, kind, record, decision, note, result }) {
  return {
    id: id("review"),
    workflowId: record.workflowId || "",
    workflowRunId: record.workflowRunId || "",
    node: kind,
    reviewType: kind,
    projectId: record.projectId,
    targetId: record.id,
    reviewerId: user.id,
    reviewerName: user.name,
    decision,
    result,
    note: note || "",
    triggeredRegeneration: decision === "revise",
    reviewedAt: new Date().toISOString(),
    createdAt: new Date().toISOString()
  };
}

function knowledgeCardToFormalItem(card) {
  return {
    id: id("kb"),
    projectId: card.projectId,
    sourceDocumentId: card.sourceDocumentId,
    sourceLocation: card.sourceLocation || "",
    category: card.categoryLevel1 || card.category || "项目介绍",
    categoryLevel1: card.categoryLevel1 || card.category || "项目介绍",
    categoryLevel2: card.categoryLevel2 || "",
    knowledgeType: card.knowledgeType || "事实",
    title: card.title,
    content: card.answer || card.summary || "",
    question: card.question || "",
    answer: card.answer || "",
    summary: card.summary || "",
    keywords: card.keywords || [],
    tags: card.tags || [],
    riskLevel: card.riskLevel || "低",
    importance: card.importance || "中",
    allowRewrite: card.allowRewrite !== false,
    allowExpand: card.allowExpand === true,
    mustQuoteOriginal: card.mustQuoteOriginal === true,
    version: card.version || 1,
    status: "启用",
    reviewStatus: "已通过",
    effectiveAt: card.effectiveAt || new Date().toISOString(),
    expiresAt: card.expiresAt || "",
    updatedAt: new Date().toISOString()
  };
}

async function routeReviewDecision(req, res, cors, user, kind, itemId) {
  if (!["topic", "material", "content", "publish", "retro", "knowledge"].includes(kind)) {
    notFound(res, cors);
    return;
  }
  const body = await parseBody(req);
  const decision = body.decision;
  if (!["approve", "revise", "reject"].includes(decision)) {
    sendJson(res, 400, { error: "decision 必须是 approve / revise / reject" }, cors);
    return;
  }
  const note = String(body.note || "").trim();
  if (decision === "revise" && !note) {
    sendJson(res, 400, { error: "打回必须填写修改意见" }, cors);
    return;
  }

  const db = readDatabase();
  const record = findReviewRecord(db, kind, itemId);
  if (!record) {
    notFound(res, cors);
    return;
  }
  if (!canAccessProject(user, record.projectId, db)) {
    forbidden(res, cors, user, `review.${kind}.${decision}`, kind, record.projectId, req.socket.remoteAddress);
    return;
  }
  if (!requireRole(user, [ROLES.SUPER_ADMIN, ROLES.REVIEWER])) {
    forbidden(res, cors, user, `review.${kind}.${decision}`, kind, record.projectId, req.socket.remoteAddress);
    return;
  }

  const collectionKey = reviewCollectionKey(kind);

  if (decision === "approve") {
    if ((kind === "content" || kind === "publish") && record.source === "mock") {
      sendJson(res, 400, { error: "演示数据（Mock）不可标记为审核通过" }, cors);
      return;
    }

    if (kind === "retro") {
      let newTopics = [];
      const updated = transaction((nextDb) => {
        const row = nextDb.retroReports.find((item) => item.id === itemId);
        if (!row) return null;
        row.status = "已确认";
        row.updatedAt = new Date().toISOString();
        newTopics = retroTopicsFromReport(nextDb.settings, row);
        newTopics.forEach((topicItem) => nextDb.topics.unshift(topicItem));
        return row;
      });
      auditLog({ userId: user.id, action: "review.approve", resourceType: kind, resourceId: itemId, projectId: record.projectId, detail: { newTopicIds: newTopics.map((item) => item.id) }, ip: req.socket.remoteAddress });
      sendJson(res, 200, { item: updated, newTopicIds: newTopics.map((item) => item.id) }, cors);
      return;
    }

    if (kind === "knowledge") {
      const result = transaction((nextDb) => {
        const row = nextDb.pendingKnowledgeItems.find((item) => item.id === itemId);
        if (!row) return null;
        row.status = "已入库";
        row.reviewStatus = "已通过";
        row.reviewNote = note;
        row.reviewedAt = new Date().toISOString();
        row.updatedAt = new Date().toISOString();
        const kb = knowledgeCardToFormalItem(row);
        nextDb.knowledgeBase.unshift(kb);
        nextDb.reviewRecords.unshift(makeReviewRecord({ user, kind, record: row, decision, note, result: "已通过并入库" }));
        return { row, kb };
      });
      auditLog({ userId: user.id, action: "review.approve", resourceType: kind, resourceId: itemId, projectId: record.projectId, detail: { formalKnowledgeId: result?.kb?.id }, ip: req.socket.remoteAddress });
      sendJson(res, 200, { item: result?.row, formalKnowledgeId: result?.kb?.id }, cors);
      return;
    }

    // topic -> 使用中；material -> 素材通过；content -> 审核通过（若发布环节关闭则级联自动发布）；publish -> 已发布。
    const updated = transaction((nextDb) => {
      const row = nextDb[collectionKey].find((item) => item.id === itemId);
      if (!row) return null;
      if (kind === "topic") {
        row.status = "使用中";
      } else if (kind === "material") {
        row.status = "素材通过";
      } else if (kind === "content") {
        row.status = "审核通过";
        const publishRecord = applyPublishGate(nextDb.settings, row);
        if (publishRecord) nextDb.publishRecords.unshift(publishRecord);
        if (!publishRecord) {
          nextDb.publishRecords.unshift({
            ...makePublishRecord(row),
            status: "等待人工发布",
            method: row.platformAccount ? "draft-or-manual" : "manual"
          });
        }
      } else {
        row.status = "已发布";
        nextDb.publishRecords.unshift(makePublishRecord(row));
      }
      row.updatedAt = new Date().toISOString();
      nextDb.reviewRecords.unshift(makeReviewRecord({ user, kind, record: row, decision, note, result: row.status }));
      return row;
    });
    auditLog({ userId: user.id, action: "review.approve", resourceType: kind, resourceId: itemId, projectId: record.projectId, detail: { kind, status: updated?.status }, ip: req.socket.remoteAddress });
    sendJson(res, 200, { item: updated }, cors);
    return;
  }

  if (decision === "reject") {
    if (kind === "knowledge") {
      const removed = transaction((nextDb) => {
        const row = nextDb.pendingKnowledgeItems.find((item) => item.id === itemId);
        if (!row) return null;
        nextDb.pendingKnowledgeItems = nextDb.pendingKnowledgeItems.filter((item) => item.id !== itemId);
        nextDb.reviewRecords.unshift(makeReviewRecord({ user, kind, record: row, decision, note, result: "已拒绝并删除" }));
        return row;
      });
      auditLog({ userId: user.id, action: "review.reject.delete", resourceType: kind, resourceId: itemId, projectId: record.projectId, detail: { note }, ip: req.socket.remoteAddress });
      sendJson(res, 200, { item: removed, deleted: true }, cors);
      return;
    }
    const updated = transaction((nextDb) => {
      const row = nextDb[collectionKey].find((item) => item.id === itemId);
      if (!row) return null;
      row.status = "已拒绝";
      row.reviewNote = note;
      row.updatedAt = new Date().toISOString();
      nextDb.reviewRecords.unshift(makeReviewRecord({ user, kind, record: row, decision, note, result: "已拒绝" }));
      return row;
    });
    auditLog({ userId: user.id, action: "review.reject", resourceType: kind, resourceId: itemId, projectId: record.projectId, detail: { note }, ip: req.socket.remoteAddress });
    sendJson(res, 200, { item: updated }, cors);
    return;
  }

  // revise: bounce publish-stage items back to content review instead of
  // spawning a generative redo (there is nothing left to regenerate once
  // content already passed review; the reviewer wants the existing draft
  // changed, so it re-enters the content-review queue).
  if (kind === "publish") {
    const updated = transaction((nextDb) => {
      const row = nextDb.contentItems.find((item) => item.id === itemId);
      if (!row) return null;
      row.status = "需修改";
      row.reviewNote = note;
      row.updatedAt = new Date().toISOString();
      nextDb.reviewRecords.unshift(makeReviewRecord({ user, kind, record: row, decision, note, result: "需修改" }));
      return row;
    });
    auditLog({ userId: user.id, action: "review.revise", resourceType: kind, resourceId: itemId, projectId: record.projectId, detail: { note }, ip: req.socket.remoteAddress });
    sendJson(res, 200, { item: updated }, cors);
    return;
  }

  transaction((nextDb) => {
    const row = nextDb[collectionKey].find((item) => item.id === itemId);
    if (row) {
      row.status = "已废弃";
      row.updatedAt = new Date().toISOString();
      nextDb.reviewRecords.unshift(makeReviewRecord({ user, kind, record: row, decision, note, result: "已废弃并重新生成" }));
    }
  });
  const reviseJobType = kind === "topic" ? "topic.revise" : kind === "retro" ? "retro.revise" : "content.revise";
  const job = jobs.createJob({
    type: reviseJobType,
    projectId: record.projectId,
    payload: { originalId: itemId, note, userId: user.id, userName: user.name }
  });
  auditLog({ userId: user.id, action: "review.revise", resourceType: kind, resourceId: itemId, projectId: record.projectId, detail: { note, jobId: job.id }, ip: req.socket.remoteAddress });
  sendJson(res, 202, { jobId: job.id }, cors);
}

jobs.registerHandler("topic.revise", async (job) => {
  const { originalId, note } = job.payload;
  const db = readDatabase();
  const original = db.topics.find((item) => item.id === originalId);
  if (!original) throw new Error("原选题不存在");
  const project = db.projects.find((item) => item.id === original.projectId);
  const knowledge = db.knowledgeBase.filter((item) => item.projectId === original.projectId);
  const ai = await buildModelResult({
    taskType: "选题生成",
    input: {
      project,
      knowledge,
      count: 1,
      trigger: note,
      previousTopic: original,
      stageFocus: project?.stageFocus || project?.businessGoal || "咨询",
      goals: project?.businessGoals || [project?.businessGoal || "咨询"]
    }
  });
  const generated = (ai.output?.topics || [])[0] || {};
  const newTopic = {
    id: id("topic"),
    projectId: original.projectId,
    title: generated.title || original.title,
    targetUser: generated.targetUser || original.targetUser,
    goal: generated.goal || original.goal,
    platform: generated.platform || original.platform,
    painPoint: generated.painPoint || original.painPoint,
    hook: generated.hook || original.hook,
    cta: generated.cta || original.cta,
    priority: generated.priority || original.priority,
    status: gates.initialTopicStatus(db.settings),
    source: ai.source,
    revisionOf: originalId,
    revisionNote: note,
    createdAt: new Date().toISOString()
  };
  transaction((nextDb) => {
    nextDb.topics.unshift(newTopic);
    nextDb.aiCostLogs.unshift(costLogFromResult(original.projectId, ai));
  });
  return { newTopicId: newTopic.id };
});

jobs.registerHandler("content.revise", async (job) => {
  const { originalId, note } = job.payload;
  const db = readDatabase();
  const original = db.contentItems.find((item) => item.id === originalId);
  if (!original) throw new Error("原内容不存在");
  const { ai, risk, riskResult, workflow } = await runContentRevision({
    db, original, note, workflowRunId: job.id
  });
  const newContent = {
    id: id("content"),
    projectId: original.projectId,
    topicId: original.topicId,
    workflowId: original.workflowId,
    workflowRunId: workflow ? job.id : "",
    platform: original.platform,
    contentType: original.contentType,
    title: ai.output.title || original.title,
    body: ai.output.body || "",
    script: ai.output.script || "",
    coverText: ai.output.coverPrompt || ai.output.coverText || "",
    assetSuggestion: ai.output.assetSuggestion || "",
    source: ai.source,
    risk,
    status: gates.initialContentStatus(db.settings, { riskLevel: risk.level, source: ai.source }),
    revisionOf: originalId,
    revisionNote: note,
    reviewer: job.payload.userName || "",
    createdAt: new Date().toISOString()
  };
  transaction((nextDb) => {
    const publishRecord = applyPublishGate(nextDb.settings, newContent);
    nextDb.contentItems.unshift(newContent);
    if (publishRecord) nextDb.publishRecords.unshift(publishRecord);
    if (!workflow) {
      nextDb.aiCostLogs.unshift(costLogFromResult(original.projectId, ai));
      nextDb.aiCostLogs.unshift(costLogFromResult(original.projectId, riskResult));
    }
  });
  return { newContentId: newContent.id };
});

function buildRetroInput(workflowId, note) {
  const db = readDatabase();
  const workflow = db.workflows.find((item) => item.id === workflowId);
  if (!workflow) throw new Error("工作流不存在");
  const project = db.projects.find((item) => item.id === workflow.projectId);
  const sinceDate = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const snapshots = db.metricSnapshots.filter((item) => item.projectId === workflow.projectId && item.date >= sinceDate);
  const publishedContent = db.contentItems
    .filter((item) => item.projectId === workflow.projectId && item.status === "已发布")
    .map((item) => ({ id: item.id, title: item.title, platform: item.platform }));
  return { workflow, project, snapshots, publishedContent, note };
}

async function runRetroAnalysis({ workflow, project, snapshots, publishedContent, note, workflowRunId }) {
  const currentGoal = project?.shortTermGoal || "";
  const ai = await executeWorkflowNode({
    db: readDatabase(),
    workflow,
    workflowRunId,
    accountId: workflow.platformAccountIds?.[0] || workflow.platformAccounts?.[0]?.accountId || "",
    nodeKey: "retro",
    capability: "reasoning",
    taskType: "数据复盘",
    input: { project, snapshots, publishedContent, note: note || "", currentGoal, goalOptions: goalValues() }
  });
  const suggestion = ai.output.goalSuggestion || {};
  const report = {
    id: id("retro"),
    projectId: workflow.projectId,
    workflowId: workflow.id,
    summary: ai.output.summary || "",
    nextTopics: ai.output.nextTopics || [],
    stopDoing: ai.output.stopDoing || [],
    // 方向级建议：把闭环从"选题"收回到"方向"，由用户一键采纳。
    currentGoal,
    goalSuggestion: {
      action: suggestion.action === "调整" ? "调整" : "保持",
      recommendedGoal: suggestion.recommendedGoal || currentGoal,
      reason: suggestion.reason || ""
    },
    snapshotCount: snapshots.length,
    source: ai.source,
    status: "待审核",
    createdAt: new Date().toISOString()
  };
  return [report, ai];
}

jobs.registerHandler("retro.run", async (job) => {
  const { workflowId } = job.payload;
  const context = buildRetroInput(workflowId, "");
  validateWorkflowExecutionAccounts(readDatabase(), context.workflow);
  validateWorkflowExecutionCharacter(
    readDatabase(),
    context.workflow,
    context.workflow.platformAccountIds?.[0] || ""
  );
  const [report] = await runRetroAnalysis({ ...context, workflowRunId: job.id });
  const result = transaction((nextDb) => {
    report.status = gates.initialRetroStatus(nextDb.settings);
    // 复盘环节关闭时，报告自动确认并把建议选题转成新选题。
    let autoTopics = [];
    if (report.status === "已确认") {
      autoTopics = retroTopicsFromReport(nextDb.settings, report);
      autoTopics.forEach((topicItem) => nextDb.topics.unshift(topicItem));
    }
    nextDb.retroReports.unshift(report);
    const nextWorkflow = nextDb.workflows.find((item) => item.id === workflowId);
    if (nextWorkflow) {
      nextWorkflow.status = "已完成";
      nextWorkflow.steps = (nextWorkflow.steps || []).map((step) => ({ ...step, status: "完成" }));
      nextWorkflow.auditSummary = report.status === "已确认"
        ? `已生成数据复盘报告并自动确认，新增 ${autoTopics.length} 个选题。`
        : "已生成数据复盘报告，等待人工审核。";
      nextWorkflow.updatedAt = new Date().toISOString();
    }
    return { newTopicIds: autoTopics.map((item) => item.id) };
  });
  return { reportId: report.id, ...result };
});

jobs.registerHandler("retro.revise", async (job) => {
  const { originalId, note } = job.payload;
  const db = readDatabase();
  const original = db.retroReports.find((item) => item.id === originalId);
  if (!original) throw new Error("原复盘报告不存在");
  const context = buildRetroInput(original.workflowId, note);
  const [report] = await runRetroAnalysis({ ...context, workflowRunId: job.id });
  report.revisionOf = originalId;
  report.revisionNote = note;
  transaction((nextDb) => {
    nextDb.retroReports.unshift(report);
  });
  return { newReportId: report.id };
});

async function routeUsers(req, res, cors, user) {
  if (req.method === "GET") {
    const users = readDatabase().users.map(publicUser);
    sendJson(res, 200, { users }, cors);
    return;
  }

  if (req.method === "POST") {
    const body = await parseBody(req);
    const created = createUser({
      name: required(body.name, "name"),
      phone: required(body.phone, "phone"),
      password: required(body.password, "password"),
      role: body.role || "运营人员",
      status: body.status || "启用"
    });
    auditLog({ userId: user.id, action: "create", resourceType: "user", resourceId: created.id, detail: { phone: created.phone, role: created.role }, ip: req.socket.remoteAddress });
    sendJson(res, 201, { user: created }, cors);
    return;
  }

  notFound(res, cors);
}

async function routeUserDetail(req, res, cors, user, userId) {
  if (req.method === "PATCH") {
    const body = await parseBody(req);
    const updated = updateUser(userId, body);
    if (!updated) {
      notFound(res, cors);
      return;
    }
    auditLog({ userId: user.id, action: "update", resourceType: "user", resourceId: userId, detail: { role: body.role, status: body.status }, ip: req.socket.remoteAddress });
    sendJson(res, 200, { user: updated }, cors);
    return;
  }

  notFound(res, cors);
}

// ===== 数据回传接口（Ingest API） =====

function resolveIngestProject(req) {
  const raw = String(req.headers["x-ingest-key"] || "");
  if (!raw) return null;
  const prefix = raw.slice(0, 14);
  const db = readDatabase();
  const candidates = (db.ingestKeys || []).filter((k) => k.status === "启用" && k.prefix === prefix);
  const match = candidates.find((k) => verifyPassword(raw, k.keyHash));
  return match ? { key: match, projectId: match.projectId } : null;
}

function touchIngestKey(db, keyId) {
  const k = (db.ingestKeys || []).find((x) => x.id === keyId);
  if (k) k.lastUsedAt = new Date().toISOString();
}

function trackingProject(trackingId) {
  const db = readDatabase();
  return db.projects.find((project) => project.trackingId === trackingId || project.id === trackingId) || null;
}

function metricKey({ projectId, date, source, contentRef }) {
  return (item) => item.projectId === projectId && item.date === date && item.platform === source && (item.contentRef || "") === (contentRef || "");
}

function incrementMetric({ projectId, source, contentRef, increments }) {
  return transaction((db) => {
    db.metricSnapshots ||= [];
    const date = new Date().toISOString().slice(0, 10);
    const existing = db.metricSnapshots.find(metricKey({ projectId, date, source, contentRef }));
    const current = existing || {
      id: id("metric"),
      projectId,
      contentId: contentRef || "",
      contentRef: contentRef || "",
      platform: source,
      date,
      metrics: { views: 0, likes: 0, comments: 0, leads: 0, visits: 0, pv: 0, orders: 0, revenue: 0 },
      source: "auto",
      createdAt: new Date().toISOString()
    };
    current.metrics ||= {};
    Object.entries(increments).forEach(([key, value]) => {
      current.metrics[key] = Number(current.metrics[key] || 0) + Number(value || 0);
    });
    current.source = "auto";
    current.updatedAt = new Date().toISOString();
    if (!existing) db.metricSnapshots.unshift(current);
    return current;
  });
}

function sendCollectScript(req, res, url) {
  const tid = String(url.searchParams.get("tid") || "");
  const script = `
(function(){
  var tid=${JSON.stringify(tid)};
  if(!tid) return;
  var scriptUrl=document.currentScript&&document.currentScript.src?new URL(document.currentScript.src):new URL("/api/collect.js", location.origin);
  var endpoint=scriptUrl.href.replace(/\\/api\\/collect\\.js.*$/, "/api/collect/event");
  var day=new Date().toISOString().slice(0,10);
  var sidKey="ops_collect_sid_"+tid;
  var dayKey="ops_collect_seen_"+tid+"_"+day;
  var sid=localStorage.getItem(sidKey);
  if(!sid){sid=Date.now().toString(36)+Math.random().toString(36).slice(2);localStorage.setItem(sidKey,sid);}
  var firstVisitToday=!localStorage.getItem(dayKey);
  if(firstVisitToday) localStorage.setItem(dayKey,"1");
  function send(event, extra){
    var payload=Object.assign({trackingId:tid,event:event,url:location.href,path:location.pathname,referrer:document.referrer,sessionId:sid,title:document.title},extra||{});
    var body=JSON.stringify(payload);
    if(navigator.sendBeacon){navigator.sendBeacon(endpoint,new Blob([body],{type:"text/plain"}));return;}
    fetch(endpoint,{method:"POST",headers:{"Content-Type":"text/plain"},body:body,keepalive:true}).catch(function(){});
  }
  send("pageview",{firstVisit:firstVisitToday});
  document.addEventListener("click",function(e){
    var target=e.target.closest("[data-ops-event]");
    if(target) send(target.getAttribute("data-ops-event")||"click",{label:target.getAttribute("data-ops-label")||target.textContent.trim().slice(0,60)});
  },true);
  document.addEventListener("submit",function(e){
    var form=e.target;
    if(!form.matches("[data-ops-lead]")) return;
    var fd=new FormData(form);
    send("lead",{demand:fd.get("demand")||fd.get("message")||fd.get("需求")||"官网表单提交",contact:fd.get("contact")||fd.get("phone")||fd.get("mobile")||fd.get("微信")||"",sourcePlatform:"官网表单",externalId:form.getAttribute("data-ops-external-id")||""});
  },true);
  window.opsTrack=function(event, extra){send(event, extra||{});};
})();`;
  res.writeHead(200, {
    "Content-Type": "application/javascript; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(script);
}

async function routeCollectEvent(req, res) {
  const cors = createCorsHeaders("*");
  const body = await parseBody(req, 128 * 1024);
  const project = trackingProject(String(body.trackingId || ""));
  if (!project) {
    sendJson(res, 404, { ok: false }, cors);
    return;
  }
  const event = String(body.event || "pageview");
  const source = String(body.source || "官网自动采集");
  const contentRef = String(body.contentRef || body.path || "");
  let metric = null;
  if (event === "pageview") {
    metric = incrementMetric({ projectId: project.id, source, contentRef, increments: { pv: 1, visits: body.firstVisit ? 1 : 0, views: 1 } });
  } else if (event === "lead") {
    metric = incrementMetric({ projectId: project.id, source, contentRef, increments: { leads: 1 } });
    if (body.demand || body.contact) {
      transaction((db) => {
        const externalId = body.externalId || `${body.sessionId || ""}:${Date.now()}`;
        if (body.externalId && db.leads.some((lead) => lead.projectId === project.id && lead.externalId === externalId)) return;
        const lead = createCollectionItem("leads", project.id, {
          sourcePlatform: body.sourcePlatform || "官网表单",
          leadType: "个人",
          demand: body.demand || "官网表单提交",
          contact: body.contact || "",
          notes: `自动采集：${body.url || ""}`
        }, { name: "自动采集" });
        lead.externalId = externalId;
        db.leads.unshift(lead);
      });
    }
  } else {
    metric = incrementMetric({ projectId: project.id, source, contentRef, increments: { views: 1 } });
  }
  sendJson(res, 202, { ok: true, id: metric?.id || "" }, cors);
}

async function routeIngestMetrics(req, res, cors) {
  const resolved = resolveIngestProject(req);
  if (!resolved) { sendJson(res, 401, { error: "接口密钥无效" }, cors); return; }
  const body = await parseBody(req);
  const date = String(body.date || new Date().toISOString().slice(0, 10));
  const source = String(body.source || "官网");
  const contentRef = String(body.contentRef || "");
  const metrics = {
    views: Number(body.views || 0),
    likes: Number(body.likes || 0),
    comments: Number(body.comments || 0),
    leads: Number(body.leads || 0),
    visits: Number(body.visits || 0),
    pv: Number(body.pv || 0),
    orders: Number(body.orders || 0),
    revenue: Number(body.revenue || 0)
  };
  const item = transaction((db) => {
    // 幂等 upsert：同一 项目+日期+来源+内容 覆盖，网站可重发当天累计值。
    const existing = db.metricSnapshots.find((s) => s.projectId === resolved.projectId && s.date === date && s.platform === source && (s.contentRef || "") === contentRef);
    if (existing) {
      existing.metrics = metrics;
      existing.source = "ingest";
      existing.updatedAt = new Date().toISOString();
      touchIngestKey(db, resolved.key.id);
      return existing;
    }
    const created = { id: id("metric"), projectId: resolved.projectId, contentId: contentRef, contentRef, platform: source, date, metrics, source: "ingest", createdAt: new Date().toISOString() };
    db.metricSnapshots.unshift(created);
    touchIngestKey(db, resolved.key.id);
    return created;
  });
  auditLog({ userId: "ingest", action: "ingest.metrics", resourceType: "metric", resourceId: item.id, projectId: resolved.projectId, ip: req.socket.remoteAddress });
  sendJson(res, 201, { ok: true, id: item.id }, cors);
}

async function routeIngestLeads(req, res, cors) {
  const resolved = resolveIngestProject(req);
  if (!resolved) { sendJson(res, 401, { error: "接口密钥无效" }, cors); return; }
  const body = await parseBody(req);
  if (!body.demand) { sendJson(res, 400, { error: "缺少 demand" }, cors); return; }
  const item = transaction((db) => {
    if (body.externalId) {
      const dup = db.leads.find((l) => l.projectId === resolved.projectId && l.externalId === body.externalId);
      if (dup) { touchIngestKey(db, resolved.key.id); return dup; }
    }
    const created = createCollectionItem("leads", resolved.projectId, {
      sourcePlatform: body.sourcePlatform || "官网表单",
      leadType: body.leadType || "个人",
      demand: body.demand,
      contact: body.contact || "",
      notes: body.notes || ""
    }, { name: "网站回传" });
    created.externalId = body.externalId || "";
    db.leads.unshift(created);
    touchIngestKey(db, resolved.key.id);
    return created;
  });
  auditLog({ userId: "ingest", action: "ingest.lead", resourceType: "lead", resourceId: item.id, projectId: resolved.projectId, ip: req.socket.remoteAddress });
  sendJson(res, 201, { ok: true, id: item.id }, cors);
}

async function routeIngestKeys(req, res, cors, user, projectId) {
  if (!requireRole(user, ROLES.SUPER_ADMIN)) {
    forbidden(res, cors, user, "ingestKey:manage", "ingestKey", projectId, req.socket.remoteAddress);
    return;
  }
  if (req.method === "GET") {
    const keys = (readDatabase().ingestKeys || [])
      .filter((k) => k.projectId === projectId)
      .map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, status: k.status, lastUsedAt: k.lastUsedAt, createdAt: k.createdAt }));
    sendJson(res, 200, { ingestKeys: keys }, cors);
    return;
  }
  if (req.method === "POST") {
    const body = await parseBody(req);
    const raw = `ik_live_${crypto.randomBytes(24).toString("hex")}`;
    const prefix = raw.slice(0, 14);
    const record = transaction((db) => {
      const item = { id: id("ik"), projectId, name: body.name || "未命名密钥", prefix, keyHash: hashPassword(raw), status: "启用", lastUsedAt: null, createdAt: new Date().toISOString() };
      db.ingestKeys.unshift(item);
      return item;
    });
    auditLog({ userId: user.id, action: "create", resourceType: "ingestKey", resourceId: record.id, projectId, ip: req.socket.remoteAddress });
    // 明文密钥只在生成时返回一次，之后只存哈希。
    sendJson(res, 201, { key: raw, id: record.id, prefix, name: record.name }, cors);
    return;
  }
  notFound(res, cors);
}

async function routeIngestKeyDelete(req, res, cors, user, projectId, keyId) {
  if (!requireRole(user, ROLES.SUPER_ADMIN)) {
    forbidden(res, cors, user, "ingestKey:delete", "ingestKey", projectId, req.socket.remoteAddress);
    return;
  }
  const removed = transaction((db) => {
    const before = db.ingestKeys.length;
    db.ingestKeys = db.ingestKeys.filter((k) => !(k.id === keyId && k.projectId === projectId));
    return db.ingestKeys.length < before;
  });
  if (!removed) { notFound(res, cors); return; }
  auditLog({ userId: user.id, action: "delete", resourceType: "ingestKey", resourceId: keyId, projectId, ip: req.socket.remoteAddress });
  sendJson(res, 200, { ok: true }, cors);
}

function createCollectionItem(collection, projectId, body, user, database) {
  const now = new Date().toISOString();
  if (collection === "knowledge") {
    return { id: id("kb"), projectId, category: body.category || "项目介绍", title: required(body.title, "title"), content: required(body.content, "content"), version: 1, status: "启用", updatedAt: now };
  }
  if (collection === "topics") {
    return { id: id("topic"), projectId, title: required(body.title, "title"), targetUser: body.targetUser || "", goal: body.goal || "咨询", platform: body.platform || "小红书", painPoint: body.painPoint || "", hook: body.hook || "", cta: body.cta || "", priority: body.priority || "中", status: body.status || "备选", source: "real", createdAt: now };
  }
  if (collection === "contents") {
    return {
      id: id("content"),
      projectId,
      topicId: body.topicId || "",
      workflowId: body.workflowId || "",
      platform: body.platform || "小红书",
      contentType: body.contentType || "图文笔记",
      agent: body.agent || "",
      focus: body.focus || "",
      title: required(body.title, "title"),
      body: body.body || "",
      script: body.script || "",
      coverText: body.coverText || "",
      storyboard: body.storyboard || "",
      coverPrompt: body.coverPrompt || "",
      risk: body.risk || { level: "待审核", summary: "已进入人工审核队列", hits: [], checks: [] },
      status: body.status || "待审核",
      source: "real",
      reviewer: body.reviewer || user.name,
      createdAt: now
    };
  }
  if (collection === "leads") {
    return { id: id("lead"), projectId, sourcePlatform: body.sourcePlatform || "", leadType: body.leadType || "个人", demand: required(body.demand, "demand"), contact: body.contact || "", status: body.status || "新线索", owner: body.owner || user.name, notes: body.notes || "", createdAt: now };
  }
  if (collection === "assets") {
    return { id: id("asset"), projectId, assetType: body.assetType || "文档", title: required(body.title, "title"), category: body.category || "项目素材", usageRight: body.usageRight || "内部使用", isPublic: Boolean(body.isPublic), tags: body.tags || "", uploadedBy: user.name, createdAt: now };
  }
  if (collection === "materials") {
    return { id: id("material"), projectId, workflowId: body.workflowId || "", workflowRunId: body.workflowRunId || "", topicId: body.topicId || "", topicTitle: body.topicTitle || "", package: body.package || {}, source: body.source || "manual", status: body.status || "等待素材审核", createdAt: now, updatedAt: now };
  }
  if (collection === "source-documents") {
    return { id: id("srcdoc"), projectId, title: required(body.title, "title"), fileType: body.fileType || "text", source: body.source || "manual", rawText: required(body.rawText, "rawText"), version: Number(body.version || 1), processingStatus: body.processingStatus || "未整理", createdBy: user.id, createdAt: now };
  }
  if (collection === "pending-knowledge") {
    return normalizeKnowledgeCards([body], { projectId, sourceDocumentId: body.sourceDocumentId || "", fallbackCategory: body.category || "项目介绍" })[0];
  }
  if (collection === "exceptions") {
    return { id: id("ex"), projectId, workflowId: body.workflowId || "", workflowRunId: body.workflowRunId || "", node: body.node || "", type: body.type || "人工记录", error: body.error || "", retryCount: Number(body.retryCount || 0), recoverable: body.recoverable !== false, status: body.status || "待处理", createdAt: now, updatedAt: now };
  }
  if (collection === "costs") {
    return { id: id("cost"), projectId, taskType: body.taskType || "手动记录", modelName: body.modelName || "unknown", tokens: Number(body.tokens || 0), cost: Number(body.cost || 0), createdAt: now };
  }
  if (collection === "workflows") {
    const targetPlatforms = Array.isArray(body.targetPlatforms) ? body.targetPlatforms : ["小红书", "抖音", "视频号"];
    const legacyPlatformAccounts = (Array.isArray(body.platformAccounts)
      ? body.platformAccounts.map((account) => ({
          ...account,
          contentType: account.contentType || DEFAULT_CONTENT_TYPES[account.platform] || "图文文章"
        }))
      : targetPlatforms.map((platform) => ({
          platform,
          accountName: body[`${platform}Account`] || `${platform}人工发布账号`,
          contentType: body[`${platform}ContentType`] || DEFAULT_CONTENT_TYPES[platform] || "图文文章",
          authStatus: "未授权",
          publishMode: "人工发布"
        })));
    const resolvedAccounts = resolveWorkflowAccounts(
      database || readDatabase(),
      projectId,
      Array.isArray(body.platformAccountIds) ? body.platformAccountIds : undefined,
      legacyPlatformAccounts
    );
    const platformAccounts = resolvedAccounts.platformAccounts.map((account) => ({
      ...account,
      contentType: account.contentType || account.contentTypes?.[0] || DEFAULT_CONTENT_TYPES[account.platform] || "内容"
    }));
    const characterSelection = body.characterId
      ? resolveWorkflowCharacterSelection(database || readDatabase(), {
          id: "workflow-create",
          projectId,
          platformAccountIds: resolvedAccounts.platformAccountIds,
          targetPlatforms,
          characterId: body.characterId
        })
      : null;
    const workflowItem = {
      id: id("workflow"),
      projectId,
      name: required(body.name, "name"),
      type: body.type === "数据复盘" ? "数据复盘" : "内容生成",
      purpose: body.purpose || "日常内容运营",
      runMode: body.runMode || "半自动",
      description: body.description || "",
      tags: body.tags || "",
      version: 1,
      trigger: body.trigger || "手动运行",
      triggerConfig: {
        triggerType: body.triggerType || "手动触发",
        schedule: body.schedule || body.trigger || "手动运行",
        eventType: body.eventType || "",
        dataCondition: body.dataCondition || ""
      },
      topicCount: Number(body.topicCount || 3),
      finalTopicCount: Number(body.finalTopicCount || body.topicCount || 3),
      // 明确勾选的选题（优先于 topicCount）。
      topicIds: Array.isArray(body.topicIds) ? body.topicIds.filter(Boolean) : [],
      topicConfig: {
        sources: Array.isArray(body.topicSources) ? body.topicSources : [body.topicSource || "从选题中心人工选择"],
        candidateCount: Number(body.candidateCount || body.topicCount || 10),
        finalCount: Number(body.finalTopicCount || body.topicCount || 3),
        avoidDuplicate: body.avoidDuplicate !== false,
        duplicateRange: body.duplicateRange || "最近90天",
        minRelevance: Number(body.minRelevance || 70),
        minTrust: Number(body.minTrust || 70),
        mustMatchKnowledge: body.mustMatchKnowledge !== false,
        mustMatchForbiddenRules: true
      },
      materialConfig: {
        sources: Array.isArray(body.materialSources) ? body.materialSources : ["项目正式知识库", "素材库", "人工补充"],
        requireFactCheck: body.requireFactCheck !== false,
        allowSearch: body.allowSearch === true,
        aiExecutionMode: body.materialAiExecutionMode || "使用项目默认AI"
      },
      contentConfig: {
        aiExecutionMode: body.contentAiExecutionMode || "按平台Agent",
        outputCompleteness: "接近发布状态",
        platformAdaptation: true
      },
      reviewConfig: {
        topic: body.reviewTopic !== false,
        material: body.reviewMaterial !== false,
        content: body.reviewContent !== false,
        timeoutPolicy: body.reviewTimeoutPolicy || "提醒管理员"
      },
      publishConfig: {
        mode: body.publishMode || "等待人工发布",
        allowAutoPublish: body.allowAutoPublish === true,
        draftOnlyWhenNoApi: true
      },
      exceptionConfig: {
        autoRetry: body.autoRetry === true,
        maxRetries: Number(body.maxRetries || 1),
        retryIntervalMinutes: Number(body.retryIntervalMinutes || 10),
        fallbackModel: body.fallbackModel === true,
        notifyAdmin: body.notifyAdmin !== false
      },
      nodeAiConfig: {
        topic: { executionMode: body.topicAiExecutionMode || "使用项目默认AI", agentId: body.topicAgentId || "", modelId: body.topicModelId || "", ...(body.nodeAiConfig?.topic || {}) },
        material: { executionMode: body.materialAiExecutionMode || "使用项目默认AI", agentId: body.materialAgentId || "", modelId: body.materialModelId || "", ...(body.nodeAiConfig?.material || {}) },
        content: { executionMode: body.contentAiExecutionMode || "按平台Agent", agentId: body.contentAgentId || "", modelId: body.contentModelId || "", ...(body.nodeAiConfig?.content || {}) },
        review: { executionMode: body.reviewAiExecutionMode || "内容审核Agent", agentId: body.reviewAgentId || "", modelId: body.reviewModelId || "", ...(body.nodeAiConfig?.review || {}) },
        retro: { executionMode: body.retroAiExecutionMode || "数据复盘Agent", agentId: body.retroAgentId || "", modelId: body.retroModelId || "", ...(body.nodeAiConfig?.retro || {}) },
        ...Object.fromEntries(M3_WORKFLOW_NODES.flatMap((nodeType) => (
          body.nodeAiConfig?.[nodeType] ? [[nodeType, structuredClone(body.nodeAiConfig[nodeType])]] : []
        )))
      },
      targetPlatforms,
      platformAccountIds: resolvedAccounts.platformAccountIds,
      platformAccounts,
      ...(characterSelection || {}),
      steps: ["基础信息", "平台账号", "选题配置", "选题审核", "素材整理", "素材审核", "成品生成", "成品审核", "发布任务", "数据复盘"].map((name) => ({ name, status: "等待" })),
      status: "待运行",
      ownerId: user.id,
      generatedTopicIds: [],
      materialPackIds: [],
      generatedContentIds: [],
      auditSummary: "",
      ...(Object.hasOwn(body, "m3") ? { m3: structuredClone(body.m3) } : {}),
      createdAt: now,
      updatedAt: now
    };
    if (workflowItem.m3) {
      Object.assign(workflowItem, normalizeM3WorkflowConfiguration(database || readDatabase(), workflowItem, { production: true }));
      validateM3WorkflowActorAccount(database || readDatabase(), workflowItem, user);
      workflowItem.status = workflowItem.m3.enabled ? "active" : workflowItem.status;
    }
    return workflowItem;
  }
  if (collection === "metrics") {
    return {
      id: id("metric"),
      projectId,
      contentId: body.contentId || body.contentRef || "",
      contentRef: body.contentRef || "",
      platform: body.platform || body.source || "小红书",
      date: body.date || now.slice(0, 10),
      metrics: {
        views: Number(body.views || body.metrics?.views || 0),
        likes: Number(body.likes || body.metrics?.likes || 0),
        comments: Number(body.comments || body.metrics?.comments || 0),
        leads: Number(body.leads || body.metrics?.leads || 0),
        visits: Number(body.visits || body.metrics?.visits || 0),
        pv: Number(body.pv || body.metrics?.pv || 0),
        orders: Number(body.orders || body.metrics?.orders || 0),
        revenue: Number(body.revenue || body.metrics?.revenue || 0)
      },
      source: body.source === "ingest" ? "ingest" : "manual",
      createdAt: now
    };
  }
  throw new Error("Unsupported collection");
}

function collectionToDbKey(collection) {
  return {
    knowledge: "knowledgeBase",
    topics: "topics",
    contents: "contentItems",
    leads: "leads",
    assets: "assets",
    costs: "aiCostLogs",
    workflows: "workflows",
    metrics: "metricSnapshots",
    materials: "materialPacks",
    "source-documents": "sourceDocuments",
    "pending-knowledge": "pendingKnowledgeItems",
    exceptions: "exceptionTasks"
  }[collection];
}

function patchCollectionItem(collection, row, body) {
  const fields = {
    knowledge: ["category", "title", "content", "version", "status"],
    topics: ["title", "targetUser", "goal", "platform", "painPoint", "hook", "cta", "priority", "status"],
    contents: ["platform", "contentType", "agent", "focus", "title", "body", "script", "coverText", "storyboard", "coverPrompt", "risk", "status", "reviewer"],
    leads: ["sourcePlatform", "leadType", "demand", "contact", "status", "owner", "notes"],
    assets: ["assetType", "title", "category", "usageRight", "isPublic", "tags"],
    costs: ["taskType", "modelName", "tokens", "cost"],
    workflows: ["name", "type", "purpose", "runMode", "description", "tags", "trigger", "triggerConfig", "topicCount", "finalTopicCount", "topicIds", "topicConfig", "materialConfig", "contentConfig", "reviewConfig", "publishConfig", "exceptionConfig", "nodeAiConfig", "targetPlatforms", "platformAccountIds", "platformAccounts", "characterId", "characterSnapshot", "m3", "status"],
    metrics: ["platform", "date", "metrics"],
    materials: ["package", "status", "reviewNote"],
    "pending-knowledge": ["title", "category", "categoryLevel1", "categoryLevel2", "knowledgeType", "question", "answer", "summary", "keywords", "tags", "riskLevel", "importance", "allowRewrite", "allowExpand", "mustQuoteOriginal", "status", "reviewStatus"],
    exceptions: ["status", "handler", "note", "retryCount"]
  }[collection] || [];
  updateFields(row, body, fields);
}

function updateFields(target, source, fields) {
  fields.forEach((field) => {
    if (source[field] !== undefined) target[field] = source[field];
  });
}

function sendBackendHome(res, headers = {}) {
  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>运营中台后端 API</title>
    <style>
      body { margin: 0; background: #f5f7fa; color: #182029; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
      main { max-width: 880px; margin: 56px auto; padding: 0 24px; }
      section { background: #fff; border: 1px solid #dde5ea; border-radius: 10px; padding: 28px; box-shadow: 0 14px 40px rgba(32, 45, 57, 0.08); }
      h1 { margin: 0 0 10px; font-size: 28px; }
      p { color: #687484; line-height: 1.7; }
      .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-top: 22px; }
      a { display: block; border-radius: 8px; padding: 14px; background: #e8f2f0; color: #075f58; text-decoration: none; font-weight: 700; }
      code { background: #f1f4f7; border-radius: 6px; padding: 3px 6px; }
      @media (max-width: 720px) { .grid { grid-template-columns: 1fr; } main { margin: 24px auto; } }
    </style>
  </head>
  <body>
    <main>
      <section>
        <h1>运营中台后端 API 正在运行</h1>
        <p>这是后端接口服务。正式操作页面请打开当前部署路径下的前端工作台；本地开发时也可以单独启动 <code>npm run start</code>。</p>
        <div class="grid">
          <a href="./api/health">查看健康检查</a>
          <a href="./">打开前端工作台</a>
          <a href="./admin">打开管理员后台</a>
        </div>
      </section>
    </main>
  </body>
</html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(html);
}

function sendAdminPage(res, headers = {}) {
  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>管理员后台</title>
    <style>
      :root { --bg:#f5f7fa; --panel:#fff; --text:#182029; --muted:#687484; --line:#dde5ea; --accent:#087f74; --danger:#b23b3b; --gold:#b7822d; }
      * { box-sizing: border-box; }
      body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; }
      header { position:sticky; top:0; z-index:2; background:#111a22; color:#fff; padding:18px 28px; display:flex; justify-content:space-between; align-items:center; gap:16px; }
      header p { margin:4px 0 0; color:#9fb0bd; }
      main { padding:24px; max-width:1280px; margin:0 auto; }
      .grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; align-items:start; }
      .cards { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:12px; margin-bottom:16px; }
      section,.card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:18px; box-shadow:0 14px 40px rgba(32,45,57,.07); }
      h1,h2,h3,p { margin:0; }
      h1 { font-size:24px; }
      h2 { font-size:18px; margin-bottom:14px; }
      .muted,.small { color:var(--muted); }
      .small { font-size:13px; }
      form { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
      label { display:grid; gap:6px; font-size:13px; color:var(--muted); }
      input,select { width:100%; border:1px solid var(--line); border-radius:8px; padding:10px 12px; font:inherit; color:var(--text); background:#fff; }
      button { border:0; border-radius:8px; min-height:40px; padding:10px 14px; font:inherit; cursor:pointer; }
      .primary { background:var(--accent); color:#fff; }
      .ghost { background:#f1f4f7; color:var(--text); }
      .danger { background:#fae8e8; color:var(--danger); }
      .wide { grid-column:1/-1; }
      .row { display:flex; align-items:center; justify-content:space-between; gap:10px; }
      .tag { display:inline-flex; border-radius:999px; padding:5px 9px; background:#f1f4f7; color:var(--muted); font-size:12px; }
      .tag.green { color:#075f58; background:#e8f2f0; }
      .tag.gold { color:#8a5b16; background:#fff4dc; }
      .tag.red { color:var(--danger); background:#fae8e8; }
      table { width:100%; border-collapse:collapse; font-size:14px; }
      th,td { border-bottom:1px solid var(--line); padding:10px; text-align:left; vertical-align:top; }
      th { color:var(--muted); font-weight:600; }
      .hidden { display:none !important; }
      .stack { display:grid; gap:12px; }
      .toolbar { display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:12px; }
      @media (max-width:900px){ header,.row,.toolbar{align-items:flex-start; flex-direction:column;} .grid,.cards,form{grid-template-columns:1fr;} }
    </style>
  </head>
  <body>
    <header>
      <div>
        <h1>管理员后台</h1>
        <p>后端独立管理页 · 用户、API 开关、模型路由、审计日志</p>
      </div>
      <div class="row">
        <span id="status" class="tag gold">未登录</span>
        <a style="color:#fff" href="./">后端首页</a>
        <a style="color:#fff" href="./">前端工作台</a>
      </div>
    </header>
    <main>
      <section id="loginPanel">
        <h2>登录</h2>
        <form id="loginForm">
          <label>账号<input name="phone" placeholder="admin" required /></label>
          <label>密码<input name="password" type="password" required /></label>
          <button class="primary wide" type="submit">登录管理员后台</button>
        </form>
      </section>

      <div id="adminPanel" class="hidden">
        <div class="cards">
          <div class="card"><p class="small">项目</p><h2 id="projectCount">0</h2></div>
          <div class="card"><p class="small">用户</p><h2 id="userCount">0</h2></div>
          <div class="card"><p class="small">模型路由</p><h2 id="routeCount">0</h2></div>
          <div class="card"><p class="small">审计日志</p><h2 id="auditCount">0</h2></div>
        </div>

        <div class="grid">
          <section>
            <div class="toolbar"><h2>用户管理</h2><button class="ghost" id="refreshBtn" type="button">刷新</button></div>
            <form id="userForm">
              <label>姓名<input name="name" required placeholder="运营同学" /></label>
              <label>账号/手机号<input name="phone" required placeholder="operator01" /></label>
              <label>初始密码<input name="password" required value="123456" /></label>
              <label>角色<select name="role"><option>运营人员</option><option>审核人员</option><option>超级管理员</option></select></label>
              <button class="primary wide" type="submit">创建账号</button>
            </form>
            <div style="overflow:auto; margin-top:14px"><table><thead><tr><th>姓名</th><th>账号</th><th>角色</th><th>状态</th><th>操作</th></tr></thead><tbody id="usersBody"></tbody></table></div>
          </section>

          <section>
            <h2>API 与模型开关</h2>
            <form id="settingsForm">
              <label>API 模式<select name="apiMode"><option value="real">真实 AI</option></select></label>
              <label>当前供应商<select name="activeProvider"><option value="deepseek">DeepSeek</option><option value="doubao">豆包</option><option value="openai">OpenAI</option></select></label>
              <label>OpenAI Base URL<input name="openaiBaseUrl" /></label>
              <label>DeepSeek Base URL<input name="deepseekBaseUrl" /></label>
              <label>豆包 Base URL<input name="doubaoBaseUrl" placeholder="https://ark.cn-beijing.volces.com/api/v3" /></label>
              <div class="wide stack">
                <p class="small">API Key 不在网页保存。请在启动后端前通过环境变量配置：OpenAI 用 <code>OPENAI_API_KEY</code>，DeepSeek 用 <code>DEEPSEEK_API_KEY</code>，豆包用 <code>DOUBAO_API_KEY</code>。</p>
                <div id="keyStatus"></div>
              </div>
              <label><input name="markdownImport" type="checkbox" /> 允许 Markdown 导入</label>
              <label><input name="realAiGateway" type="checkbox" /> 启用真实 AI 网关</label>
              <label><input name="auditLog" type="checkbox" /> 启用审计日志</label>
              <div class="wide" style="border-top:1px solid var(--line); margin-top:6px; padding-top:10px">
                <p class="small" style="margin-bottom:8px"><strong>审核流转开关</strong>（关掉的环节 AI 产出后自动流转，不进审核队列；高风险内容始终强制人工）</p>
                <label><input name="autoMode" type="checkbox" /> <strong>全自动模式</strong>（打开后所有环节自动流转）</label>
                <label><input name="gateTopic" type="checkbox" /> 选题需人工审核</label>
                <label><input name="gateMaterial" type="checkbox" /> 素材需人工审核</label>
                <label><input name="gateContent" type="checkbox" /> 内容需人工审核</label>
                <label><input name="gatePublish" type="checkbox" /> 发布需人工确认</label>
                <label><input name="gateRetro" type="checkbox" /> 复盘需人工审核</label>
              </div>
              <button class="primary wide" type="submit">保存开关</button>
            </form>
          </section>
        </div>

        <section style="margin-top:16px">
          <div class="toolbar"><h2>项目管理</h2><button class="ghost" id="refreshProjectsBtn" type="button">刷新</button></div>
          <form id="projectForm">
            <label>项目名称<input name="name" required placeholder="例如：AI 面试陪练" /></label>
            <label>项目类型<input name="type" value="服务平台" /></label>
            <label>目标客户<input name="targetUsers" placeholder="目标用户" /></label>
            <label>阶段重点<input name="stageFocus" value="咨询" /></label>
            <label class="wide">禁止表达<input name="forbiddenWords" value="包过、保证、最低价、官方指定" /></label>
            <button class="primary wide" type="submit">新建项目</button>
          </form>
          <div style="overflow:auto; margin-top:14px"><table><thead><tr><th>项目</th><th>类型</th><th>状态</th><th>成员</th><th>操作</th></tr></thead><tbody id="projectsBody"></tbody></table></div>
        </section>

        <div class="grid" style="margin-top:16px">
          <section>
            <h2>模型路由</h2>
            <div style="overflow:auto"><table><thead><tr><th>任务</th><th>模型</th><th>供应商</th><th>策略</th><th>成本</th></tr></thead><tbody id="routesBody"></tbody></table></div>
          </section>
          <section>
            <h2>审计日志</h2>
            <div style="overflow:auto; max-height:420px"><table><thead><tr><th>时间</th><th>动作</th><th>资源</th><th>用户</th></tr></thead><tbody id="auditsBody"></tbody></table></div>
          </section>
        </div>

        <section style="margin-top:16px">
          <div class="toolbar"><div><h2>AI 模型目录</h2><p class="small">这里只登记模型身份和能力；API Key 始终由服务器环境变量管理。</p></div></div>
          <form id="modelCatalogForm">
            <label>供应商<select name="provider"><option value="deepseek">DeepSeek</option><option value="doubao">豆包/火山</option><option value="openai">OpenAI</option></select></label>
            <label>模型 ID<input name="modelName" required placeholder="例如 deepseek-chat" /></label>
            <label>显示名称<input name="displayName" required placeholder="例如 DeepSeek Chat" /></label>
            <label>状态<select name="status"><option value="enabled">启用</option><option value="disabled">停用</option></select></label>
            <div class="wide row" style="justify-content:flex-start; flex-wrap:wrap">
              <label><input type="checkbox" name="capabilities" value="text_generation" checked /> 文本生成</label>
              <label><input type="checkbox" name="capabilities" value="reasoning" /> 推理策划</label>
              <label><input type="checkbox" name="capabilities" value="vision" /> 视觉理解</label>
              <label><input type="checkbox" name="capabilities" value="image_generation" /> 图片生成</label>
              <label><input type="checkbox" name="capabilities" value="video_generation" /> 视频生成</label>
              <label><input type="checkbox" name="capabilities" value="review" /> 内容审核</label>
            </div>
            <button class="primary wide" type="submit">新增模型</button>
          </form>
          <div style="overflow:auto; margin-top:14px"><table><thead><tr><th>名称</th><th>供应商</th><th>模型 ID</th><th>能力</th><th>状态</th><th>操作</th></tr></thead><tbody id="modelsBody"></tbody></table></div>
        </section>
      </div>
    </main>
    <script>
      var token = localStorage.getItem("opsAdminToken") || "";
      var state = {};
      var apiBase = location.pathname.startsWith("/operation/") ? "/operation" : "";
      function el(id){ return document.getElementById(id); }
      function esc(v){ return String(v == null ? "" : v).replace(/[&<>"']/g, function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[c]; }); }
      async function api(path, options){
        options = options || {};
        var res = await fetch(apiBase + path, { method: options.method || "GET", headers: Object.assign({ "Content-Type":"application/json" }, token ? { Authorization:"Bearer " + token } : {}), body: options.body ? JSON.stringify(options.body) : undefined });
        var data = await res.json();
        if (!res.ok) throw new Error(data.error || res.statusText);
        return data;
      }
      async function load(){
        var data = await api("/api/bootstrap");
        state = data;
        el("loginPanel").classList.add("hidden");
        el("adminPanel").classList.remove("hidden");
        el("status").textContent = "已登录：" + data.user.name;
        el("status").className = "tag green";
        render();
      }
      function render(){
        el("projectCount").textContent = (state.projects || []).length;
        el("userCount").textContent = (state.users || []).length;
        el("routeCount").textContent = (state.modelRoutes || []).length;
        el("auditCount").textContent = (state.auditLogs || []).length;
        el("usersBody").innerHTML = (state.users || []).map(function(u){
          return "<tr><td>"+esc(u.name)+"</td><td>"+esc(u.phone)+"</td><td>"+esc(u.role)+"</td><td><span class='tag "+(u.status==="启用"?"green":"red")+"'>"+esc(u.status)+"</span></td><td><button class='ghost' onclick='toggleUser(\\\""+u.id+"\\\",\\\""+(u.status==="启用"?"停用":"启用")+"\\\")'>"+(u.status==="启用"?"停用":"启用")+"</button></td></tr>";
        }).join("");
        el("routesBody").innerHTML = (state.modelRoutes || []).map(function(r){
          return "<tr><td>"+esc(r.taskType)+"</td><td>"+esc(r.modelName)+"</td><td>"+esc(r.provider || (state.settings && state.settings.activeProvider) || "doubao")+"</td><td>"+esc(r.policy)+"</td><td>¥"+Number(r.unitCost || 0).toFixed(3)+"</td></tr>";
        }).join("");
        el("auditsBody").innerHTML = (state.auditLogs || []).map(function(a){
          return "<tr><td>"+esc(a.createdAt)+"</td><td>"+esc(a.action)+"</td><td>"+esc(a.resourceType)+"</td><td>"+esc(a.userId)+"</td></tr>";
        }).join("");
        var s = state.settings || {};
        var p = s.providers || {};
        var f = s.featureFlags || {};
        var form = el("settingsForm");
        form.apiMode.value = "real";
        form.activeProvider.value = ["openai","deepseek","doubao"].includes(s.activeProvider) ? s.activeProvider : "deepseek";
        form.openaiBaseUrl.value = (p.openai && p.openai.baseUrl) || "";
        form.deepseekBaseUrl.value = (p.deepseek && p.deepseek.baseUrl) || "";
        form.doubaoBaseUrl.value = (p.doubao && p.doubao.baseUrl) || "";
        el("keyStatus").innerHTML = ["openai","deepseek","doubao"].map(function(key){
          var provider = p[key] || {};
          var ok = !!provider.keyConfigured;
          return "<p class='small'><span class='tag "+(ok ? "green" : "red")+"'>"+(ok ? "已配置" : "未配置")+"</span> "+esc(provider.label || key)+" · "+esc(provider.keyEnv || "无需 API Key")+" · "+esc(provider.maskedKey || "")+"</p>";
        }).join("");
        form.markdownImport.checked = f.markdownImport !== false;
        form.realAiGateway.checked = !!f.realAiGateway;
        form.auditLog.checked = f.auditLog !== false;
        form.autoMode.checked = !!s.autoMode;
        var g = s.reviewGates || {};
        form.gateTopic.checked = g.topic !== false;
        form.gateMaterial.checked = g.material !== false;
        form.gateContent.checked = g.content !== false;
        form.gatePublish.checked = g.publish !== false;
        form.gateRetro.checked = g.retro !== false;
        renderProjects();
        renderModels();
      }

      function renderModels(){
        el("modelsBody").innerHTML = (state.aiModels || []).map(function(model){
          var enabled = !["disabled","inactive","停用"].includes(String(model.status || "enabled").toLowerCase());
          var capabilities = Array.isArray(model.capabilities) ? model.capabilities : Object.keys(model.capabilities || {}).filter(function(key){ return model.capabilities[key] === true; });
          return "<tr><td>"+esc(model.displayName || model.modelName)+"</td><td>"+esc(model.provider)+"</td><td><code>"+esc(model.modelName)+"</code></td><td>"+esc(capabilities.join("、"))+"</td><td><span class='tag "+(enabled?"green":"red")+"'>"+(enabled?"启用":"停用")+"</span></td><td><button class='ghost' data-act='toggleModel' data-id='"+esc(model.id)+"' data-status='"+(enabled?"disabled":"enabled")+"'>"+(enabled?"停用":"启用")+"</button></td></tr>";
        }).join("");
      }
      function renderProjects(){
        var users = state.users || [];
        var members = state.projectMembers || [];
        el("projectsBody").innerHTML = (state.projects || []).map(function(pr){
          var pms = members.filter(function(m){ return m.projectId === pr.id; });
          var names = pms.map(function(m){
            var u = users.find(function(x){ return x.id === m.userId; });
            return "<span class='tag'>"+esc(u ? u.name : m.userId)+" <a href='#' data-act='removeMember' data-id='"+esc(pr.id)+"' data-user='"+esc(m.userId)+"'>×</a></span>";
          }).join(" ");
          var opts = users.map(function(u){ return "<option value='"+esc(u.id)+"'>"+esc(u.name)+"</option>"; }).join("");
          var addForm = "<div style='margin-top:6px'><select id='member-"+esc(pr.id)+"'>"+opts+"</select> <button class='ghost' data-act='addMember' data-id='"+esc(pr.id)+"'>加成员</button></div>";
          return "<tr><td>"+esc(pr.name)+"</td><td>"+esc(pr.type)+"</td><td><span class='tag "+(pr.status==="运营中"?"green":"gold")+"'>"+esc(pr.status)+"</span></td><td>"+(names||"<span class='small'>无成员</span>")+addForm+"</td><td><button class='ghost' data-act='toggleProject' data-id='"+esc(pr.id)+"' data-status='"+(pr.status==="运营中"?"筹备中":"运营中")+"'>"+(pr.status==="运营中"?"停用":"启用")+"</button> <button class='danger' data-act='deleteProject' data-id='"+esc(pr.id)+"'>删除</button></td></tr>";
        }).join("");
      }
      el("loginForm").addEventListener("submit", async function(e){
        e.preventDefault();
        var form = e.currentTarget;
        try {
          var data = await api("/api/auth/login", { method:"POST", body:{ phone:form.phone.value, password:form.password.value } });
          token = data.token;
          localStorage.setItem("opsAdminToken", token);
          await load();
        } catch (err) { alert("登录失败：" + err.message); }
      });
      el("refreshBtn").addEventListener("click", load);
      el("userForm").addEventListener("submit", async function(e){
        e.preventDefault();
        var form = e.currentTarget;
        try {
          await api("/api/users", { method:"POST", body:{ name:form.name.value, phone:form.phone.value, password:form.password.value, role:form.role.value } });
          form.reset();
          await load();
        } catch (err) { alert("创建失败：" + err.message); }
      });
      el("modelCatalogForm").addEventListener("submit", async function(e){
        e.preventDefault();
        var form = e.currentTarget;
        var capabilities = Array.from(form.querySelectorAll('[name="capabilities"]:checked')).map(function(input){ return input.value; });
        if (!capabilities.length) { alert("请至少选择一个模型能力"); return; }
        try {
          await api("/api/ai-models", { method:"POST", body:{ provider:form.provider.value, modelName:form.modelName.value, displayName:form.displayName.value, status:form.status.value, capabilities:capabilities } });
          form.reset();
          await load();
        } catch (err) { alert("新增模型失败：" + err.message); }
      });
      el("settingsForm").addEventListener("submit", async function(e){
        e.preventDefault();
        var form = e.currentTarget;
        try {
          await api("/api/admin/settings", { method:"PATCH", body:{ apiMode:form.apiMode.value, activeProvider:form.activeProvider.value, providers:{ openai:{ baseUrl:form.openaiBaseUrl.value }, deepseek:{ baseUrl:form.deepseekBaseUrl.value }, doubao:{ baseUrl:form.doubaoBaseUrl.value } }, featureFlags:{ markdownImport:form.markdownImport.checked, realAiGateway:form.realAiGateway.checked, auditLog:form.auditLog.checked, userManagement:true }, autoMode:form.autoMode.checked, reviewGates:{ topic:form.gateTopic.checked, material:form.gateMaterial.checked, content:form.gateContent.checked, publish:form.gatePublish.checked, retro:form.gateRetro.checked } } });
          await load();
          alert("已保存");
        } catch (err) { alert("保存失败：" + err.message); }
      });
      el("refreshProjectsBtn").addEventListener("click", load);
      el("projectForm").addEventListener("submit", async function(e){
        e.preventDefault();
        var form = e.currentTarget;
        try {
          await api("/api/projects", { method:"POST", body:{ name:form.name.value, type:form.type.value, targetUsers:form.targetUsers.value, stageFocus:form.stageFocus.value, forbiddenWords:form.forbiddenWords.value } });
          form.reset();
          await load();
        } catch (err) { alert("新建项目失败：" + err.message); }
      });
      el("projectsBody").addEventListener("click", async function(e){
        var btn = e.target.closest("[data-act]");
        if (!btn) return;
        e.preventDefault();
        var act = btn.dataset.act, pid = btn.dataset.id;
        try {
          if (act === "toggleProject") { await api("/api/projects/" + pid, { method:"PATCH", body:{ status:btn.dataset.status } }); await load(); }
          else if (act === "deleteProject") { if (confirm("确认删除该项目及其全部数据？此操作不可恢复。")) { await api("/api/projects/" + pid, { method:"DELETE" }); await load(); } }
          else if (act === "addMember") { var sel = el("member-" + pid); if (sel && sel.value) { await api("/api/projects/" + pid + "/members", { method:"POST", body:{ userId:sel.value, role:"运营人员" } }); await load(); } }
          else if (act === "removeMember") { await api("/api/projects/" + pid + "/members/" + btn.dataset.user, { method:"DELETE" }); await load(); }
        } catch (err) { alert("操作失败：" + err.message); }
      });
      el("modelsBody").addEventListener("click", async function(e){
        var button = e.target.closest("[data-act='toggleModel']");
        if (!button) return;
        try {
          await api("/api/ai-models/" + button.dataset.id, { method:"PATCH", body:{ status:button.dataset.status } });
          await load();
        } catch (err) { alert("更新模型失败：" + err.message); }
      });
      async function toggleUser(id, status){
        try { await api("/api/users/" + id, { method:"PATCH", body:{ status:status } }); await load(); }
        catch (err) { alert("更新失败：" + err.message); }
      }
      window.toggleUser = toggleUser;
      if (token) load().catch(function(){ localStorage.removeItem("opsAdminToken"); token = ""; });
    </script>
  </body>
</html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...headers });
  res.end(html);
}

function required(value, name) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error(`Missing required field: ${name}`);
  }
  return String(value).trim();
}

function warnIfDefaultAdminPassword() {
  const db = readDatabase();
  const admin = db.users.find((item) => item.phone === "admin");
  if (admin && verifyPassword("admin123", admin.passwordHash)) {
    console.warn("\n⚠️  警告：超级管理员账号 admin 仍在使用默认密码 admin123，请立即登录后修改密码！\n");
  }
}

function resumePendingAssetCleanups() {
  const results = retryPendingProjectAssetCleanups(readDatabase().assetCleanupTasks);
  if (!results.length) return;
  const byId = new Map(results.map((result) => [result.id, result]));
  transaction((db) => {
    db.assetCleanupTasks = (db.assetCleanupTasks || []).flatMap((task) => {
      const result = byId.get(task.id);
      if (!result) return [task];
      if (result.ok) return [];
      const attempts = Math.min(Number(task.attempts || 0) + 1, MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS);
      return [{
        ...task,
        status: result.exhausted ? "failed" : "pending",
        attempts,
        error: result.error,
        lastAttemptAt: new Date().toISOString()
      }];
    });
  });
}

async function resumePendingCosCleanups() {
  if (!cosCleanupStorage) return { attempted: 0, deleted: 0, retried: 0, exhausted: 0 };
  return retryPendingCosCleanups({ storage: cosCleanupStorage, transaction, limit: 20 });
}

backupDatabase();

server.listen(config.port, () => {
  console.log(`API server listening on http://127.0.0.1:${config.port}`);
  warnIfDefaultAdminPassword();
  resumePendingAssetCleanups();
  void resumePendingCosCleanups().catch(() => {});
  resumePendingCharacterReferenceCleanups();
  jobs.resumeStaleJobs();
  scheduler.start();
  if (seedanceProvider) {
    void recoverDueVideoGenerationTasks(videoGenerationDependencies).catch(() => {});
    setInterval(() => {
      void recoverDueVideoGenerationTasks(videoGenerationDependencies).catch(() => {});
    }, 60_000).unref();
  }
  if (cosCleanupStorage) {
    setInterval(() => { void resumePendingCosCleanups().catch(() => {}); }, 60_000).unref();
  }
});
