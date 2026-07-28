import { esc, $all, formatDateTime } from "../render.js";
import {
  api,
  currentProject,
  loadCharacterDetail,
  loadCharacterGrantDirectory,
  refreshCharacterData,
  state
} from "../store.js";
import { characterStatusState, isCharacterInactive } from "./characterStatus.js";

const INACTIVE = new Set(["inactive", "disabled", "stopped", "停用", "已停用"]);
const characterRenderTokens = new WeakMap();
let characterRenderSequence = 0;

export function createMutationCoordinator({
  refresh,
  setPending = () => {},
  onMutationSuccess = () => {},
  onMutationError = () => {},
  onRefreshSuccess = () => {},
  onRefreshError = () => {}
}) {
  let pending = false;
  return async (mutation) => {
    if (pending) return { skipped: true };
    pending = true;
    setPending(true);
    try {
      try {
        const value = await mutation();
        onMutationSuccess(value);
      } catch (error) {
        onMutationError(error);
        return { mutationSucceeded: false, refreshSucceeded: false };
      }
      try {
        await refresh();
        onRefreshSuccess();
        return { mutationSucceeded: true, refreshSucceeded: true };
      } catch (error) {
        onRefreshError(error);
        return { mutationSucceeded: true, refreshSucceeded: false };
      }
    } finally {
      pending = false;
      setPending(false);
    }
  };
}

export function beginCharacterRender(root) {
  const token = `character-render-${++characterRenderSequence}`;
  characterRenderTokens.set(root, token);
  return token;
}

export function isCurrentCharacterRender(root, token) {
  return root?.isConnected !== false && characterRenderTokens.get(root) === token;
}

function splitList(value) {
  return String(value || "").split(/[,，\n]/).map((item) => item.trim()).filter(Boolean);
}

function statusLabel(status) {
  return characterStatusState(status).label;
}

function statusClass(status) {
  return characterStatusState(status).className;
}

export function grantEffectiveState(grant, now = new Date()) {
  if (grant?.status === "revoked" || grant?.revokedAt) return { key: "revoked", label: "已撤销", className: "red", active: false };
  if (INACTIVE.has(grant?.status)) return { key: "inactive", label: "已停用", className: "red", active: false };
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const startsAt = grant?.startsAt ? new Date(grant.startsAt).getTime() : NaN;
  const expiresAt = grant?.expiresAt ? new Date(grant.expiresAt).getTime() : NaN;
  if (Number.isFinite(startsAt) && startsAt > nowMs) return { key: "scheduled", label: "未开始", className: "blue", active: false };
  if (Number.isFinite(expiresAt) && expiresAt <= nowMs) return { key: "expired", label: "已过期", className: "red", active: false };
  return { key: "active", label: "生效中", className: "green", active: true };
}

export function isoToLocalDateTime(value, timezoneOffsetMinutes) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const offset = timezoneOffsetMinutes ?? date.getTimezoneOffset();
  return new Date(date.getTime() - offset * 60_000).toISOString().slice(0, 16);
}

export function localDateTimeToIso(value, timezoneOffsetMinutes) {
  if (!value) return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) throw new Error("日期时间格式不正确");
  if (timezoneOffsetMinutes === undefined) {
    const local = new Date(value);
    if (!Number.isFinite(local.getTime())) throw new Error("日期时间格式不正确");
    return local.toISOString();
  }
  const [, year, month, day, hour, minute] = match.map(Number);
  const wallClockUtc = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(wallClockUtc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day
    || check.getUTCHours() !== hour || check.getUTCMinutes() !== minute) {
    throw new Error("日期时间格式不正确");
  }
  return new Date(wallClockUtc + timezoneOffsetMinutes * 60_000).toISOString();
}

function grantDirectory(ownerProjectId) {
  return state.characterGrantDirectoriesByProject[ownerProjectId] || { projects: [], accountsByProject: {} };
}

function grantDirectoryAccounts(ownerProjectId) {
  const directory = grantDirectory(ownerProjectId);
  return Object.entries(directory.accountsByProject).flatMap(([projectId, accounts]) => (accounts || [])
    .map((account) => ({ ...account, projectId, status: "active" })));
}

function validateGrantWindow(startsAt, expiresAt) {
  if (startsAt && expiresAt && new Date(expiresAt) <= new Date(startsAt)) {
    throw new Error("到期时间必须晚于开始时间");
  }
}

