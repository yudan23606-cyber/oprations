const STORAGE_KEY = "multiProjectAiOpsPlatform:v1";

const views = [
  ["dashboard", "工作台"],
  ["projects", "项目空间"],
  ["knowledge", "知识库"],
  ["topics", "选题库"],
  ["generator", "AI 生成中心"],
  ["workflow", "工作流中心"],
  ["review", "审核中心"],
  ["calendar", "发布排期"],
  ["metrics", "数据复盘"],
  ["leads", "客户线索"],
  ["assets", "素材库"],
  ["templates", "模板中心"],
  ["permissions", "权限管理"],
  ["models", "模型路由"],
  ["costs", "成本中心"],
  ["notifications", "通知中心"],
  ["agents", "AI 角色"]
];

const platforms = ["小红书", "抖音", "视频号", "公众号", "朋友圈", "社群", "官网", "企业微信"];
const statuses = ["AI 已生成", "待审核", "需修改", "审核通过", "已发布", "已复盘"];
const workflowSteps = ["生成选题", "多平台内容", "视频脚本", "封面方案", "风险审核", "通知审核"];

const state = normalizeState(loadState());

let activeView = "dashboard";
let selectedProjectId = state.selectedProjectId || state.projects[0]?.id;
const apiSession = {
  connected: false,
  user: null,
  error: ""
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && saved.projects?.length) return saved;
  } catch {
    // Use seed data below.
  }
  return seedState();
}

function normalizeState(value) {
  const next = value || seedState();
  next.projects ||= [];
  next.knowledge ||= [];
  next.topics ||= [];
  next.contents ||= [];
  next.schedules ||= [];
  next.metrics ||= [];
  next.leads ||= [];
  next.assets ||= [];
  next.templates ||= [];
  next.members ||= [];
  next.modelRoutes ||= [];
  next.users ||= [];
  next.settings ||= defaultAdminSettings();
  next.costLogs ||= [];
  next.workflows ||= [];
  next.notifications ||= [];
  next.automationSettings ||= {
    defaultPlatforms: ["小红书", "抖音", "视频号", "公众号"],
    requireHumanReview: true,
    autoRiskAudit: true,
    autoNotifyOwner: true
  };
  if (!next.templates.length) {
    next.templates.push(
      template("小红书痛点笔记模板", "小红书", "图文笔记", "痛点开场 -> 误区拆解 -> 3 步建议 -> 私信引导", true),
      template("短视频口播脚本模板", "抖音", "短视频脚本", "3 秒钩子 -> 场景问题 -> 方法框架 -> 行动引导", true)
    );
  }
  if (!next.members.length) {
    next.members.push(
      member("超级管理员", "超级管理员", "所有项目", "全部权限"),
      member("项目负责人", "项目负责人", next.projects[0]?.name || "当前项目", "项目管理、审核、数据"),
      member("运营同学", "运营人员", next.projects[0]?.name || "当前项目", "选题、生成、提交审核")
    );
  }
  if (!next.modelRoutes.length) {
    next.modelRoutes.push(
      modelRoute("文案生成", "通用大模型", "标准", 0.012, "小红书、朋友圈、社群等轻量内容"),
      modelRoute("风险审核", "审查模型", "严格", 0.008, "禁词、承诺、价格、隐私风险"),
      modelRoute("数据复盘", "分析模型", "标准", 0.018, "周报、趋势、选题建议")
    );
  }
  next.projects.forEach((project) => normalizeProject(project));
  return next;
}

function normalizeProject(project) {
  project.businessGoals = Array.isArray(project.businessGoals) && project.businessGoals.length
    ? project.businessGoals
    : String(project.businessGoal || "咨询").split(/[、,，/]/).map((item) => item.trim()).filter(Boolean);
  if (!project.businessGoals.length) project.businessGoals = ["咨询"];
  project.stageFocus ||= project.businessGoals[0] || project.businessGoal || "咨询";
  project.businessGoal = project.stageFocus;
  return project;
}

function projectGoalText(project = currentProject()) {
  return normalizeProject(project).businessGoals.join("、");
}

function projectStageFocus(project = currentProject()) {
  return normalizeProject(project).stageFocus;
}

