import { esc, $all } from "../render.js";

const VISUAL_TYPE_LABELS = Object.freeze({
  ai_video: "AI 动态画面需求",
  project_asset: "项目素材",
  screen_recording: "产品录屏",
  image: "图片",
  ui_demo: "界面演示",
  text_animation: "文字动画",
  chart: "数据图表",
  avatar: "角色口播"
});

const REVIEW_LABELS = Object.freeze({
  pass: ["通过", "green"],
  reject: ["拒绝", "red"],
  uncertain: ["不确定", "gold"]
});

const ASSET_LABELS = Object.freeze({
  confirmed: ["素材已确认", "green"],
  needs_reconfirmation: ["需要重新确认", "gold"],
  needs_validation: ["素材待验证", "gold"],
  pending: ["素材待规划", "blue"]
});

export function visualTypeLabel(type) {
  return VISUAL_TYPE_LABELS[type] || "待确认画面类型";
}

export function reviewDecisionLabel(decision) {
  return REVIEW_LABELS[String(decision || "")] || ["待人工处理", "gold"];
}

function assetStateLabel(status) {
  return ASSET_LABELS[String(status || "").toLowerCase()] || ["素材待规划", "blue"];
}

const ACTIVE_VIDEO_STATES = new Set(["SUBMITTING", "GENERATING", "TRANSFERRING", "CANCEL_REQUESTED"]);

export function shotVideoControlsMarkup(shot, options = {}) {
  const version = shot?.currentVersion || {};
  if (version.visualType !== "ai_video") return "";
  const task = shot.videoTask || null;
  const shotReady = shot?.videoGeneration?.ready === true;
  const writable = options.canOperate === true && options.currentRevision !== false
    && shotReady && options.authorizationValid !== false
    && shot.status !== "AUTHORIZATION_REQUIRED"
    && !["needs_reconfirmation", "needs_validation"].includes(String(shot.assetConfirmationStatus || "").toLowerCase());
  const disabled = writable ? "" : " disabled";
  const status = task?.status || "NOT_STARTED";
  const model = task?.model || shot.videoGeneration?.model || options.modelName || "Seedance 2.0";
  const progress = Math.max(0, Math.min(100, Number(task?.progress) || 0));
  const error = task?.safeError?.message || "";
  let actions = "";
  if (!task) actions = `<button class="primary small" type="button" data-generate-video="${esc(shot.id)}"${disabled}>生成视频</button>`;
  else if (ACTIVE_VIDEO_STATES.has(status)) actions = `<button class="secondary small" type="button" data-refresh-video="${esc(shot.id)}" data-video-task-id="${esc(task.id)}">刷新状态</button><button class="danger small" type="button" data-cancel-video="${esc(shot.id)}" data-video-task-id="${esc(task.id)}"${disabled}>取消生成</button>`;
  else if (status === "SUCCEEDED" && task.resultAssetId) actions = `<button class="secondary small" type="button" data-view-video="${esc(task.resultAssetId)}">查看视频</button><button class="secondary small" type="button" data-retry-video="${esc(shot.id)}"${disabled}>重新生成</button>`;
  else actions = `<button class="secondary small" type="button" data-retry-video="${esc(shot.id)}"${disabled}>重新生成</button>`;
  return `<section class="shot-video-controls" data-shot-video-status="${esc(status)}">
    <div class="row"><span class="tag blue">${esc(model)}</span><span class="small muted">${esc(status)} · ${esc(progress)}%</span></div>
    ${error ? `<p class="small" role="status">${esc(error)}</p>` : ""}
    <div class="button-row">${actions}</div>
  </section>`;
}

function shotCard(shot, index, count, characterNames, canEdit, canRegenerate, videoOptions) {
  const version = shot.currentVersion || {};
  const [assetLabel, assetClass] = assetStateLabel(shot.assetConfirmationStatus);
  const characters = (version.characterIds || []).map((id) => characterNames.get(id) || "角色暂不可用");
  return `<article class="timeline-shot" data-shot-card="${esc(shot.id)}">
    <div class="timeline-index" aria-hidden="true">${index + 1}</div>
    <div class="timeline-shot-body stack">
      <div class="item-top">
        <div><p class="eyebrow">镜头 ${index + 1} · ${esc(version.durationSeconds || 0)} 秒</p><h3>${esc(version.scene || version.title || version.description || "待补充镜头内容")}</h3></div>
        <div class="timeline-tags"><span class="tag blue">${esc(visualTypeLabel(version.visualType))}</span><span class="tag ${assetClass}">${assetLabel}</span></div>
      </div>
      ${version.description ? `<p class="muted">${esc(version.description)}</p>` : ""}
      <dl class="shot-summary-grid">
        <div><dt>角色</dt><dd>${characters.length ? characters.map(esc).join("、") : "本镜头不需要角色"}</dd></div>
        <div><dt>动作</dt><dd>${esc(version.action || "待补充")}</dd></div>
        <div><dt>运镜</dt><dd>${esc(version.camera?.movement || "待补充")}</dd></div>
        <div><dt>当前版本</dt><dd>版本 ${esc(version.version || "-")}</dd></div>
      </dl>
      ${shotVideoControlsMarkup(shot, videoOptions)}
      ${canEdit ? `<div class="button-row timeline-actions">
        <button class="ghost small" type="button" data-move-shot="up" data-shot-id="${esc(shot.id)}" ${index === 0 ? "disabled" : ""}>上移</button>
        <button class="ghost small" type="button" data-move-shot="down" data-shot-id="${esc(shot.id)}" ${index === count - 1 ? "disabled" : ""}>下移</button>
        <button class="secondary small" type="button" data-edit-shot="${esc(shot.id)}">编辑与素材</button>
        ${canRegenerate ? `<button class="secondary small" type="button" data-regenerate-shot="${esc(shot.id)}">重新策划此镜头</button>` : ""}
        <button class="danger small" type="button" data-deactivate-shot="${esc(shot.id)}">停用镜头</button>
      </div>` : ""}
    </div>
  </article>`;
}