export function buildGrantPayload(raw, accounts = state.platformAccounts, { timezoneOffsetMinutes } = {}) {
  const requestedIds = Array.isArray(raw.allowedAccountIds)
    ? raw.allowedAccountIds
    : [raw.allowedAccountIds].filter(Boolean);
  const selectableIds = new Set(accounts
    .filter((account) => account.projectId === raw.targetProjectId && !INACTIVE.has(account.status))
    .map((account) => account.id));
  const allowedAccountIds = [...new Set(requestedIds.filter((accountId) => selectableIds.has(accountId)))];
  if (raw.accountScope === "selected" && !allowedAccountIds.length) {
    throw new Error("选择“仅限指定账号”时，至少选择一个目标账号");
  }
  const startsAt = localDateTimeToIso(raw.startsAt, timezoneOffsetMinutes);
  const expiresAt = localDateTimeToIso(raw.expiresAt, timezoneOffsetMinutes);
  validateGrantWindow(startsAt, expiresAt);
  return {
    targetProjectId: raw.targetProjectId,
    allowedAccountIds: raw.accountScope === "selected"
      ? allowedAccountIds
      : [],
    status: "active",
    startsAt,
    expiresAt
  };
}

export function buildGrantUpdatePayload(raw, { timezoneOffsetMinutes } = {}) {
  const serialize = (localValue, originalIso, originalLocal) => {
    if (localValue && originalIso && localValue === originalLocal) {
      const original = new Date(originalIso);
      if (Number.isFinite(original.getTime())) return original.toISOString();
    }
    return localDateTimeToIso(localValue, timezoneOffsetMinutes);
  };
  const startsAt = serialize(raw.startsAt, raw.originalStartsAt, raw.originalStartsAtLocal);
  const expiresAt = raw.clearExpiry ? null : serialize(raw.expiresAt, raw.originalExpiresAt, raw.originalExpiresAtLocal);
  validateGrantWindow(startsAt, expiresAt);
  return {
    status: raw.status,
    startsAt,
    expiresAt
  };
}

function readableObject(value) {
  const entries = Object.entries(value || {}).filter(([, item]) => item !== "" && item !== null && item !== undefined);
  return entries.length
    ? entries.map(([key, item]) => `<div><span class="muted">${esc(key)}</span><strong>${esc(item)}</strong></div>`).join("")
    : `<p class="small muted">尚未设置</p>`;
}

function editForm(item) {
  const visual = item.visualIdentity || {};
  const voice = item.voiceConfig || {};
  return `
    <form class="form-grid character-edit-form" id="characterEditForm">
      <label>角色名称<input name="name" required value="${esc(item.name || "")}" /></label>
      <label>角色类型<input name="type" required value="${esc(item.type || "")}" /></label>
      <label class="wide">角色简介<textarea name="summary">${esc(item.summary || "")}</textarea></label>
      <fieldset class="field-group wide"><legend>视觉身份</legend>
        <div class="form-grid">
          <label>性别设定<input name="visualGender" value="${esc(visual.gender || "")}" /></label>
          <label>年龄设定<input name="visualAge" value="${esc(visual.age || "")}" /></label>
          <label>外形特征<input name="visualAppearance" value="${esc(visual.appearance || "")}" /></label>
          <label>脸部特征<input name="visualFace" value="${esc(visual.face || "")}" /></label>
          <label>发型<input name="visualHair" value="${esc(visual.hair || "")}" /></label>
          <label>服装<input name="visualClothing" value="${esc(visual.clothing || "")}" /></label>
          <label>身高设定<input name="visualHeight" value="${esc(visual.height || "")}" /></label>
          <label>体型设定<input name="visualBodyType" value="${esc(visual.bodyType || "")}" /></label>
          <label>人格气质<input name="visualPersonalityStyle" value="${esc(visual.personalityStyle || "")}" /></label>
          <label>视觉风格<input name="visualStyle" value="${esc(visual.visualStyle || "")}" /></label>
          <label>默认场景<input name="defaultSceneStyle" value="${esc(visual.defaultSceneStyle || "")}" /></label>
        </div>
      </fieldset>
      <fieldset class="field-group wide"><legend>声音设置</legend>
        <div class="form-grid">
          <label>服务商<input name="voiceProvider" value="${esc(voice.provider || "")}" /></label>
          <label>声音 ID<input name="voiceId" value="${esc(voice.voiceId || "")}" /></label>
          <label>表达风格<input name="voiceStyle" value="${esc(voice.style || "")}" /></label>
          <label>情绪<input name="voiceEmotion" value="${esc(voice.emotion || "")}" /></label>
          <label>语速<input name="voiceSpeed" type="number" step="0.1" value="${esc(voice.speed ?? "")}" /></label>
          <label>音调<input name="voicePitch" type="number" step="0.1" value="${esc(voice.pitch ?? "")}" /></label>
        </div>
      </fieldset>
      <label class="wide">禁止表达（逗号或换行分隔）<textarea name="prohibitedExpressions">${esc((item.prohibitedExpressions || []).join("\n"))}</textarea></label>
      <label class="wide">知识规则（逗号或换行分隔）<textarea name="knowledgeRules">${esc((item.knowledgeRules || []).join("\n"))}</textarea></label>
      <div class="button-row wide">
        <button class="primary" type="submit">保存角色资料</button>
        ${isCharacterInactive(item.status) ? "" : `<button class="danger" type="button" data-deactivate-character="${esc(item.id)}">停用角色</button>`}
      </div>
    </form>`;
}

