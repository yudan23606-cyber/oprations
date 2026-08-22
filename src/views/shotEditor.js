import { esc, $all } from "../render.js";
import { visualTypeLabel } from "./storyboardTimeline.js";

const VISUAL_TYPES = Object.freeze([
  "ai_video", "project_asset", "screen_recording", "image",
  "ui_demo", "text_animation", "chart", "avatar"
]);
const SERVER_FILTERED_ASSET_SOURCES = new Set(["project_asset", "account_asset"]);
const SERVER_FILTERED_ASSET_TYPES = new Set([
  "video", "image", "project_asset", "screen_recording", "ui_demo", "screenshot",
  "text_animation", "template", "chart", "avatar"
]);
const MOVING_ASSET_TYPES = new Set(["video", "screen_recording", "ui_demo", "avatar"]);

const CAMERA_SIZE_LABELS = Object.freeze({
  extreme_wide: "大远景", wide: "远景", full: "全景", medium_wide: "中远景",
  medium: "中景", medium_close: "中近景", close: "近景", extreme_close: "特写",
  insert: "细节插入", overhead: "顶视特写"
});
const CAMERA_MOVEMENT_LABELS = Object.freeze({
  static: "固定", pan: "横摇", tilt: "俯仰", zoom: "变焦", dolly: "推拉",
  truck: "横移", pedestal: "升降", tracking: "跟随", handheld: "手持", crane: "摇臂", orbit: "环绕"
});
const CAMERA_ANGLE_LABELS = Object.freeze({
  eye_level: "平视", high: "俯视", low: "仰视", overhead: "顶视", dutch: "倾斜", pov: "主观视角"
});
const TRANSITION_LABELS = Object.freeze({
  none: "无转场", cut: "直接切换", fade: "淡入淡出", dissolve: "叠化", wipe: "擦除", match_cut: "匹配切换"
});

const PRESERVED_VERSION_FIELDS = Object.freeze([
  "setting", "subject", "composition", "title", "narration", "text", "caption", "overlay",
  "style", "lighting", "chartSpec", "screenRecording", "uiDemo", "contentKind",
  "requiresProductUi", "consumerFactSourceId", "modelId", "providerId"
]);

function selected(value, current) {
  return value === current ? "selected" : "";
}

function optionsFor(labels, current) {
  return Object.entries(labels).map(([value, label]) => `<option value="${esc(value)}" ${selected(value, current)}>${esc(label)}</option>`).join("");
}

function characterChoice(access, selectedIds, primaryCharacterId) {
  const character = access.character || access;
  const isPrimary = character.id === primaryCharacterId;
  const checked = selectedIds.includes(character.id) || isPrimary ? "checked" : "";
  const source = access.source === "granted" || character.accessSource === "granted" ? "获授权" : "本项目";
  const primary = character.id === primaryCharacterId ? " · 主角色" : "";
  return `<label class="checkline"><input type="checkbox" name="characterIds" value="${esc(character.id)}" ${checked} ${isPrimary ? "required data-primary-character" : ""} /> <span>${esc(character.name || "角色名称不可用")}<small>${source}${primary}</small></span></label>`;
}

function confirmationState(candidate) {
  return String(candidate?.confirmationStatus || "unconfirmed").toLowerCase();
}

function compatibilityValidationState(candidate) {
  return String(candidate?.compatibility?.validationStatus || candidate?.compatibility?.state
    || candidate?.compatibility?.compatibilityState || candidate?.compatibilityState || "").trim().toLowerCase();
}

function hasKnownCandidateSourceAndType(candidate) {
  const source = String(candidate?.assetSource || "").trim().toLowerCase();
  const type = String(candidate?.assetType || "").trim().toLowerCase();
  if (source === "character_reference") return type === "character_reference";
  return SERVER_FILTERED_ASSET_SOURCES.has(source) && SERVER_FILTERED_ASSET_TYPES.has(type);
}

