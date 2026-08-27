import { esc } from "../render.js";
import { api, loadAccountAiConfig, state } from "../store.js";

let selectedAccountId = "";

const CAPABILITY_LABELS = {
  text_generation: "文本生成",
  reasoning: "推理策划",
  vision: "视觉理解",
  image_generation: "图片生成",
  video_generation: "视频生成",
  review: "内容审核"
};

function capabilityEnabled(capabilities, capability) {
  if (Array.isArray(capabilities)) return capabilities.includes(capability);
  return Boolean(capabilities && typeof capabilities === "object" && capabilities[capability] === true);
}

function modelSupports(model, capability) {
  const status = String(model.status || "enabled").toLowerCase();
  return !["disabled", "inactive", "停用"].includes(status)
    && capabilityEnabled(model.capabilities, capability);
}

export function compatibleModels(models, capability) {
  return models.filter((model) => modelSupports(model, capability));
}

function optionsFor(capability, selected, inheritedLabel) {
  const models = compatibleModels(state.aiModels, capability);
  return `<option value="">${esc(inheritedLabel)}</option>${models.map((model) => {
    const value = model.id;
    const label = model.displayName || model.modelName || model.id;
    return `<option value="${esc(value)}" ${value === selected ? "selected" : ""}>${esc(label)}</option>`;
  }).join("")}`;
}

function effectiveLabel(effective) {
  if (!effective) return "暂无可用模型";
  const model = effective.primaryModel?.displayName || effective.primaryModel?.modelName || effective.primaryModel?.id || "未配置";
  const source = {
    node: "工作流节点",
    "account-stage": "账号阶段设置",
    account: "账号能力默认",
    "project-stage": "项目阶段设置",
    project: "项目能力默认",
    "system-route": "系统路由",
    "system-compatible": "系统可用模型"
  }[effective.source] || effective.source || "继承设置";
  return `${source}：${model}`;
}

function stageRows(payload, isAccountScope) {
  const stages = payload?.config?.stages || {};
  const stageSpecs = payload?.stageSpecs || {};
  return Object.entries(stageSpecs).map(([stageKey, spec]) => {
    const selection = stages[stageKey] || {};
    const inherited = effectiveLabel(payload?.effectiveStages?.[stageKey]);
    const emptyLabel = isAccountScope ? `继承项目阶段设置（${inherited}）` : `继承系统设置（${inherited}）`;
    const reserved = spec.reserved ? " · 预留阶段" : "";
    return `
      <div class="ai-config-row" data-stage="${esc(stageKey)}" data-capability="${esc(spec.capability)}">
        <div><strong>${esc(spec.label || stageKey)}</strong><p class="small muted inherited">当前生效：${esc(inherited)}${esc(reserved)}</p></div>
        <label>主模型<select name="stagePrimaryModelId">${optionsFor(spec.capability, selection.primaryModelId, emptyLabel)}</select></label>
        ${spec.capability === "video_generation" ? '<span class="small muted">视频阶段不允许备用模型</span>' : `<label>备用模型<select name="stageFallbackModelId">${optionsFor(spec.capability, selection.fallbackModelId, "不设置备用模型")}</select></label>`}
      </div>`;
  }).join("");
}

function capabilitiesFor(payload) {
  const result = new Set(Object.keys(payload?.effective || {}));
  state.aiModels.forEach((model) => {
    const capabilities = model.capabilities || [];
    if (Array.isArray(capabilities)) capabilities.forEach((item) => result.add(item));
    else Object.entries(capabilities).forEach(([item, enabled]) => { if (enabled === true) result.add(item); });
  });
  return [...result].sort();
}

function configRows(payload, isAccountScope) {
  const defaults = payload?.config?.defaults || {};
  return capabilitiesFor(payload).map((capability) => {
    const selection = defaults[capability] || {};
    const inherited = effectiveLabel(payload?.effective?.[capability]);
    const emptyLabel = isAccountScope ? `继承项目设置（${inherited}）` : `继承系统设置（${inherited}）`;
    return `
      <div class="ai-config-row" data-capability="${esc(capability)}">
        <div><strong>${esc(CAPABILITY_LABELS[capability] || capability)}</strong><p class="small muted inherited">当前生效：${esc(inherited)}</p></div>
        <label>主模型<select name="primaryModelId">${optionsFor(capability, selection.primaryModelId, emptyLabel)}</select></label>
        ${capability === "video_generation" ? '<span class="small muted">视频能力不允许备用模型</span>' : `<label>备用模型<select name="fallbackModelId">${optionsFor(capability, selection.fallbackModelId, "不设置备用模型")}</select></label>`}
      </div>`;
  }).join("");
}

