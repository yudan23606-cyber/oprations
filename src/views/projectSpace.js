import { esc, $all, formatDateTime } from "../render.js";
import { api, currentProject, getCharacterSessionGeneration, isSuperAdmin, loadProjectAiData, loadProjectCharacters, session, setCurrentProject, state } from "../store.js";
import { renderProjectAccounts } from "./projectAccounts.js";
import { renderProjectAiConfig } from "./projectAiConfig.js";
import { renderProjectCharacters } from "./projectCharacters.js";
import { renderVideoProjects } from "./videoProjects.js";

const TABS = [
  ["overview", "概览"],
  ["knowledge", "知识库"],
  ["topics", "选题"],
  ["leads", "客户线索"],
  ["assets", "素材库"],
  ["characters", "角色中心"],
  ["accounts", "平台账号"],
  ["ai-config", "AI配置"],
  ["video-planning", "视频策划"],
  ["ingest", "数据接口"]
];

let activeTab = "overview";
let editingTopicId = null;
let editingKnowledgeId = null;
const projectAiLoads = new Map();
const projectCharacterLoads = new Map();

export function projectTabDefinitions({ superAdmin = isSuperAdmin() } = {}) {
  return TABS.filter(([id]) => id !== "ingest" || superAdmin).map((item) => [...item]);
}

export function ensureProjectAiData(projectId, loader = loadProjectAiData) {
  if (state.projectAiConfigs[projectId]) return Promise.resolve(state.projectAiConfigs[projectId]);
  const existing = projectAiLoads.get(projectId);
  if (existing?.status === "loading" || existing?.status === "loaded") return existing.promise;
  const entry = { status: "loading", error: "", promise: null };
  entry.promise = Promise.resolve()
    .then(() => loader(projectId))
    .then((value) => {
      entry.status = "loaded";
      return value;
    })
    .catch((error) => {
      entry.status = "error";
      entry.error = error?.message || "加载失败";
      throw error;
    });
  projectAiLoads.set(projectId, entry);
  return entry.promise;
}

export function ensureProjectCharacterData(projectId, loader = loadProjectCharacters) {
  if (state.charactersByProject[projectId]) {
    return Promise.resolve({
      owned: state.charactersByProject[projectId],
      available: state.availableCharactersByProject[projectId] || []
    });
  }
  const generation = getCharacterSessionGeneration();
  const existing = projectCharacterLoads.get(projectId);
  if (existing?.generation === generation && existing.status === "loading") return existing.promise;
  if (existing && existing.generation !== generation && projectCharacterLoads.get(projectId) === existing) {
    projectCharacterLoads.delete(projectId);
  }
  const entry = { generation, status: "loading", error: "", promise: null };
  entry.promise = Promise.resolve()
    .then(() => loader(projectId))
    .then((value) => {
      entry.status = "loaded";
      return value;
    })
    .catch((error) => {
      entry.status = "error";
      entry.error = error?.message || "加载失败";
      throw error;
    });
  projectCharacterLoads.set(projectId, entry);
  return entry.promise;
}

function renderProjectAiLoading(root, project, projectAiLoader) {
  const entry = projectAiLoads.get(project.id);
  if (entry?.status === "error") {
    root.innerHTML = `<div class="empty"><p>项目 AI 配置加载失败：${esc(entry.error)}</p><button class="secondary" type="button" id="retryProjectAiLoad">重新加载</button></div>`;
    root.querySelector("#retryProjectAiLoad")?.addEventListener("click", () => {
      projectAiLoads.delete(project.id);
      renderProjectSpace(document.getElementById("viewRoot"), { projectAiLoader });
    });
    return;
  }
  root.innerHTML = `<div class="empty">正在加载当前项目的账号和 AI 配置…</div>`;
}

function renderProjectCharacterLoading(root, project, projectAiLoader, characterLoader) {
  const entry = projectCharacterLoads.get(project.id);
  if (entry?.status === "error") {
    root.innerHTML = `<div class="empty"><p>项目角色加载失败：${esc(entry.error)}</p><button class="secondary" type="button" id="retryProjectCharacterLoad">重新加载</button></div>`;
    root.querySelector("#retryProjectCharacterLoad")?.addEventListener("click", () => {
      projectCharacterLoads.delete(project.id);
      renderProjectSpace(document.getElementById("viewRoot"), { projectAiLoader, characterLoader });
    });
    return;
  }
  root.innerHTML = `<div class="empty loading">正在加载当前项目的角色资料…</div>`;
}