function defaultAdminSettings() {
  return {
    apiMode: "mock",
    activeProvider: "mock",
    providers: {
      mock: { enabled: true, label: "内置 Mock", baseUrl: "", maskedKey: "" },
      openai: { enabled: false, label: "OpenAI", baseUrl: "https://api.openai.com/v1", maskedKey: "" },
      deepseek: { enabled: false, label: "DeepSeek", baseUrl: "https://api.deepseek.com", maskedKey: "" },
      doubao: { enabled: false, label: "豆包", baseUrl: "", maskedKey: "" }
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

function saveState() {
  state.selectedProjectId = selectedProjectId;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function syncStateFromBootstrap(payload) {
  state.projects = mergeById(payload.projects || [], state.projects).map(normalizeProject);
  state.knowledge = mergeById(payload.knowledgeBase || [], state.knowledge);
  state.topics = mergeById(payload.topics || [], state.topics);
  state.contents = mergeById(payload.contentItems || [], state.contents).map(normalizeContentItem);
  state.assets = mergeById(payload.assets || [], state.assets);
  state.leads = mergeById(payload.leads || [], state.leads);
  state.workflows = mergeById(payload.workflows || [], state.workflows);
  state.modelRoutes = mergeById(payload.modelRoutes || [], state.modelRoutes);
  state.templates = mergeById(payload.templates || [], state.templates);
  state.costLogs = mergeById(payload.aiCostLogs || [], state.costLogs);
  state.users = payload.users || state.users || [];
  state.settings = payload.settings || state.settings || defaultAdminSettings();
  state.members = (payload.users || []).map((user) => member(user.name, user.role, "后端账号", user.status || "启用"));
  selectedProjectId = state.projects.some((item) => item.id === selectedProjectId) ? selectedProjectId : state.projects[0]?.id;
  saveState();
}

function mergeById(remoteItems, localItems) {
  const remote = Array.isArray(remoteItems) ? remoteItems : [];
  const local = Array.isArray(localItems) ? localItems : [];
  const remoteIds = new Set(remote.map((item) => item.id).filter(Boolean));
  return [
    ...remote,
    ...local.filter((item) => item?.id && !remoteIds.has(item.id))
  ];
}

function normalizeContentItem(item) {
  return {
    ...item,
    risk: item.risk || { level: "待审核", summary: "后端内容已同步，等待人工审核。", hits: [], checks: [] },
    storyboard: item.storyboard || "",
    coverPrompt: item.coverPrompt || item.coverText || ""
  };
}

function seedState() {
  const now = new Date().toISOString();
  const projects = [
    {
      id: id("project"),
      name: "AI 面试陪练",
      type: "教育",
      description: "面向备考用户的结构化模拟面试、回答分析和复盘训练工具。",
      targetUsers: "国央企银行、考公考编、考研复试、校招面试用户",
      businessGoal: "咨询",
      businessGoals: ["增加关注", "咨询", "留资", "成交/订单"],
      stageFocus: "咨询",
      brandTone: "专业、克制、鼓励、可执行",
      forbiddenWords: "包过、保证录取、必上岸、官方指定、内部渠道",
      owner: "项目负责人",
      status: "运营中",
      defaultPlatforms: ["小红书", "视频号"],
      createdAt: now
    },
    {
      id: id("project"),
      name: "摄影化妆服务平台",
      type: "本地生活",
      description: "连接本地摄影、妆造、写真和活动拍摄服务。",
      targetUsers: "写真用户、活动客户、个人形象照客户、婚礼跟拍用户",
      businessGoal: "预约",
      businessGoals: ["增加关注", "咨询", "预约", "成交/订单"],
      stageFocus: "预约",
      brandTone: "真实、亲切、审美在线、有服务感",
      forbiddenWords: "全网最低、百分百满意、无条件退款、官方认证",
      owner: "运营负责人",
      status: "筹备中",
      defaultPlatforms: ["小红书", "抖音"],
      createdAt: now
    }
  ];
  return {
    selectedProjectId: projects[0].id,
    projects,
    knowledge: [
      kb(projects[0].id, "项目介绍", "产品定位", "为用户提供结构化模拟面试、回答分析、逐题复盘和备考训练计划。"),
      kb(projects[0].id, "风险规则", "内容禁区", "不得承诺包过、保证录取、内部渠道、官方合作；不能虚构价格和服务规则。"),
      kb(projects[0].id, "价格体系", "首版定价", "免费每日 1 次；单份深度报告 6.9 元；7 天冲刺卡 19.9 元；30 天冲刺卡 39.9 元。"),
      kb(projects[1].id, "服务流程", "预约流程", "用户咨询需求，确认档期和风格，支付定金，拍摄交付，售后修图。")
    ],
    topics: [
      topic(projects[0].id, "银行面试自我介绍为什么总是像背稿", "考前焦虑用户", "咨询", "小红书", "表达空泛，不知道如何匹配岗位", "别再背模板了，面试官听得出来", "私信领取 3 个结构化模板", "高"),
      topic(projects[0].id, "考研复试被追问项目细节怎么回答", "复试用户", "留资", "视频号", "怕导师追问，项目经历说不清", "导师追问时，最怕的不是不会，是讲不具体", "评论复试获取追问清单", "中")
    ],
    contents: [],
    schedules: [],
    workflows: [],
    notifications: [
      notification(projects[0].id, "审核提醒", "当前项目已有选题，可运行二期工作流批量生成多平台内容。", "未读")
    ],
    automationSettings: {
      defaultPlatforms: ["小红书", "抖音", "视频号", "公众号"],
      requireHumanReview: true,
      autoRiskAudit: true,
      autoNotifyOwner: true
    },
    metrics: [
      metric(projects[0].id, "小红书", 1380, 92, 51, 18, 11, 7, 4, 1),
      metric(projects[0].id, "视频号", 980, 46, 20, 9, 8, 4, 2, 0)
    ],
    leads: [
      lead(projects[0].id, "小红书", "个人", "银行面试还有 10 天，想练自我介绍", "微信待添加", "新线索", "运营")
    ],
    assets: [
      asset(projects[0].id, "图片", "面试报告页截图", "项目素材", "公开可用", false, "报告,产品截图"),
      asset(projects[1].id, "图片", "写真案例图", "客户案例", "需客户授权", false, "写真,案例")
    ],
    templates: [
      template("小红书痛点笔记模板", "小红书", "图文笔记", "痛点开场 -> 误区拆解 -> 3 步建议 -> 私信引导", true),
      template("短视频口播脚本模板", "抖音", "短视频脚本", "3 秒钩子 -> 场景问题 -> 方法框架 -> 行动引导", true)
    ],
    members: [
      member("超级管理员", "超级管理员", "所有项目", "全部权限"),
      member("项目负责人", "项目负责人", projects[0].name, "项目管理、审核、数据"),
      member("运营同学", "运营人员", projects[0].name, "选题、生成、提交审核")
    ],
    modelRoutes: [
      modelRoute("文案生成", "通用大模型", "标准", 0.012, "小红书、朋友圈、社群等轻量内容"),
      modelRoute("风险审核", "审查模型", "严格", 0.008, "禁词、承诺、价格、隐私风险"),
      modelRoute("数据复盘", "分析模型", "标准", 0.018, "周报、趋势、选题建议")
    ],
    costLogs: [
      costLog(projects[0].id, "文案生成", "通用大模型", 12400, 0.15),
      costLog(projects[0].id, "风险审核", "审查模型", 3200, 0.03)
    ]
  };
}

function id(prefix) {
  return `${prefix}_${Math.random().toString(16).slice(2)}_${Date.now().toString(36)}`;
}

function kb(projectId, category, title, content) {
  return { id: id("kb"), projectId, category, title, content, version: 1, status: "启用", updatedAt: today() };
}

function topic(projectId, title, targetUser, goal, platform, painPoint, hook, cta, priority, status = "备选") {
  return { id: id("topic"), projectId, title, targetUser, goal, platform, form: platform === "公众号" ? "长文" : "图文 / 短视频", painPoint, hook, cta, priority, status };
}

function metric(projectId, platform, views, likes, saves, comments, shares, messages, leads, deals) {
  return { id: id("metric"), projectId, platform, views, likes, saves, comments, shares, messages, leads, bookings: Math.max(0, Math.floor(leads / 2)), deals, recordedAt: today() };
}

function lead(projectId, sourcePlatform, leadType, demand, contact, status, owner) {
  return { id: id("lead"), projectId, sourcePlatform, sourceContentId: "", leadType, demand, contact, status, owner, notes: "", createdAt: today() };
}

function asset(projectId, assetType, title, category, usageRight, isPublic, tags) {
  return { id: id("asset"), projectId, assetType, title, category, usageRight, isPublic, tags, uploadedBy: "运营", createdAt: today() };
}

function template(name, platform, contentType, structure, isPublic) {
  return { id: id("tpl"), name, platform, contentType, structure, isPublic, status: "启用", updatedAt: today() };
}

function member(name, role, scope, permission) {
  return { id: id("member"), name, role, scope, permission, status: "启用" };
}

function modelRoute(taskType, modelName, policy, unitCost, usage) {
  return { id: id("route"), taskType, modelName, policy, unitCost, usage, status: "启用" };
}

function costLog(projectId, taskType, modelName, tokens, cost) {
  return { id: id("cost"), projectId, taskType, modelName, tokens, cost, createdAt: today() };
}

function workflow(projectId, name, trigger, topicCount, targetPlatforms, status = "待运行") {
  return {
    id: id("workflow"),
    projectId,
    name,
    trigger,
    topicCount,
    targetPlatforms,
    steps: workflowSteps.map((name) => ({ name, status: status === "已完成" ? "完成" : "等待" })),
    status,
    generatedTopicIds: [],
    generatedContentIds: [],
    auditSummary: "",
    createdAt: today(),
    updatedAt: today()
  };
}

function notification(projectId, title, message, status = "未读") {
  return { id: id("notice"), projectId, title, message, status, createdAt: new Date().toISOString() };
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function currentProject() {
  return state.projects.find((item) => item.id === selectedProjectId) || state.projects[0];
}

function byProject(items) {
  return items.filter((item) => item.projectId === currentProject().id);
}

function init() {
  renderNav();
  bindGlobalEvents();
  renderAll();
  if (window.OpsApi?.token()) {
    connectBackend(false);
  }
}

function renderNav() {
  $("#nav").innerHTML = views.map(([id, label]) => `<button class="${id === activeView ? "active" : ""}" data-view="${id}" type="button">${label}</button>`).join("");
}

function bindGlobalEvents() {
  $("#nav").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (!button) return;
    activeView = button.dataset.view;
    renderAll();
  });

  $("#projectSelect").addEventListener("change", (event) => {
    selectedProjectId = event.target.value;
    saveState();
    renderAll();
  });

  $("#createProjectBtn").addEventListener("click", () => $("#projectDialog").showModal());
  $("#closeProjectBtn").addEventListener("click", () => $("#projectDialog").close());
  $("#connectApiBtn").addEventListener("click", () => $("#loginDialog").showModal());
  $("#logoutApiBtn").addEventListener("click", disconnectBackend);
  $("#closeLoginBtn").addEventListener("click", () => $("#loginDialog").close());
  $("#loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    await connectBackend(data.phone, data.password);
    if (apiSession.connected) $("#loginDialog").close();
  });

  $("#projectForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const businessGoals = new FormData(event.currentTarget).getAll("businessGoals");
    await createProjectFromFormData(data, businessGoals, event.currentTarget, $("#projectDialog"));
  });
}

async function createProjectFromFormData(data, businessGoals, formElement, dialogElement) {
  let project = {
    id: id("project"),
    name: data.name,
    type: data.type,
    description: "",
    targetUsers: data.targetUsers,
    businessGoal: data.stageFocus,
    businessGoals: businessGoals.length ? businessGoals : [data.stageFocus || "咨询"],
    stageFocus: data.stageFocus,
    brandTone: data.brandTone,
    forbiddenWords: data.forbiddenWords,
    owner: "未分配",
    status: "筹备中",
    defaultPlatforms: ["小红书"],
    createdAt: new Date().toISOString()
  };
  let savedToBackend = false;
  try {
    if (apiSession.connected) {
      const response = await apiPost("/api/projects", project);
      if (response?.project) {
        project = response.project;
        savedToBackend = true;
      }
    }
  } catch (error) {
    apiSession.connected = false;
    apiSession.error = error.message;
    alert(`后端保存失败，已先保存到本地：${error.message}`);
  }
  upsertById(state.projects, normalizeProject(project));
  selectedProjectId = project.id;
  saveState();
  if (savedToBackend) {
    await refreshBackendData();
    selectedProjectId = project.id;
    saveState();
  }
  if (dialogElement) dialogElement.close();
  if (formElement) formElement.reset();
  renderAll();
}

function upsertById(items, item) {
  const index = items.findIndex((candidate) => candidate.id === item.id);
  if (index >= 0) items[index] = item;
  else items.unshift(item);
}

async function connectBackend(phone, password) {
  if (!window.OpsApi) return;
  try {
    if (phone && password) {
      const login = await window.OpsApi.login(phone, password);
      apiSession.user = login.user;
    }
    if (!window.OpsApi.token()) {
      $("#loginDialog").showModal();
      return;
    }
    const bootstrap = await window.OpsApi.request("/api/bootstrap");
    apiSession.connected = true;
    apiSession.user = bootstrap.user;
    apiSession.error = "";
    syncStateFromBootstrap(bootstrap);
    renderAll();
  } catch (error) {
    apiSession.connected = false;
    apiSession.error = error.message;
    renderApiStatus();
    alert(`后端连接失败：${error.message}`);
  }
}

async function disconnectBackend() {
  if (window.OpsApi) await window.OpsApi.logout();
  apiSession.connected = false;
  apiSession.user = null;
  apiSession.error = "";
  renderAll();
}

async function refreshBackendData() {
  if (!apiSession.connected) return;
  const bootstrap = await window.OpsApi.request("/api/bootstrap");
  syncStateFromBootstrap(bootstrap);
}

async function apiPost(path, body) {
  if (!apiSession.connected) return null;
  return window.OpsApi.request(path, { method: "POST", body: JSON.stringify(body) });
}

async function apiPatch(path, body) {
  if (!apiSession.connected) return null;
  return window.OpsApi.request(path, { method: "PATCH", body: JSON.stringify(body) });
}

async function apiDelete(path) {
  if (!apiSession.connected) return null;
  return window.OpsApi.request(path, { method: "DELETE" });
}

function renderAll() {
  renderNav();
  renderApiStatus();
  $("#viewTitle").textContent = views.find(([id]) => id === activeView)?.[1] || "工作台";
  $$(".view").forEach((view) => view.classList.remove("active"));
  $(`#${activeView}View`).classList.add("active");
  renderProjectSelect();
  renderProjectStrip();
  renderDashboard();
  renderProjects();
  renderKnowledge();
  renderTopics();
  renderGenerator();
  renderWorkflow();
  renderReview();
  renderCalendar();
  renderMetrics();
  renderLeads();
  renderAssets();
  renderTemplates();
  renderPermissions();
  renderModels();
  renderCosts();
  renderNotifications();
  renderAgents();
}

function renderApiStatus() {
  const status = $("#apiStatus");
  const connectBtn = $("#connectApiBtn");
  const logoutBtn = $("#logoutApiBtn");
  if (!status || !connectBtn || !logoutBtn) return;
  status.textContent = apiSession.connected ? `后端已连接：${apiSession.user?.name || "账号"}` : apiSession.error ? `连接失败：${apiSession.error}` : "离线模式";
  status.className = `api-status ${apiSession.connected ? "online" : apiSession.error ? "error" : ""}`;
  connectBtn.classList.toggle("hidden", apiSession.connected);
  logoutBtn.classList.toggle("hidden", !apiSession.connected);
}

function renderProjectSelect() {
  $("#projectSelect").innerHTML = state.projects.map((project) => `<option value="${project.id}" ${project.id === currentProject().id ? "selected" : ""}>${escapeHtml(project.name)}</option>`).join("");
}

function renderProjectStrip() {
  const project = currentProject();
  const projectMetrics = byProject(state.metrics);
  const totals = projectMetrics.reduce((acc, item) => {
    acc.views += Number(item.views) || 0;
    acc.leads += Number(item.leads) || 0;
    acc.deals += Number(item.deals) || 0;
    return acc;
  }, { views: 0, leads: 0, deals: 0 });
  $("#projectStrip").innerHTML = [
    ["当前项目", project.name],
    ["项目状态", project.status],
    ["累计曝光", formatNumber(totals.views)],
    ["线索 / 成交", `${totals.leads} / ${totals.deals}`]
  ].map(([label, value]) => `<article class="metric"><span>${label}</span><strong>${escapeHtml(String(value))}</strong></article>`).join("");
}

function renderDashboard() {
  const project = currentProject();
  const contents = byProject(state.contents);
  const topics = byProject(state.topics);
  const leads = byProject(state.leads);
  const kbs = byProject(state.knowledge);
  const workflows = byProject(state.workflows);
  const notices = byProject(state.notifications).filter((item) => item.status === "未读");
  const costs = byProject(state.costLogs).reduce((sum, item) => sum + Number(item.cost || 0), 0);
  $("#dashboardView").innerHTML = `
    <div class="two-col">
      <section class="card stack">
        <div class="row">
          <div>
            <h2>${escapeHtml(project.name)}</h2>
            <p class="muted">${escapeHtml(project.description || "暂无项目介绍，请在项目空间补充。")}</p>
          </div>
          <span class="tag green">${escapeHtml(project.type)}</span>
        </div>
        <div class="three-col">
          <div class="metric"><span>知识条目</span><strong>${kbs.length}</strong></div>
          <div class="metric"><span>选题数量</span><strong>${topics.filter((item) => item.status !== "已删除").length}</strong></div>
          <div class="metric"><span>待审内容</span><strong>${contents.filter((item) => item.status === "待审核" || item.status === "AI 已生成").length}</strong></div>
          <div class="metric"><span>工作流</span><strong>${workflows.length}</strong></div>
          <div class="metric"><span>未读通知</span><strong>${notices.length}</strong></div>
          <div class="metric"><span>自动化率</span><strong>${contents.length ? Math.round(contents.filter((item) => item.workflowId).length / contents.length * 100) : 0}%</strong></div>
          <div class="metric"><span>AI 成本</span><strong>¥${costs.toFixed(2)}</strong></div>
        </div>
        <div class="panel">
          <h3>本周运营建议</h3>
          <p class="muted">${buildWeeklyAdvice()}</p>
        </div>
        <div class="panel">
          <h3>经营目标</h3>
          <p class="muted">长期目标：${escapeHtml(projectGoalText(project))}。当前阶段重点：${escapeHtml(projectStageFocus(project))}。后续工作流和选题生成会优先围绕阶段重点，但不会丢掉其他长期目标。</p>
        </div>
      </section>
      <section class="card stack">
        <div class="row">
          <h2>流程检查</h2>
          <span class="tag gold">一期 MVP</span>
        </div>
        ${checklist([
          ["项目空间", !!project.name],
          ["独立知识库", kbs.length > 0],
          ["选题库", topics.length > 0],
          ["内容审核", contents.some((item) => item.status)],
          ["自动工作流", workflows.some((item) => item.status === "已完成")],
          ["权限与模型配置", state.members.length > 0 && state.modelRoutes.length > 0],
          ["发布排期", byProject(state.schedules).length > 0],
          ["数据复盘", byProject(state.metrics).length > 0],
          ["线索沉淀", leads.length > 0]
        ])}
      </section>
    </div>
  `;
}

function renderProjects() {
  $("#projectsView").innerHTML = `
    <div class="toolbar">
      <h2>项目空间管理</h2>
      <button class="primary" type="button" onclick="document.querySelector('#projectDialog').showModal()">新建项目</button>
    </div>
    <section class="form-card" style="margin-bottom:14px">
      <h2>快速新建项目</h2>
      <form class="form-grid" id="quickProjectForm">
        <label>项目名称<input name="name" required placeholder="例如：AI 面试陪练项目" /></label>
        <label>项目类型<select name="type"><option>教育</option><option>本地生活</option><option>服务平台</option><option>企业服务</option><option>个人 IP</option></select></label>
        <label class="wide">目标客户<input name="targetUsers" required placeholder="例如：考公、考研复试、校招面试用户" /></label>
        <label>阶段重点<select name="stageFocus"><option>增加关注</option><option selected>咨询</option><option>留资</option><option>预约</option><option>成交/订单</option><option>入驻/合作</option></select></label>
        <label>长期目标<input name="businessGoalsText" value="增加关注、咨询、留资、成交/订单" /></label>
        <label>品牌语气<input name="brandTone" value="专业、亲切、真实、克制" /></label>
        <label>禁止表达<input name="forbiddenWords" value="包过、保证成交、最低价、官方指定、必然成功" /></label>
        <button class="primary wide" type="submit">创建并进入项目</button>
      </form>
    </section>
    ${markdownImportPanel("projects", "Markdown 批量导入项目", "## 项目名称\\n类型：服务平台\\n目标客户：目标用户\\n长期目标：增加关注、咨询、留资、成交/订单\\n阶段重点：咨询\\n品牌语气：专业、真实、克制\\n禁止表达：包过、保证、最低价")}
    <div class="grid">
      ${state.projects.map((project) => `
        <article class="list-item clickable" onclick="selectProject('${project.id}')">
          <div class="item-top">
            <div>
              <h3>${escapeHtml(project.name)}</h3>
              <p class="small">${escapeHtml(project.type)} · ${escapeHtml(project.targetUsers)}</p>
            </div>
            <span class="tag ${project.status === "运营中" ? "green" : "gold"}">${escapeHtml(project.status)}</span>
          </div>
          <p class="muted">${escapeHtml(project.description || "未填写项目介绍")}</p>
          <p class="small">长期目标：${escapeHtml(projectGoalText(project))}</p>
          <p class="small">阶段重点：${escapeHtml(projectStageFocus(project))}｜品牌语气：${escapeHtml(project.brandTone)}</p>
        </article>
      `).join("")}
    </div>
  `;
  $("#quickProjectForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    await createProjectFromFormData(data, parseList(data.businessGoalsText || data.stageFocus || "咨询"), event.currentTarget);
  });
}