export function renderProjectAiConfig(root, project) {
  const accounts = state.platformAccounts.filter((item) => item.projectId === project.id);
  if (selectedAccountId && !accounts.some((item) => item.id === selectedAccountId)) selectedAccountId = "";
  const isAccountScope = Boolean(selectedAccountId);
  const payload = isAccountScope ? state.accountAiConfigs[selectedAccountId] : state.projectAiConfigs[project.id];

  root.innerHTML = `
    <section class="card stack" data-config-scope="${isAccountScope ? "account" : "project"}">
      <div class="row">
        <div><h2>AI 模型配置</h2><p class="small muted">按内容环节选择主模型和备用模型。空选项表示继承上一级配置。</p></div>
        <label>配置范围<select id="aiConfigScope">
          <option value="">项目默认</option>
          ${accounts.map((account) => `<option value="${esc(account.id)}" ${account.id === selectedAccountId ? "selected" : ""}>账号：${esc(account.accountName)}</option>`).join("")}
        </select></label>
      </div>
      ${payload ? `<form id="aiConfigForm" class="ai-config-list">
        <h3>按生产阶段配置</h3>
        ${stageRows(payload, isAccountScope)}
        <details><summary>高级：按模型能力设置默认值</summary>${configRows(payload, isAccountScope)}</details>
        <button class="primary" type="submit">保存模型配置</button>
      </form>` : `<div class="empty">正在加载模型配置…</div>`}
      <p class="small muted" id="aiConfigMessage" role="status"></p>
    </section>`;

  root.querySelector("#aiConfigScope")?.addEventListener("change", async (event) => {
    selectedAccountId = event.currentTarget.value;
    if (selectedAccountId && !state.accountAiConfigs[selectedAccountId]) {
      root.querySelector("#aiConfigMessage").textContent = "正在读取账号配置…";
      try {
        await loadAccountAiConfig(project.id, selectedAccountId);
      } catch (error) {
        selectedAccountId = "";
        root.querySelector("#aiConfigMessage").textContent = `读取失败：${error.message}`;
        return;
      }
    }
    renderProjectAiConfig(root, project);
  });

  root.querySelector("#aiConfigForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const defaults = {};
    const stages = {};
    root.querySelectorAll("[data-stage]").forEach((row) => {
      const stageKey = row.dataset.stage;
      const existing = payload?.config?.stages?.[stageKey];
      const primaryModelId = row.querySelector('[name="stagePrimaryModelId"]').value;
      const fallbackModelId = row.querySelector('[name="stageFallbackModelId"]')?.value || "";
      if (primaryModelId || fallbackModelId || existing) {
        stages[stageKey] = { ...(primaryModelId ? { primaryModelId } : {}), ...(fallbackModelId ? { fallbackModelId } : {}) };
      }
    });
    root.querySelectorAll("[data-capability]:not([data-stage])").forEach((row) => {
      const capability = row.dataset.capability;
      const existing = payload?.config?.defaults?.[capability];
      const primaryModelId = row.querySelector('[name="primaryModelId"]').value;
      const fallbackModelId = row.querySelector('[name="fallbackModelId"]')?.value || "";
      if (primaryModelId || fallbackModelId || existing) {
        defaults[capability] = { ...(primaryModelId ? { primaryModelId } : {}), ...(fallbackModelId ? { fallbackModelId } : {}) };
      }
    });
    const endpoint = isAccountScope
      ? `/api/projects/${project.id}/platform-accounts/${selectedAccountId}/ai-config`
      : `/api/projects/${project.id}/ai-config`;
    const message = root.querySelector("#aiConfigMessage");
    try {
      const response = await api.patch(endpoint, { defaults, stages });
      if (isAccountScope) state.accountAiConfigs[selectedAccountId] = response;
      else state.projectAiConfigs[project.id] = response;
      renderProjectAiConfig(root, project);
      root.querySelector("#aiConfigMessage").textContent = "模型配置已保存。";
    } catch (error) {
      message.textContent = `保存失败：${error.message}`;
    }
  });
}