function promptSection(bundle, editable) {
  const current = bundle.item.currentPromptVersion || bundle.promptVersions.find((item) => item.id === bundle.item.currentPromptVersionId);
  const versions = [...(bundle.promptVersions || [])].sort((left, right) => Number(right.version) - Number(left.version));
  return `
    <section class="card stack character-section">
      <div class="row"><h2>角色 Prompt</h2><span class="tag blue">V${esc(current?.version || "-")}</span></div>
      <div class="prompt-current prewrap">${esc(current?.prompt || "暂无 Prompt")}</div>
      ${editable ? `<form class="form-grid" id="promptVersionForm">
        <label class="wide">新 Prompt<textarea name="prompt" required>${esc(current?.prompt || "")}</textarea></label>
        <label class="wide">本次修改说明<input name="changeSummary" required placeholder="说明为什么修改" /></label>
        <button class="primary wide" type="submit">保存为新版本</button>
      </form>` : ""}
      <div class="character-history">
        ${versions.length ? versions.map((version) => `<article class="history-item">
          <div class="row"><strong>V${esc(version.version)}</strong><span class="small muted">${esc(version.changeSummary || "未填写说明")} · ${esc(formatDateTime(version.createdAt))}</span></div>
          <p class="small prewrap">${esc(version.prompt || "")}</p>
          ${editable && version.id !== current?.id ? `<button class="ghost small" type="button" data-rollback-version="${esc(version.id)}">以此版本创建新版本</button>` : ""}
        </article>`).join("") : `<div class="empty">暂无版本记录</div>`}
      </div>
    </section>`;
}

function referenceSection(bundle, editable) {
  return `
    <section class="card stack character-section">
      <div class="row"><h2>参考素材</h2><span class="tag blue">${bundle.references.length} 个</span></div>
      ${editable ? `<form class="form-grid" id="referenceUploadForm">
        <label>素材用途<select name="referenceType"><option value="appearance">外观参考</option><option value="scene">场景参考</option><option value="motion">动作参考</option><option value="voice">声音参考</option></select></label>
        <label>选择文件<input name="file" type="file" required accept="image/png,image/jpeg,image/webp,video/mp4,video/webm" /></label>
        <button class="secondary wide" type="submit">上传参考素材</button>
      </form>` : ""}
      <div class="list">${bundle.references.length ? bundle.references.map((reference) => `<article class="list-item">
        <div class="item-top"><strong>${esc(reference.filename)}</strong><span class="tag ${statusClass(reference.status)}">${statusLabel(reference.status)}</span></div>
        <p class="small muted">${esc(reference.referenceType || "参考素材")} · ${Math.max(0, Number(reference.sizeBytes) || 0)} 字节</p>
        ${editable && !INACTIVE.has(reference.status) ? `<div class="button-row"><button class="danger small" type="button" data-deactivate-reference="${esc(reference.id)}">停用素材</button></div>` : ""}
      </article>`).join("") : `<div class="empty">暂无参考素材</div>`}</div>
    </section>`;
}

