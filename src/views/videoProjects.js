import { esc, $all, formatDateTime } from "../render.js";
import {
  api,
  currentProject,
  getVideoPlanningGeneration,
  invalidateVideoPlanningScope,
  loadVideoProjects,
  loadWorkflowCharacters,
  session,
  state
} from "../store.js";
import { renderVideoProjectDetail } from "./videoProjectDetail.js";

const ACTIVE = new Set(["active", "enabled", "启用"]);

const PLATFORM_LABELS = Object.freeze({
  douyin: "抖音",
  xiaohongshu: "小红书",
  redbook: "小红书",
  wechat: "视频号",
  wechat_channels: "视频号",
  shipinhao: "视频号"
});

const STATUS_LABELS = Object.freeze({
  DRAFT: ["准备中", ""],
  SCRIPT_GENERATING: ["剧本生成中", "blue"],
  SCRIPT_READY: ["剧本待确认", "gold"],
  STORYBOARD_GENERATING: ["分镜生成中", "blue"],
  STORYBOARD_REVIEW: ["分镜待审核", "gold"],
  STORYBOARD_APPROVED: ["分镜已通过", "green"],
  ASSET_PLANNING: ["素材规划中", "blue"],
  ASSET_REVIEW: ["素材待确认", "gold"],
  READY_FOR_VIDEO: ["策划已完成", "green"],
  AUTHORIZATION_REQUIRED: ["需要处理角色授权", "red"],
  FAILED: ["需要处理", "red"],
  CANCELLED: ["已取消", "red"]
});

export function platformLabel(platform) {
  return PLATFORM_LABELS[String(platform || "").toLowerCase()] || "其他平台";
}

function activeAccounts(accounts) {
  return (accounts || []).filter((account) => ACTIVE.has(String(account.status || "").trim().toLowerCase()));
}

function roleOptions(characters, selectedId = "") {
  return (characters || []).map((access) => {
    const character = access.character || access;
    const ownerName = access.ownerAccount?.accountName;
    const suffix = ownerName ? ` · 来源：${ownerName}` : "";
    return `<option value="${esc(character.id)}" ${character.id === selectedId ? "selected" : ""}>${esc(character.name || "角色名称不可用")}${esc(suffix)}</option>`;
  }).join("");
}

export function videoProjectWizardMarkup({
  accounts = [], selectedAccountId = "", characters = [], canCreate = session.connected
} = {}) {
  const usableAccounts = activeAccounts(accounts);
  const account = usableAccounts.find((item) => item.id === selectedAccountId);
  return `<section class="form-card stack video-project-wizard">
    <div><p class="eyebrow">新建视频策划</p><h2>从账号和角色开始</h2><p class="small muted">先选一个运营账号，系统会自动锁定平台，再加载这个账号可使用的角色。</p></div>
    <form class="form-grid" id="videoProjectForm">
      <label>运营账号<select name="platformAccountId" id="videoAccountSelect" required><option value="">请选择账号</option>${usableAccounts.map((item) => `<option value="${esc(item.id)}" ${item.id === selectedAccountId ? "selected" : ""}>${esc(item.accountName || "未命名账号")}</option>`).join("")}</select></label>
      <label>发布平台<div class="locked-field" id="videoPlatformOutput">${account ? esc(platformLabel(account.platform)) : "选择账号后自动确定"}</div></label>
      <label class="wide">主角色<select name="primaryCharacterId" id="videoPrimaryCharacterSelect" required ${account && characters.length ? "" : "disabled"}><option value="">${account ? "请选择主角色" : "请先选择账号"}</option>${roleOptions(characters)}</select><span class="small muted" id="videoCharacterStatus"></span><button class="ghost small hidden" type="button" id="retryVideoCharacterLoad">重试加载角色</button></label>
      <label>策划标题<input name="title" required maxlength="120" placeholder="为本次策划起一个便于团队识别的标题" /></label>
      <label>目标时长（秒）<input name="targetDurationSeconds" type="number" min="15" max="180" step="1" required value="60" /></label>
      <label class="wide">本次选题<textarea name="topic" required maxlength="2000" placeholder="填写本次真正要讲的主题；场景、动作和台词会据此策划"></textarea></label>
      <label>画面比例<div class="locked-field">9:16（竖屏）</div><input type="hidden" name="aspectRatio" value="9:16" /></label>
      <button class="primary wide" type="submit" ${canCreate ? "" : "disabled"}>创建视频策划</button>
    </form>
    <div id="videoProjectFormMessage" class="small muted" role="status"></div>
  </section>`;
}