function renderKnowledge() {
  const items = byProject(state.knowledge);
  $("#knowledgeView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增知识条目</h2>
        <form class="form-grid" id="knowledgeForm">
          <label class="wide">更新方式<select name="knowledgeId"><option value="">新增知识条目</option>${items.map((item) => `<option value="${item.id}">更新：${escapeHtml(item.category)} / ${escapeHtml(item.title)}</option>`).join("")}</select></label>
          <label>分类<select name="category">${["项目介绍", "产品服务", "价格体系", "用户画像", "服务流程", "常见问题", "风险规则", "案例资料", "内容禁区"].map((item) => `<option>${item}</option>`).join("")}</select></label>
          <label>标题<input name="title" required placeholder="例如：服务流程" /></label>
          <label class="wide">内容<textarea name="content" required placeholder="把项目资料、价格、规则或禁区写在这里"></textarea></label>
          <button class="primary wide" type="submit">保存 / 更新知识库</button>
        </form>
        <div class="file-import">
          <div class="row">
            <h3>文件导入知识库</h3>
            <span class="tag blue">Word / Markdown / TXT</span>
          </div>
          <label>导入分类<select id="knowledgeFileCategory">${["文件导入", "项目介绍", "产品服务", "价格体系", "用户画像", "服务流程", "常见问题", "风险规则", "案例资料", "内容禁区"].map((item) => `<option>${item}</option>`).join("")}</select></label>
          <input id="knowledgeFileInput" type="file" multiple accept=".docx,.md,.txt,text/markdown,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document" />
          <div class="row">
            <p class="small">支持批量导入。每个文件会生成一条知识库记录，文件名作为标题。</p>
            <button class="secondary" type="button" onclick="importKnowledgeFiles()">导入文件</button>
          </div>
        </div>
        ${markdownImportPanel("knowledge", "Markdown 批量导入知识库", "## 产品定位\\n分类：项目介绍\\n内容：这里填写项目定位、服务对象和核心价值。\\n\\n## 内容禁区\\n分类：风险规则\\n内容：不得承诺包过、保证录取、内部渠道。")}
      </section>
      <section class="card stack">
        <div class="row">
          <h2>当前项目知识库</h2>
          <span class="tag blue">${items.length} 条</span>
        </div>
        <div class="list">
          ${items.length ? items.map((item) => `
            <article class="list-item">
              <div class="item-top">
                <h3>${escapeHtml(item.title)}</h3>
                <span class="tag">${escapeHtml(item.category)}</span>
              </div>
              <p class="muted">${escapeHtml(item.content)}</p>
              <p class="small">版本 v${item.version || 1} · ${item.status || "启用"} · ${item.updatedAt}</p>
            </article>
          `).join("") : `<div class="empty">当前项目还没有知识库。AI 生成前必须先补资料。</div>`}
        </div>
      </section>
    </div>
  `;
  $("#knowledgeForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    if (data.knowledgeId) {
      const existing = state.knowledge.find((item) => item.id === data.knowledgeId);
      if (!existing) return;
      const patch = {
        category: data.category,
        title: data.title,
        content: data.content,
        version: Number(existing.version || 1) + 1,
        status: "启用"
      };
      const response = await apiPatch(`/api/projects/${currentProject().id}/knowledge/${existing.id}`, patch);
      Object.assign(existing, response?.item || patch, { updatedAt: today() });
      event.currentTarget.reset();
      saveState();
      renderAll();
      return;
    }
    let item = kb(currentProject().id, data.category, data.title, data.content);
    const response = await apiPost(`/api/projects/${currentProject().id}/knowledge`, data);
    if (response?.item) item = response.item;
    state.knowledge.unshift(item);
    event.currentTarget.reset();
    saveState();
    renderAll();
  });
}

function renderTopics() {
  const items = byProject(state.topics);
  const visibleItems = items.filter((item) => item.status !== "已删除");
  const topicCounts = countBy(items, (item) => item.status || "备选");
  $("#topicsView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增选题</h2>
        <form class="form-grid" id="topicForm">
          <label class="wide">选题标题<input name="title" required placeholder="例如：银行面试自我介绍怎么讲才不空" /></label>
          <label>目标用户<input name="targetUser" required placeholder="例如：考前 7 天用户" /></label>
          <label>内容目标<select name="goal"><option>增加关注</option><option>咨询</option><option>留资</option><option>预约</option><option>成交/订单</option><option>入驻/合作</option></select></label>
          <label>适合平台<select name="platform">${platforms.map((item) => `<option>${item}</option>`).join("")}</select></label>
          <label>优先级<select name="priority"><option>高</option><option>中</option><option>低</option></select></label>
          <label class="wide">用户痛点<input name="painPoint" required placeholder="为什么用户会关心这个内容" /></label>
          <label class="wide">开头钩子<input name="hook" required placeholder="前 3 秒或标题吸引点" /></label>
          <label class="wide">转化引导<input name="cta" required placeholder="私信、预约、留资、咨询" /></label>
          <button class="primary wide" type="submit">加入选题库</button>
        </form>
        ${markdownImportPanel("topics", "Markdown 批量导入选题", "## 银行面试自我介绍为什么总像背稿\\n目标用户：考前 7 天用户\\n内容目标：咨询\\n平台：小红书\\n优先级：高\\n痛点：表达空泛，不知道如何匹配岗位\\n钩子：别再背模板了，面试官听得出来\\n引导：私信领取结构化模板")}
      </section>
      <section class="card stack">
        <div class="row">
          <h2>选题库</h2>
          <button class="secondary" type="button" onclick="autoCreateTopics()">AI 生成 3 个选题</button>
        </div>
        <div class="three-col">
          <div class="metric"><span>备选</span><strong>${topicCounts["备选"] || 0}</strong></div>
          <div class="metric"><span>使用中</span><strong>${topicCounts["使用中"] || 0}</strong></div>
          <div class="metric"><span>已生成</span><strong>${topicCounts["已生成"] || 0}</strong></div>
        </div>
        <div class="list">
          ${visibleItems.length ? visibleItems.map(renderTopicItem).join("") : `<div class="empty">还没有可用选题，可以手动添加或生成样例。</div>`}
        </div>
      </section>
    </div>
  `;
  $("#topicForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    let item = topic(currentProject().id, data.title, data.targetUser, data.goal, data.platform, data.painPoint, data.hook, data.cta, data.priority, "使用中");
    const response = await apiPost(`/api/projects/${currentProject().id}/topics`, { ...data, status: "使用中" });
    if (response?.item) item = response.item;
    state.topics.unshift(item);
    event.currentTarget.reset();
    saveState();
    renderAll();
  });
}

function renderTopicItem(item) {
  return `
    <article class="list-item">
      <div class="item-top">
        <div>
          <h3>${escapeHtml(item.title)}</h3>
          <p class="small">${escapeHtml(item.platform)} · ${escapeHtml(item.goal)} · ${escapeHtml(item.targetUser)}</p>
        </div>
        <span class="tag ${item.status === "使用中" ? "green" : item.status === "已生成" ? "blue" : item.priority === "高" ? "red" : item.priority === "中" ? "gold" : "blue"}">${escapeHtml(item.status || item.priority)}</span>
      </div>
      <p class="muted">${escapeHtml(item.hook)}</p>
      <div class="row">
        <p class="small">痛点：${escapeHtml(item.painPoint)}</p>
        <div class="button-row">
          <button class="secondary" type="button" onclick="useTopic('${item.id}')">使用并生成</button>
          <button class="ghost" type="button" onclick="setTopicStatus('${item.id}', '备选')">备选</button>
          <button class="danger" type="button" onclick="setTopicStatus('${item.id}', '已删除')">删除</button>
        </div>
      </div>
    </article>
  `;
}