function hasServerFilteredOrdinaryCompatibility(candidate) {
  const source = String(candidate?.assetSource || "").trim().toLowerCase();
  const type = String(candidate?.assetType || "").trim().toLowerCase();
  const compatibility = candidate?.compatibility;
  if (!SERVER_FILTERED_ASSET_SOURCES.has(source) || !SERVER_FILTERED_ASSET_TYPES.has(type)
    || !compatibility || typeof compatibility !== "object") return false;
  const aspectRatio = String(compatibility.aspectRatio ?? "").trim().toLowerCase();
  const width = Number(compatibility.width);
  const height = Number(compatibility.height);
  if (!aspectRatio || aspectRatio === "unknown" || !Number.isFinite(width) || width < 720
    || !Number.isFinite(height) || height < 1280) return false;
  if (!MOVING_ASSET_TYPES.has(type)) return true;
  const duration = Number(compatibility.durationSeconds);
  return Number.isFinite(duration) && duration > 0;
}

function candidatePresentation(candidate) {
  const confirmation = confirmationState(candidate);
  const compatibility = compatibilityValidationState(candidate);
  const validated = (compatibility === "validated" && hasKnownCandidateSourceAndType(candidate))
    || (!compatibility && hasServerFilteredOrdinaryCompatibility(candidate));
  if (!validated) {
    const incompatible = compatibility === "incompatible";
    return {
      blocked: true,
      terminal: false,
      reconfirm: false,
      label: incompatible ? "素材不兼容" : "待验证",
      action: incompatible ? "素材不兼容" : "待验证后确认"
    };
  }
  if (confirmation === "confirmed") {
    return { blocked: false, terminal: true, reconfirm: false, label: "素材已确认", action: "" };
  }
  if (confirmation === "needs_reconfirmation") {
    return { blocked: false, terminal: false, reconfirm: true, label: "需要重新确认", action: "重新确认素材" };
  }
  return { blocked: false, terminal: false, reconfirm: false, label: "可确认", action: "确认使用" };
}

function candidateCard(candidate, canEdit) {
  const presentation = candidatePresentation(candidate);
  const score = Number(candidate.score);
  const scoreLabel = Number.isFinite(score) ? `${Math.round(score * 100)}%` : "待评分";
  return `<article class="asset-candidate">
    <div class="item-top"><div><h3>${esc(candidate.title || "候选素材")}</h3><p class="small muted">匹配度 ${esc(scoreLabel)}</p></div><span class="tag ${presentation.blocked ? "gold" : "green"}">${presentation.label}</span></div>
    <p class="muted">${esc(candidate.reason || "暂无推荐说明")}</p>
    <p class="small muted">比例 ${esc(candidate.compatibility?.aspectRatio || "待确认")} · ${esc(candidate.assetType || "素材")}</p>
    ${canEdit && !presentation.terminal ? `<div class="button-row"><button class="secondary small" type="button" data-confirm-candidate="${esc(candidate.id)}" ${presentation.blocked ? "disabled" : ""}>${presentation.action}</button></div>` : ""}
  </article>`;
}

function versionCard(version, currentVersionId, canEdit) {
  const current = version.id === currentVersionId;
  return `<article class="history-item">
    <div class="item-top"><strong>版本 ${esc(version.version || "-")}</strong><span class="tag ${current ? "green" : ""}">${current ? "当前版本" : "历史版本"}</span></div>
    <p class="small muted">${esc(version.scene || version.description || "未填写版本说明")}</p>
    ${canEdit && !current ? `<div class="button-row"><button class="ghost small" type="button" data-rollback-shot-version="${esc(version.id)}">恢复为新版本</button></div>` : ""}
  </article>`;
}

export function conflictMarkup(message = "内容已被其他成员更新") {
  return `<div class="conflict-notice" role="alert"><span>${esc(message)}</span><button class="secondary small" type="button" data-reload-conflict>重新加载</button></div>`;
}

function clonedPreservedFields(currentVersion = {}) {
  return Object.fromEntries(PRESERVED_VERSION_FIELDS.flatMap((field) => Object.hasOwn(currentVersion, field)
    ? [[field, structuredClone(currentVersion[field])]]
    : []));
}

function chartSpecValue(formData, currentVersion) {
  if (!formData.has("chartSpec")) return currentVersion?.chartSpec;
  const raw = String(formData.get("chartSpec") || "").trim();
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
    return value;
  } catch {
    throw new Error("图表配置必须是有效的 JSON 对象");
  }
}