export function createVideoProjectRoleSelector({
  projectId,
  accountSelect,
  roleSelect,
  platformOutput,
  status,
  retry,
  accounts = [],
  loadCharacters = loadWorkflowCharacters
}) {
  let requestGeneration = 0;

  const clearRoles = (message) => {
    roleSelect.value = "";
    roleSelect.disabled = true;
    roleSelect.innerHTML = `<option value="">${esc(message)}</option>`;
  };

  const refresh = async () => {
    const accountId = accountSelect.value;
    const account = accounts.find((item) => item.id === accountId);
    requestGeneration += 1;
    const generation = requestGeneration;
    platformOutput.textContent = account ? platformLabel(account.platform) : "选择账号后自动确定";
    retry && (retry.hidden = true);
    if (!account) {
      clearRoles("请先选择账号");
      status.textContent = "";
      return [];
    }
    clearRoles("正在加载可用角色…");
    status.textContent = "正在读取该账号已授权的角色…";
    try {
      const characters = await loadCharacters(projectId, accountId, { force: true });
      if (generation !== requestGeneration || accountSelect.value !== accountId) return characters;
      roleSelect.innerHTML = `<option value="">请选择主角色</option>${roleOptions(characters)}`;
      roleSelect.disabled = characters.length === 0;
      roleSelect.value = "";
      status.textContent = characters.length ? `可使用 ${characters.length} 个角色` : "该账号暂时没有可使用的角色";
      return characters;
    } catch (error) {
      if (generation === requestGeneration && accountSelect.value === accountId) {
        clearRoles("角色加载失败");
        status.textContent = error.message || "角色加载失败";
        if (retry) retry.hidden = false;
      }
      throw error;
    }
  };

  accountSelect.addEventListener?.("change", () => { refresh().catch(() => {}); });
  retry?.addEventListener?.("click", () => { refresh().catch(() => {}); });
  return { refresh };
}

function statusTag(status) {
  return STATUS_LABELS[status] || ["状态待确认", "gold"];
}

export function videoProjectListMarkup({ items = [], accounts = [], characterNames = new Map() } = {}) {
  const accountsById = new Map(accounts.map((item) => [item.id, item]));
  return `<section class="card stack video-project-list">
    <div class="row"><div><p class="eyebrow">项目视频策划</p><h2>策划任务</h2><p class="small muted">每条任务独立保留剧本、分镜、镜头版本、素材确认和审核记录。</p></div><span class="tag blue">${items.length} 条</span></div>
    <label class="video-status-filter">按阶段查看<select data-video-status-filter><option value="">全部阶段</option>${Object.entries(STATUS_LABELS).map(([value, [label]]) => `<option value="${value}">${label}</option>`).join("")}</select></label>
    <div class="video-project-card-grid">${items.length ? items.map((item) => {
      const account = accountsById.get(item.platformAccountId);
      const [label, className] = statusTag(item.status);
      return `<article class="video-project-card" data-video-status="${esc(item.status)}">
        <div class="item-top"><div><p class="eyebrow">${esc(account?.accountName || "账号名称不可用")} · ${esc(platformLabel(account?.platform || item.platform))}</p><h3>${esc(item.title || "未命名策划")}</h3></div><span class="tag ${className}">${label}</span></div>
        <p class="muted">${esc(item.topic || "未填写选题")}</p>
        <dl class="video-project-meta"><div><dt>主角色</dt><dd>${esc(characterNames.get(item.primaryCharacterId) || "角色名称待加载")}</dd></div><div><dt>目标时长</dt><dd>${esc(item.targetDurationSeconds)} 秒</dd></div><div><dt>比例</dt><dd>${esc(item.aspectRatio || "9:16")}</dd></div><div><dt>更新时间</dt><dd>${esc(formatDateTime(item.updatedAt))}</dd></div></dl>
        <div class="button-row"><button class="secondary" type="button" data-open-video-project="${esc(item.id)}">打开策划</button></div>
      </article>`;
    }).join("") : `<div class="empty">还没有视频策划。先选择账号、角色和本次选题。</div>`}</div>
  </section>`;
}

export function canOperateAccount(project, account, {
  user = state.user,
  projectMembers = state.projectMembers
} = {}) {
  if (!user || !project || !account || !ACTIVE.has(String(account.status || "").trim().toLowerCase())) return false;
  if (user.role === "超级管理员") return true;
  const membership = projectMembers.find((item) => item.projectId === project.id && item.userId === user.id);
  if (!membership) return false;
  if (project.ownerId === user.id || membership.role === "项目负责人" || (membership.permissions || []).includes("project:admin")) return true;
  const explicit = [account.operatorUserIds, account.allowedOperatorIds, account.memberUserIds].find(Array.isArray);
  return !explicit || explicit.includes(user.id);
}