function renderGenerator() {
  const topics = byProject(state.topics);
  $("#generatorView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>AI 生成中心</h2>
        <form class="form-grid" id="generatorForm">
          <label class="wide">选择选题<select name="topicId">${topics.map((item) => `<option value="${item.id}" ${state.pendingTopicId === item.id ? "selected" : ""}>${escapeHtml(item.title)}</option>`).join("")}</select></label>
          <label>发布平台<select name="platform">${platforms.map((item) => `<option>${item}</option>`).join("")}</select></label>
          <label>内容形式<select name="contentType"><option>图文笔记</option><option>短视频脚本</option><option>公众号长文</option><option>朋友圈文案</option><option>社群话术</option></select></label>
          <label>AI 角色<select name="agent"><option>多项目文案 AI</option><option>抖音脚本 AI</option><option>小红书文案 AI</option><option>视频导演 AI</option><option>私域转化 AI</option></select></label>
          <label>输出重点<select name="focus"><option>咨询转化</option><option>痛点教育</option><option>案例种草</option><option>活动促销</option><option>招募合作</option></select></label>
          <button class="primary wide" type="submit" ${topics.length ? "" : "disabled"}>生成并进入审核</button>
        </form>
        ${markdownImportPanel("contents", "Markdown 导入已有内容", "## 小红书：银行面试自我介绍怎么讲\\n平台：小红书\\n形式：图文笔记\\n状态：待审核\\n正文：这里粘贴正文。\\n脚本：这里粘贴视频脚本。\\n风险：低风险")}
      </section>
      <section class="card stack">
        <div class="row">
          <h2>生成结果预览</h2>
          <span class="tag">先审后发</span>
        </div>
        <pre class="ai-output" id="aiOutput">选择选题后生成内容。系统会读取当前项目知识库，避免混用其他项目资料。</pre>
      </section>
    </div>
  `;
  $("#generatorForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const generated = await generateContentWithAi(data);
    const response = await apiPost(`/api/projects/${currentProject().id}/contents`, generated);
    state.contents.unshift(normalizeContentItem(response?.item || generated));
    const usedTopic = state.topics.find((item) => item.id === data.topicId);
    if (usedTopic) {
      usedTopic.status = "已生成";
      await apiPatch(`/api/projects/${currentProject().id}/topics/${usedTopic.id}`, { status: "已生成" });
    }
    delete state.pendingTopicId;
    saveState();
    $("#aiOutput").textContent = formatGeneratedContent(generated);
    renderProjectStrip();
  });
}

function renderWorkflow() {
  const project = currentProject();
  const workflows = byProject(state.workflows);
  const availableTopics = byProject(state.topics);
  $("#workflowView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <div class="row">
          <div>
            <h2>二期工作流自动化</h2>
            <p class="muted">输入一个运营目标，自动生成选题、多平台文案、短视频脚本、封面方案、风险审核和审核通知。</p>
          </div>
          <span class="tag green">半自动</span>
        </div>
        <form class="form-grid" id="workflowForm">
          <label class="wide">工作流名称<input name="name" required value="${escapeHtml(project.name)} 内容生产流水线" /></label>
          <label class="wide">本轮运营目标<input name="trigger" required value="围绕阶段重点“${escapeHtml(projectStageFocus(project))}”生成一批可发布内容，同时兼顾 ${escapeHtml(projectGoalText(project))}" /></label>
          <label>生成选题数<select name="topicCount"><option>2</option><option selected>3</option><option>4</option><option>5</option></select></label>
          <label>主推平台<select name="platformPreset"><option value="growth">小红书 / 抖音 / 视频号 / 公众号</option><option value="private">朋友圈 / 社群 / 企业微信</option><option value="seo">公众号 / 官网 / 小红书</option></select></label>
          <label>风险策略<select name="riskMode"><option value="strict">严格：高风险必须退回</option><option value="normal">标准：全部进入人工审核</option></select></label>
          <label>通知对象<input name="owner" value="${escapeHtml(project.owner || "项目负责人")}" /></label>
          <button class="primary wide" type="submit">运行二期自动化工作流</button>
        </form>
      </section>
      <section class="card stack">
        <div class="row">
          <h2>自动化能力</h2>
          <span class="tag blue">一期手工 -> 二期流水线</span>
        </div>
        ${checklist([
          ["自动读取当前项目知识库", byProject(state.knowledge).length > 0],
          ["自动生成选题", true],
          ["自动生成多平台内容", true],
          ["自动生成视频脚本与封面方案", true],
          ["自动风险审核", state.automationSettings.autoRiskAudit],
          ["自动通知负责人审核", state.automationSettings.autoNotifyOwner],
          ["仍需人工发布", state.automationSettings.requireHumanReview]
        ])}
      </section>
    </div>
    <section class="table-card" style="margin-top:14px">
      <div class="toolbar">
        <h2>工作流运行记录</h2>
        <button class="secondary" type="button" onclick="createWorkflowFromExistingTopics()">用现有 ${availableTopics.length} 个选题生成内容</button>
      </div>
      <table class="table">
        <thead><tr><th>名称</th><th>状态</th><th>选题</th><th>内容</th><th>风险摘要</th><th>更新时间</th></tr></thead>
        <tbody>
          ${workflows.length ? workflows.map((item) => `
            <tr>
              <td>${escapeHtml(item.name)}</td>
              <td><span class="tag ${item.status === "已完成" ? "green" : "gold"}">${escapeHtml(item.status)}</span></td>
              <td>${item.generatedTopicIds.length}</td>
              <td>${item.generatedContentIds.length}</td>
              <td>${escapeHtml(item.auditSummary || "暂无")}</td>
              <td>${escapeHtml(item.updatedAt)}</td>
            </tr>
          `).join("") : `<tr><td colspan="6" class="empty">还没有运行工作流。</td></tr>`}
        </tbody>
      </table>
    </section>
  `;
  $("#workflowForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const targetPlatforms = resolvePlatformPreset(data.platformPreset);
    await runWorkflow({
      name: data.name,
      trigger: data.trigger,
      topicCount: Number(data.topicCount) || 3,
      targetPlatforms,
      owner: data.owner,
      riskMode: data.riskMode,
      useExistingTopics: false
    });
  });
}

function renderReview() {
  const groups = ["AI 已生成", "待审核", "需修改", "审核通过"];
  const contents = byProject(state.contents);
  $("#reviewView").innerHTML = `
    <div class="toolbar">
      <h2>审核中心</h2>
      <span class="tag gold">高风险内容必须人工审核</span>
    </div>
    <div class="kanban">
      ${groups.map((status) => `
        <section class="kanban-col">
          <h3>${status}</h3>
          <div class="list">
            ${contents.filter((item) => item.status === status).map(renderReviewCard).join("") || `<div class="empty">暂无</div>`}
          </div>
        </section>
      `).join("")}
    </div>
  `;
}

function renderReviewCard(item) {
  return `
    <article class="list-item">
      <div class="item-top">
        <h3>${escapeHtml(item.title)}</h3>
        <span class="tag">${escapeHtml(item.platform)}</span>
      </div>
      <p class="small">${escapeHtml(item.risk.level)}：${escapeHtml(item.risk.summary)}</p>
      <div class="row">
        <button class="ghost" type="button" onclick="moveContent('${item.id}', '需修改')">退回</button>
        <button class="secondary" type="button" onclick="moveContent('${item.id}', '审核通过')">通过</button>
      </div>
    </article>
  `;
}

function renderCalendar() {
  const contents = byProject(state.contents).filter((item) => item.status === "审核通过" || item.status === "已发布");
  const schedules = byProject(state.schedules);
  const days = Array.from({ length: 14 }, (_, index) => {
    const date = new Date();
    date.setDate(date.getDate() + index);
    return date.toISOString().slice(0, 10);
  });
  $("#calendarView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增发布计划</h2>
        <form class="form-grid" id="scheduleForm">
          <label class="wide">内容<select name="contentId">${contents.map((item) => `<option value="${item.id}">${escapeHtml(item.title)}</option>`).join("")}</select></label>
          <label>发布平台<select name="platform">${platforms.map((item) => `<option>${item}</option>`).join("")}</select></label>
          <label>发布时间<input name="publishTime" type="datetime-local" required /></label>
          <label>发布账号<input name="account" placeholder="账号名称" /></label>
          <label>负责人<input name="owner" placeholder="负责人" /></label>
          <button class="primary wide" type="submit" ${contents.length ? "" : "disabled"}>加入排期</button>
        </form>
      </section>
      <section class="card">
        <h2>未来 14 天</h2>
        <div class="calendar-grid">
          ${days.map((day) => `
            <div class="day">
              <strong>${day.slice(5)}</strong>
              ${schedules.filter((item) => item.publishTime?.slice(0, 10) === day).map((item) => `<div class="event">${escapeHtml(item.platform)}｜${escapeHtml(item.title)}</div>`).join("")}
            </div>
          `).join("")}
        </div>
      </section>
    </div>
  `;
  $("#scheduleForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    const content = state.contents.find((item) => item.id === data.contentId);
    state.schedules.unshift({
      id: id("schedule"),
      projectId: currentProject().id,
      contentId: data.contentId,
      title: content?.title || "未命名内容",
      platform: data.platform,
      publishTime: data.publishTime,
      account: data.account || "未填写",
      owner: data.owner || "未分配",
      status: "待发布",
      publishUrl: "",
      notes: ""
    });
    content.status = "已发布";
    saveState();
    renderAll();
  });
}

function renderMetrics() {
  const rows = byProject(state.metrics);
  $("#metricsView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>手动记录数据</h2>
        <form class="form-grid" id="metricForm">
          <label>平台<select name="platform">${platforms.slice(0, 5).map((item) => `<option>${item}</option>`).join("")}</select></label>
          ${["views:阅读/播放", "likes:点赞", "saves:收藏", "comments:评论", "shares:转发", "messages:私信", "leads:线索", "bookings:预约", "deals:成交"].map((item) => {
            const [name, label] = item.split(":");
            return `<label>${label}<input name="${name}" type="number" min="0" value="0" /></label>`;
          }).join("")}
          <button class="primary wide" type="submit">保存数据</button>
        </form>
        ${markdownImportPanel("metrics", "Markdown 批量导入数据", "## 小红书 2026-07-02\\n平台：小红书\\n曝光：1000\\n点赞：80\\n收藏：20\\n评论：10\\n转发：5\\n私信：8\\n线索：3\\n成交：1")}
      </section>
      <section class="card stack">
        <div class="row">
          <h2>AI 周复盘</h2>
          <button class="secondary" type="button" onclick="renderAll()">刷新</button>
        </div>
        <pre class="ai-output">${escapeHtml(buildReviewReport())}</pre>
      </section>
    </div>
    <section class="table-card" style="margin-top:14px">
      <table class="table">
        <thead><tr><th>平台</th><th>曝光</th><th>互动</th><th>私信</th><th>线索</th><th>预约</th><th>成交</th><th>日期</th></tr></thead>
        <tbody>${rows.map((row) => `<tr><td>${escapeHtml(row.platform)}</td><td>${row.views}</td><td>${Number(row.likes) + Number(row.saves) + Number(row.comments) + Number(row.shares)}</td><td>${row.messages}</td><td>${row.leads}</td><td>${row.bookings}</td><td>${row.deals}</td><td>${row.recordedAt}</td></tr>`).join("")}</tbody>
      </table>
    </section>
  `;
  $("#metricForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    state.metrics.unshift(metric(currentProject().id, data.platform, ...["views", "likes", "saves", "comments", "shares", "messages", "leads", "deals"].map((key) => Number(data[key]) || 0)));
    saveState();
    renderAll();
  });
}