function grantSection(bundle) {
  const directory = grantDirectory(bundle.item.projectId);
  const projectOptions = directory.projects.map((project) => `<option value="${esc(project.id)}">${esc(project.name)}</option>`).join("");
  const accountPanels = directory.projects.map((project) => {
    const accounts = directory.accountsByProject[project.id] || [];
    const accountError = directory.accountErrorsByProject?.[project.id];
    return `<div class="grant-account-panel" data-grant-account-project="${esc(project.id)}" hidden>
      <p class="small muted">${accountError
        ? "指定账号目录暂时不可用；仍可选择“目标项目全部账号”，刷新页面后可重试目录加载。"
        : (accounts.length ? "选择可使用该角色的账号：" : "该项目目前没有启用账号；选择“全部账号”后，今后启用的账号也在授权范围内。")}</p>
      ${accounts.map((account) => `<label class="check"><input type="checkbox" name="allowedAccountIds" value="${esc(account.id)}" />${esc(account.accountName || "未命名账号")}</label>`).join("")}
    </div>`;
  }).join("");
  return `
    <section class="card stack character-section">
      <div class="row"><h2>项目授权</h2><span class="tag blue">${bundle.grants.length} 条</span></div>
      <form class="form-grid" id="characterGrantForm">
        <label>目标项目<select name="targetProjectId" required><option value="">请选择项目</option>${projectOptions}</select></label>
        <fieldset class="field-group wide"><legend>授权范围</legend>
          <label class="check"><input type="radio" name="accountScope" value="all" checked />目标项目全部账号</label>
          <label class="check"><input type="radio" name="accountScope" value="selected" />仅限指定账号</label>
          ${accountPanels}
        </fieldset>
        <label>开始时间<input name="startsAt" type="datetime-local" /></label>
        <label>到期时间<input name="expiresAt" type="datetime-local" /></label>
        <button class="primary wide" type="submit" data-character-mutation>新增授权</button>
      </form>
      <div class="list">${bundle.grants.length ? bundle.grants.map((grant) => {
        const effect = grantEffectiveState(grant);
        const nextLabel = effect.active ? "撤销授权" : (effect.key === "revoked" ? "重新授权" : "调整并启用");
        const allowedIds = grant.allowedAccountIds || [];
        const targetAccounts = directory.accountsByProject[grant.targetProjectId] || [];
        const allowedNames = allowedIds.map((accountId) => targetAccounts.find((account) => account.id === accountId)?.accountName).filter(Boolean);
        const scopeLabel = !allowedIds.length
          ? "项目全部账号"
          : (allowedNames.length === allowedIds.length ? allowedNames.join("、") : `${allowedNames.join("、")}${allowedNames.length ? "、" : ""}${allowedIds.length - allowedNames.length} 个已移除账号`);
        const targetName = directory.projects.find((item) => item.id === grant.targetProjectId)?.name || "不可查看的项目";
        const startsAtLocal = isoToLocalDateTime(grant.startsAt);
        const expiresAtLocal = isoToLocalDateTime(grant.expiresAt);
        return `<article class="list-item"><div class="item-top"><strong>${esc(targetName)}</strong><span class="tag ${effect.className}">${effect.label}</span></div>
          <p class="small muted">账号范围：${esc(scopeLabel)}</p>
          <div class="form-grid compact">
            <label>开始时间<input type="datetime-local" data-grant-starts-at data-original-iso="${esc(grant.startsAt || "")}" data-original-local="${esc(startsAtLocal)}" value="${esc(startsAtLocal)}" /></label>
            <label>到期时间<input type="datetime-local" data-grant-expires-at data-original-iso="${esc(grant.expiresAt || "")}" data-original-local="${esc(expiresAtLocal)}" value="${esc(expiresAtLocal)}" /></label>
            <label class="check wide"><input type="checkbox" data-clear-grant-expiry />清除到期时间（保存后长期有效）</label>
          </div>
          <div class="button-row"><button class="${effect.active ? "danger" : "secondary"} small" type="button" data-character-mutation data-update-grant="${esc(grant.id)}" data-grant-status="${effect.active ? "revoked" : "active"}">${nextLabel}</button></div>
        </article>`;
      }).join("") : `<div class="empty">尚未授权给其他项目</div>`}</div>
    </section>`;
}

