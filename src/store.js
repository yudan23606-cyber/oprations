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
  videoProjectsByProject: {},
  videoProjectDetails: {},
  scriptsByVideo: {},
  storyboardsByVideo: {},
  shotWorkspaces: {},
  storyboardReviewPoliciesByAccount: {},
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
    const error = new Error(payload.error || `${response.status} ${response.statusText}`);
    error.status = response.status;
    error.payload = payload;
    throw error;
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
    resetVideoPlanningSessionData();
    setToken("");
    session.connected = false;
  }
}

export async function loadBootstrap() {
  const payload = await request("/api/bootstrap");
  resetCharacterSessionData();
  resetVideoPlanningSessionData();
  Object.assign(state, {
    user: payload.user,
    projects: payload.projects || [],
    platformAccounts: payload.platformAccounts || [],
    charactersByProject: {},
    availableCharactersByProject: {},
    workflowCharactersBySelection: {},
    characterDetails: {},
    characterGrantDirectoriesByProject: {},
    videoProjectsByProject: {},
    videoProjectDetails: {},
    scriptsByVideo: {},
    storyboardsByVideo: {},
    shotWorkspaces: {},
    storyboardReviewPoliciesByAccount: {},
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
  if (ui.projectId !== projectId) videoProjectGeneration += 1;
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

export const videoProjectListLoads = new Map();
export const videoProjectDetailLoads = new Map();
export const videoScriptLoads = new Map();
export const storyboardLoads = new Map();
export const shotWorkspaceLoads = new Map();
export const storyboardPolicyLoads = new Map();
const videoProjectListEpochs = new Map();
const videoProjectDetailEpochs = new Map();
const videoScriptEpochs = new Map();
const storyboardEpochs = new Map();
const shotWorkspaceEpochs = new Map();
const storyboardPolicyEpochs = new Map();
let videoSessionGeneration = 0;
let videoProjectGeneration = 0;

export function getVideoPlanningGeneration() {
  return Object.freeze({
    session: videoSessionGeneration,
    project: videoProjectGeneration,
    projectId: ui.projectId
  });
}

function videoKey(projectId, videoProjectId) {
  return JSON.stringify([projectId, videoProjectId]);
}

function shotKey(projectId, videoProjectId, shotId) {
  return JSON.stringify([projectId, videoProjectId, shotId]);
}

function accountKey(projectId, accountId) {
  return JSON.stringify([projectId, accountId]);
}

function currentVideoGeneration(projectId) {
  return {
    session: videoSessionGeneration,
    project: videoProjectGeneration,
    projectId
  };
}

function isCurrentVideoGeneration(snapshot) {
  return snapshot.session === videoSessionGeneration
    && snapshot.project === videoProjectGeneration
    && ui.projectId === snapshot.projectId;
}

function resetVideoPlanningSessionData() {
  videoSessionGeneration += 1;
  videoProjectGeneration += 1;
  state.videoProjectsByProject = {};
  state.videoProjectDetails = {};
  state.scriptsByVideo = {};
  state.storyboardsByVideo = {};
  state.shotWorkspaces = {};
  state.storyboardReviewPoliciesByAccount = {};
  videoProjectListLoads.clear();
  videoProjectDetailLoads.clear();
  videoScriptLoads.clear();
  storyboardLoads.clear();
  shotWorkspaceLoads.clear();
  storyboardPolicyLoads.clear();
  videoProjectListEpochs.clear();
  videoProjectDetailEpochs.clear();
  videoScriptEpochs.clear();
  storyboardEpochs.clear();
  shotWorkspaceEpochs.clear();
  storyboardPolicyEpochs.clear();
}

function currentScopeEpoch(epochs, key) {
  return epochs.get(key) || 0;
}

function retireScope(inFlight, epochs, key) {
  epochs.set(key, currentScopeEpoch(epochs, key) + 1);
  inFlight.delete(key);
}

function retireMatchingScopes(inFlight, epochs, matches) {
  const keys = new Set([...inFlight.keys(), ...epochs.keys()]);
  for (const key of keys) if (matches(key)) retireScope(inFlight, epochs, key);
}

function scopedLoad({ cache, inFlight, epochs, key, projectId, force, load, commit }) {
  const epoch = currentScopeEpoch(epochs, key);
  const current = inFlight.get(key);
  if (current?.generation.session === videoSessionGeneration
    && current.generation.project === videoProjectGeneration
    && current.epoch === epoch) return current.promise;
  if (!force && Object.hasOwn(cache, key)) return Promise.resolve(cache[key]);

  const generation = currentVideoGeneration(projectId);
  const entry = { generation, epoch, promise: null };
  const promise = Promise.resolve().then(load).then((value) => {
    if (isCurrentVideoGeneration(generation)
      && currentScopeEpoch(epochs, key) === epoch
      && inFlight.get(key) === entry) commit(value);
    return value;
  }).finally(() => {
    if (inFlight.get(key) === entry) inFlight.delete(key);
  });
  entry.promise = promise;
  inFlight.set(key, entry);
  return promise;
}

export function loadVideoProjects(projectId, { get = api.get, force = false } = {}) {
  if (!projectId) return Promise.reject(new Error("projectId is required"));
  return scopedLoad({
    cache: state.videoProjectsByProject,
    inFlight: videoProjectListLoads,
    epochs: videoProjectListEpochs,
    key: projectId,
    projectId,
    force,
    load: async () => (await get(`/api/projects/${projectId}/video-projects`)).items || [],
    commit: (items) => { state.videoProjectsByProject[projectId] = items; }
  });
}

export function loadVideoProjectDetail(projectId, videoProjectId, { get = api.get, force = false } = {}) {
  if (!projectId || !videoProjectId) return Promise.reject(new Error("projectId and videoProjectId are required"));
  const key = videoKey(projectId, videoProjectId);
  return scopedLoad({
    cache: state.videoProjectDetails,
    inFlight: videoProjectDetailLoads,
    epochs: videoProjectDetailEpochs,
    key,
    projectId,
    force,
    load: async () => (await get(`/api/projects/${projectId}/video-projects/${videoProjectId}`)).item,
    commit: (item) => { state.videoProjectDetails[key] = item; }
  });
}

export function loadVideoScripts(projectId, videoProjectId, { get = api.get, force = false } = {}) {
  if (!projectId || !videoProjectId) return Promise.reject(new Error("projectId and videoProjectId are required"));
  const key = videoKey(projectId, videoProjectId);
  return scopedLoad({
    cache: state.scriptsByVideo,
    inFlight: videoScriptLoads,
    epochs: videoScriptEpochs,
    key,
    projectId,
    force,
    load: async () => (await get(`/api/projects/${projectId}/video-projects/${videoProjectId}/scripts`)).items || [],
    commit: (items) => { state.scriptsByVideo[key] = items; }
  });
}

export function loadStoryboard(projectId, videoProjectId, { get = api.get, force = false } = {}) {
  if (!projectId || !videoProjectId) return Promise.reject(new Error("projectId and videoProjectId are required"));
  const key = videoKey(projectId, videoProjectId);
  return scopedLoad({
    cache: state.storyboardsByVideo,
    inFlight: storyboardLoads,
    epochs: storyboardEpochs,
    key,
    projectId,
    force,
    load: async () => (await get(`/api/projects/${projectId}/video-projects/${videoProjectId}/storyboard`)).item,
    commit: (item) => { state.storyboardsByVideo[key] = item; }
  });
}

export function loadShotWorkspace(projectId, videoProjectId, shotId, { get = api.get, force = false } = {}) {
  if (!projectId || !videoProjectId || !shotId) {
    return Promise.reject(new Error("projectId, videoProjectId and shotId are required"));
  }
  const key = shotKey(projectId, videoProjectId, shotId);
  const query = `?videoProjectId=${encodeURIComponent(videoProjectId)}`;
  return scopedLoad({
    cache: state.shotWorkspaces,
    inFlight: shotWorkspaceLoads,
    epochs: shotWorkspaceEpochs,
    key,
    projectId,
    force,
    load: async () => {
      const base = `/api/projects/${projectId}/shots/${shotId}`;
      const [versions, candidates, requirements] = await Promise.all([
        get(`${base}/versions${query}`),
        get(`${base}/asset-candidates${query}`),
        get(`${base}/asset-requirements${query}`)
      ]);
      return {
        versions: versions.items || [],
        candidates: candidates.items || [],
        requirements: requirements.items || []
      };
    },
    commit: (bundle) => { state.shotWorkspaces[key] = bundle; }
  });
}

export function loadStoryboardReviewPolicy(projectId, accountId, { get = api.get, force = false } = {}) {
  if (!projectId || !accountId) return Promise.reject(new Error("projectId and accountId are required"));
  const key = accountKey(projectId, accountId);
  return scopedLoad({
    cache: state.storyboardReviewPoliciesByAccount,
    inFlight: storyboardPolicyLoads,
    epochs: storyboardPolicyEpochs,
    key,
    projectId,
    force,
    load: async () => (await get(`/api/projects/${projectId}/accounts/${accountId}/storyboard-review-policy`)).item,
    commit: (item) => { state.storyboardReviewPoliciesByAccount[key] = item; }
  });
}

export function invalidateVideoPlanningScope({
  projectId,
  videoProjectId = "",
  shotId = "",
  scripts = false,
  allShots = false,
  storyboard = true,
  detail = true,
  list = true
}) {
  if (!projectId) return;
  if (list) {
    delete state.videoProjectsByProject[projectId];
    retireScope(videoProjectListLoads, videoProjectListEpochs, projectId);
  }
  if (!videoProjectId) {
    for (const key of Object.keys(state.videoProjectDetails)) {
      if (JSON.parse(key)[0] === projectId) delete state.videoProjectDetails[key];
    }
    for (const bucket of [state.scriptsByVideo, state.storyboardsByVideo, state.shotWorkspaces]) {
      for (const key of Object.keys(bucket)) if (JSON.parse(key)[0] === projectId) delete bucket[key];
    }
    const belongsToProject = (key) => JSON.parse(key)[0] === projectId;
    retireMatchingScopes(videoProjectDetailLoads, videoProjectDetailEpochs, belongsToProject);
    retireMatchingScopes(videoScriptLoads, videoScriptEpochs, belongsToProject);
    retireMatchingScopes(storyboardLoads, storyboardEpochs, belongsToProject);
    retireMatchingScopes(shotWorkspaceLoads, shotWorkspaceEpochs, belongsToProject);
    return;
  }
  const key = videoKey(projectId, videoProjectId);
  if (detail) {
    delete state.videoProjectDetails[key];
    retireScope(videoProjectDetailLoads, videoProjectDetailEpochs, key);
  }
  if (scripts) {
    delete state.scriptsByVideo[key];
    retireScope(videoScriptLoads, videoScriptEpochs, key);
  }
  if (storyboard) {
    delete state.storyboardsByVideo[key];
    retireScope(storyboardLoads, storyboardEpochs, key);
  }
  if (shotId) {
    const workspaceKey = shotKey(projectId, videoProjectId, shotId);
    delete state.shotWorkspaces[workspaceKey];
    retireScope(shotWorkspaceLoads, shotWorkspaceEpochs, workspaceKey);
  }
  else if (allShots) {
    for (const workspaceKey of Object.keys(state.shotWorkspaces)) {
      const [candidateProjectId, candidateVideoProjectId] = JSON.parse(workspaceKey);
      if (candidateProjectId === projectId && candidateVideoProjectId === videoProjectId) {
        delete state.shotWorkspaces[workspaceKey];
      }
    }
    retireMatchingScopes(shotWorkspaceLoads, shotWorkspaceEpochs, (workspaceKey) => {
      const [candidateProjectId, candidateVideoProjectId] = JSON.parse(workspaceKey);
      return candidateProjectId === projectId && candidateVideoProjectId === videoProjectId;
    });
  }
}

export function invalidateStoryboardReviewPolicy(projectId, accountId) {
  const key = accountKey(projectId, accountId);
  delete state.storyboardReviewPoliciesByAccount[key];
  retireScope(storyboardPolicyLoads, storyboardPolicyEpochs, key);
}

export function getVideoProjectCacheKey(projectId, videoProjectId) {
  return videoKey(projectId, videoProjectId);
}

export function getShotWorkspaceCacheKey(projectId, videoProjectId, shotId) {
  return shotKey(projectId, videoProjectId, shotId);
}

export function getStoryboardPolicyCacheKey(projectId, accountId) {
  return accountKey(projectId, accountId);
}

export function isConflictError(error) {
  return Number(error?.status) === 409;
}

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
