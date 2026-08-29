import { esc, $all, formatDateTime } from "../render.js";
import {
  api,
  currentProject,
  getVideoPlanningGeneration,
  getVideoProjectCacheKey,
  invalidateStoryboardReviewPolicy,
  invalidateVideoPlanningScope,
  isConflictError,
  loadShotWorkspace,
  loadStoryboard,
  loadStoryboardReviewPolicy,
  loadVideoProjectDetail,
  loadVideoScripts,
  loadWorkflowCharacters,
  state
} from "../store.js";
import { renderStoryboardTimeline, storyboardTimelineMarkup, reviewDecisionLabel } from "./storyboardTimeline.js";
import { renderShotEditor } from "./shotEditor.js";
import { platformLabel } from "./videoProjects.js";

const DETAIL_RENDER_TOKENS = new WeakMap();

const PLANNING_ACTIONS = Object.freeze({
  DRAFT: Object.freeze(["script"]),
  SCRIPT_READY: Object.freeze(["script", "storyboard"]),
  STORYBOARD_REVIEW: Object.freeze(["storyboard", "review"]),
  STORYBOARD_APPROVED: Object.freeze(["assets"]),
  ASSET_REVIEW: Object.freeze(["assets"])
});

const IN_FLIGHT_STATUSES = new Set(["SCRIPT_GENERATING", "STORYBOARD_GENERATING", "ASSET_PLANNING"]);
const SHOT_REGEN_STATUSES = new Set(["STORYBOARD_REVIEW", "STORYBOARD_APPROVED", "ASSET_REVIEW"]);

export function planningActionsForStatus(status, {
  hasCurrentScript = true,
  storyboardCurrent = true
} = {}) {
  const actions = [...(PLANNING_ACTIONS[status] || [])];
  if (!hasCurrentScript) return actions.filter((action) => action === "script");
  if (!storyboardCurrent) {
    return actions.filter((action) => action === "script" || action === "storyboard");
  }
  return actions;
}

export function storyboardMatchesCurrentScript(videoProject, storyboard) {
  return Boolean(videoProject?.currentScriptVersionId
    && storyboard?.scriptVersionId
    && storyboard.scriptVersionId === videoProject.currentScriptVersionId);
}

export function createSingleFlightAction(action, { onBusyChange = () => {} } = {}) {
  let active = false;
  return (...args) => {
    if (active) return undefined;
    active = true;
    onBusyChange(true);
    let result;
    try {
      result = action(...args);
    } catch (error) {
      active = false;
      onBusyChange(false);
      throw error;
    }
    return Promise.resolve(result).finally(() => {
      active = false;
      onBusyChange(false);
    });
  };
}

export function createLatestShotWorkspaceLoader({
  load,
  onStart = () => {},
  onSuccess = () => {},
  onError = () => {},
  isActive = () => true
}) {
  let selectionGeneration = 0;
  return async (shotId) => {
    selectionGeneration += 1;
    const generation = selectionGeneration;
    onStart(shotId);
    try {
      const workspace = await load(shotId);
      if (generation === selectionGeneration && isActive(shotId)) onSuccess(shotId, workspace);
      return workspace;
    } catch (error) {
      if (generation === selectionGeneration && isActive(shotId)) onError(shotId, error);
      return undefined;
    }
  };
}

function beginDetailRender(root) {
  const token = Symbol("video-project-detail-render");
  DETAIL_RENDER_TOKENS.set(root, token);
  return token;
}

function isCurrentDetailRender(root, token, projectId, generation) {
  const currentGeneration = getVideoPlanningGeneration();
  return DETAIL_RENDER_TOKENS.get(root) === token
    && currentProject()?.id === projectId
    && generation.session === currentGeneration.session
    && generation.project === currentGeneration.project
    && generation.projectId === currentGeneration.projectId;
}

export function invalidateVideoProjectDetailRender(root) {
  DETAIL_RENDER_TOKENS.set(root, Symbol("video-project-detail-invalidated"));
}

function canAdminister(project) {
  if (!state.user || !project) return false;
  if (state.user.role === "超级管理员") return true;
  const membership = state.projectMembers.find((item) => item.projectId === project.id && item.userId === state.user.id);
  return Boolean(membership && (project.ownerId === state.user.id
    || membership.role === "项目负责人"
    || (membership.permissions || []).includes("project:admin")));
}