export function shotEditorPayload(formData, {
  videoProjectId,
  primaryCharacterId,
  expectedRevision,
  expectedCurrentVersionId,
  currentVersion = {}
}) {
  const characterIds = [...new Set(formData.getAll("characterIds").map(String).filter(Boolean))];
  if (!characterIds.includes(primaryCharacterId)) throw new Error("主角色为必选角色");
  const visualType = String(formData.get("visualType") || "");
  const payload = {
    ...clonedPreservedFields(currentVersion),
    videoProjectId,
    expectedRevision,
    expectedCurrentVersionId,
    visualType,
    durationSeconds: Number(formData.get("durationSeconds")),
    transition: String(formData.get("transition") || "cut"),
    description: String(formData.get("description") || "").trim(),
    scene: String(formData.get("scene") || "").trim(),
    action: String(formData.get("action") || "").trim(),
    dialogue: String(formData.get("dialogue") || "").trim(),
    voiceover: String(formData.get("voiceover") || "").trim(),
    onScreenText: String(formData.get("onScreenText") || "").trim(),
    camera: {
      shotSize: String(formData.get("shotSize") || ""),
      movement: String(formData.get("movement") || ""),
      angle: String(formData.get("angle") || "")
    },
    characterBindings: characterIds.map((characterId) => ({
      characterId,
      role: characterId === primaryCharacterId ? "primary" : `supporting_${characterId}`
    }))
  };
  if (visualType === "chart") {
    payload.consumerFactSourceId = String(formData.get("consumerFactSourceId") || currentVersion.consumerFactSourceId || "").trim();
    const chartSpec = chartSpecValue(formData, currentVersion);
    if (chartSpec !== undefined) payload.chartSpec = chartSpec;
  } else {
    delete payload.consumerFactSourceId;
    delete payload.chartSpec;
  }
  return payload;
}

export function shotEditorMarkup({
  shot,
  storyboardRevision,
  characters = [],
  versions = [],
  candidates = [],
  requirements = [],
  consumerFactSources = [],
  primaryCharacterId = "",
  canEdit = false,
  conflict = ""
} = {}) {
  const version = shot?.currentVersion || {};
  const selectedCharacters = [...new Set([...(version.characterIds || []), primaryCharacterId].filter(Boolean))];
  const chartSources = consumerFactSources || [];
  const chartSpec = version.chartSpec && typeof version.chartSpec === "object"
    ? JSON.stringify(version.chartSpec, null, 2)
    : "";
  return `<div class="shot-editor stack">
    <div class="row"><div><p class="eyebrow">镜头工作台</p><h2>${esc(version.scene || version.title || `镜头 ${shot?.sequence || ""}`)}</h2><p class="small muted">保存修改、重新策划和恢复旧版都会生成新的不可变版本。</p></div><span class="tag blue">版本 ${esc(version.version || "-")}</span></div>
    ${conflict ? conflictMarkup(conflict) : `<div id="shotEditorMessage" class="small muted" role="status"></div>`}
    <form class="form-grid shot-edit-form" id="shotEditForm">
      <label>画面类型<select name="visualType" required>${VISUAL_TYPES.map((type) => `<option value="${type}" ${selected(type, version.visualType)}>${esc(visualTypeLabel(type))}</option>`).join("")}</select></label>
      <label>时长（秒）<input name="durationSeconds" type="number" min="1" step="0.1" required value="${esc(version.durationSeconds || "")}" /></label>
      <label class="wide">场景<textarea name="scene" required>${esc(version.scene || "")}</textarea></label>
      <label class="wide">画面说明<textarea name="description" required>${esc(version.description || "")}</textarea></label>
      <label class="wide">角色动作<textarea name="action">${esc(version.action || "")}</textarea></label>
      <label>景别<select name="shotSize">${optionsFor(CAMERA_SIZE_LABELS, version.camera?.shotSize)}</select></label>
      <label>运镜<select name="movement">${optionsFor(CAMERA_MOVEMENT_LABELS, version.camera?.movement)}</select></label>
      <label>角度<select name="angle">${optionsFor(CAMERA_ANGLE_LABELS, version.camera?.angle)}</select></label>
      <label>转场<select name="transition">${optionsFor(TRANSITION_LABELS, version.transition || "cut")}</select></label>
      <label class="wide">台词<textarea name="dialogue">${esc(version.dialogue || "")}</textarea></label>
      <label class="wide">旁白<textarea name="voiceover">${esc(version.voiceover || "")}</textarea></label>
      <label class="wide">屏幕文字<textarea name="onScreenText">${esc(version.onScreenText || "")}</textarea></label>
      <fieldset class="field-group wide" data-chart-fields ${version.visualType === "chart" ? "" : "hidden"}><legend>图表事实来源</legend>
        <label>事实来源<select name="consumerFactSourceId" ${version.visualType === "chart" ? "required" : ""}><option value="">请选择本项目有效事实来源</option>${chartSources.map((source) => `<option value="${esc(source.id)}" ${selected(source.id, version.consumerFactSourceId)}>${esc(source.title || source.name || source.label || "未命名事实来源")}</option>`).join("")}</select></label>
        <label class="wide">图表配置（JSON）<textarea name="chartSpec">${esc(chartSpec)}</textarea></label>
      </fieldset>
      <fieldset class="field-group wide"><legend>本镜头角色（仅显示当前账号已授权角色）</legend><div class="character-choice-grid">${characters.length ? characters.map((access) => characterChoice(access, selectedCharacters, primaryCharacterId)).join("") : `<div class="empty">当前账号没有可用角色，请先检查角色授权。</div>`}</div></fieldset>
      ${canEdit ? `<button class="primary wide" type="submit">保存为新版本</button>` : ""}
    </form>

    <section class="card stack shot-history-panel">
      <div><h2>版本历史</h2><p class="small muted">恢复旧版不会覆盖历史，而是创建一个新的当前版本。</p></div>
      <div class="character-history">${versions.length ? versions.map((item) => versionCard(item, shot?.currentVersionId, canEdit)).join("") : `<div class="empty">暂无历史版本。</div>`}</div>
    </section>

    <section class="card stack shot-assets-panel">
      <div><h2>素材建议</h2><p class="small muted">只展示当前项目、当前账号和已授权角色可使用的候选素材。</p></div>
      <div class="asset-candidate-grid">${candidates.length ? candidates.map((item) => candidateCard(item, canEdit)).join("") : `<div class="empty">暂未找到合适素材，可以创建需求单。</div>`}</div>
      <div class="requirement-list">${requirements.map((item) => `<div class="panel"><strong>${esc(visualTypeLabel(item.route))}</strong><p class="small muted">${esc(item.notes || item.description || "已记录素材需求")}</p></div>`).join("")}</div>
      ${canEdit ? `<form class="form-grid" id="assetRequirementForm">
        <label>需求类型<div class="locked-field">${esc(visualTypeLabel(version.visualType))}</div><input type="hidden" name="route" value="${esc(version.visualType)}" /></label>
        <label class="wide">补充说明<textarea name="notes" placeholder="说明画面必须包含的内容，不要填写文件路径或密钥"></textarea></label>
        <button class="secondary wide" type="submit">创建素材需求单</button>
      </form>` : ""}
    </section>
  </div>`;
}

