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
  charactersByProject: {},
  availableCharactersByProject: {},
  workflowCharactersBySelection: {},
  characterDetails: {},
  characterGrantDirectoriesByProject: {},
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
    resetCharacterSessionData();
    setToken("");
    session.connected = false;
  }
}

export async function loadBootstrap() {
  const payload = await request("/api/bootstrap");
  resetCharacterSessionData();
  Object.assign(state, {
    user: payload.user,
    projects: payload.projects || [],
    platformAccounts: payload.platformAccounts || [],
    charactersByProject: {},
    availableCharactersByProject: {},
    workflowCharactersBySelection: {},
    characterDetails: {},
    characterGrantDirectoriesByProject: {},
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

export const characterLoadsByProject = new Map();
export const characterDetailLoads = new Map();
export const workflowCharacterLoads = new Map();
const characterGrantDirectoryLoads = new Map();
const latestCharacterDetailRequest = new Map();
let characterSessionGeneration = 0;

export function getCharacterSessionGeneration() {
  return characterSessionGeneration;
}

function resetCharacterSessionData() {
  characterSessionGeneration += 1;
  state.charactersByProject = {};
  state.availableCharactersByProject = {};
  state.workflowCharactersBySelection = {};
  state.characterDetails = {};
  state.characterGrantDirectoriesByProject = {};
  characterLoadsByProject.clear();
  characterDetailLoads.clear();
  workflowCharacterLoads.clear();
  characterGrantDirectoryLoads.clear();
  latestCharacterDetailRequest.clear();
}

function workflowCharacterKey(projectId, accountId) {
  return JSON.stringify([projectId, accountId]);
}

export function loadWorkflowCharacters(projectId, accountId, { get = api.get, force = false } = {}) {
  if (!projectId || !accountId) {
    return Promise.reject(new Error("projectId and accountId are required"));
  }
  const key = workflowCharacterKey(projectId, accountId);
  if (!force && Object.hasOwn(state.workflowCharactersBySelection, key)) {
    return Promise.resolve(state.workflowCharactersBySelection[key]);
  }
  const inFlight = workflowCharacterLoads.get(key);
  if (inFlight?.generation === characterSessionGeneration) return inFlight.promise;

  const generation = characterSessionGeneration;
  const entry = { generation, promise: null };
  const promise = get(`/api/projects/${projectId}/available-characters?accountId=${encodeURIComponent(accountId)}`)
    .then((response) => {
      const items = response.items || [];
      if (generation === characterSessionGeneration && workflowCharacterLoads.get(key) === entry) {
        state.workflowCharactersBySelection[key] = items;
      }
      return items;
    })
    .finally(() => {
      if (workflowCharacterLoads.get(key) === entry) workflowCharacterLoads.delete(key);
    });
  entry.promise = promise;
  workflowCharacterLoads.set(key, entry);
  return promise;
}

function characterDetailKey(projectId, characterId, accountId) {
  return `${projectId}:${characterId}:${accountId || "owned"}`;
}

export function loadCharacterGrantDirectory(ownerProjectId, { get = api.get, force = false } = {}) {
  if (!ownerProjectId) return Promise.reject(new Error("ownerProjectId is required"));
  if (!force && state.characterGrantDirectoriesByProject[ownerProjectId]) {
    return Promise.resolve(state.characterGrantDirectoriesByProject[ownerProjectId]);
  }
  const inFlight = characterGrantDirectoryLoads.get(ownerProjectId);
  if (inFlight?.generation === characterSessionGeneration) return inFlight.promise;

  const generation = characterSessionGeneration;
  const entry = { generation, promise: null };
  const base = `/api/projects/${ownerProjectId}/character-grant-targets`;
  const promise = get(base).then(async (response) => {
    const projects = response.items || [];
    const accountGroups = await Promise.allSettled(projects.map((project) => get(`${base}/${encodeURIComponent(project.id)}/accounts`)));
    const directory = {
      projects,
      accountsByProject: Object.fromEntries(projects.map((project, index) => [
        project.id,
        accountGroups[index]?.status === "fulfilled" ? (accountGroups[index].value?.items || []) : []
      ])),
      accountErrorsByProject: Object.fromEntries(projects.flatMap((project, index) => accountGroups[index]?.status === "rejected"
        ? [[project.id, accountGroups[index].reason?.message || "目标账号加载失败"]]
        : []))
    };
    if (generation === characterSessionGeneration && characterGrantDirectoryLoads.get(ownerProjectId) === entry) {
      state.characterGrantDirectoriesByProject[ownerProjectId] = directory;
    }
    return directory;
  }).finally(() => {
    if (characterGrantDirectoryLoads.get(ownerProjectId) === entry) characterGrantDirectoryLoads.delete(ownerProjectId);
  });
  entry.promise = promise;
  characterGrantDirectoryLoads.set(ownerProjectId, entry);
  return promise;
}

export function loadProjectCharacters(projectId, { accountIds, get = api.get, force = false } = {}) {
  if (!projectId) return Promise.reject(new Error("projectId is required"));
  if (!force && Object.hasOwn(state.charactersByProject, projectId)) {
    return Promise.resolve({
      owned: state.charactersByProject[projectId],
      available: state.availableCharactersByProject[projectId] || []
    });
  }
  const inFlight = characterLoadsByProject.get(projectId);
  if (inFlight?.generation === characterSessionGeneration) return inFlight.promise;

  const generation = characterSessionGeneration;
  const entry = { generation, promise: null };
  const scopedAccountIds = accountIds || state.platformAccounts
    .filter((item) => item.projectId === projectId && !["inactive", "disabled", "停用"].includes(item.status))
    .map((item) => item.id);
  const promise = Promise.all([
    get(`/api/projects/${projectId}/characters`),
    ...scopedAccountIds.map((accountId) => get(`/api/projects/${projectId}/available-characters?accountId=${encodeURIComponent(accountId)}`)
      .then((response) => (response.items || []).map((item) => ({ ...item, consumerAccountId: accountId }))))
  ]).then(([ownedResponse, ...availableGroups]) => {
    const result = {
      owned: ownedResponse.items || [],
      available: availableGroups.flat()
    };
    if (generation === characterSessionGeneration && characterLoadsByProject.get(projectId) === entry) {
      state.charactersByProject[projectId] = result.owned;
      state.availableCharactersByProject[projectId] = result.available;
    }
    return result;
  }).finally(() => {
    if (characterLoadsByProject.get(projectId) === entry) characterLoadsByProject.delete(projectId);
  });
  entry.promise = promise;
  characterLoadsByProject.set(projectId, entry);
  return promise;
}

export function loadCharacterDetail(projectId, characterId, {
  accountId = "",
  includeManagement = false,
  get = api.get,
  force = false
} = {}) {
  if (!projectId || !characterId) return Promise.reject(new Error("projectId and characterId are required"));
  const detailKey = characterDetailKey(projectId, characterId, accountId);
  const requestKey = `${detailKey}:${includeManagement ? "manage" : "read"}`;
  const cached = state.characterDetails[detailKey];
  if (!force && cached && (!includeManagement || cached.managementLoaded)) return Promise.resolve(cached);
  const inFlight = characterDetailLoads.get(requestKey);
  if (inFlight?.generation === characterSessionGeneration) return inFlight.promise;

  const generation = characterSessionGeneration;
  const entry = { generation, promise: null };
  latestCharacterDetailRequest.set(detailKey, entry);
  const query = accountId ? `?accountId=${encodeURIComponent(accountId)}` : "";
  const base = `/api/projects/${projectId}/characters/${characterId}`;
  const promise = get(`${base}${query}`).then(async (detailResponse) => {
    const item = detailResponse.item;
    const owned = item?.accessSource === "owned";
    const requests = [
      get(`${base}/references${query}`),
      ...(owned ? [get(`${base}/prompt-versions`)] : []),
      ...(owned && includeManagement ? [get(`${base}/grants`), get(`${base}/usage`)] : [])
    ];
    const [references, promptVersions, grants, usage] = await Promise.all(requests);
    const bundle = {
      item,
      references: references?.items || [],
      promptVersions: owned ? (promptVersions?.items || []) : [item?.currentPromptVersion].filter(Boolean),
      grants: owned && includeManagement ? (grants?.items || []) : null,
      usage: owned && includeManagement ? (usage?.items || []) : null,
      managementLoaded: Boolean(owned && includeManagement)
    };
    if (generation === characterSessionGeneration && latestCharacterDetailRequest.get(detailKey) === entry) {
      const current = state.characterDetails[detailKey];
      state.characterDetails[detailKey] = current?.managementLoaded && !bundle.managementLoaded
        ? { ...bundle, grants: current.grants, usage: current.usage, managementLoaded: true }
        : bundle;
    }
    return bundle;
  }).finally(() => {
    if (characterDetailLoads.get(requestKey) === entry) characterDetailLoads.delete(requestKey);
    if (latestCharacterDetailRequest.get(detailKey) === entry) latestCharacterDetailRequest.delete(detailKey);
  });
  entry.promise = promise;
  characterDetailLoads.set(requestKey, entry);
  return promise;
}

export function invalidateCharacterData(projectId, characterId) {
  delete state.charactersByProject[projectId];
  delete state.availableCharactersByProject[projectId];
  for (const key of Object.keys(state.characterDetails)) {
    if (!characterId ? key.startsWith(`${projectId}:`) : key.startsWith(`${projectId}:${characterId}:`)) {
      delete state.characterDetails[key];
    }
  }
}

export async function refreshCharacterData(projectId, characterId, {
  accountIds,
  accountId = "",
  includeManagement = false,
  get = api.get
} = {}) {
  invalidateCharacterData(projectId, characterId);
  const [lists, detail] = await Promise.all([
    loadProjectCharacters(projectId, { accountIds, get, force: true }),
    loadCharacterDetail(projectId, characterId, { accountId, includeManagement, get, force: true })
  ]);
  return { lists, detail };
}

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