function canEditProjectAccount(project, account) {
  if (!state.user || !project || !account) return false;
  if (!["active", "enabled", "启用"].includes(String(account.status || "").trim().toLowerCase())) return false;
  if (canAdminister(project)) return true;
  const membership = state.projectMembers.find((item) => item.projectId === project.id && item.userId === state.user.id);
  if (!membership) return false;
  const explicit = [account.operatorUserIds, account.allowedOperatorIds, account.memberUserIds].find(Array.isArray);
  return !explicit || explicit.includes(state.user.id);
}

const SCRIPT_AUTHORED_TEXT_FIELDS = new Set([
  "title", "summary", "narration", "dialogue", "description", "text", "action",
  "voiceover", "onScreenText", "setting", "subject", "caption", "callToAction"
]);
const SCRIPT_CONTENT_CONTAINERS = new Set(["scenes", "segments", "beats", "sections"]);

function scriptText(script, characterNames = new Map()) {
  const lines = [];
  const characterName = (characterId) => characterNames?.get?.(characterId)
    || (characterNames && typeof characterNames === "object" ? characterNames[characterId] : "")
    || "";
  const collect = (value, fromContainer = false) => {
    if (typeof value === "string") {
      if (fromContainer && value.trim()) lines.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => collect(item, true));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value)) {
      if (SCRIPT_AUTHORED_TEXT_FIELDS.has(key) && typeof nested === "string" && nested.trim()) {
        lines.push(nested);
      } else if (key === "characterIds" && Array.isArray(nested)) {
        const names = [...new Set(nested.map(characterName).filter(Boolean))];
        if (names.length) lines.push(`出镜角色：${names.join("、")}`);
      } else if (SCRIPT_CONTENT_CONTAINERS.has(key)) {
        collect(nested, true);
      }
    }
  };
  collect(script);
  return [...new Set(lines)].join("\n\n");
}

export function scriptPanelMarkup({
  videoProject, scripts = [], canEdit = false, characterNames = new Map()
} = {}) {
  const current = scripts.find((item) => item.id === videoProject?.currentScriptVersionId);
  const actions = planningActionsForStatus(videoProject?.status, {
    hasCurrentScript: Boolean(videoProject?.currentScriptVersionId)
  });
  const mayGenerate = canEdit && actions.includes("script");
  const mayConfirm = canEdit && videoProject?.status === "SCRIPT_READY";
  return `<section class="card stack script-panel">
    <div class="row"><div><p class="eyebrow">剧本</p><h2>${current ? `当前版本 ${esc(current.version)}` : "等待生成并确认"}</h2><p class="small muted">每次生成都会保留独立版本；确认旧版也不会覆盖历史。</p></div>${mayGenerate ? `<button class="secondary" type="button" data-generate-script>${current ? "重新生成剧本" : "生成剧本"}</button>` : ""}</div>
    ${current ? `<div class="script-current prewrap">${esc(scriptText(current, characterNames) || "当前剧本没有可显示的正文")}</div>` : `<div class="empty">尚未确认剧本。请先根据本次选题生成草案。</div>`}
    <div class="script-version-list">${scripts.length ? scripts.map((item) => `<article class="history-item" data-script-version="${esc(item.id)}"><div class="item-top"><strong>版本 ${esc(item.version || "-")}</strong><span class="tag ${item.id === videoProject?.currentScriptVersionId ? "green" : ""}">${item.id === videoProject?.currentScriptVersionId ? "已确认" : "待选择"}</span></div><details ${item.id === videoProject?.currentScriptVersionId ? "open" : ""}><summary>${esc(item.title || item.summary || `创建于 ${formatDateTime(item.createdAt)}`)}</summary><div class="script-version-preview prewrap">${esc(scriptText(item, characterNames) || "此版本没有可显示的正文")}</div>${mayConfirm && item.id !== videoProject?.currentScriptVersionId ? `<div class="button-row"><button class="ghost small" type="button" data-confirm-script="${esc(item.id)}">确认正在预览的此版本</button></div>` : ""}</details></article>`).join("") : ""}</div>
  </section>`;
}

function reviewTypeLabel(type) {
  return String(type || "").toLowerCase().startsWith("ai") ? "AI 审核" : "人工审核";
}