export function renderShotEditor(root, options = {}) {
  root.innerHTML = shotEditorMarkup(options);
  const primaryChoice = root.querySelector("[data-primary-character]");
  primaryChoice?.addEventListener("change", () => { primaryChoice.checked = true; });
  const visualType = root.querySelector('[name="visualType"]');
  const chartFields = root.querySelector("[data-chart-fields]");
  const chartSource = root.querySelector('[name="consumerFactSourceId"]');
  const syncChartFields = () => {
    const active = visualType?.value === "chart";
    if (chartFields) chartFields.hidden = !active;
    if (chartSource) chartSource.required = active;
  };
  visualType?.addEventListener("change", syncChartFields);
  syncChartFields();
  root.querySelector("#shotEditForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      options.onSave?.(shotEditorPayload(new FormData(event.currentTarget), {
        videoProjectId: options.videoProjectId,
        primaryCharacterId: options.primaryCharacterId,
        expectedRevision: options.storyboardRevision,
        expectedCurrentVersionId: options.shot?.currentVersionId,
        currentVersion: options.shot?.currentVersion || {}
      }));
    } catch (error) {
      const message = root.querySelector("#shotEditorMessage");
      if (message) message.textContent = error.message;
    }
  });
  $all("[data-rollback-shot-version]", root).forEach((button) => button.addEventListener("click", () => options.onRollback?.(button.dataset.rollbackShotVersion)));
  $all("[data-confirm-candidate]", root).forEach((button) => button.addEventListener("click", () => options.onConfirmCandidate?.(button.dataset.confirmCandidate)));
  root.querySelector("#assetRequirementForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    options.onCreateRequirement?.({ route: data.route, notes: String(data.notes || "").trim() });
  });
  root.querySelector("[data-reload-conflict]")?.addEventListener("click", () => options.onReload?.());
}