function renderLeads() {
  const items = byProject(state.leads);
  $("#leadsView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增客户线索</h2>
        <form class="form-grid" id="leadForm">
          <label>来源平台<select name="sourcePlatform">${platforms.map((item) => `<option>${item}</option>`).join("")}</select></label>
          <label>客户类型<select name="leadType"><option>个人</option><option>企业</option><option>服务商</option><option>合作方</option></select></label>
          <label class="wide">客户需求<input name="demand" required placeholder="用户想要什么" /></label>
          <label>联系方式<input name="contact" placeholder="手机 / 微信 / 邮箱" /></label>
          <label>跟进人<input name="owner" placeholder="负责人" /></label>
          <label>跟进状态<select name="status"><option>新线索</option><option>已联系</option><option>已报价</option><option>已预约</option><option>已成交</option><option>已流失</option></select></label>
          <button class="primary wide" type="submit">保存线索</button>
        </form>
        ${markdownImportPanel("leads", "Markdown 批量导入线索", "## 银行面试考前 10 天想练习\\n来源平台：小红书\\n客户类型：个人\\n联系方式：微信待添加\\n状态：新线索\\n跟进人：运营\\n备注：优先跟进")}
      </section>
      <section class="card stack">
        <div class="row">
          <h2>线索列表</h2>
          <span class="tag blue">${items.length} 条</span>
        </div>
        <div class="list">
          ${items.map((item) => `
            <article class="list-item">
              <div class="item-top">
                <h3>${escapeHtml(item.demand)}</h3>
                <span class="tag ${item.status === "已成交" ? "green" : "gold"}">${escapeHtml(item.status)}</span>
              </div>
              <p class="small">${escapeHtml(item.sourcePlatform)} · ${escapeHtml(item.leadType)} · ${escapeHtml(item.contact || "未填写联系方式")}</p>
              <p class="muted">跟进人：${escapeHtml(item.owner || "未分配")}</p>
            </article>
          `).join("") || `<div class="empty">暂无线索。</div>`}
        </div>
      </section>
    </div>
  `;
  $("#leadForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    state.leads.unshift(lead(currentProject().id, data.sourcePlatform, data.leadType, data.demand, data.contact, data.status, data.owner));
    event.currentTarget.reset();
    saveState();
    renderAll();
  });
}

function renderAssets() {
  const items = byProject(state.assets);
  $("#assetsView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增素材</h2>
        <form class="form-grid" id="assetForm">
          <label>素材类型<select name="assetType"><option>图片</option><option>视频</option><option>音频</option><option>文档</option><option>Logo</option><option>模板</option></select></label>
          <label>分类<input name="category" value="项目素材" /></label>
          <label class="wide">素材名称<input name="title" required placeholder="例如：产品截图、客户案例、口播素材" /></label>
          <label>使用权限<select name="usageRight"><option>公开可用</option><option>内部使用</option><option>需客户授权</option><option>禁止跨项目</option></select></label>
          <label>是否公共素材<select name="isPublic"><option value="false">项目独享</option><option value="true">公共素材</option></select></label>
          <label class="wide">标签<input name="tags" placeholder="用逗号分隔，例如：案例,报告,封面" /></label>
          <button class="primary wide" type="submit">保存素材记录</button>
        </form>
        ${markdownImportPanel("assets", "Markdown 批量导入素材", "## 面试报告页截图\\n素材类型：图片\\n分类：项目素材\\n使用权限：公开可用\\n是否公共：否\\n标签：报告,产品截图")}
      </section>
      <section class="card stack">
        <div class="row">
          <h2>当前项目素材库</h2>
          <span class="tag blue">${items.length} 条</span>
        </div>
        <div class="list">
          ${items.map((item) => `
            <article class="list-item">
              <div class="item-top">
                <h3>${escapeHtml(item.title)}</h3>
                <span class="tag ${item.isPublic ? "green" : "gold"}">${item.isPublic ? "公共" : "项目独享"}</span>
              </div>
              <p class="small">${escapeHtml(item.assetType)} · ${escapeHtml(item.category)} · ${escapeHtml(item.usageRight)}</p>
              <p class="muted">标签：${escapeHtml(item.tags || "无")}</p>
            </article>
          `).join("") || `<div class="empty">还没有素材记录。</div>`}
        </div>
      </section>
    </div>
  `;
  $("#assetForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    state.assets.unshift(asset(currentProject().id, data.assetType, data.title, data.category, data.usageRight, data.isPublic === "true", data.tags));
    event.currentTarget.reset();
    saveState();
    renderAll();
  });
}

function renderTemplates() {
  $("#templatesView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增运营模板</h2>
        <form class="form-grid" id="templateForm">
          <label class="wide">模板名称<input name="name" required placeholder="例如：小红书案例种草模板" /></label>
          <label>适用平台<select name="platform">${platforms.map((item) => `<option>${item}</option>`).join("")}</select></label>
          <label>内容类型<select name="contentType"><option>图文笔记</option><option>短视频脚本</option><option>公众号长文</option><option>私域话术</option><option>SEO 文章</option></select></label>
          <label>共享范围<select name="isPublic"><option value="true">全项目可复用</option><option value="false">仅当前项目</option></select></label>
          <label class="wide">结构说明<textarea name="structure" required placeholder="例如：痛点开场 -> 案例拆解 -> 方法步骤 -> 转化引导"></textarea></label>
          <button class="primary wide" type="submit">保存模板</button>
        </form>
        ${markdownImportPanel("templates", "Markdown 批量导入模板", "## 小红书痛点笔记模板\\n平台：小红书\\n内容类型：图文笔记\\n共享：是\\n结构：痛点开场 -> 误区拆解 -> 3 步建议 -> 私信引导")}
      </section>
      <section class="card stack">
        <div class="row">
          <h2>模板中心</h2>
          <span class="tag green">${state.templates.length} 个模板</span>
        </div>
        <div class="list">
          ${state.templates.map((item) => `
            <article class="list-item">
              <div class="item-top">
                <h3>${escapeHtml(item.name)}</h3>
                <span class="tag ${item.isPublic ? "green" : "gold"}">${item.isPublic ? "公共模板" : "项目模板"}</span>
              </div>
              <p class="small">${escapeHtml(item.platform)} · ${escapeHtml(item.contentType)} · ${escapeHtml(item.status)}</p>
              <p class="muted">${escapeHtml(item.structure)}</p>
            </article>
          `).join("")}
        </div>
      </section>
    </div>
  `;
  $("#templateForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    state.templates.unshift(template(data.name, data.platform, data.contentType, data.structure, data.isPublic === "true"));
    saveState();
    renderAll();
  });
}

function renderPermissions() {
  $("#permissionsView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增成员 / 角色</h2>
        <form class="form-grid" id="memberForm">
          <label>姓名<input name="name" required placeholder="例如：运营负责人" /></label>
          <label>角色<select name="role"><option>超级管理员</option><option>项目负责人</option><option>运营人员</option><option>审核人员</option><option>设计/剪辑</option><option>客服</option><option>销售</option><option>数据分析人员</option><option>外部合作人员</option></select></label>
          <label>授权范围<select name="scope"><option>所有项目</option>${state.projects.map((project) => `<option>${escapeHtml(project.name)}</option>`).join("")}</select></label>
          <label class="wide">权限说明<input name="permission" required placeholder="例如：选题、生成内容、提交审核" /></label>
          <button class="primary wide" type="submit">保存权限</button>
        </form>
        ${markdownImportPanel("members", "Markdown 批量导入成员/角色", "## 运营同学\\n角色：运营人员\\n范围：当前项目\\n权限：选题、生成、提交审核\\n状态：启用")}
      </section>
      <section class="table-card">
        <div class="toolbar">
          <h2>权限管理</h2>
          <span class="tag blue">${state.members.length} 人</span>
        </div>
        <table class="table">
          <thead><tr><th>成员</th><th>角色</th><th>范围</th><th>权限</th><th>状态</th></tr></thead>
          <tbody>${state.members.map((item) => `<tr><td>${escapeHtml(item.name)}</td><td>${escapeHtml(item.role)}</td><td>${escapeHtml(item.scope)}</td><td>${escapeHtml(item.permission)}</td><td><span class="tag green">${escapeHtml(item.status)}</span></td></tr>`).join("")}</tbody>
        </table>
      </section>
    </div>
  `;
  $("#memberForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    state.members.unshift(member(data.name, data.role, data.scope, data.permission));
    saveState();
    renderAll();
  });
}