export function reviewPanelMarkup({
  policy, reviews = [], canAdmin = false, allowDecision = false,
  accountName = "当前账号", storyboardRevision
} = {}) {
  const currentPolicy = policy?.policy === "ai_auto" ? "ai_auto" : "manual";
  return `<section class="card stack review-panel">
    <div><p class="eyebrow">审核与继续方式</p><h2>${esc(accountName)}</h2><p class="small muted">${currentPolicy === "ai_auto" ? "AI 通过后自动继续；拒绝、不确定或失败时转人工。" : "人工审核后继续。"}</p></div>
    ${canAdmin ? `<form class="form-grid" id="storyboardPolicyForm"><label class="wide">账号默认方式<select name="policy"><option value="manual" ${currentPolicy === "manual" ? "selected" : ""}>人工审核后继续</option><option value="ai_auto" ${currentPolicy === "ai_auto" ? "selected" : ""}>AI 通过后自动继续</option></select></label><button class="secondary wide" type="submit">保存账号审核方式</button></form>` : ""}
    ${canAdmin && allowDecision && Number.isSafeInteger(storyboardRevision) ? `<div class="button-row"><button class="primary" type="button" data-review-decision="pass">通过本版分镜</button><button class="danger" type="button" data-review-decision="reject">退回修改</button></div>` : ""}
    <div class="review-history">${reviews.length ? reviews.map((review) => {
      const [label, className] = reviewDecisionLabel(review.decision);
      const issues = (review.issues || []).map((issue) => typeof issue === "string" ? issue : issue?.message).filter(Boolean);
      return `<article class="history-item"><div class="item-top"><strong>${reviewTypeLabel(review.reviewType)}</strong><span class="tag ${className}">${label}</span></div><p class="small muted">${esc(review.summary || "未填写审核说明")}</p>${issues.length ? `<ul class="review-issues">${issues.map((issue) => `<li>${esc(issue)}</li>`).join("")}</ul>` : ""}<span class="small muted">${esc(formatDateTime(review.createdAt))}</span></article>`;
    }).join("") : `<div class="empty">暂无审核记录。</div>`}</div>
  </section>`;
}

function statusDescription(status) {
  return ({
    DRAFT: "等待生成剧本",
    SCRIPT_GENERATING: "剧本正在生成",
    SCRIPT_READY: "请选择并确认剧本版本",
    STORYBOARD_GENERATING: "正在整理分镜草案",
    STORYBOARD_REVIEW: "分镜等待审核",
    STORYBOARD_APPROVED: "分镜已通过，可规划素材",
    ASSET_PLANNING: "正在检索并推荐素材",
    ASSET_REVIEW: "请逐镜头确认素材或创建需求单",
    READY_FOR_VIDEO: "策划和镜头清单已完成",
    AUTHORIZATION_REQUIRED: "角色授权已变化，请处理后刷新"
  })[status] || "请检查当前任务状态";
}

