// API_BASE 自适应部署位置：
// - 本地开发（localhost / 127.0.0.1）：直连后端 8787。
// - 线上：从本模块自身的 URL 推出挂载前缀（如 /operation），走同源反向代理，
//   所以放在任意子路径下都成立，不用改代码。nginx 再把 <前缀>/api/ 反代到 8787。
function resolveApiBase() {
  const host = location.hostname;
  if (host === "127.0.0.1" || host === "localhost") return "http://127.0.0.1:8787";
  // 例：https://mypaida.com/operation/src/store.js -> https://mypaida.com/operation
  return new URL("..", import.meta.url).href.replace(/\/$/, "");
}

const API_BASE = resolveApiBase();
const TOKEN_KEY = "opsPlatform:token";
const UI_KEY = "opsPlatform:ui";

export const state = {
  user: null,
  projects: [],
  platformAccounts: [],
  projectAiConfigs: {},
  accountAiConfigs: {},
  projectMembers: [],
  users: [],
  knowledgeBase: [],
  topics: [],
  contentItems: [],
  assets: [],
  sourceDocuments: [],
  pendingKnowledgeItems: [],
  materialPacks: [],
  workflows: [],
  workflowRuns: [],
  reviewRecords: [],
  exceptionTasks: [],
  aiCostLogs: [],
  leads: [],
  metricSnapshots: [],
  publishRecords: [],
  retroReports: [],
  auditLogs: [],
  modelRoutes: [],
  agents: [],
  aiModels: [],
  templates: [],
  settings: {},
  goalOptions: []
};

export const session = {
  connected: false,
  offline: false,
  error: ""
};

function loadUiPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(UI_KEY));
    return { view: "review", projectId: null, ...(saved || {}) };
  } catch {
    return { view: "review", projectId: null };
  }
}

export const ui = loadUiPrefs();

export function saveUiPrefs() {
  localStorage.setItem(UI_KEY, JSON.stringify(ui));
}

function token() {
  return localStorage.getItem(TOKEN_KEY) || "";
}

function setToken(value) {
  if (value) localStorage.setItem(TOKEN_KEY, value);
  else localStorage.removeItem(TOKEN_KEY);
}

export function hasToken() {
  return Boolean(token());
}

async function request(path, options = {}) {
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
        ...(options.headers || {})
      }
    });
  } catch {
    session.offline = true;
    throw new Error("无法连接后端服务，请确认后端已启动");
  }
  session.offline = false;
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (!response.ok) {
    if (response.status === 401) {
      setToken("");
      session.connected = false;
    }
    throw new Error(payload.error || `${response.status} ${response.statusText}`);
  }
  return payload;
}

export async function login(phone, password) {
  const payload = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ phone, password }) });
  setToken(payload.token);
  return payload;
}

export async function logout() {
  try {
    if (token()) await request("/api/auth/logout", { method: "POST" });
  } finally {
    setToken("");
    session.connected = false;
  }
}

export async function loadBootstrap() {
  const payload = await request("/api/bootstrap");
  Object.assign(state, {
    user: payload.user,
    projects: payload.projects || [],
    platformAccounts: payload.platformAccounts || [],
    projectMembers: payload.projectMembers || [],
    users: payload.users || [],
    knowledgeBase: payload.knowledgeBase || [],
    topics: payload.topics || [],
    contentItems: payload.contentItems || [],
    assets: payload.assets || [],
    sourceDocuments: payload.sourceDocuments || [],
    pendingKnowledgeItems: payload.pendingKnowledgeItems || [],
    materialPacks: payload.materialPacks || [],
    workflows: payload.workflows || [],
    workflowRuns: payload.workflowRuns || [],
    reviewRecords: payload.reviewRecords || [],
    exceptionTasks: payload.exceptionTasks || [],
    aiCostLogs: payload.aiCostLogs || [],
    leads: payload.leads || [],
    metricSnapshots: payload.metricSnapshots || [],
    publishRecords: payload.publishRecords || [],
    retroReports: payload.retroReports || [],
    auditLogs: payload.auditLogs || [],
    modelRoutes: payload.modelRoutes || [],
    agents: payload.agents || [],
    aiModels: payload.aiModels || [],
    templates: payload.templates || [],
    settings: payload.settings || {},
    goalOptions: payload.goalOptions || []
  });
  session.connected = true;
  session.error = "";
  if (!ui.projectId || !state.projects.some((item) => item.id === ui.projectId)) {
    ui.projectId = state.projects[0]?.id || null;
    saveUiPrefs();
  }
  return payload;
}

export function currentProject() {
  return state.projects.find((item) => item.id === ui.projectId) || state.projects[0] || null;
}

export function setCurrentProject(projectId) {
  ui.projectId = projectId;
  saveUiPrefs();
}

export async function loadProjectAiData(projectId) {
  if (!projectId) return;
  const [accounts, projectConfig, models] = await Promise.all([
    api.get(`/api/projects/${projectId}/platform-accounts`),
    api.get(`/api/projects/${projectId}/ai-config`),
    api.get("/api/ai-models")
  ]);
  state.platformAccounts = [
    ...state.platformAccounts.filter((item) => item.projectId !== projectId),
    ...(accounts.items || [])
  ];
  state.projectAiConfigs[projectId] = projectConfig;
  state.aiModels = models.items || [];
  return { accounts: accounts.items || [], projectConfig, models: state.aiModels };
}

export async function loadAccountAiConfig(projectId, accountId) {
  const response = await api.get(`/api/projects/${projectId}/platform-accounts/${accountId}/ai-config`);
  state.accountAiConfigs[accountId] = response;
  return response;
}

export function hasRole(...roles) {
  return Boolean(state.user) && roles.includes(state.user.role);
}

export function canReview() {
  return hasRole("超级管理员", "审核人员");
}

export function isSuperAdmin() {
  return hasRole("超级管理员");
}

export const api = {
  get: (path) => request(path),
  post: (path, body) => request(path, { method: "POST", body: JSON.stringify(body || {}) }),
  patch: (path, body) => request(path, { method: "PATCH", body: JSON.stringify(body || {}) }),
  delete: (path) => request(path, { method: "DELETE" })
};

export async function pollJob(jobId, { onProgress, intervalMs = 1500, timeoutMs = 120000 } = {}) {
  const start = Date.now();
  for (;;) {
    const { job } = await api.get(`/api/jobs/${jobId}`);
    if (onProgress) onProgress(job);
    if (job.status === "成功" || job.status === "失败") return job;
    if (Date.now() - start > timeoutMs) throw new Error("任务轮询超时");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