function renderModels() {
  $("#modelsView").innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增模型路由</h2>
        <form class="form-grid" id="modelForm">
          <label>任务类型<input name="taskType" required placeholder="例如：直播脚本" /></label>
          <label>模型名称<input name="modelName" required placeholder="例如：高质量模型" /></label>
          <label>策略<select name="policy"><option>标准</option><option>低成本</option><option>高质量</option><option>严格</option></select></label>
          <label>千 tokens 成本<input name="unitCost" type="number" step="0.001" value="0.012" /></label>
          <label class="wide">适用说明<input name="usage" required placeholder="这个模型用在哪些任务" /></label>
          <button class="primary wide" type="submit">保存路由</button>
        </form>
        ${markdownImportPanel("models", "Markdown 批量导入模型路由", "## 文案生成\\n模型：gpt-4.1-mini\\n供应商：openai\\n策略：标准\\n成本：0.012\\n说明：小红书、朋友圈、社群等轻量内容")}
      </section>
      <section class="table-card">
        <div class="toolbar">
          <h2>模型路由</h2>
          <span class="tag gold">统一调用，按任务分发</span>
        </div>
        <table class="table">
          <thead><tr><th>任务</th><th>模型</th><th>策略</th><th>成本</th><th>说明</th></tr></thead>
          <tbody>${state.modelRoutes.map((item) => `<tr><td>${escapeHtml(item.taskType)}</td><td>${escapeHtml(item.modelName)}</td><td>${escapeHtml(item.policy)}</td><td>¥${Number(item.unitCost).toFixed(3)}</td><td>${escapeHtml(item.usage)}</td></tr>`).join("")}</tbody>
        </table>
      </section>
    </div>
  `;
  $("#modelForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    state.modelRoutes.unshift(modelRoute(data.taskType, data.modelName, data.policy, Number(data.unitCost) || 0, data.usage));
    saveState();
    renderAll();
  });
}

function renderCosts() {
  const rows = byProject(state.costLogs);
  const total = rows.reduce((sum, item) => sum + Number(item.cost || 0), 0);
  const tokens = rows.reduce((sum, item) => sum + Number(item.tokens || 0), 0);
  $("#costsView").innerHTML = `
    <div class="project-strip">
      <article class="metric"><span>本项目成本</span><strong>¥${total.toFixed(2)}</strong></article>
      <article class="metric"><span>Tokens</span><strong>${formatNumber(tokens)}</strong></article>
      <article class="metric"><span>调用次数</span><strong>${rows.length}</strong></article>
      <article class="metric"><span>平均成本</span><strong>¥${rows.length ? (total / rows.length).toFixed(2) : "0.00"}</strong></article>
    </div>
    <div class="two-col">
      <section class="form-card">
        <h2>记录 AI 调用成本</h2>
        <form class="form-grid" id="costForm">
          <label>任务类型<select name="taskType">${state.modelRoutes.map((item) => `<option>${escapeHtml(item.taskType)}</option>`).join("")}</select></label>
          <label>模型名称<input name="modelName" value="${escapeHtml(state.modelRoutes[0]?.modelName || "通用大模型")}" /></label>
          <label>Tokens<input name="tokens" type="number" min="0" value="3000" /></label>
          <label>成本<input name="cost" type="number" min="0" step="0.01" value="0.05" /></label>
          <button class="primary wide" type="submit">保存成本</button>
        </form>
        ${markdownImportPanel("costs", "Markdown 批量导入成本", "## 文案生成\\n模型：mock-copywriter\\nTokens：3000\\n成本：0.05")}
      </section>
      <section class="table-card">
        <h2>成本明细</h2>
        <table class="table">
          <thead><tr><th>任务</th><th>模型</th><th>Tokens</th><th>成本</th><th>日期</th></tr></thead>
          <tbody>${rows.map((item) => `<tr><td>${escapeHtml(item.taskType)}</td><td>${escapeHtml(item.modelName)}</td><td>${formatNumber(item.tokens)}</td><td>¥${Number(item.cost).toFixed(2)}</td><td>${escapeHtml(item.createdAt)}</td></tr>`).join("")}</tbody>
        </table>
      </section>
    </div>
  `;
  $("#costForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    state.costLogs.unshift(costLog(currentProject().id, data.taskType, data.modelName, Number(data.tokens) || 0, Number(data.cost) || 0));
    saveState();
    renderAll();
  });
}

function renderNotifications() {
  const items = byProject(state.notifications);
  $("#notificationsView").innerHTML = `
    <div class="toolbar">
      <h2>通知中心</h2>
      <button class="secondary" type="button" onclick="markAllNotificationsRead()">全部标记已读</button>
    </div>
    <div class="two-col">
      <section class="card stack">
        <div class="row">
          <h2>待办提醒</h2>
          <span class="tag gold">${items.filter((item) => item.status === "未读").length} 未读</span>
        </div>
        <div class="list">
          ${items.length ? items.map((item) => `
            <article class="list-item">
              <div class="item-top">
                <h3>${escapeHtml(item.title)}</h3>
                <span class="tag ${item.status === "未读" ? "gold" : "green"}">${escapeHtml(item.status)}</span>
              </div>
              <p class="muted">${escapeHtml(item.message)}</p>
              <p class="small">${new Date(item.createdAt).toLocaleString("zh-CN")}</p>
            </article>
          `).join("") : `<div class="empty">暂无通知。</div>`}
        </div>
      </section>
      <section class="card stack">
        <h2>自动通知规则</h2>
        ${checklist([
          ["内容生成后通知审核人", state.automationSettings.autoNotifyOwner],
          ["高风险内容置顶提醒", true],
          ["工作流完成后生成汇总", true],
          ["周报生成后提醒负责人", true],
          ["仍由人工确认发布", state.automationSettings.requireHumanReview]
        ])}
      </section>
    </div>
  `;
}

function renderAgents() {
  const agents = [
    ["项目运营总监 AI", "制定运营策略、平台建议、转化路径和风险提醒"],
    ["选题策划 AI", "根据项目知识库生成选题库和内容方向"],
    ["小红书文案 AI", "生成笔记、封面标题、标签和评论引导"],
    ["抖音脚本 AI", "生成口播稿、分镜、字幕和结尾引导"],
    ["视频导演 AI", "生成拍摄清单、B-roll 和封面方案"],
    ["风险审核 AI", "检查价格、承诺、隐私、法律和品牌偏离风险"],
    ["数据复盘 AI", "分析内容效果并生成下周建议"],
    ["客服话术 AI", "生成咨询回复、私信跟进和社群话术"]
  ];
  $("#agentsView").innerHTML = `
    <div class="three-col">
      ${agents.map(([name, desc]) => `
        <article class="card stack">
          <div class="row">
            <h2>${name}</h2>
            <span class="tag green">启用</span>
          </div>
          <p class="muted">${desc}</p>
          <pre class="small">当前项目：${escapeHtml(currentProject().name)}
品牌语气：${escapeHtml(currentProject().brandTone)}
禁止表达：${escapeHtml(currentProject().forbiddenWords)}</pre>
        </article>
      `).join("")}
    </div>
  `;
}

function markdownImportPanel(type, title, placeholder) {
  const enabled = state.settings?.featureFlags?.markdownImport !== false;
  return `
    <div class="markdown-import">
      <div class="row">
        <h3>${title}</h3>
        <span class="tag ${enabled ? "blue" : "red"}">${enabled ? "已开启" : "已关闭"}</span>
      </div>
      <textarea id="mdImport-${type}" ${enabled ? "" : "disabled"} placeholder="${escapeHtml(placeholder)}"></textarea>
      <div class="row">
        <p class="small">支持用二级标题分隔多条记录，字段用“字段：内容”。</p>
        <button class="secondary" type="button" onclick="importMarkdown('${type}')" ${enabled ? "" : "disabled"}>导入 Markdown</button>
      </div>
    </div>
  `;
}

function parseMarkdownRecords(text) {
  return String(text || "")
    .split(/\n(?=#{1,3}\s+)/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split(/\n+/).map((line) => line.trim()).filter(Boolean);
      const heading = lines[0]?.replace(/^#{1,3}\s*/, "").trim() || "未命名";
      const fields = { title: heading };
      const body = [];
      lines.slice(1).forEach((line) => {
        const match = line.match(/^([^:：]{1,12})[:：]\s*(.*)$/);
        if (match) {
          fields[normalizeMarkdownKey(match[1])] = match[2].trim();
        } else {
          body.push(line.replace(/^[-*]\s*/, ""));
        }
      });
      if (body.length) fields.content ||= body.join("\n");
      return fields;
    });
}

function normalizeMarkdownKey(key) {
  return {
    分类: "category",
    内容: "content",
    正文: "body",
    标题: "title",
    类型: "type",
    目标客户: "targetUsers",
    转化目标: "businessGoal",
    长期目标: "businessGoals",
    阶段重点: "stageFocus",
    品牌语气: "brandTone",
    禁止表达: "forbiddenWords",
    目标用户: "targetUser",
    内容目标: "goal",
    平台: "platform",
    优先级: "priority",
    痛点: "painPoint",
    钩子: "hook",
    引导: "cta",
    形式: "contentType",
    脚本: "script",
    风险: "riskLevel",
    来源平台: "sourcePlatform",
    客户类型: "leadType",
    联系方式: "contact",
    状态: "status",
    角色: "role",
    范围: "scope",
    权限: "permission",
    跟进人: "owner",
    备注: "notes",
    素材类型: "assetType",
    使用权限: "usageRight",
    是否公共: "isPublic",
    标签: "tags",
    内容类型: "contentType",
    共享: "isPublic",
    结构: "structure",
    曝光: "views",
    点赞: "likes",
    收藏: "saves",
    评论: "comments",
    转发: "shares",
    私信: "messages",
    线索: "leads",
    成交: "deals",
    模型: "modelName",
    供应商: "provider",
    策略: "policy",
    说明: "usage",
    Tokens: "tokens",
    成本: "cost"
  }[key.trim()] || key.trim();
}

async function importMarkdown(type) {
  const input = $(`#mdImport-${type}`);
  const records = parseMarkdownRecords(input?.value || "");
  if (!records.length) {
    alert("请先粘贴 Markdown 内容。");
    return;
  }
  try {
    for (const record of records) {
      await importMarkdownRecord(type, record);
    }
    if (apiSession.connected) await refreshBackendData();
    saveState();
    renderAll();
    alert(`已导入 ${records.length} 条。`);
  } catch (error) {
    alert(`导入失败：${error.message}`);
  }
}

async function importMarkdownRecord(type, record) {
  const projectId = currentProject().id;
  if (type === "projects") {
    let item = {
      id: id("project"),
      name: record.title,
      type: record.type || "服务平台",
      description: record.content || "",
      targetUsers: record.targetUsers || "",
      businessGoal: record.stageFocus || record.businessGoal || "咨询",
      businessGoals: record.businessGoals ? String(record.businessGoals).split(/[、,，/]/).map((item) => item.trim()).filter(Boolean) : [record.stageFocus || record.businessGoal || "咨询"],
      stageFocus: record.stageFocus || record.businessGoal || "咨询",
      brandTone: record.brandTone || "专业、真实、克制",
      forbiddenWords: record.forbiddenWords || "包过、保证、最低价、官方指定",
      owner: "未分配",
      status: "筹备中",
      createdAt: new Date().toISOString()
    };
    const response = await apiPost("/api/projects", item);
    state.projects.unshift(response?.project || item);
    return;
  }
  if (type === "knowledge") {
    let item = kb(projectId, record.category || "项目介绍", record.title, record.content || "");
    const response = await apiPost(`/api/projects/${projectId}/knowledge`, item);
    state.knowledge.unshift(response?.item || item);
    return;
  }
  if (type === "topics") {
    let item = topic(projectId, record.title, record.targetUser || "", record.goal || "咨询", record.platform || "小红书", record.painPoint || "", record.hook || "", record.cta || "", record.priority || "中");
    const response = await apiPost(`/api/projects/${projectId}/topics`, item);
    state.topics.unshift(response?.item || item);
    return;
  }
  if (type === "contents") {
    let item = normalizeContentItem({ id: id("content"), projectId, title: record.title, platform: record.platform || "小红书", contentType: record.contentType || "图文笔记", body: record.body || record.content || "", script: record.script || "", status: record.status || "待审核", risk: { level: record.riskLevel || "待审核", summary: "Markdown 导入内容，需人工审核。", hits: [], checks: [] }, createdAt: today() });
    const response = await apiPost(`/api/projects/${projectId}/contents`, item);
    state.contents.unshift(normalizeContentItem(response?.item || item));
    return;
  }
  if (type === "metrics") {
    state.metrics.unshift(metric(projectId, record.platform || "小红书", Number(record.views || 0), Number(record.likes || 0), Number(record.saves || 0), Number(record.comments || 0), Number(record.shares || 0), Number(record.messages || 0), Number(record.leads || 0), Number(record.deals || 0)));
    return;
  }
  if (type === "leads") {
    let item = lead(projectId, record.sourcePlatform || record.platform || "", record.leadType || "个人", record.title, record.contact || "", record.status || "新线索", record.owner || "");
    item.notes = record.notes || record.content || "";
    const response = await apiPost(`/api/projects/${projectId}/leads`, item);
    state.leads.unshift(response?.item || item);
    return;
  }
  if (type === "assets") {
    let item = asset(projectId, record.assetType || "文档", record.title, record.category || "项目素材", record.usageRight || "内部使用", /是|true|公共/.test(record.isPublic || ""), record.tags || "");
    const response = await apiPost(`/api/projects/${projectId}/assets`, item);
    state.assets.unshift(response?.item || item);
    return;
  }
  if (type === "templates") {
    state.templates.unshift(template(record.title, record.platform || "小红书", record.contentType || "图文笔记", record.structure || record.content || "", /是|true|公共/.test(record.isPublic || "")));
    return;
  }
  if (type === "members") {
    state.members.unshift(member(record.title, record.role || "运营人员", record.scope || currentProject().name, record.permission || "待配置"));
    return;
  }
  if (type === "models") {
    let item = modelRoute(record.title, record.modelName || "mock-model", record.policy || "标准", Number(record.cost || record.unitCost || 0.01), record.usage || "");
    item.provider = record.provider || state.settings?.activeProvider || "mock";
    const response = await apiPost("/api/model-routes", item);
    state.modelRoutes.unshift(response?.modelRoute || item);
    return;
  }
  if (type === "costs") {
    let item = costLog(projectId, record.title, record.modelName || "unknown", Number(record.tokens || 0), Number(record.cost || 0));
    const response = await apiPost(`/api/projects/${projectId}/costs`, item);
    state.costLogs.unshift(response?.item || item);
  }
}

