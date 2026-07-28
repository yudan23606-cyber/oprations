import { esc, $all, formatDateTime } from "../render.js";
import {
  api,
  currentProject,
  loadCharacterDetail,
  refreshCharacterData,
  state
} from "../store.js";

const INACTIVE = new Set(["inactive", "disabled", "停用"]);
const characterRenderTokens = new WeakMap();
let characterRenderSequence = 0;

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
  return INACTIVE.has(status) ? "停用" : "启用";
}

function statusClass(status) {
  return INACTIVE.has(status) ? "red" : "green";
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
        ${INACTIVE.has(item.status) ? "" : `<button class="danger" type="button" data-deactivate-character="${esc(item.id)}">停用角色</button>`}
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
  return `
    <section class="card stack character-section">
      <div class="row"><h2>项目授权</h2><span class="tag blue">${bundle.grants.length} 条</span></div>
      <form class="form-grid" id="characterGrantForm">
        <label>目标项目<select name="targetProjectId" required><option value="">请选择项目</option>${state.projects.filter((item) => item.id !== bundle.item.projectId).map((item) => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join("")}</select></label>
        <div class="panel"><span class="small muted">授权范围</span><strong>目标项目全部账号</strong></div>
        <label>开始时间<input name="startsAt" type="datetime-local" /></label>
        <label>到期时间<input name="expiresAt" type="datetime-local" /></label>
        <button class="primary wide" type="submit">新增授权</button>
      </form>
      <div class="list">${bundle.grants.length ? bundle.grants.map((grant) => {
        const active = !INACTIVE.has(grant.status) && grant.status !== "revoked";
        const nextLabel = active ? "撤销授权" : (grant.status === "revoked" ? "重新授权" : "启用授权");
        const allowedIds = grant.allowedAccountIds || [];
        const allowedNames = allowedIds.map((accountId) => state.platformAccounts.find((account) => account.id === accountId)?.accountName).filter(Boolean);
        const scopeLabel = !allowedIds.length
          ? "项目全部账号"
          : (allowedNames.length === allowedIds.length ? allowedNames.join("、") : `${allowedIds.length} 个指定账号`);
        return `<article class="list-item"><div class="item-top"><strong>${esc(state.projects.find((item) => item.id === grant.targetProjectId)?.name || grant.targetProjectId)}</strong><span class="tag ${active ? "green" : "red"}">${active ? "生效中" : "已停用"}</span></div>
          <p class="small muted">账号范围：${esc(scopeLabel)}</p>
          <div class="button-row"><button class="${active ? "danger" : "secondary"} small" type="button" data-update-grant="${esc(grant.id)}" data-grant-status="${active ? "revoked" : "active"}">${nextLabel}</button></div>
        </article>`;
      }).join("") : `<div class="empty">尚未授权给其他项目</div>`}</div>
    </section>`;
}

function usageSection(bundle) {
  return `
    <section class="card stack character-section">
      <div class="row"><h2>使用记录</h2><span class="tag blue">${bundle.usage.length} 次</span></div>
      <div class="list">${bundle.usage.length ? bundle.usage.map((item) => `<article class="list-item">
        <div class="item-top"><strong>${esc(state.projects.find((project) => project.id === item.consumerProjectId)?.name || item.consumerProjectId || "本项目")}</strong><span class="small muted">${esc(formatDateTime(item.createdAt))}</span></div>
        <p class="small">账号：${esc(item.consumerAccountId || "-")} · 工作流：${esc(item.workflowId || "-")}</p>
      </article>`).join("") : `<div class="empty">暂无使用记录</div>`}</div>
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
          <div><span class="muted">归属账号</span><strong>${esc(item.ownerAccount?.accountName || item.ownerAccountId || "-")}</strong></div>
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
      <p class="small muted" id="characterDetailError" role="alert"></p>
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
  if (!bundle || (accessSource === "owned" && canManage && !bundle.managementLoaded)) {
    root.innerHTML = `<div class="empty loading">正在加载角色资料…</div>`;
    loadCharacterDetail(project.id, characterId, { accountId, includeManagement: canManage })
      .then(() => {
        if (canRender()) renderCharacterDetail(root, {
          project, characterId, accountId, accessSource, canManage, onBack, renderToken: activeRenderToken
        });
      })
      .catch((error) => {
        if (!canRender()) return;
        root.innerHTML = `<div class="empty"><p>角色资料加载失败：${esc(error.message)}</p><button class="secondary" type="button" id="retryCharacterDetail">重新加载</button></div>`;
        root.querySelector("#retryCharacterDetail")?.addEventListener("click", () => renderCharacterDetail(root, { project, characterId, accountId, accessSource, canManage, onBack }));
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
  const run = async (operation) => {
    errorRoot.textContent = "";
    try {
      await operation();
      await refresh();
    } catch (error) {
      if (canRender()) errorRoot.textContent = `操作失败：${error.message}`;
    }
  };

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
  root.querySelector("#characterGrantForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = Object.fromEntries(new FormData(event.currentTarget));
    run(() => api.post(`/api/projects/${project.id}/characters/${characterId}/grants`, {
      targetProjectId: raw.targetProjectId,
      allowedAccountIds: [],
      status: "active",
      startsAt: raw.startsAt || null,
      expiresAt: raw.expiresAt || null
    }));
  });
  $all("[data-update-grant]", root).forEach((button) => button.addEventListener("click", () => {
    run(() => api.patch(`/api/projects/${project.id}/characters/${characterId}/grants/${button.dataset.updateGrant}`, {
      status: button.dataset.grantStatus
    }));
  }));
}