export function renderProjectSpace(root, { projectAiLoader = loadProjectAiData, characterLoader = loadProjectCharacters } = {}) {
  const project = currentProject();
  if (!project) {
    root.innerHTML = `<div class="empty-state">还没有可访问的项目，请先新建项目。</div>`;
    return;
  }

  // 数据接口 tab 只给超级管理员（密钥管理属于配置动作）。
  const tabs = projectTabDefinitions();
  if (!tabs.some(([id]) => id === activeTab)) activeTab = "overview";

  root.innerHTML = `
    <div class="tabs" id="projectTabs">
      ${tabs.map(([id, label]) => `<button type="button" class="tab ${id === activeTab ? "active" : ""}" data-tab="${id}">${label}</button>`).join("")}
    </div>
    <div id="projectTabRoot"></div>
  `;

  $all("[data-tab]", root).forEach((btn) => btn.addEventListener("click", () => {
    activeTab = btn.dataset.tab;
    renderProjectSpace(root, { projectAiLoader, characterLoader });
  }));

  const tabRoot = root.querySelector("#projectTabRoot");
  if (["accounts", "ai-config", "video-planning"].includes(activeTab) && !state.projectAiConfigs[project.id]) {
    const entry = projectAiLoads.get(project.id);
    if (!entry || entry.status === "loaded") {
      ensureProjectAiData(project.id, projectAiLoader)
        .then(() => {
          if (currentProject()?.id === project.id && ["accounts", "ai-config", "video-planning"].includes(activeTab)) renderProjectSpace(root, { projectAiLoader });
        })
        .catch(() => {
          if (currentProject()?.id === project.id && ["accounts", "ai-config", "video-planning"].includes(activeTab)) renderProjectSpace(root, { projectAiLoader });
        });
    }
    renderProjectAiLoading(tabRoot, project, projectAiLoader);
    return;
  }
  if (activeTab === "characters" && !state.charactersByProject[project.id]) {
    const entry = projectCharacterLoads.get(project.id);
    if (!entry || entry.generation !== getCharacterSessionGeneration() || entry.status === "loaded") {
      ensureProjectCharacterData(project.id, characterLoader)
        .then(() => {
          if (currentProject()?.id === project.id && activeTab === "characters") renderProjectSpace(root, { projectAiLoader, characterLoader });
        })
        .catch(() => {
          if (currentProject()?.id === project.id && activeTab === "characters") renderProjectSpace(root, { projectAiLoader, characterLoader });
        });
    }
    renderProjectCharacterLoading(tabRoot, project, projectAiLoader, characterLoader);
    return;
  }
  if (activeTab === "overview") renderOverview(tabRoot, project);
  else if (activeTab === "knowledge") renderKnowledge(tabRoot, project);
  else if (activeTab === "topics") renderTopics(tabRoot, project);
  else if (activeTab === "leads") renderLeads(tabRoot, project);
  else if (activeTab === "assets") renderAssets(tabRoot, project);
  else if (activeTab === "characters") renderProjectCharacters(tabRoot, project);
  else if (activeTab === "accounts") renderProjectAccounts(tabRoot, project);
  else if (activeTab === "ai-config") renderProjectAiConfig(tabRoot, project);
  else if (activeTab === "video-planning") renderVideoProjects(tabRoot, project);
  else if (activeTab === "ingest") renderIngest(tabRoot, project);
}

function byProject(items, project) {
  return items.filter((item) => item.projectId === project.id);
}

function goalOptionsWith(current) {
  const opts = [...(state.goalOptions || [])];
  if (current && !opts.includes(current)) opts.unshift(current);
  return opts;
}