export function videoProjectDetailMarkup({
  project,
  videoProject,
  account,
  primaryCharacterName = "角色名称不可用",
  scripts = [],
  storyboard = null,
  policy = { policy: "manual" },
  characterNames = new Map(),
  canAdmin = false,
  canEdit = false,
  message = ""
} = {}) {
  const hasCurrentScript = Boolean(videoProject?.currentScriptVersionId);
  const storyboardCurrent = storyboardMatchesCurrentScript(videoProject, storyboard);
  const actions = planningActionsForStatus(videoProject?.status, { hasCurrentScript, storyboardCurrent });
  const inFlight = IN_FLIGHT_STATUSES.has(videoProject?.status);
  const staleStoryboard = Boolean(storyboard) && !storyboardCurrent;
  const canEditStoryboard = canEdit && storyboardCurrent && !inFlight;
  const canRegenerateShot = canEditStoryboard && SHOT_REGEN_STATUSES.has(videoProject?.status);
  return `<div class="video-project-detail stack">
    <div class="detail-toolbar row"><button class="ghost" type="button" data-back-video-projects>返回策划列表</button><button class="secondary" type="button" data-refresh-video-project>刷新状态</button></div>
    <section class="card stack video-project-summary">
      <div class="item-top"><div><p class="eyebrow">${esc(project?.name || "当前项目")} · ${esc(account?.accountName || "账号名称不可用")} · ${esc(platformLabel(account?.platform || videoProject?.platform))}</p><h1>${esc(videoProject?.title || "未命名策划")}</h1></div><span class="tag blue">${esc(statusDescription(videoProject?.status))}</span></div>
      <p class="muted">${esc(videoProject?.topic || "未填写本次选题")}</p>
      <dl class="video-project-meta"><div><dt>主角色</dt><dd>${esc(primaryCharacterName)}</dd></div><div><dt>目标时长</dt><dd>${esc(videoProject?.targetDurationSeconds)} 秒</dd></div><div><dt>比例</dt><dd>${esc(videoProject?.aspectRatio || "9:16")}</dd></div><div><dt>当前阶段</dt><dd>${esc(statusDescription(videoProject?.status))}</dd></div></dl>
      <div id="videoProjectMessage" class="small muted" role="status">${esc(message)}</div>
    </section>
    ${scriptPanelMarkup({ videoProject, scripts, canEdit, characterNames })}
    <section class="card stack planning-actions" ${inFlight ? 'aria-busy="true"' : ""}><div><h2>分镜与素材</h2><p class="small muted">先确认剧本，再生成分镜；分镜通过后再规划可用素材。</p></div>${staleStoryboard ? `<div class="conflict-notice" role="status">当前分镜来自旧剧本，需重新生成分镜后才能编辑、审核或规划素材。</div>` : ""}${inFlight ? `<div class="small muted" role="status">任务处理中，请等待状态更新后继续。</div>` : canEdit ? `<div class="button-row">${actions.includes("storyboard") ? `<button class="secondary" type="button" data-generate-storyboard>${storyboard ? "重新生成分镜" : "生成分镜"}</button>` : ""}${actions.includes("assets") ? `<button class="secondary" type="button" data-plan-assets>规划素材</button>` : ""}</div>` : ""}</section>
    <div id="storyboardTimelineRoot">${storyboardTimelineMarkup({ storyboard: storyboard || { shots: [], reviews: [] }, characterNames, canEdit: canEditStoryboard, canRegenerate: canRegenerateShot })}</div>
    <div class="two-col video-review-grid">${reviewPanelMarkup({ policy, reviews: storyboard?.reviews || [], canAdmin, allowDecision: actions.includes("review"), accountName: account?.accountName, storyboardRevision: storyboard?.revision })}<section class="card stack"><div><p class="eyebrow">镜头编辑</p><h2>选择一个镜头继续</h2><p class="small muted">可查看版本、选择多个已授权角色、确认素材或创建需求单。</p></div><div id="shotEditorRoot" class="empty">请从时间轴打开一个镜头。</div></section></div>
  </div>`;
}

function roleNameMap(roles) {
  return new Map((roles || []).map((access) => [access.character?.id, access.character?.name || "角色名称不可用"]));
}