export function storyboardTimelineMarkup({
  storyboard, characterNames = new Map(), canEdit = false, canRegenerate = canEdit,
  canOperateVideo = canEdit, currentRevision = true, videoConfigured = true, authorizationValid = true,
  videoModelName = "Seedance 2.0"
} = {}) {
  const shots = (storyboard?.shots || []).filter((shot) => shot.status !== "INACTIVE");
  const duration = shots.reduce((total, shot) => total + Number(shot.currentVersion?.durationSeconds || 0), 0);
  const latestReview = (storyboard?.reviews || [])
    .filter((review) => review.storyboardRevision === storyboard?.revision)
    .at(-1);
  const [reviewLabel, reviewClass] = reviewDecisionLabel(latestReview?.decision);
  return `<section class="card stack storyboard-timeline">
    <div class="row timeline-heading">
      <div><p class="eyebrow">分镜时间轴</p><h2>${shots.length} 个镜头 · 总时长 ${esc(duration)} 秒</h2><p class="small muted">镜头按播放顺序排列；每次编辑都会保留旧版本。</p></div>
      <div class="button-row"><span class="tag ${reviewClass}">${reviewLabel}</span>${canEdit ? `<button class="secondary small" type="button" data-create-shot>新增镜头</button>` : ""}</div>
    </div>
    <div class="timeline-list">
      ${shots.length ? shots.map((shot, index) => shotCard(shot, index, shots.length, characterNames, canEdit, canRegenerate, {
        canOperate: canOperateVideo, currentRevision, videoConfigured, authorizationValid, modelName: videoModelName
      })).join("") : `<div class="empty">还没有分镜。确认剧本后，可以先生成分镜草案。</div>`}
    </div>
  </section>`;
}

export function renderStoryboardTimeline(root, options = {}) {
  root.innerHTML = storyboardTimelineMarkup(options);
  const shots = (options.storyboard?.shots || []).filter((shot) => shot.status !== "INACTIVE");
  $all("[data-edit-shot]", root).forEach((button) => button.addEventListener("click", () => options.onEdit?.(button.dataset.editShot)));
  root.querySelector("[data-create-shot]")?.addEventListener("click", () => options.onCreate?.());
  $all("[data-regenerate-shot]", root).forEach((button) => button.addEventListener("click", () => options.onRegenerate?.(button.dataset.regenerateShot)));
  $all("[data-deactivate-shot]", root).forEach((button) => button.addEventListener("click", () => options.onDeactivate?.(button.dataset.deactivateShot)));
  $all("[data-generate-video]", root).forEach((button) => button.addEventListener("click", () => options.onGenerateVideo?.(button.dataset.generateVideo)));
  $all("[data-refresh-video]", root).forEach((button) => button.addEventListener("click", () => options.onRefreshVideo?.(button.dataset.refreshVideo, button.dataset.videoTaskId)));
  $all("[data-cancel-video]", root).forEach((button) => button.addEventListener("click", () => options.onCancelVideo?.(button.dataset.cancelVideo, button.dataset.videoTaskId)));
  $all("[data-retry-video]", root).forEach((button) => button.addEventListener("click", () => options.onRetryVideo?.(button.dataset.retryVideo)));
  $all("[data-view-video]", root).forEach((button) => button.addEventListener("click", () => options.onViewVideo?.(button.dataset.viewVideo)));
  $all("[data-move-shot]", root).forEach((button) => button.addEventListener("click", () => {
    const currentIndex = shots.findIndex((shot) => shot.id === button.dataset.shotId);
    const targetIndex = currentIndex + (button.dataset.moveShot === "up" ? -1 : 1);
    if (currentIndex < 0 || targetIndex < 0 || targetIndex >= shots.length) return;
    const ordered = shots.map((shot) => shot.id);
    [ordered[currentIndex], ordered[targetIndex]] = [ordered[targetIndex], ordered[currentIndex]];
    options.onReorder?.(ordered);
  }));
}