function renderOverview(root, project) {
  const knowledge = byProject(state.knowledgeBase, project);
  const topics = byProject(state.topics, project).filter((item) => item.status !== "已删除" && item.status !== "已拒绝");
  const contents = byProject(state.contentItems, project);
  const workflows = byProject(state.workflows, project);
  const cost = byProject(state.aiCostLogs, project).reduce((sum, item) => sum + Number(item.cost || 0), 0);
  const currentGoal = project.shortTermGoal || "获取用户";
  const goalOpts = goalOptionsWith(currentGoal);

  root.innerHTML = `
    <section class="card stack">
      <div class="row">
        <div>
          <h2>${esc(project.name)}</h2>
          <p class="muted">${esc(project.description || "暂无项目介绍")}</p>
        </div>
        <span class="tag ${project.status === "运营中" ? "green" : "gold"}">${esc(project.status)}</span>
      </div>
      <div class="three-col">
        <div class="metric"><span>知识条目</span><strong>${knowledge.length}</strong></div>
        <div class="metric"><span>选题数量</span><strong>${topics.length}</strong></div>
        <div class="metric"><span>内容总数</span><strong>${contents.length}</strong></div>
        <div class="metric"><span>工作流</span><strong>${workflows.length}</strong></div>
        <div class="metric"><span>AI 成本</span><strong>¥${cost.toFixed(2)}</strong></div>
        <div class="metric"><span>本阶段目标</span><strong>${esc(currentGoal)}</strong></div>
      </div>
      <div class="panel">
        <div class="row">
          <div>
            <h3>本阶段短期目标</h3>
            <p class="small muted">方向由你定：选好目标后，AI 出选题、写文案都会围绕它。随时可切换。</p>
          </div>
          <select id="goalSelect" class="goal-select">
            ${goalOpts.map((g) => `<option ${g === currentGoal ? "selected" : ""}>${esc(g)}</option>`).join("")}
          </select>
        </div>
      </div>
      <div class="panel">
        <h3>禁止表达</h3>
        <p class="muted">${esc(project.forbiddenWords || "未设置")}</p>
      </div>
      ${isSuperAdmin() ? `
      <div class="row" style="border-top:1px solid var(--line); padding-top:14px">
        <div>
          <h3>危险操作</h3>
          <p class="small muted">删除项目会连同其选题、内容、数据、成员一并清除，不可恢复。</p>
        </div>
        <button class="danger" type="button" id="deleteProjectBtn">删除该项目</button>
      </div>` : ""}
    </section>
  `;

  root.querySelector("#goalSelect")?.addEventListener("change", async (event) => {
    const value = event.currentTarget.value;
    try {
      const response = await api.patch(`/api/projects/${project.id}`, { shortTermGoal: value });
      const index = state.projects.findIndex((item) => item.id === project.id);
      if (index >= 0) state.projects[index] = response.project;
      document.dispatchEvent(new CustomEvent("ops:refresh"));
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  const deleteBtn = root.querySelector("#deleteProjectBtn");
  if (deleteBtn) {
    deleteBtn.addEventListener("click", async () => {
      if (!confirm(`确认删除项目「${project.name}」及其全部数据？此操作不可恢复。`)) return;
      try {
        await api.delete(`/api/projects/${project.id}`);
        state.projects = state.projects.filter((item) => item.id !== project.id);
        setCurrentProject(state.projects[0]?.id || null);
        document.dispatchEvent(new CustomEvent("ops:refresh"));
      } catch (error) {
        alert(`删除失败：${error.message}`);
      }
    });
  }
}

function renderKnowledge(root, project) {
  const items = byProject(state.knowledgeBase, project);
  const sourceDocs = byProject(state.sourceDocuments || [], project);
  const pending = byProject(state.pendingKnowledgeItems || [], project).filter((item) => item.reviewStatus === "待人工审核");
  const editing = editingKnowledgeId ? items.find((item) => item.id === editingKnowledgeId) : null;
  if (editingKnowledgeId && !editing) editingKnowledgeId = null;
  const categoryOptions = ["项目介绍", "产品服务", "价格体系", "用户画像", "服务流程", "常见问题", "风险规则", "案例资料", "内容禁区"];
  const selectedCategory = editing?.category || categoryOptions[0];
  const canDelete = isSuperAdmin();
  root.innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>${editing ? "编辑知识条目" : "新增知识条目"}</h2>
        <form class="form-grid" id="knowledgeForm">
          <label>分类<select name="category">${categoryOptions.map((item) => `<option ${item === selectedCategory ? "selected" : ""}>${item}</option>`).join("")}</select></label>
          <label>标题<input name="title" required placeholder="例如：服务流程" value="${esc(editing?.title || "")}" /></label>
          <label class="wide">内容<textarea name="content" required placeholder="项目资料、价格、规则或禁区">${esc(editing?.content || "")}</textarea></label>
          <button class="primary wide" type="submit" ${session.connected ? "" : "disabled"}>${editing ? "保存修改" : "保存知识库"}</button>
          ${editing ? `<button class="ghost wide" type="button" id="cancelKnowledgeEditBtn">取消编辑</button>` : ""}
        </form>
        <div class="panel" style="margin-top:14px">
          <h3>文件导入与 AI 整理</h3>
          <p class="small muted">上传后会先保存原始资料，AI 拆分为知识卡片并进入审核队列；审核通过后才进入正式知识库。</p>
          <form class="form-grid" id="knowledgeImportForm">
            <label>默认分类<select name="category">${categoryOptions.map((item) => `<option>${item}</option>`).join("")}</select></label>
            <label class="wide">选择文件<input name="files" type="file" multiple accept=".md,.txt,.docx" /></label>
            <button class="secondary wide" type="submit" ${session.connected ? "" : "disabled"}>导入并生成待审核知识</button>
          </form>
          <p class="small muted">原始资料 ${sourceDocs.length} 份 · 待审核知识 ${pending.length} 条</p>
        </div>
      </section>
      <section class="card stack">
        <div class="row"><h2>正式知识库</h2><span class="tag blue">${items.length} 条</span></div>
        <div class="list">
          ${items.length ? items.map((item) => `
            <article class="list-item ${item.id === editingKnowledgeId ? "focused" : ""}">
              <div class="item-top"><h3>${esc(item.title)}</h3><span class="tag">${esc(item.category)}</span></div>
              <p class="muted">${esc(item.content)}</p>
              <div class="button-row">
                <button class="ghost small" type="button" data-edit-knowledge="${esc(item.id)}">编辑</button>
                ${canDelete ? `<button class="danger small" type="button" data-del-knowledge="${esc(item.id)}">删除</button>` : ""}
              </div>
            </article>
          `).join("") : `<div class="empty">暂无知识条目。</div>`}
        </div>
        <div class="row"><h2>待审核知识</h2><span class="tag gold">${pending.length} 条</span></div>
        <div class="list">
          ${pending.length ? pending.slice(0, 8).map((item) => `
            <article class="list-item">
              <div class="item-top"><h3>${esc(item.title)}</h3><span class="tag gold">${esc(item.category || item.categoryLevel1 || "待分类")}</span></div>
              <p class="muted">${esc(item.summary || item.answer || "等待审核确认")}</p>
              <p class="small">风险：${esc(item.riskLevel || "低")}｜来源：${esc(item.sourceLocation || "-")}</p>
              ${canDelete ? `<div class="button-row"><button class="danger small" type="button" data-del-pending-knowledge="${esc(item.id)}">删除</button></div>` : ""}
            </article>
          `).join("") : `<div class="empty">暂无待审核知识。</div>`}
        </div>
      </section>
    </div>
  `;

  root.querySelector("#knowledgeForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      if (editingKnowledgeId) {
        const response = await api.patch(`/api/projects/${project.id}/knowledge/${editingKnowledgeId}`, data);
        const index = state.knowledgeBase.findIndex((item) => item.id === editingKnowledgeId);
        if (index >= 0) state.knowledgeBase[index] = response.item;
        editingKnowledgeId = null;
      } else {
        const response = await api.post(`/api/projects/${project.id}/knowledge`, data);
        state.knowledgeBase.unshift(response.item);
        form.reset();
      }
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  root.querySelector("#cancelKnowledgeEditBtn")?.addEventListener("click", () => {
    editingKnowledgeId = null;
    renderProjectSpace(document.getElementById("viewRoot"));
  });

  root.querySelector("#knowledgeImportForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const files = Array.from(data.getAll("files")).filter((file) => file && file.name);
    if (!files.length) {
      alert("请选择 .docx、.md 或 .txt 文件");
      return;
    }
    try {
      for (const file of files) {
        const payload = {
          projectId: project.id,
          filename: file.name,
          title: file.name.replace(/\.[^.]+$/, ""),
          category: data.get("category") || "文件导入"
        };
        if (/\.(md|txt)$/i.test(file.name)) {
          payload.contentText = await file.text();
        } else {
          payload.contentBase64 = await fileToBase64(file);
        }
        const response = await api.post("/api/import/knowledge-file", payload);
        if (response.sourceDocument) state.sourceDocuments.unshift(response.sourceDocument);
        (response.pendingItems || []).forEach((item) => state.pendingKnowledgeItems.unshift(item));
      }
      form.reset();
      renderProjectSpace(document.getElementById("viewRoot"));
      alert("已生成待审核知识，请到审核中心确认入库。");
    } catch (error) {
      alert(`导入失败：${error.message}`);
    }
  });

  $all("[data-edit-knowledge]", root).forEach((btn) => btn.addEventListener("click", () => {
    editingKnowledgeId = btn.dataset.editKnowledge;
    renderProjectSpace(document.getElementById("viewRoot"));
  }));

  $all("[data-del-knowledge]", root).forEach((btn) => btn.addEventListener("click", async () => {
    const item = state.knowledgeBase.find((candidate) => candidate.id === btn.dataset.delKnowledge);
    if (!confirm(`确认删除知识条目「${item?.title || ""}」？此操作不可恢复。`)) return;
    try {
      await api.delete(`/api/projects/${project.id}/knowledge/${btn.dataset.delKnowledge}`);
      state.knowledgeBase = state.knowledgeBase.filter((candidate) => candidate.id !== btn.dataset.delKnowledge);
      if (editingKnowledgeId === btn.dataset.delKnowledge) editingKnowledgeId = null;
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`删除失败：${error.message}`);
    }
  }));

  $all("[data-del-pending-knowledge]", root).forEach((btn) => btn.addEventListener("click", async () => {
    const item = state.pendingKnowledgeItems.find((candidate) => candidate.id === btn.dataset.delPendingKnowledge);
    if (!confirm(`确认删除待审核知识「${item?.title || ""}」？`)) return;
    try {
      await api.delete(`/api/projects/${project.id}/pending-knowledge/${btn.dataset.delPendingKnowledge}`);
      state.pendingKnowledgeItems = state.pendingKnowledgeItems.filter((candidate) => candidate.id !== btn.dataset.delPendingKnowledge);
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`删除失败：${error.message}`);
    }
  }));
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || "").split(",")[1] || "");
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}

const TOPIC_STATUS_TAG = { 使用中: "green", 备选: "gold", 已拒绝: "red", 已废弃: "red" };

function renderTopics(root, project) {
  const items = byProject(state.topics, project).filter((item) => item.status !== "已删除" && item.status !== "已废弃");
  const editing = editingTopicId ? items.find((item) => item.id === editingTopicId) : null;
  if (editingTopicId && !editing) editingTopicId = null;
  const v = (field) => esc(editing ? (editing[field] || "") : "");
  const canDelete = isSuperAdmin();
  const topicGoal = (editing && editing.goal) || project.shortTermGoal || "获取用户";
  const topicGoalOpts = goalOptionsWith(topicGoal);

  root.innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <div class="row"><h2>${editing ? "编辑选题" : "新增选题"}</h2>${editing ? "" : `<button class="secondary" type="button" id="aiTopicsBtn" ${session.connected ? "" : "disabled"}>AI 生成 3 个选题</button>`}</div>
        <form class="form-grid" id="topicForm">
          <label class="wide">选题标题<input name="title" required value="${v("title")}" /></label>
          <label>目标用户<input name="targetUser" required value="${v("targetUser")}" /></label>
          <label>适合平台<select name="platform">${["小红书", "抖音", "视频号", "公众号", "朋友圈", "社群"].map((p) => `<option ${editing && editing.platform === p ? "selected" : ""}>${p}</option>`).join("")}</select></label>
          <label>本条目标<select name="goal">${topicGoalOpts.map((g) => `<option ${g === topicGoal ? "selected" : ""}>${esc(g)}</option>`).join("")}</select></label>
          <label class="wide">用户痛点<input name="painPoint" required value="${v("painPoint")}" /></label>
          <label class="wide">开头钩子<input name="hook" required value="${v("hook")}" /></label>
          <label class="wide">转化引导<input name="cta" required value="${v("cta")}" /></label>
          <button class="primary wide" type="submit" ${session.connected ? "" : "disabled"}>${editing ? "保存修改" : "加入选题库（进入审核队列）"}</button>
          ${editing ? `<button class="ghost wide" type="button" id="cancelEditBtn">取消编辑</button>` : ""}
        </form>
      </section>
      <section class="card stack">
        <div class="row"><h2>选题库</h2><span class="tag blue">${items.length} 条</span></div>
        <div class="list">
          ${items.length ? items.map((item) => `
            <article class="list-item ${item.id === editingTopicId ? "focused" : ""}">
              <div class="item-top"><h3>${esc(item.title)}</h3><span class="tag ${TOPIC_STATUS_TAG[item.status] || "gold"}">${esc(item.status)}</span></div>
              <p class="muted">${esc(item.hook)}</p>
              <p class="small">平台：${esc(item.platform || "-")}｜目标用户：${esc(item.targetUser || "-")}</p>
              <p class="small">痛点：${esc(item.painPoint || "-")}</p>
              <p class="small">引导：${esc(item.cta || "-")}</p>
              <div class="button-row">
                <button class="ghost small" type="button" data-edit="${esc(item.id)}">编辑</button>
                ${canDelete ? `<button class="danger small" type="button" data-del="${esc(item.id)}">删除</button>` : ""}
              </div>
            </article>
          `).join("") : `<div class="empty">暂无选题，新建选题会自动进入审核队列。</div>`}
        </div>
      </section>
    </div>
  `;

  root.querySelector("#topicForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      if (editingTopicId) {
        const response = await api.patch(`/api/projects/${project.id}/topics/${editingTopicId}`, data);
        const index = state.topics.findIndex((item) => item.id === editingTopicId);
        if (index >= 0) state.topics[index] = response.item;
        editingTopicId = null;
      } else {
        const response = await api.post(`/api/projects/${project.id}/topics`, data);
        state.topics.unshift(response.item);
      }
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  root.querySelector("#cancelEditBtn")?.addEventListener("click", () => {
    editingTopicId = null;
    renderProjectSpace(document.getElementById("viewRoot"));
  });

  root.querySelector("#aiTopicsBtn")?.addEventListener("click", async () => {
    try {
      const response = await api.post("/api/ai/topics", { projectId: project.id, count: 3 });
      response.topics.forEach((item) => state.topics.unshift(item));
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`生成失败：${error.message}`);
    }
  });

  $all("[data-edit]", root).forEach((btn) => btn.addEventListener("click", () => {
    editingTopicId = btn.dataset.edit;
    renderProjectSpace(document.getElementById("viewRoot"));
  }));

  $all("[data-del]", root).forEach((btn) => btn.addEventListener("click", async () => {
    const topic = state.topics.find((item) => item.id === btn.dataset.del);
    if (!confirm(`确认删除选题「${topic?.title || ""}」？`)) return;
    try {
      await api.delete(`/api/projects/${project.id}/topics/${btn.dataset.del}`);
      state.topics = state.topics.filter((item) => item.id !== btn.dataset.del);
      if (editingTopicId === btn.dataset.del) editingTopicId = null;
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`删除失败：${error.message}`);
    }
  }));
}

function renderLeads(root, project) {
  const items = byProject(state.leads, project);
  const canDelete = isSuperAdmin();
  root.innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增客户线索</h2>
        <form class="form-grid" id="leadForm">
          <label>来源平台<input name="sourcePlatform" placeholder="小红书 / 抖音…" /></label>
          <label class="wide">客户需求<input name="demand" required /></label>
          <label>联系方式<input name="contact" /></label>
          <button class="primary wide" type="submit" ${session.connected ? "" : "disabled"}>保存线索</button>
        </form>
      </section>
      <section class="card stack">
        <div class="row"><h2>线索列表</h2><span class="tag blue">${items.length} 条</span></div>
        <div class="list">
          ${items.length ? items.map((item) => `
            <article class="list-item">
              <div class="item-top"><h3>${esc(item.demand)}</h3><span class="tag gold">${esc(item.status)}</span></div>
              <p class="small">${esc(item.sourcePlatform)} · ${esc(item.contact || "未填写联系方式")}</p>
              ${canDelete ? `<div class="button-row"><button class="danger small" type="button" data-del="${esc(item.id)}">删除</button></div>` : ""}
            </article>
          `).join("") : `<div class="empty">暂无线索。</div>`}
        </div>
      </section>
    </div>
  `;

  root.querySelector("#leadForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      const response = await api.post(`/api/projects/${project.id}/leads`, data);
      state.leads.unshift(response.item);
      form.reset();
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  $all("[data-del]", root).forEach((btn) => btn.addEventListener("click", async () => {
    const lead = state.leads.find((item) => item.id === btn.dataset.del);
    if (!confirm(`确认删除线索「${lead?.demand || ""}」？`)) return;
    try {
      await api.delete(`/api/projects/${project.id}/leads/${btn.dataset.del}`);
      state.leads = state.leads.filter((item) => item.id !== btn.dataset.del);
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`删除失败：${error.message}`);
    }
  }));
}

function renderAssets(root, project) {
  const items = byProject(state.assets, project);
  const canDelete = isSuperAdmin();
  root.innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新增素材</h2>
        <form class="form-grid" id="assetForm">
          <label class="wide">素材名称<input name="title" required /></label>
          <label>使用权限<select name="usageRight"><option>公开可用</option><option>内部使用</option><option>需客户授权</option></select></label>
          <button class="primary wide" type="submit" ${session.connected ? "" : "disabled"}>保存素材记录</button>
        </form>
      </section>
      <section class="card stack">
        <div class="row"><h2>素材库</h2><span class="tag blue">${items.length} 条</span></div>
        <div class="list">
          ${items.length ? items.map((item) => `
            <article class="list-item">
              <div class="item-top"><h3>${esc(item.title)}</h3><span class="tag">${esc(item.usageRight)}</span></div>
              ${canDelete ? `<div class="button-row"><button class="danger small" type="button" data-del="${esc(item.id)}">删除</button></div>` : ""}
            </article>
          `).join("") : `<div class="empty">暂无素材。</div>`}
        </div>
      </section>
    </div>
  `;

  root.querySelector("#assetForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      const response = await api.post(`/api/projects/${project.id}/assets`, data);
      state.assets.unshift(response.item);
      form.reset();
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  $all("[data-del]", root).forEach((btn) => btn.addEventListener("click", async () => {
    const asset = state.assets.find((item) => item.id === btn.dataset.del);
    if (!confirm(`确认删除素材「${asset?.title || ""}」？`)) return;
    try {
      await api.delete(`/api/projects/${project.id}/assets/${btn.dataset.del}`);
      state.assets = state.assets.filter((item) => item.id !== btn.dataset.del);
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`删除失败：${error.message}`);
    }
  }));
}

async function renderIngest(root, project) {
  root.innerHTML = `<div class="loading">正在加载接口密钥…</div>`;
  let keys = [];
  try {
    const data = await api.get(`/api/projects/${project.id}/ingest-keys`);
    keys = data.ingestKeys || [];
  } catch (error) {
    root.innerHTML = `<div class="empty-state">加载失败：${esc(error.message)}</div>`;
    return;
  }
  const trackingId = project.trackingId || project.id;
  const collectScript = `<script async src="https://mypaida.com/operation/api/collect.js?tid=${trackingId}"></script>`;
  const leadFormExample = `<form data-ops-lead>
  <input name="contact" placeholder="手机号/微信" />
  <textarea name="demand" placeholder="咨询需求"></textarea>
  <button type="submit">提交咨询</button>
</form>`;
  const clickExample = `<button data-ops-event="consult_click" data-ops-label="首页立即咨询">立即咨询</button>`;

  root.innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>自动数据采集</h2>
        <div class="panel">
          <h3>1. 网站访问自动采集</h3>
          <p class="small muted">把下面脚本放到你网站页面的 &lt;head&gt; 或底部。它会自动采集 PV、UV、页面曝光，不需要手动录入，也不会暴露接口密钥。</p>
          <code style="display:block;word-break:break-all;padding:10px;background:var(--surface-0,#f5f7fa);border-radius:8px">${esc(collectScript)}</code>
          <p class="small muted">Tracking ID：${esc(trackingId)}</p>
        </div>
        <div class="panel" style="margin-top:12px">
          <h3>2. 表单线索自动采集</h3>
          <p class="small muted">给网站表单加 <code>data-ops-lead</code>，提交时会自动写入客户线索，并给当天数据加 1 条线索。</p>
          <pre style="white-space:pre-wrap;word-break:break-all;font-family:var(--font-mono,monospace);font-size:12px;background:var(--surface-0,#f5f7fa);padding:10px;border-radius:8px">${esc(leadFormExample)}</pre>
        </div>
        <div class="panel" style="margin-top:12px">
          <h3>3. 按钮点击自动采集</h3>
          <p class="small muted">给关键按钮加 <code>data-ops-event</code>，可记录咨询点击、下载点击、预约点击等行为。</p>
          <pre style="white-space:pre-wrap;word-break:break-all;font-family:var(--font-mono,monospace);font-size:12px;background:var(--surface-0,#f5f7fa);padding:10px;border-radius:8px">${esc(clickExample)}</pre>
        </div>
      </section>
      <section class="form-card">
        <h2>后端密钥回传</h2>
        <p class="small muted">订单、收入、真实成交额这类数据必须由你网站后端回传，不能放前端脚本，防止被刷。</p>
        <form class="form-grid" id="ingestKeyForm">
          <label class="wide">密钥名称<input name="name" required placeholder="例如：官网生产环境" /></label>
          <button class="primary wide" type="submit">生成密钥</button>
        </form>
        <div id="newKeyBox"></div>
        <div class="panel" style="margin-top:12px">
          <h3>怎么用</h3>
          <p class="small muted">把密钥放在你网站的<strong>后端</strong>（环境变量），有人访问/留资/下单时回传。密钥只显示一次，别放进前端页面。</p>
          <pre style="white-space:pre-wrap;word-break:break-all;font-family:var(--font-mono,monospace);font-size:12px;background:var(--surface-0,#f5f7fa);padding:10px;border-radius:8px">POST &lt;运营平台域名&gt;/api/ingest/metrics
X-Ingest-Key: ik_live_…
{ "date":"2026-07-06","source":"官网","visits":1200,"orders":5,"revenue":4200 }</pre>
          <p class="small muted">完整字段与示例见 docs/ingest-api-spec.md。</p>
        </div>
      </section>
    </div>
    <section class="card stack" style="margin-top:14px">
      <div class="row"><h2>接口密钥</h2><span class="tag blue">${keys.length} 把</span></div>
      <div class="list">
        ${keys.length ? keys.map((k) => `
          <article class="list-item">
            <div class="item-top"><h3>${esc(k.name)}</h3><span class="tag ${k.status === "启用" ? "green" : "red"}">${esc(k.status)}</span></div>
            <p class="small">前缀：${esc(k.prefix)}…｜最近使用：${k.lastUsedAt ? esc(formatDateTime(k.lastUsedAt)) : "从未"}</p>
            <div class="button-row"><button class="danger small" type="button" data-revoke="${esc(k.id)}">吊销</button></div>
          </article>
        `).join("") : `<div class="empty">还没有密钥。访问/PV 不需要密钥；订单/收入回传时再生成一把。</div>`}
      </div>
    </section>
  `;

  root.querySelector("#ingestKeyForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      const res = await api.post(`/api/projects/${project.id}/ingest-keys`, data);
      form.reset();
      root.querySelector("#newKeyBox").innerHTML = `
        <div class="panel" style="margin-top:12px;border-color:var(--border-warning,#d98a00)">
          <h3>密钥已生成（只显示这一次）</h3>
          <p class="small">请立刻复制保存，离开本页后无法再查看：</p>
          <code style="display:block;word-break:break-all;padding:10px;background:var(--surface-0,#f5f7fa);border-radius:8px">${esc(res.key)}</code>
        </div>`;
    } catch (error) {
      alert(`生成失败：${error.message}`);
    }
  });

  $all("[data-revoke]", root).forEach((btn) => btn.addEventListener("click", async () => {
    if (!confirm("吊销后，用这把密钥的回传会立即失败。确认吊销？")) return;
    try {
      await api.delete(`/api/projects/${project.id}/ingest-keys/${btn.dataset.revoke}`);
      renderProjectSpace(document.getElementById("viewRoot"));
    } catch (error) {
      alert(`吊销失败：${error.message}`);
    }
  }));
}