async function optionalStoryboard(projectId, videoProject, force) {
  if (!videoProject.storyboardId) return null;
  try {
    return await loadStoryboard(projectId, videoProject.id, { force });
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function renderVideoProjectDetail(root, project, seedVideoProject, options = {}) {
  const token = beginDetailRender(root);
  const renderGeneration = getVideoPlanningGeneration();
  const videoProjectId = seedVideoProject.id;
  const force = Boolean(options.force);
  root.innerHTML = `<div class="empty loading">正在加载策划详情…</div>`;
  try {
    const [videoProject, scripts] = await Promise.all([
      loadVideoProjectDetail(project.id, videoProjectId, { force }),
      loadVideoScripts(project.id, videoProjectId, { force: Boolean(options.forceScripts) })
    ]);
    const account = state.platformAccounts.find((item) => item.id === videoProject.platformAccountId && item.projectId === project.id);
    const [roles, policy, storyboard] = await Promise.all([
      loadWorkflowCharacters(project.id, videoProject.platformAccountId, { force }),
      loadStoryboardReviewPolicy(project.id, videoProject.platformAccountId, { force }),
      optionalStoryboard(project.id, videoProject, force)
    ]);
    if (!isCurrentDetailRender(root, token, project.id, renderGeneration)) return;
    const characterNames = roleNameMap(roles);
    const canAdmin = canAdminister(project);
    const canEdit = canEditProjectAccount(project, account) && videoProject.status !== "CANCELLED";
    const storyboardCurrent = storyboardMatchesCurrentScript(videoProject, storyboard);
    const canEditStoryboard = canEdit && storyboardCurrent && !IN_FLIGHT_STATUSES.has(videoProject.status);
    const canRegenerateShot = canEditStoryboard && SHOT_REGEN_STATUSES.has(videoProject.status);
    const seedanceModels = state.aiModels.filter((model) => {
      const enabled = !["disabled", "inactive", "停用"].includes(String(model.status || "enabled").toLowerCase());
      const supportsVideo = Array.isArray(model.capabilities)
        ? model.capabilities.includes("video_generation")
        : model.capabilities?.video_generation === true;
      return enabled && supportsVideo && String(model.provider || "").toLowerCase() === "seedance";
    });
    root.innerHTML = videoProjectDetailMarkup({
      project,
      videoProject,
      account,
      primaryCharacterName: characterNames.get(videoProject.primaryCharacterId) || "角色名称不可用",
      scripts,
      storyboard,
      policy,
      characterNames,
      canAdmin,
      canEdit,
      message: options.message || ""
    });

    const reload = ({ message = "", openShotId = "", refreshScripts = false } = {}) => renderVideoProjectDetail(root, project, videoProject, {
      ...options, force: true, forceScripts: refreshScripts, message, openShotId
    });
    const mutate = createSingleFlightAction(async (request, {
      shotId = "", success = "操作已提交", invalidate = {}
    } = {}) => {
      const messageRoot = root.querySelector("#videoProjectMessage");
      try {
        await request();
        invalidateVideoPlanningScope({ projectId: project.id, videoProjectId, shotId, ...invalidate });
        await reload({ message: success, openShotId: shotId });
      } catch (error) {
        if (isConflictError(error)) {
          if (messageRoot) {
            messageRoot.innerHTML = `内容已被其他成员更新。<button class="secondary small" type="button" data-reload-detail-conflict>重新加载</button>`;
            messageRoot.querySelector("[data-reload-detail-conflict]")?.addEventListener("click", () => reload({ openShotId: shotId }));
          }
        } else if (messageRoot) {
          messageRoot.textContent = `操作失败：${error.message}`;
        }
      }
    }, {
      onBusyChange: (busy) => {
        root.setAttribute?.("aria-busy", busy ? "true" : "false");
        $all("button, input, textarea, select", root).forEach((control) => {
          if (busy) {
            control.dataset.m3BusyDisabled = control.disabled ? "already" : "added";
            control.disabled = true;
          } else if (control.dataset.m3BusyDisabled === "added") {
            control.disabled = false;
            delete control.dataset.m3BusyDisabled;
          }
        });
      }
    });

    root.querySelector("[data-back-video-projects]")?.addEventListener("click", () => {
      invalidateVideoProjectDetailRender(root);
      options.onBack?.();
    });
    root.querySelector("[data-refresh-video-project]")?.addEventListener("click", () => reload({ refreshScripts: true }));
    root.querySelector("[data-generate-script]")?.addEventListener("click", () => mutate(
      () => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/script/generate`, {}),
      { success: "剧本任务已提交，请稍后刷新查看结果。", invalidate: { scripts: true } }
    ));
    $all("[data-confirm-script]", root).forEach((button) => button.addEventListener("click", () => mutate(
      () => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/script/confirm`, {
        versionId: button.dataset.confirmScript,
        expectedCurrentVersionId: videoProject.currentScriptVersionId
      }),
      { success: "剧本版本已确认。", invalidate: { scripts: true, allShots: true } }
    )));
    root.querySelector("[data-generate-storyboard]")?.addEventListener("click", () => mutate(
      () => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/storyboard/generate`, {}),
      { success: "分镜任务已提交，请稍后刷新查看结果。", invalidate: { allShots: true } }
    ));
    root.querySelector("[data-plan-assets]")?.addEventListener("click", () => mutate(
      () => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/assets/plan`, {}),
      { success: "素材规划任务已提交，请稍后刷新查看结果。", invalidate: { allShots: true } }
    ));
    root.querySelector("#storyboardPolicyForm")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const policyValue = new FormData(event.currentTarget).get("policy");
      mutate(async () => {
        await api.patch(`/api/projects/${project.id}/accounts/${videoProject.platformAccountId}/storyboard-review-policy`, { policy: policyValue });
        invalidateStoryboardReviewPolicy(project.id, videoProject.platformAccountId);
      }, {
        success: "账号审核方式已更新。",
        invalidate: { list: false, detail: false, storyboard: false }
      });
    });
    $all("[data-review-decision]", root).forEach((button) => button.addEventListener("click", () => mutate(
      () => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/storyboard/review`, {
        expectedRevision: storyboard.revision,
        decision: button.dataset.reviewDecision
      }),
      { success: button.dataset.reviewDecision === "pass" ? "本版分镜已通过。" : "本版分镜已退回修改。" }
    )));

    let openShot;
    openShot = createLatestShotWorkspaceLoader({
      onStart: () => {
        const editorRoot = root.querySelector("#shotEditorRoot");
        if (editorRoot) editorRoot.innerHTML = `<div class="loading">正在加载镜头版本和素材…</div>`;
      },
      load: async (shotId) => {
        const currentBoard = state.storyboardsByVideo[getVideoProjectCacheKey(project.id, videoProjectId)] || storyboard;
        const shot = currentBoard?.shots?.find((item) => item.id === shotId);
        if (!shot) throw new Error("镜头已不存在，请刷新后重试");
        const workspace = await loadShotWorkspace(project.id, videoProjectId, shotId, { force });
        return { currentBoard, shot, workspace };
      },
      isActive: () => {
        const editorRoot = root.querySelector("#shotEditorRoot");
        return isCurrentDetailRender(root, token, project.id, renderGeneration)
          && Boolean(editorRoot?.isConnected);
      },
      onSuccess: (shotId, { currentBoard, shot, workspace }) => {
        const editorRoot = root.querySelector("#shotEditorRoot");
        if (!editorRoot) return;
        renderShotEditor(editorRoot, {
          shot,
          videoProjectId,
          storyboardRevision: currentBoard.revision,
          primaryCharacterId: videoProject.primaryCharacterId,
          characters: roles,
          versions: workspace.versions,
          candidates: workspace.candidates,
          requirements: workspace.requirements,
          consumerFactSources: currentBoard.consumerFactSources || [],
          canEdit: canEditStoryboard && storyboardMatchesCurrentScript(videoProject, currentBoard),
          onReload: () => reload({ openShotId: shotId }),
          onSave: (payload) => mutate(
            () => api.patch(`/api/projects/${project.id}/shots/${shotId}`, payload),
            { shotId, success: "镜头已保存为新版本。" }
          ),
          onRollback: (sourceVersionId) => mutate(
            () => api.post(`/api/projects/${project.id}/shots/${shotId}/rollback`, {
              videoProjectId, sourceVersionId, expectedRevision: currentBoard.revision,
              expectedCurrentVersionId: shot.currentVersionId
            }),
            { shotId, success: "旧版内容已恢复为新的当前版本。" }
          ),
          onConfirmCandidate: (candidateId) => mutate(
            () => api.post(`/api/projects/${project.id}/shots/${shotId}/asset-confirmation`, {
              videoProjectId, candidateId, expectedShotVersionId: shot.currentVersionId
            }),
            { shotId, success: "素材已确认。" }
          ),
          onCreateRequirement: (requirement) => mutate(
            () => api.post(`/api/projects/${project.id}/shots/${shotId}/asset-requirements`, {
              videoProjectId, ...requirement
            }),
            { shotId, success: "素材需求单已创建。" }
          )
        });
      },
      onError: (shotId, error) => {
        const editorRoot = root.querySelector("#shotEditorRoot");
        if (!editorRoot) return;
        editorRoot.innerHTML = `<div class="empty">镜头资料加载失败：${esc(error.message)} <button class="secondary small" type="button" data-retry-shot>重试</button></div>`;
        editorRoot.querySelector("[data-retry-shot]")?.addEventListener("click", () => openShot(shotId));
      }
    });

    const createShot = () => {
      const editorRoot = root.querySelector("#shotEditorRoot");
      if (!editorRoot || !storyboard) return;
      renderShotEditor(editorRoot, {
        shot: {
          sequence: (storyboard.shots || []).filter((item) => item.status !== "INACTIVE").length + 1,
          currentVersion: {
            visualType: "image", durationSeconds: 3, transition: "cut",
            camera: { shotSize: "medium", movement: "static", angle: "eye_level" },
            characterIds: [videoProject.primaryCharacterId]
          }
        },
        videoProjectId,
        storyboardRevision: storyboard.revision,
        primaryCharacterId: videoProject.primaryCharacterId,
        characters: roles,
        consumerFactSources: storyboard.consumerFactSources || [],
        versions: [], candidates: [], requirements: [], canEdit: canEditStoryboard,
        onSave: (payload) => {
          const { expectedCurrentVersionId, ...createPayload } = payload;
          mutate(
            () => api.post(`/api/projects/${project.id}/shots`, createPayload),
            { success: "新镜头已加入分镜。" }
          );
        }
      });
    };

    renderStoryboardTimeline(root.querySelector("#storyboardTimelineRoot"), {
      storyboard: storyboard || { shots: [], reviews: [] },
      characterNames,
      canEdit: canEditStoryboard,
      canRegenerate: canRegenerateShot,
      canOperateVideo: canEdit && storyboardCurrent,
      currentRevision: storyboardCurrent,
      videoConfigured: storyboard?.videoGeneration?.ready === true,
      videoModelName: seedanceModels[0]?.displayName || seedanceModels[0]?.modelName || "Seedance 2.0",
      onCreate: createShot,
      onEdit: openShot,
      onRegenerate: (shotId) => {
        const shot = storyboard.shots.find((item) => item.id === shotId);
        mutate(() => api.post(`/api/projects/${project.id}/shots/${shotId}/regenerate`, {
          videoProjectId,
          expectedRevision: storyboard.revision,
          expectedCurrentVersionId: shot.currentVersionId
        }), { shotId, success: "单镜头重新策划任务已提交。" });
      },
      onGenerateVideo: (shotId) => {
        const shot = storyboard.shots.find((item) => item.id === shotId);
        mutate(() => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/shots/${shotId}/video-tasks`, {
          accountId: videoProject.platformAccountId,
          expectedRevision: storyboard.revision,
          expectedShotVersionId: shot.currentVersionId
        }), { shotId, success: "Seedance 视频任务已进入队列。" });
      },
      onRefreshVideo: (shotId, taskId) => {
        mutate(() => api.get(`/api/projects/${project.id}/video-projects/${videoProjectId}/shots/${shotId}/video-tasks/${taskId}?accountId=${encodeURIComponent(videoProject.platformAccountId)}`), {
          shotId,
          success: "视频任务状态已刷新。"
        });
      },
      onCancelVideo: (shotId, taskId) => {
        const shot = storyboard.shots.find((item) => item.id === shotId);
        mutate(() => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/shots/${shotId}/video-tasks/${taskId}/cancel`, {
          accountId: videoProject.platformAccountId,
          expectedRevision: storyboard.revision,
          expectedShotVersionId: shot.currentVersionId
        }), { shotId, success: "视频生成已取消。" });
      },
      onRetryVideo: (shotId) => {
        const shot = storyboard.shots.find((item) => item.id === shotId);
        mutate(() => api.post(`/api/projects/${project.id}/video-projects/${videoProjectId}/shots/${shotId}/video-tasks/regenerate`, {
          accountId: videoProject.platformAccountId,
          expectedRevision: storyboard.revision,
          expectedShotVersionId: shot.currentVersionId
        }), { shotId, success: "新版本视频任务已进入队列。" });
      },
      onViewVideo: async (assetId) => {
        const messageRoot = root.querySelector("#videoProjectMessage");
        try {
          const playback = await api.get(`/api/projects/${project.id}/video-assets/${assetId}/playback`);
          window.open(playback.url, "_blank", "noopener,noreferrer");
        } catch (error) {
          if (messageRoot) messageRoot.textContent = `播放失败：${error.message}`;
        }
      },
      onDeactivate: (shotId) => {
        const shot = storyboard.shots.find((item) => item.id === shotId);
        mutate(() => api.patch(`/api/projects/${project.id}/shots/${shotId}`, {
          videoProjectId, status: "INACTIVE", expectedRevision: storyboard.revision,
          expectedCurrentVersionId: shot.currentVersionId
        }), { shotId, success: "镜头已停用，历史版本仍保留。" });
      },
      onReorder: (orderedShotIds) => mutate(
        () => api.patch(`/api/projects/${project.id}/shots/reorder`, {
          videoProjectId, orderedShotIds, expectedRevision: storyboard.revision
        }),
        { success: "镜头顺序已更新。" }
      )
    });
    if (options.openShotId) openShot(options.openShotId);
  } catch (error) {
    if (!isCurrentDetailRender(root, token, project.id, renderGeneration)) return;
    root.innerHTML = `<div class="empty"><p>策划详情加载失败：${esc(error.message)}</p><button class="secondary" type="button" data-retry-video-detail>重新加载</button></div>`;
    root.querySelector("[data-retry-video-detail]")?.addEventListener("click", () => renderVideoProjectDetail(root, project, seedVideoProject, { ...options, force: true }));
  }
}