export function operableVideoAccounts(project, accounts = [], access = undefined) {
  return activeAccounts(accounts).filter((account) => canOperateAccount(project, account, access));
}

function formPayload(form) {
  const data = Object.fromEntries(new FormData(form));
  return {
    platformAccountId: data.platformAccountId,
    primaryCharacterId: data.primaryCharacterId,
    title: String(data.title || "").trim(),
    topic: String(data.topic || "").trim(),
    targetDurationSeconds: Number(data.targetDurationSeconds),
    aspectRatio: "9:16"
  };
}

export async function renderVideoProjects(root, project, { force = false } = {}) {
  const expectedProjectId = project.id;
  const renderGeneration = getVideoPlanningGeneration();
  const stillCurrent = () => {
    const currentGeneration = getVideoPlanningGeneration();
    return currentProject()?.id === expectedProjectId
      && renderGeneration.session === currentGeneration.session
      && renderGeneration.project === currentGeneration.project
      && renderGeneration.projectId === currentGeneration.projectId;
  };
  root.innerHTML = `<div class="empty loading">正在加载视频策划…</div>`;
  let items;
  try {
    items = await loadVideoProjects(project.id, { force });
  } catch (error) {
    if (!stillCurrent()) return;
    root.innerHTML = `<div class="empty"><p>视频策划加载失败：${esc(error.message)}</p><button class="secondary" type="button" id="retryVideoProjects">重新加载</button></div>`;
    root.querySelector("#retryVideoProjects")?.addEventListener("click", () => renderVideoProjects(root, project, { force: true }));
    return;
  }
  if (!stillCurrent()) return;
  const accounts = state.platformAccounts.filter((item) => item.projectId === project.id);
  const operableAccounts = operableVideoAccounts(project, accounts);
  const characterNames = new Map();
  for (const value of Object.values(state.workflowCharactersBySelection)) {
    for (const access of value || []) characterNames.set(access.character?.id, access.character?.name);
  }
  root.innerHTML = `<div class="video-planning-grid">${videoProjectWizardMarkup({
    accounts: operableAccounts,
    canCreate: session.connected && operableAccounts.length > 0
  })}${videoProjectListMarkup({ items, accounts, characterNames })}</div>`;

  const accountSelect = root.querySelector("#videoAccountSelect");
  const roleSelect = root.querySelector("#videoPrimaryCharacterSelect");
  const selector = createVideoProjectRoleSelector({
    projectId: project.id,
    accountSelect,
    roleSelect,
    platformOutput: root.querySelector("#videoPlatformOutput"),
    status: root.querySelector("#videoCharacterStatus"),
    retry: root.querySelector("#retryVideoCharacterLoad"),
    accounts: operableAccounts
  });

  root.querySelector("#videoProjectForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const message = root.querySelector("#videoProjectFormMessage");
    const account = operableAccounts.find((item) => item.id === accountSelect.value);
    if (!canOperateAccount(project, account)) {
      message.textContent = "你没有使用该账号创建策划的权限，或账号已停用。";
      return;
    }
    $all("input, textarea, select, button", form).forEach((control) => { control.disabled = true; });
    try {
      const response = await api.post(`/api/projects/${project.id}/video-projects`, formPayload(form));
      invalidateVideoPlanningScope({ projectId: project.id });
      await renderVideoProjectDetail(root, project, response.item, { onBack: () => renderVideoProjects(root, project, { force: true }) });
    } catch (error) {
      message.textContent = `创建失败：${error.message}`;
      $all("input, textarea, select, button", form).forEach((control) => { control.disabled = false; });
      await selector.refresh().catch(() => {});
    }
  });

  $all("[data-open-video-project]", root).forEach((button) => button.addEventListener("click", () => {
    const item = items.find((candidate) => candidate.id === button.dataset.openVideoProject);
    if (item) renderVideoProjectDetail(root, project, item, { onBack: () => renderVideoProjects(root, project) });
  }));
  root.querySelector("[data-video-status-filter]")?.addEventListener("change", (event) => {
    const selectedStatus = event.currentTarget.value;
    $all("[data-video-status]", root).forEach((card) => {
      card.hidden = Boolean(selectedStatus && card.dataset.videoStatus !== selectedStatus);
    });
  });
}