async function importKnowledgeFiles() {
  const input = $("#knowledgeFileInput");
  const files = Array.from(input?.files || []);
  const category = $("#knowledgeFileCategory")?.value || "文件导入";
  if (!files.length) {
    alert("请先选择 .docx、.md 或 .txt 文件。");
    return;
  }

  let imported = 0;
  for (const file of files) {
    const extension = file.name.split(".").pop().toLowerCase();
    if (!["docx", "md", "txt"].includes(extension)) {
      alert(`暂不支持：${file.name}`);
      continue;
    }
    if (extension === "docx" && !apiSession.connected) {
      alert("Word 文件需要连接后端解析，请先点击顶部“连接后端”。");
      continue;
    }

    let item;
    if (apiSession.connected) {
      const payload = {
        projectId: currentProject().id,
        filename: file.name,
        title: file.name.replace(/\.[^.]+$/, ""),
        category,
        contentBase64: await readFileAsBase64(file)
      };
      if (extension === "md" || extension === "txt") {
        payload.contentText = await readFileAsText(file);
      }
      const response = await apiPost("/api/import/knowledge-file", payload);
      item = response?.item;
    } else {
      const text = await readFileAsText(file);
      item = kb(currentProject().id, category, file.name.replace(/\.[^.]+$/, ""), text);
      item.sourceType = "file";
      item.sourceFileName = file.name;
    }

    if (item) {
      state.knowledge.unshift(item);
      imported += 1;
    }
  }

  input.value = "";
  saveState();
  renderAll();
  alert(`已导入 ${imported} 个文件到知识库。`);
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`));
    reader.readAsText(file, "utf-8");
  });
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.includes(",") ? result.split(",").pop() : result);
    };
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function generateContentWithAi(form) {
  if (!apiSession.connected) return generateContent(form);
  const project = currentProject();
  const selectedTopic = state.topics.find((item) => item.id === form.topicId);
  const knowledge = byProject(state.knowledge);
  try {
    const result = await apiPost("/api/ai/generate", {
      projectId: project.id,
      taskType: "文案生成",
      input: {
        project,
        topic: selectedTopic,
        knowledge,
        platform: form.platform,
        contentType: form.contentType,
        agent: form.agent,
        focus: form.focus
      }
    });
    const output = result?.output || {};
    const textForAudit = `${output.body || ""}\n${output.script || ""}`;
    return {
      id: id("content"),
      projectId: project.id,
      topicId: selectedTopic?.id || "",
      workflowId: "",
      platform: form.platform,
      contentType: form.contentType,
      agent: form.agent,
      focus: form.focus,
      title: output.title || selectedTopic?.title || "AI 生成内容",
      body: output.body || "",
      script: output.script || "",
      coverText: output.coverText || output.coverPrompt || "",
      storyboard: output.storyboard || buildStoryboard(form.platform, selectedTopic, project),
      coverPrompt: output.coverPrompt || "",
      status: "AI 已生成",
      reviewer: "待分配",
      publishTime: "",
      publishUrl: "",
      risk: auditContent(textForAudit, project),
      createdAt: today(),
      aiRoute: result.route
    };
  } catch (error) {
    alert(`真实 AI 生成失败，已使用本地兜底：${error.message}`);
    return generateContent(form);
  }
}

function generateContent(form) {
  const project = currentProject();
  const selectedTopic = state.topics.find((item) => item.id === form.topicId);
  const knowledge = byProject(state.knowledge).map((item) => `${item.category}：${item.content}`).join("\n");
  const title = selectedTopic?.title || "未命名选题";
  const intro = selectedTopic?.hook || "用真实问题开头，快速进入用户痛点。";
  const body = [
    intro,
    "",
    `这条内容面向${selectedTopic?.targetUser || project.targetUsers}，核心痛点是：${selectedTopic?.painPoint || "用户需要更清晰的解决方案"}。`,
    "",
    "内容结构：",
    "1. 先指出一个常见误区，降低用户防备。",
    "2. 用 3 个步骤给出可执行方法。",
    "3. 结合项目服务说明下一步怎么做。",
    "4. 结尾引导用户咨询或留资。",
    "",
    "发布文案：",
    `很多人做${project.name}相关决策时，最大的问题不是没有需求，而是不知道如何判断自己现在卡在哪里。`,
    `如果你也遇到类似情况，可以先把目标、现状和最担心的问题列出来，我们会按“诊断-方案-行动”的方式给你一个可执行建议。`,
    "",
    `转化引导：${selectedTopic?.cta || "私信咨询，领取初步方案"}`
  ].join("\n");
  const script = [
    "短视频脚本：",
    `开头 3 秒：${intro}`,
    "镜头 1：展示用户常见困惑，字幕突出痛点。",
    "镜头 2：拆解 3 个判断标准。",
    "镜头 3：给出一个真实但不夸大的案例表达。",
    "镜头 4：提醒风险边界，避免过度承诺。",
    `结尾：${selectedTopic?.cta || "引导咨询"}`
  ].join("\n");
  const risk = auditContent(`${body}\n${script}`, project, knowledge);
  return {
    id: id("content"),
    projectId: project.id,
    topicId: selectedTopic?.id || "",
    workflowId: form.workflowId || "",
    platform: form.platform,
    contentType: form.contentType,
    agent: form.agent,
    focus: form.focus,
    title,
    body,
    script,
    coverText: title.length > 18 ? title.slice(0, 18) : title,
    storyboard: buildStoryboard(form.platform, selectedTopic, project),
    coverPrompt: buildCoverPrompt(form.platform, title, project),
    status: "AI 已生成",
    reviewer: "待分配",
    publishTime: "",
    publishUrl: "",
    risk,
    createdAt: today()
  };
}

function auditContent(text, project) {
  const forbidden = project.forbiddenWords.split(/[、,，\s]+/).filter(Boolean);
  const hits = forbidden.filter((word) => text.includes(word));
  const priceRelated = /价格|退款|定金|收费|套餐|优惠|免费/.test(text);
  const promiseRelated = /保证|一定成功|最低价|最便宜|官方指定|内部渠道|包过|必然成功|百分百/.test(text);
  const level = hits.length || promiseRelated ? "高风险" : priceRelated ? "中风险" : "低风险";
  return {
    level,
    summary: hits.length ? `包含禁止表达：${hits.join("、")}` : priceRelated ? "涉及价格或服务规则，需人工核对知识库。" : "未发现明显禁止表达，仍需人工确认价格、承诺和隐私风险。",
    hits,
    checks: [
      { label: "项目知识库隔离", passed: true },
      { label: "禁止表达", passed: hits.length === 0 },
      { label: "价格/退款核对", passed: !priceRelated },
      { label: "过度承诺", passed: !promiseRelated },
      { label: "隐私风险", passed: true }
    ]
  };
}

function formatGeneratedContent(item) {
  return [
    `标题：${item.title}`,
    `平台：${item.platform}`,
    `形式：${item.contentType}`,
    `AI 角色：${item.agent}`,
    `风险等级：${item.risk.level}`,
    "",
    item.body,
    "",
    item.script,
    "",
    "分镜 / 素材：",
    item.storyboard,
    "",
    `封面提示词：${item.coverPrompt}`,
    "",
    `封面文案：${item.coverText}`
  ].join("\n");
}

function buildStoryboard(platform, topicItem, project) {
  if (platform === "公众号" || platform === "官网") {
    return "长文结构：问题背景 -> 用户误区 -> 方法拆解 -> 案例/流程 -> 风险提醒 -> 咨询引导。";
  }
  return [
    `镜头 1：${topicItem?.hook || "痛点开场"}，字幕突出用户问题。`,
    `镜头 2：展示 ${project.name} 的方法框架，使用 3 个关键词。`,
    "镜头 3：给一个不夸大的案例或模拟场景。",
    "镜头 4：列出注意事项，避免绝对化承诺。",
    `镜头 5：${topicItem?.cta || "引导用户咨询或留资"}。`
  ].join("\n");
}

function buildCoverPrompt(platform, title, project) {
  return `${platform}封面：标题“${title}”，风格符合${project.brandTone}，画面简洁，突出痛点关键词，不使用夸张承诺、平台 logo 或敏感符号。`;
}

function buildWeeklyAdvice() {
  const project = currentProject();
  const metrics = byProject(state.metrics);
  const totalLeads = metrics.reduce((sum, item) => sum + Number(item.leads || 0), 0);
  const bestPlatform = metrics.slice().sort((a, b) => Number(b.leads || 0) - Number(a.leads || 0))[0]?.platform || project.defaultPlatforms?.[0] || "小红书";
  return `建议本周以“${projectStageFocus(project)}”为阶段重点，把 ${bestPlatform} 作为主阵地，同时保留“${projectGoalText(project)}”这些长期经营目标。每条内容都需要从当前项目知识库读取价格、服务规则和禁止表达；内容生成后先进入审核中心，再进入发布排期。当前线索数为 ${totalLeads}，建议补充 2 条高优先级选题和 1 条案例型内容。`;
}

function buildReviewReport() {
  const project = currentProject();
  const metrics = byProject(state.metrics);
  if (!metrics.length) return "暂无数据。请先手动记录阅读、互动、私信、线索和成交数据。";
  const totals = metrics.reduce((acc, item) => {
    ["views", "likes", "saves", "comments", "shares", "messages", "leads", "bookings", "deals"].forEach((key) => {
      acc[key] += Number(item[key]) || 0;
    });
    return acc;
  }, { views: 0, likes: 0, saves: 0, comments: 0, shares: 0, messages: 0, leads: 0, bookings: 0, deals: 0 });
  const best = metrics.slice().sort((a, b) => Number(b.leads || 0) - Number(a.leads || 0))[0];
  return [
    `项目：${project.name}`,
    `本周表现最好的平台：${best?.platform || "暂无"}`,
    `累计曝光：${totals.views}`,
    `互动总量：${totals.likes + totals.saves + totals.comments + totals.shares}`,
    `私信：${totals.messages}`,
    `线索：${totals.leads}`,
    `预约：${totals.bookings}`,
    `成交：${totals.deals}`,
    "",
    "表现好的原因：有明确痛点和转化引导的平台更容易产生线索。",
    "表现差的内容：缺少案例、标题不够具体、结尾没有明确行动。",
    "下周建议继续做的选题：围绕用户真实问题、价格疑虑、服务流程和案例复盘。",
    "建议优化的标题方向：减少空泛词，增加场景、对象和结果。",
    "建议优化的转化话术：从“了解更多”改为“私信发送目标，我给你初步判断”。"
  ].join("\n");
}

function checklist(items) {
  return `<div class="list">${items.map(([label, ok]) => `<div class="list-item row"><span>${label}</span><span class="tag ${ok ? "green" : "red"}">${ok ? "已配置" : "待补充"}</span></div>`).join("")}</div>`;
}

async function autoCreateTopics() {
  const project = currentProject();
  if (apiSession.connected) {
    try {
      const response = await apiPost("/api/ai/topics", {
        projectId: project.id,
        count: 3
      });
      if (response?.topics?.length) {
        response.topics.forEach((item) => upsertById(state.topics, item));
        saveState();
        renderAll();
        const runtime = response.ai?.route?.runtime;
        if (runtime?.mode?.startsWith("mock")) {
          alert(`已生成选题，但当前使用 ${runtime.mode}：${runtime.message}`);
        }
        return;
      }
    } catch (error) {
      alert(`真实 AI 选题生成失败，已使用本地兜底：${error.message}`);
    }
  }
  const base = [
    [`${project.targetUsers.split("、")[0] || "目标客户"}最容易忽略的 3 个判断标准`, "正在比较方案的用户", projectStageFocus(project), project.defaultPlatforms?.[0] || "小红书", "不知道如何判断服务是否靠谱", "别只看价格，这 3 点更关键", "私信领取判断清单", "高"],
    [`${project.name}用户最常问的 5 个问题`, "首次咨询用户", "咨询", "视频号", "担心踩坑，想先了解流程", "你问得最多的问题，我们一次讲清楚", "评论问题获取初步建议", "中"],
    [`一个真实案例看懂${project.name}怎么落地`, "有明确需求但还没行动的用户", "成交", "公众号", "缺少信任和案例证明", "同样的问题，别人是这样解决的", "预约一次初步沟通", "高"]
  ];
  base.forEach((args) => state.topics.unshift(topic(project.id, ...args)));
  saveState();
  renderAll();
}

async function runWorkflow(options) {
  const project = currentProject();
  if (apiSession.connected) {
    if (!options.useExistingTopics) {
      await apiPost("/api/ai/topics", {
        projectId: project.id,
        count: options.topicCount,
        trigger: options.trigger
      });
    }
    const workflowResponse = await apiPost(`/api/projects/${project.id}/workflows`, {
      name: options.name,
      trigger: options.trigger,
      topicCount: options.topicCount,
      targetPlatforms: options.targetPlatforms
    });
    if (workflowResponse?.item?.id) {
      await apiPost(`/api/workflows/${workflowResponse.item.id}/run`, {});
      await refreshBackendData();
      state.notifications.unshift(notification(
        project.id,
        "后端工作流已完成",
        `${options.name} 已通过后端接口生成内容，审计日志和成本日志已记录。`,
        "未读"
      ));
      saveState();
      activeView = "review";
      renderAll();
      return;
    }
  }

  const wf = workflow(project.id, options.name, options.trigger, options.topicCount, options.targetPlatforms, "运行中");
  state.workflows.unshift(wf);

  const topics = options.useExistingTopics
    ? byProject(state.topics).filter((item) => item.status !== "已删除").sort((a, b) => Number(b.status === "使用中") - Number(a.status === "使用中")).slice(0, Math.max(1, options.topicCount || 3))
    : createWorkflowTopics(project, options.topicCount, options.trigger);

  topics.forEach((item) => {
    if (!state.topics.some((topicItem) => topicItem.id === item.id)) {
      state.topics.unshift(item);
    }
  });
  wf.generatedTopicIds = topics.map((item) => item.id);
  wf.steps[0].status = "完成";

  const createdContents = [];
  topics.forEach((topicItem) => {
    options.targetPlatforms.forEach((platform) => {
      const content = generateContent({
        topicId: topicItem.id,
        platform,
        contentType: contentTypeForPlatform(platform),
        agent: agentForPlatform(platform),
        focus: options.trigger,
        workflowId: wf.id
      });
      content.status = content.risk.level === "高风险" && options.riskMode === "strict" ? "需修改" : "待审核";
      content.reviewer = options.owner || project.owner || "项目负责人";
      state.contents.unshift(content);
      createdContents.push(content);
    });
  });
  wf.generatedContentIds = createdContents.map((item) => item.id);
  wf.steps[1].status = "完成";
  wf.steps[2].status = "完成";
  wf.steps[3].status = "完成";
  wf.steps[4].status = "完成";
  wf.steps[5].status = "完成";

  const riskCounts = countBy(createdContents, (item) => item.risk.level);
  wf.auditSummary = `生成 ${createdContents.length} 条内容：低风险 ${riskCounts["低风险"] || 0}，中风险 ${riskCounts["中风险"] || 0}，高风险 ${riskCounts["高风险"] || 0}`;
  wf.status = "已完成";
  wf.updatedAt = today();

  state.costLogs.unshift(costLog(project.id, "工作流批量生成", routeForTask("文案生成").modelName, createdContents.length * 1800, createdContents.length * routeForTask("文案生成").unitCost * 1.8));
  state.costLogs.unshift(costLog(project.id, "风险审核", routeForTask("风险审核").modelName, createdContents.length * 420, createdContents.length * routeForTask("风险审核").unitCost * 0.42));

  state.notifications.unshift(notification(
    project.id,
    "工作流已完成",
    `${wf.name} 已生成 ${topics.length} 个选题和 ${createdContents.length} 条多平台内容，已进入审核中心。${wf.auditSummary}`,
    "未读"
  ));

  if (createdContents.some((item) => item.risk.level === "高风险")) {
    state.notifications.unshift(notification(
      project.id,
      "高风险内容待处理",
      "本轮工作流存在高风险内容，请在审核中心查看禁词、承诺或价格规则问题。",
      "未读"
    ));
  }

  saveState();
  activeView = "review";
  renderAll();
}

function createWorkflowTopics(project, count, trigger) {
  const templates = [
    ["用户为什么迟迟不下单", "犹豫用户", "信任不足，不知道下一步怎么判断", "不是你没需求，而是你还没判断清楚这 3 件事", "私信发送目标，获取初步判断"],
    ["新手最容易踩的 3 个坑", "首次了解用户", "怕踩坑、怕花冤枉钱、怕信息不透明", "第一次做这件事，先避开这 3 个坑", "评论关键词领取避坑清单"],
    ["一个案例看懂服务流程", "有明确需求用户", "想知道真实流程和交付结果", "同样的需求，我们会这样拆解", "预约一次初步沟通"],
    ["价格到底贵在哪里", "价格敏感用户", "只看价格，忽略服务边界和交付质量", "别只比价格，先看这 4 个交付细节", "私信获取服务对比表"],
    ["如何判断自己适不适合现在行动", "观望用户", "不知道现在是否该开始", "如果你符合这 3 点，就别再拖了", "发送现状，获取行动建议"]
  ];
  return templates.slice(0, count).map(([title, targetUser, painPoint, hook, cta]) => topic(
    project.id,
    `${project.name}｜${title}`,
    targetUser,
    projectStageFocus(project),
    project.defaultPlatforms?.[0] || "小红书",
    `${trigger}；${painPoint}`,
    hook,
    cta,
    title.includes("价格") ? "中" : "高"
  ));
}

async function createWorkflowFromExistingTopics() {
  const topics = byProject(state.topics);
  if (!topics.length) {
    autoCreateTopics();
  }
  await runWorkflow({
    name: `${currentProject().name} 现有选题多平台生成`,
    trigger: `围绕阶段重点“${projectStageFocus(currentProject())}”扩写现有选题，同时兼顾 ${projectGoalText(currentProject())}`,
    topicCount: Math.min(3, Math.max(1, byProject(state.topics).length)),
    targetPlatforms: resolvePlatformPreset("growth"),
    owner: currentProject().owner || "项目负责人",
    riskMode: "normal",
    useExistingTopics: true
  });
}

function resolvePlatformPreset(preset) {
  const map = {
    growth: ["小红书", "抖音", "视频号", "公众号"],
    private: ["朋友圈", "社群", "企业微信"],
    seo: ["公众号", "官网", "小红书"]
  };
  return map[preset] || state.automationSettings.defaultPlatforms;
}

function contentTypeForPlatform(platform) {
  if (platform === "抖音" || platform === "视频号") return "短视频脚本";
  if (platform === "公众号") return "公众号长文";
  if (platform === "朋友圈") return "朋友圈文案";
  if (platform === "社群" || platform === "企业微信") return "社群话术";
  if (platform === "官网") return "SEO 文章";
  return "图文笔记";
}

function agentForPlatform(platform) {
  const map = {
    小红书: "小红书文案 AI",
    抖音: "抖音脚本 AI",
    视频号: "视频导演 AI",
    公众号: "公众号长文 AI",
    朋友圈: "私域转化 AI",
    社群: "私域转化 AI",
    官网: "多项目文案 AI",
    企业微信: "客服话术 AI"
  };
  return map[platform] || "多项目文案 AI";
}

function countBy(items, getter) {
  return items.reduce((acc, item) => {
    const key = getter(item);
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
}

function routeForTask(taskType) {
  return state.modelRoutes.find((item) => item.taskType === taskType) || state.modelRoutes[0] || { modelName: "通用大模型", unitCost: 0.01 };
}

function useTopic(topicId) {
  const item = state.topics.find((topicItem) => topicItem.id === topicId);
  if (item) {
    item.status = "使用中";
    apiPatch(`/api/projects/${item.projectId}/topics/${item.id}`, { status: "使用中" }).catch(() => {});
  }
  state.pendingTopicId = topicId;
  activeView = "generator";
  saveState();
  renderAll();
}

async function setTopicStatus(topicId, status) {
  const item = state.topics.find((topicItem) => topicItem.id === topicId);
  if (!item) return;
  item.status = status;
  try {
    await apiPatch(`/api/projects/${item.projectId}/topics/${item.id}`, { status });
  } catch (error) {
    alert(`选题状态保存失败：${error.message}`);
    return;
  }
  saveState();
  renderAll();
}

async function moveContent(contentId, status) {
  const item = state.contents.find((content) => content.id === contentId);
  if (!item) return;
  item.status = status;
  await apiPatch(`/api/projects/${item.projectId}/contents/${item.id}`, { status });
  if (status === "审核通过") {
    state.notifications.unshift(notification(item.projectId, "内容审核通过", `《${item.title}》已审核通过，可以进入发布排期。`, "未读"));
  }
  saveState();
  renderAll();
}

function markAllNotificationsRead() {
  byProject(state.notifications).forEach((item) => {
    item.status = "已读";
  });
  saveState();
  renderAll();
}

async function toggleAdminUser(userId, status) {
  try {
    const response = await apiPatch(`/api/users/${userId}`, { status });
    const index = state.users.findIndex((item) => item.id === userId);
    if (index >= 0 && response?.user) state.users[index] = response.user;
    await refreshBackendData();
    renderAll();
  } catch (error) {
    alert(`账号状态更新失败：${error.message}`);
  }
}

function selectProject(projectId) {
  selectedProjectId = projectId;
  saveState();
  renderAll();
}

function formatNumber(value) {
  return new Intl.NumberFormat("zh-CN").format(value);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

window.selectProject = selectProject;
window.autoCreateTopics = autoCreateTopics;
window.useTopic = useTopic;
window.setTopicStatus = setTopicStatus;
window.moveContent = moveContent;
window.createWorkflowFromExistingTopics = createWorkflowFromExistingTopics;
window.markAllNotificationsRead = markAllNotificationsRead;
window.importMarkdown = importMarkdown;
window.importKnowledgeFiles = importKnowledgeFiles;
window.toggleAdminUser = toggleAdminUser;

init();