function usageSection(bundle) {
  return `
    <section class="card stack character-section">
      <div class="row"><h2>使用记录</h2><span class="tag blue">${bundle.usage.length} 次</span></div>
      <div class="list">${bundle.usage.length ? bundle.usage.map((item) => {
        const projectName = state.projects.find((project) => project.id === item.consumerProjectId)?.name || "不可查看的项目";
        const accountName = state.platformAccounts.find((account) => account.id === item.consumerAccountId)?.accountName || "账号已移除";
        const workflowName = state.workflows.find((workflow) => workflow.id === item.workflowId)?.name || "工作流已移除";
        return `<article class="list-item">
          <div class="item-top"><strong>${esc(projectName)}</strong><span class="small muted">${esc(formatDateTime(item.createdAt))}</span></div>
          <p class="small">账号：${esc(accountName)} · 工作流：${esc(workflowName)}</p>
        </article>`;
      }).join("") : `<div class="empty">暂无使用记录</div>`}</div>
    </section>`;
}

export function characterDetailMarkup(bundle, { accessSource = bundle.item.accessSource, canManage = false } = {}) {
  const owned = accessSource === "owned";
  const editable = owned && canManage;
  const item = bundle.item;
  return `
    <div class="character-detail stack">
      <section class="card stack">
        <div class="row">
          <div><p class="eyebrow">${owned ? (editable ? "自有角色 · 可管理" : "自有角色 · 只读") : "外部授权 · 只读使用"}</p><h1>${esc(item.name)}</h1><p class="muted">${esc(item.summary || "暂无角色简介")}</p></div>
          <span class="tag ${statusClass(item.status)}">${statusLabel(item.status)}</span>
        </div>
        ${editable ? editForm(item) : `<div class="character-readonly-grid">
          <div><span class="muted">角色类型</span><strong>${esc(item.type || "-")}</strong></div>
          <div><span class="muted">归属账号</span><strong>${esc(item.ownerAccount?.accountName || (item.ownerAccountId ? "账号信息不可查看" : "-"))}</strong></div>
        </div>`}
      </section>
      <div class="character-detail-grid">
        <section class="card stack character-section"><h2>视觉身份</h2><div class="character-readonly-grid">${readableObject(item.visualIdentity)}</div></section>
        <section class="card stack character-section"><h2>声音设置</h2><div class="character-readonly-grid">${readableObject(item.voiceConfig)}</div></section>
      </div>
      ${promptSection(bundle, editable)}
      ${referenceSection(bundle, editable)}
      ${editable ? grantSection(bundle) : ""}
      ${editable ? usageSection(bundle) : ""}
      <div class="small muted" id="characterDetailError" role="alert"></div>
    </div>`;
}

export function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      if (comma < 0) reject(new Error("文件内容格式不正确"));
      else resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}

function detailStateKey(projectId, characterId, accountId) {
  return `${projectId}:${characterId}:${accountId || "owned"}`;
}

export async function loadGrantedCharacterDetailWithFallback(projectId, characterId, accountIds, {
  loader = loadCharacterDetail
} = {}) {
  const candidates = [...new Set((accountIds || []).filter(Boolean))];
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const bundle = await loader(projectId, characterId, { accountId: candidate });
      return { bundle, accountId: candidate };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("没有可用于读取该授权角色的账号");
}

export function shouldRenderCharacterDetail(
  expectedProjectId,
  activeProjectId,
  rootIsConnected,
  expectedRenderToken,
  activeRenderToken
) {
  return expectedProjectId === activeProjectId
    && rootIsConnected
    && expectedRenderToken === activeRenderToken;
}

function formPayload(form) {
  const raw = Object.fromEntries(new FormData(form));
  const numberOrValue = (value) => value === "" ? "" : Number(value);
  return {
    name: raw.name,
    type: raw.type,
    summary: raw.summary,
    visualIdentity: {
      gender: raw.visualGender,
      age: raw.visualAge,
      appearance: raw.visualAppearance,
      face: raw.visualFace,
      hair: raw.visualHair,
      clothing: raw.visualClothing,
      height: raw.visualHeight,
      bodyType: raw.visualBodyType,
      personalityStyle: raw.visualPersonalityStyle,
      visualStyle: raw.visualStyle,
      defaultSceneStyle: raw.defaultSceneStyle
    },
    voiceConfig: {
      provider: raw.voiceProvider,
      voiceId: raw.voiceId,
      style: raw.voiceStyle,
      emotion: raw.voiceEmotion,
      speed: numberOrValue(raw.voiceSpeed),
      pitch: numberOrValue(raw.voicePitch)
    },
    prohibitedExpressions: splitList(raw.prohibitedExpressions),
    knowledgeRules: splitList(raw.knowledgeRules)
  };
}

export function renderCharacterDetail(root, {
  project,
  characterId,
  accountId = "",
  accountIds = [],
  accessSource = accountId ? "granted" : "owned",
  canManage = false,
  onBack = () => {},
  renderToken = null
}) {
  const activeRenderToken = renderToken || beginCharacterRender(root);
  const canRender = () => shouldRenderCharacterDetail(
    project.id,
    currentProject()?.id,
    root.isConnected !== false,
    activeRenderToken,
    characterRenderTokens.get(root)
  );
  const key = detailStateKey(project.id, characterId, accountId);
  const bundle = state.characterDetails[key];
  const needsManagedBundle = accessSource === "owned" && canManage && !bundle?.managementLoaded;
  const needsGrantDirectory = accessSource === "owned" && canManage
    && !state.characterGrantDirectoriesByProject[project.id];
  if (!bundle || needsManagedBundle || needsGrantDirectory) {
    root.innerHTML = `<div class="empty loading">正在加载角色资料…</div>`;
    const detailLoad = !bundle || needsManagedBundle
      ? (accessSource === "granted"
        ? loadGrantedCharacterDetailWithFallback(project.id, characterId, [accountId, ...accountIds])
        : loadCharacterDetail(project.id, characterId, { accountId, includeManagement: canManage }).then((value) => ({ bundle: value, accountId })))
      : Promise.resolve({ bundle, accountId });
    const directoryLoad = needsGrantDirectory ? loadCharacterGrantDirectory(project.id) : Promise.resolve(null);
    Promise.all([detailLoad, directoryLoad])
      .then(([loaded]) => {
        if (canRender()) renderCharacterDetail(root, {
          project, characterId, accountId: loaded.accountId, accountIds, accessSource, canManage, onBack, renderToken: activeRenderToken
        });
      })
      .catch((error) => {
        if (!canRender()) return;
        root.innerHTML = `<div class="empty"><p>角色资料加载失败：${esc(error.message)}</p><div class="button-row"><button class="ghost" type="button" id="backFromFailedCharacterDetail">返回角色中心</button><button class="secondary" type="button" id="retryCharacterDetail">重新加载</button></div></div>`;
        root.querySelector("#backFromFailedCharacterDetail")?.addEventListener("click", onBack);
        root.querySelector("#retryCharacterDetail")?.addEventListener("click", () => renderCharacterDetail(root, { project, characterId, accountId, accountIds, accessSource, canManage, onBack }));
      });
    return;
  }

  root.innerHTML = `<div class="character-detail-toolbar"><button class="ghost" type="button" id="backToCharacters">← 返回角色中心</button></div>${characterDetailMarkup(bundle, { accessSource, canManage })}`;
  root.querySelector("#backToCharacters")?.addEventListener("click", onBack);
  const errorRoot = root.querySelector("#characterDetailError");
  const refresh = async () => {
    await refreshCharacterData(project.id, characterId, { accountId, includeManagement: canManage });
    if (canRender()) renderCharacterDetail(root, {
      project, characterId, accountId, accessSource, canManage, onBack, renderToken: activeRenderToken
    });
  };
  const showRefreshFailure = (error) => {
    if (!canRender()) return;
    errorRoot.innerHTML = `<span>变更已保存，但最新数据刷新失败：${esc(error.message)}</span> <button class="ghost small" type="button" id="retryCharacterRefresh">仅重试刷新</button>`;
    errorRoot.querySelector("#retryCharacterRefresh")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await refresh();
      } catch (retryError) {
        showRefreshFailure(retryError);
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    });
  };
  let refreshRequired = false;
  const run = createMutationCoordinator({
    refresh,
    setPending: (pending) => {
      $all(".character-detail button:not(#backToCharacters):not(#retryCharacterRefresh)", root).forEach((button) => { button.disabled = pending || refreshRequired; });
    },
    onMutationSuccess: () => {
      refreshRequired = true;
      if (canRender()) errorRoot.textContent = "变更已保存，正在刷新最新数据…";
    },
    onMutationError: (error) => {
      if (canRender()) errorRoot.textContent = `操作失败：${error.message}`;
    },
    onRefreshSuccess: () => { refreshRequired = false; },
    onRefreshError: showRefreshFailure
  });

  root.querySelector("#characterEditForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    run(() => api.patch(`/api/projects/${project.id}/characters/${characterId}`, formPayload(event.currentTarget)));
  });
  root.querySelector("[data-deactivate-character]")?.addEventListener("click", () => {
    if (confirm("确认停用这个角色？停用后将不能继续用于工作流。")) {
      run(() => api.patch(`/api/projects/${project.id}/characters/${characterId}`, { status: "inactive" }));
    }
  });
  root.querySelector("#promptVersionForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = Object.fromEntries(new FormData(event.currentTarget));
    run(() => api.post(`/api/projects/${project.id}/characters/${characterId}/prompt-versions`, {
      prompt: raw.prompt,
      changeSummary: raw.changeSummary,
      expectedCurrentVersionId: bundle.item.currentPromptVersionId
    }));
  });
  $all("[data-rollback-version]", root).forEach((button) => button.addEventListener("click", () => {
    if (confirm("确认以这个历史版本创建一个新版本？历史记录不会被覆盖。")) {
      run(() => api.post(`/api/projects/${project.id}/characters/${characterId}/rollback`, {
        sourceVersionId: button.dataset.rollbackVersion,
        expectedCurrentVersionId: bundle.item.currentPromptVersionId
      }));
    }
  }));
  root.querySelector("#referenceUploadForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const file = form.elements.file.files[0];
    if (!file) return;
    run(async () => api.post(`/api/projects/${project.id}/characters/${characterId}/references`, {
      filename: file.name,
      mimeType: file.type,
      referenceType: form.elements.referenceType.value,
      contentBase64: await readFileAsBase64(file)
    }));
  });
  $all("[data-deactivate-reference]", root).forEach((button) => button.addEventListener("click", () => {
    if (confirm("确认停用这份参考素材？原文件将保留用于审计。")) {
      run(() => api.delete(`/api/projects/${project.id}/characters/${characterId}/references/${button.dataset.deactivateReference}`));
    }
  }));
  const grantForm = root.querySelector("#characterGrantForm");
  const syncGrantAccounts = () => {
    if (!grantForm) return;
    const targetProjectId = grantForm.elements.targetProjectId.value;
    const selectedOnly = grantForm.elements.accountScope.value === "selected";
    $all("[data-grant-account-project]", grantForm).forEach((panel) => {
      const activePanel = panel.dataset.grantAccountProject === targetProjectId;
      panel.hidden = !activePanel;
      $all('input[name="allowedAccountIds"]', panel).forEach((input) => { input.disabled = !activePanel || !selectedOnly; });
    });
  };
  grantForm?.elements.targetProjectId.addEventListener("change", syncGrantAccounts);
  $all('input[name="accountScope"]', grantForm || root).forEach((input) => input.addEventListener("change", syncGrantAccounts));
  syncGrantAccounts();
  grantForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    let payload;
    try {
      payload = buildGrantPayload({
        targetProjectId: data.get("targetProjectId"),
        accountScope: data.get("accountScope"),
        allowedAccountIds: data.getAll("allowedAccountIds"),
        startsAt: data.get("startsAt"),
        expiresAt: data.get("expiresAt")
      }, grantDirectoryAccounts(project.id));
    } catch (error) {
      errorRoot.textContent = error.message;
      return;
    }
    run(() => api.post(`/api/projects/${project.id}/characters/${characterId}/grants`, payload));
  });
  $all("[data-update-grant]", root).forEach((button) => button.addEventListener("click", () => {
    const card = button.closest(".list-item");
    const clearExpiry = card?.querySelector("[data-clear-grant-expiry]")?.checked;
    const startsAtInput = card?.querySelector("[data-grant-starts-at]");
    const expiresAtInput = card?.querySelector("[data-grant-expires-at]");
    let payload;
    try {
      payload = button.dataset.grantStatus === "revoked"
        ? { status: "revoked" }
        : buildGrantUpdatePayload({
          status: button.dataset.grantStatus,
          startsAt: startsAtInput?.value || null,
          expiresAt: expiresAtInput?.value || null,
          originalStartsAt: startsAtInput?.dataset.originalIso || null,
          originalStartsAtLocal: startsAtInput?.dataset.originalLocal || null,
          originalExpiresAt: expiresAtInput?.dataset.originalIso || null,
          originalExpiresAtLocal: expiresAtInput?.dataset.originalLocal || null,
          clearExpiry
        });
    } catch (error) {
      errorRoot.textContent = error.message;
      return;
    }
    run(() => api.patch(`/api/projects/${project.id}/characters/${characterId}/grants/${button.dataset.updateGrant}`, payload));
  }));
}
