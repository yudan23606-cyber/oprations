import { esc, formatDateTime } from "../render.js";
import { api, currentProject, loadWorkflowCharacters, pollJob, state } from "../store.js";
import { canOperateAccount } from "./videoProjects.js";

const PLATFORMS = ["微信公众号", "小红书", "抖音", "视频号", "今日头条", "知乎", "微博", "网站"];
const PURPOSES = ["日常内容运营", "产品推广", "活动推广", "品牌宣传", "用户增长", "数据复盘", "自定义"];
const RUN_MODES = ["全人工", "AI辅助", "半自动", "全自动"];
const TOPIC_SOURCES = ["从选题中心人工选择", "AI自动生成", "项目知识库", "用户问题库", "历史高表现内容", "手动输入", "多来源综合"];
const MATERIAL_SOURCES = ["项目正式知识库", "原始资料库", "历史内容库", "素材库", "人工补充"];
const DEFAULT_CONTENT_TYPES = {
  微信公众号: "图文文章",
  小红书: "短图文",
  抖音: "短视频",
  视频号: "短视频",
  今日头条: "图文文章",
  知乎: "问答/长文",
  微博: "短图文",
  网站: "网页文章"
};

const M1_WORKFLOW_NODE_SPECS = Object.freeze({
  material: { label: "素材整理", capability: "text_generation" },
  content: { label: "文案生成", capability: "text_generation" },
  review: { label: "内容审核", capability: "review" },
  retro: { label: "数据复盘", capability: "reasoning" }
});

export const M3_WORKFLOW_NODE_SPECS = Object.freeze({
  video_script: { label: "视频脚本", capability: "text_generation" },
  storyboard_generate: { label: "自动分镜", capability: "text_generation" },
  shot_prompt_generate: { label: "镜头提示词", capability: "text_generation" },
  shot_route: { label: "镜头路由", capability: "text_generation" },
  asset_rank: { label: "素材排序", capability: "text_generation" },
  storyboard_review: { label: "分镜审核", capability: "review" },
  video_generate: { label: "Seedance 视频生成", capability: "video_generation" }
});

export function selectableWorkflowAccounts(project, accounts = [], access = undefined) {
  return accounts.filter((account) => account.projectId === project?.id
    && canOperateAccount(project, account, access));
}

export function compatibleM3Models(models, capability) {
  return models.filter((model) => {
    const enabled = model.status == null
      || ["enabled", "active", "启用"].includes(String(model.status).toLowerCase());
    const compatible = Array.isArray(model.capabilities)
      ? model.capabilities.includes(capability)
      : model.capabilities?.[capability] === true;
    return enabled && compatible;
  });
}

function nodeModelSelector(nodeKey, label, capability, config = {}) {
  const models = compatibleM3Models(state.aiModels, capability);
  const options = (selectedId, emptyLabel) => [
    `<option value="">${emptyLabel}</option>`,
    ...models.map((model) => `<option value="${esc(model.id)}" ${model.id === selectedId ? "selected" : ""}>${esc(model.displayName || model.modelName || model.id)}</option>`)
  ].join("");
  return `<fieldset class="stack" data-workflow-node="${esc(nodeKey)}">
    <legend>${esc(label)}</legend>
    <label>主模型<select name="${nodeKey}PrimaryModelId" data-capability="${capability}">${options(config.primaryModelId || config.modelId || "", "继承账号/项目阶段模型")}</select></label>
    <label>备用模型<select name="${nodeKey}FallbackModelId" data-capability="${capability}">${options(config.fallbackModelId || "", "继承账号/项目备用模型")}</select></label>
  </fieldset>`;
}

function m3NodeModelSelector(nodeKey, spec, config = {}) {
  const models = compatibleM3Models(state.aiModels, spec.capability);
  const options = (selectedId) => [
    '<option value="">继承账号、项目或系统默认模型</option>',
    ...models.map((model) => `<option value="${esc(model.id)}" ${model.id === selectedId ? "selected" : ""}>${esc(model.displayName || model.modelName || model.id)}</option>`)
  ].join("");
  return `<fieldset class="stack" data-m3-node="${esc(nodeKey)}">
    <legend>${esc(spec.label)}</legend>
    <label>主模型<select name="${nodeKey}PrimaryModelId" data-capability="${spec.capability}">${options(config.primaryModelId || config.modelId || "")}</select></label>
    ${spec.capability === "video_generation" ? '<p class="small muted">视频生成只使用 Seedance，不允许文本模型或备用模型。</p>' : `<label>备用模型<select name="${nodeKey}FallbackModelId" data-capability="${spec.capability}">${options(config.fallbackModelId || "")}</select></label>`}
  </fieldset>`;
}

function selectedAccountIds(accountInputs) {
  return accountInputs.filter((input) => input.checked).map((input) => input.value);
}

export function syncCharacterWorkflowPlatforms(accountInputs, platformInputs, platformAccounts) {
  const ids = selectedAccountIds(accountInputs);
  const account = ids.length === 1 ? platformAccounts.find((item) => item.id === ids[0]) : null;
  for (const input of platformInputs) {
    if (account) input.checked = input.value === account.platform;
    input.disabled = Boolean(account);
  }
  return account?.platform || "";
}

export function workflowEditDefaults(workflow) {
  return {
    workflowId: workflow?.id || "",
    name: workflow?.name || "",
    platformAccountIds: Array.isArray(workflow?.platformAccountIds) ? [...workflow.platformAccountIds] : [],
    targetPlatforms: Array.isArray(workflow?.targetPlatforms) ? [...workflow.targetPlatforms] : [],
    characterId: workflow?.characterId || ""
  };
}

export function workflowM3Defaults(workflow) {
  const config = workflow?.m3;
  const enabled = config?.enabled === true;
  return {
    configured: Boolean(config),
    enabled,
    platformAccountId: enabled ? config.platformAccountId || "" : "",
    primaryCharacterId: enabled ? config.primaryCharacterId || workflow?.characterId || "" : "",
    targetDurationSeconds: enabled ? Number(config.targetDurationSeconds || 60) : 60,
    reviewPolicyOverride: enabled ? config.reviewPolicyOverride || "" : "",
    nodeAiConfig: Object.fromEntries(Object.keys(M3_WORKFLOW_NODE_SPECS).map((nodeType) => [
      nodeType,
      { ...(workflow?.nodeAiConfig?.[nodeType] || {}) }
    ]))
  };
}

function characterOption(item) {
  const character = item?.character || {};
  const ownerAccount = item?.ownerAccount || {};
  return `<option value="${esc(character.id || "")}">${esc(character.name || "未命名角色")} / ${esc(ownerAccount.accountName || "所属账号已移除")}</option>`;
}

export function createWorkflowCharacterSelector({
  projectId,
  accountInputs,
  select,
  status,
  retry,
  initialCharacterId = "",
  loadCharacters = loadWorkflowCharacters
}) {
  let requestGeneration = 0;
  let preferredCharacterId = initialCharacterId;

  function setRetryVisible(visible) {
    if (retry) retry.hidden = !visible;
  }

  async function refresh() {
    const generation = ++requestGeneration;
    const accountIds = selectedAccountIds(accountInputs);
    if (accountIds.length !== 1) {
      select.disabled = true;
      select.value = "";
      select.innerHTML = '<option value="">请先且仅选择一个平台账号</option>';
      status.textContent = "角色需绑定到唯一的平台账号";
      setRetryVisible(false);
      return [];
    }

    const accountId = accountIds[0];
    const selectedCharacterId = select.value || preferredCharacterId;
    select.disabled = true;
    select.innerHTML = '<option value="">角色加载中…</option>';
    status.textContent = "正在加载该账号可用的角色";
    setRetryVisible(false);
    try {
      const items = await loadCharacters(projectId, accountId, { force: true });
      if (generation !== requestGeneration
        || selectedAccountIds(accountInputs).length !== 1
        || selectedAccountIds(accountInputs)[0] !== accountId) {
        return items;
      }
      const availableIds = new Set(items.map((item) => item?.character?.id).filter(Boolean));
      select.innerHTML = [
        '<option value="">不使用角色</option>',
        ...items.map(characterOption)
      ].join("");
      const preserved = availableIds.has(selectedCharacterId);
      select.value = preserved ? selectedCharacterId : "";
      preferredCharacterId = preserved ? selectedCharacterId : "";
      select.disabled = false;
      status.textContent = selectedCharacterId && !preserved
        ? "当前角色已撤销或不可用；保存后将移除角色"
        : (items.length ? `可用角色 ${items.length} 个` : "该账号暂无可用角色");
      setRetryVisible(false);
      return items;
    } catch (error) {
      if (generation === requestGeneration) {
        select.disabled = true;
        select.value = "";
        select.innerHTML = '<option value="">角色加载失败</option>';
        status.textContent = `角色加载失败：${error.message}`;
        setRetryVisible(true);
      }
      throw error;
    }
  }

  function clearSelection() {
    requestGeneration += 1;
    preferredCharacterId = "";
    select.value = "";
  }

  retry?.addEventListener("click", () => refresh().catch(() => {}));
  return { refresh, clearSelection };
}

export function workflowPayloadFromFormData(formData) {
  const data = Object.fromEntries(formData);
  delete data.characterSnapshot;
  delete data.promptSnapshot;
  data.topicIds = formData.getAll("topicIds");
  data.targetPlatforms = formData.getAll("targetPlatforms");
  data.topicSources = formData.getAll("topicSources");
  data.materialSources = formData.getAll("materialSources");
  data.platformAccountIds = formData.getAll("platformAccountIds");
  if (!data.targetPlatforms.length && data.platformAccountIds.length === 1) {
    const selectedAccount = state.platformAccounts.find((item) => item.id === data.platformAccountIds[0]);
    if (selectedAccount?.platform) data.targetPlatforms = [selectedAccount.platform];
  }
  data.characterId = formData.get("characterId") || "";
  const nodeAiConfig = {};
  for (const nodeType of Object.keys(M1_WORKFLOW_NODE_SPECS)) {
    if (!formData.has(`${nodeType}PrimaryModelId`) && !formData.has(`${nodeType}FallbackModelId`)) continue;
    nodeAiConfig[nodeType] = {
      primaryModelId: formData.get(`${nodeType}PrimaryModelId`) || "",
      fallbackModelId: formData.get(`${nodeType}FallbackModelId`) || ""
    };
  }
  const m3Enabled = formData.has("m3Enabled");
  if (m3Enabled) {
    data.m3 = {
      enabled: true,
      platformAccountId: data.platformAccountIds.length === 1 ? data.platformAccountIds[0] : "",
      primaryCharacterId: data.characterId,
      targetDurationSeconds: Number(formData.get("m3TargetDurationSeconds")),
      reviewPolicyOverride: formData.get("m3ReviewPolicyOverride") || ""
    };
    for (const nodeType of Object.keys(M3_WORKFLOW_NODE_SPECS)) {
      nodeAiConfig[nodeType] = nodeType === "video_generate"
        ? { primaryModelId: formData.get(`${nodeType}PrimaryModelId`) || "" }
        : {
            primaryModelId: formData.get(`${nodeType}PrimaryModelId`) || "",
            fallbackModelId: formData.get(`${nodeType}FallbackModelId`) || ""
          };
    }
  } else if (formData.get("m3Configured") === "true") {
    data.m3 = { enabled: false };
  }
  if (Object.keys(nodeAiConfig).length) data.nodeAiConfig = nodeAiConfig;
  delete data.m3Enabled;
  delete data.m3Configured;
  delete data.m3TargetDurationSeconds;
  delete data.m3ReviewPolicyOverride;
  for (const nodeType of Object.keys(M3_WORKFLOW_NODE_SPECS)) {
    delete data[`${nodeType}PrimaryModelId`];
    delete data[`${nodeType}FallbackModelId`];
  }
  for (const nodeType of Object.keys(M1_WORKFLOW_NODE_SPECS)) {
    delete data[`${nodeType}PrimaryModelId`];
    delete data[`${nodeType}FallbackModelId`];
  }
  data.reviewTopic = formData.has("reviewTopic");
  data.reviewMaterial = formData.has("reviewMaterial");
  data.reviewContent = formData.has("reviewContent");
  data.requireFactCheck = formData.has("requireFactCheck");
  data.allowSearch = formData.has("allowSearch");
  data.allowAutoPublish = formData.has("allowAutoPublish");
  data.autoRetry = formData.has("autoRetry");
  data.notifyAdmin = formData.has("notifyAdmin");
  data.trigger = `${data.triggerType}：${data.schedule || ""}`;
  return data;
}

export function workflowCharacterPatchPayload(payload) {
  const patch = {
    platformAccountIds: Array.isArray(payload?.platformAccountIds) ? [...payload.platformAccountIds] : [],
    targetPlatforms: Array.isArray(payload?.targetPlatforms) ? [...payload.targetPlatforms] : [],
    characterId: payload?.characterId || ""
  };
  if (payload?.m3) patch.m3 = structuredClone(payload.m3);
  if (payload?.nodeAiConfig) {
    const allowedNodes = new Set([
      ...Object.keys(M1_WORKFLOW_NODE_SPECS),
      ...(payload?.m3?.enabled ? Object.keys(M3_WORKFLOW_NODE_SPECS) : [])
    ]);
    const safeNodeAiConfig = Object.fromEntries(Object.entries(payload.nodeAiConfig)
      .filter(([nodeType]) => allowedNodes.has(nodeType))
      .map(([nodeType, config]) => [nodeType, structuredClone(config || {})]));
    if (Object.keys(safeNodeAiConfig).length) patch.nodeAiConfig = safeNodeAiConfig;
  }
  return patch;
}

export function renderWorkflows(root, { editingWorkflowId = "" } = {}) {
  const project = currentProject();
  if (!project) {
    root.innerHTML = `<div class="empty-state">请先选择一个项目。</div>`;
    return;
  }
  const workflows = state.workflows.filter((item) => item.projectId === project.id);
  const editingWorkflow = workflows.find((item) => item.id === editingWorkflowId) || null;
  const editDefaults = workflowEditDefaults(editingWorkflow);
  const m3Defaults = workflowM3Defaults(editingWorkflow);
  const runs = state.workflowRuns.filter((item) => item.projectId === project.id);
  const materials = state.materialPacks.filter((item) => item.projectId === project.id);
  const platformAccounts = state.platformAccounts.filter((item) => item.projectId === project.id
    && !["inactive", "disabled", "停用", "已停用"].includes(String(item.status || "").toLowerCase()));
  const m3AccountIds = new Set(selectableWorkflowAccounts(project, platformAccounts).map((item) => item.id));
  const displayPlatforms = [...new Set([...PLATFORMS, ...platformAccounts.map((item) => item.platform).filter(Boolean)])];
  const exceptions = state.exceptionTasks.filter((item) => item.projectId === project.id && item.status !== "已处理");
  const topics = state.topics.filter((item) => item.projectId === project.id && !["已删除", "已拒绝", "已废弃"].includes(item.status));

  root.innerHTML = `
    <div class="review-summary">
      <article class="metric"><span>工作流模板</span><strong>${workflows.length}</strong></article>
      <article class="metric"><span>运行记录</span><strong>${runs.length}</strong></article>
      <article class="metric"><span>待审素材</span><strong>${materials.filter((item) => item.status === "等待素材审核").length}</strong></article>
      <article class="metric"><span>异常任务</span><strong>${exceptions.length}</strong></article>
    </div>
    <div class="two-col">
      <section class="form-card">
        <h2>${editingWorkflow ? "编辑工作流角色与账号" : "新建工作流模板"}</h2>
        <form class="form-grid" id="workflowForm">
          ${m3Defaults.configured ? '<input type="hidden" name="m3Configured" value="true" />' : ""}
          <h3 class="wide">平台账号（按项目筛选）</h3>
          <div class="check-grid wide" data-platform-account-selector>
            ${platformAccounts.length
              ? platformAccounts.map((account) => `<label class="checkline"><input type="checkbox" name="platformAccountIds" value="${esc(account.id)}" data-m3-operable="${m3AccountIds.has(account.id) ? "true" : "false"}" ${editDefaults.platformAccountIds.includes(account.id) ? "checked" : ""} /> ${esc(account.platform)} / ${esc(account.accountName)}</label>`).join("")
              : `<span class="small muted">当前项目暂无启用的平台账号，请先在项目空间创建账号。</span>`}
          </div>
          <label class="wide">工作流角色
            <select name="characterId" data-workflow-character disabled>
              <option value="">请先且仅选择一个平台账号</option>
            </select>
            <span class="small muted" data-workflow-character-status>角色需绑定到唯一的平台账号</span>
            <button class="secondary" type="button" data-workflow-character-retry hidden>重新加载角色</button>
          </label>
          <h3 class="wide">短视频自动分镜（可选）</h3>
          <label class="checkline wide"><input name="m3Enabled" type="checkbox" ${m3Defaults.enabled ? "checked" : ""} data-m3-enabled /> 启用 M3 短视频策划与分镜</label>
          <div class="wide stack" data-m3-settings>
            <p class="small muted">启用后只能选择一个项目账号；平台自动跟随该账号，主角色使用上方当前账号授权的角色。</p>
            <label>目标时长（秒）<input name="m3TargetDurationSeconds" type="number" min="15" max="180" step="1" value="${esc(m3Defaults.targetDurationSeconds)}" /></label>
            <label>审核要求<select name="m3ReviewPolicyOverride">
              <option value="" ${m3Defaults.reviewPolicyOverride === "" ? "selected" : ""}>跟随账号审核策略</option>
              <option value="manual" ${m3Defaults.reviewPolicyOverride === "manual" ? "selected" : ""}>始终人工审核（更严格）</option>
              <option value="ai_auto" ${m3Defaults.reviewPolicyOverride === "ai_auto" ? "selected" : ""}>AI 通过后继续（仅账号允许时）</option>
            </select></label>
            <div class="two-col wide">
              ${Object.entries(M3_WORKFLOW_NODE_SPECS).map(([nodeType, spec]) => m3NodeModelSelector(
                nodeType, spec, m3Defaults.nodeAiConfig[nodeType]
              )).join("")}
            </div>
          </div>
          <h3 class="wide">节点 AI 模型（只显示能力匹配的模型）</h3>
          ${Object.entries(M1_WORKFLOW_NODE_SPECS).map(([nodeType, spec]) => nodeModelSelector(
            nodeType, spec.label, spec.capability, editingWorkflow?.nodeAiConfig?.[nodeType] || {}
          )).join("")}
          <h3 class="wide">步骤1：基础信息</h3>
          <label class="wide">工作流名称<input name="name" required value="${esc(editingWorkflow?.name || `${project.name} 标准运营工作流`)}" /></label>
          <label>工作流用途<select name="purpose">${PURPOSES.map((item) => `<option ${item === editingWorkflow?.purpose ? "selected" : ""}>${item}</option>`).join("")}</select></label>
          <label>运行模式<select name="runMode">${RUN_MODES.map((item) => `<option ${item === (editingWorkflow?.runMode || "半自动") ? "selected" : ""}>${item}</option>`).join("")}</select></label>
          <label class="wide">说明<input name="description" value="${esc(editingWorkflow?.description || "")}" placeholder="选题、素材、成品、审核、发布闭环" /></label>
          <label class="wide">标签<input name="tags" value="${esc(editingWorkflow?.tags || "")}" placeholder="日常运营, 多平台" /></label>

          <h3 class="wide">步骤2：项目、平台与账号</h3>
          <label class="wide">目标平台
            <div class="check-grid">
              ${displayPlatforms.map((p, i) => `<label class="checkline"><input type="checkbox" name="targetPlatforms" value="${esc(p)}" ${(editingWorkflow ? editDefaults.targetPlatforms.includes(p) : i < 3) ? "checked" : ""} /> ${esc(p)}</label>`).join("")}
            </div>
          </label>

          <h3 class="wide">步骤3：触发规则</h3>
          <label>触发方式<select name="triggerType"><option>手动触发</option><option>每天</option><option>每周</option><option>每月</option><option>Cron表达式</option><option>事件触发</option><option>数据触发</option></select></label>
          <label>触发设置<input name="schedule" value="手动运行" placeholder="daily@09:00 / cron / 事件条件" /></label>

          <h3 class="wide">步骤4：选题配置</h3>
          <label>候选选题数量<input name="candidateCount" type="number" min="1" value="10" /></label>
          <label>最终采用数量<input name="finalTopicCount" type="number" min="1" value="3" /></label>
          <label class="wide">选题来源
            <div class="check-grid">${TOPIC_SOURCES.map((s, i) => `<label class="checkline"><input type="checkbox" name="topicSources" value="${s}" ${i < 2 ? "checked" : ""} /> ${s}</label>`).join("")}</div>
          </label>
          <label class="wide">已有选题（可选，勾选后优先使用）
            <div class="topic-picker">
              ${topics.length ? topics.map((t) => `<label class="checkline"><input type="checkbox" name="topicIds" value="${esc(t.id)}" ${t.status === "使用中" ? "checked" : ""} /> <span class="tag ${t.status === "使用中" ? "green" : "gold"}">${esc(t.status)}</span> ${esc(t.title)}</label>`).join("") : `<p class="small muted">暂无选题，可先由工作流后续生成候选选题。</p>`}
            </div>
          </label>

          <h3 class="wide">步骤5：素材配置</h3>
          <label class="wide">素材来源
            <div class="check-grid">${MATERIAL_SOURCES.map((s, i) => `<label class="checkline"><input type="checkbox" name="materialSources" value="${s}" ${i < 3 ? "checked" : ""} /> ${s}</label>`).join("")}</div>
          </label>
          <label class="checkline"><input name="requireFactCheck" type="checkbox" checked /> 素材整理后必须事实核验</label>
          <label class="checkline"><input name="allowSearch" type="checkbox" /> 允许联网/指定网站搜索</label>

          <h3 class="wide">步骤6：节点级 AI 配置</h3>
          <label>选题节点<select name="topicAiExecutionMode"><option>使用项目默认AI</option><option>指定AI模型</option><option>指定Agent</option><option>智能选择模型</option><option>不使用AI</option></select></label>
          <label>素材节点<select name="materialAiExecutionMode"><option>使用项目默认AI</option><option>指定AI模型</option><option>指定Agent</option><option>智能选择模型</option></select></label>
          <label>成品节点<select name="contentAiExecutionMode"><option>按平台Agent</option><option>使用项目默认AI</option><option>指定AI模型</option><option>智能选择模型</option></select></label>
          <label>审核节点<select name="reviewAiExecutionMode"><option>内容审核Agent</option><option>使用项目默认AI</option><option>指定AI模型</option></select></label>

          <h3 class="wide">步骤7：审核规则</h3>
          <label class="checkline"><input name="reviewTopic" type="checkbox" checked /> 选题需要人工审核</label>
          <label class="checkline"><input name="reviewMaterial" type="checkbox" checked /> 素材需要人工审核</label>
          <label class="checkline"><input name="reviewContent" type="checkbox" checked /> 成品需要人工审核</label>
          <label>超时策略<select name="reviewTimeoutPolicy"><option>提醒管理员</option><option>继续等待</option><option>自动通过</option><option>终止本次运行</option></select></label>

          <h3 class="wide">步骤8：发布规则</h3>
          <label>发布方式<select name="publishMode"><option>等待人工发布</option><option>保存系统待发布区</option><option>保存平台草稿</option><option>定时发布</option><option>立即发布</option></select></label>
          <label class="checkline"><input name="allowAutoPublish" type="checkbox" /> 已接入真实发布 API 后允许自动发布</label>

          <h3 class="wide">步骤9：异常处理</h3>
          <label class="checkline"><input name="autoRetry" type="checkbox" checked /> 失败后自动重试</label>
          <label>最大重试次数<input name="maxRetries" type="number" min="0" value="1" /></label>
          <label>重试间隔（分钟）<input name="retryIntervalMinutes" type="number" min="1" value="10" /></label>
          <label class="checkline"><input name="notifyAdmin" type="checkbox" checked /> 失败后通知管理员</label>

          <div class="button-row wide"><button class="primary" type="submit">${editingWorkflow ? "保存工作流修改" : "确认并创建模板"}</button>${editingWorkflow ? `<button class="secondary" type="button" data-cancel-workflow-edit>取消编辑</button>` : ""}</div>
        </form>
      </section>
      <section class="card stack">
        <h2>标准流程</h2>
        <div class="node-list">
          ${["选题配置", "选题审核", "素材整理", "素材审核", "成品生成", "成品审核", "发布任务", "数据采集", "AI复盘"].map((name, i) => `<div class="node-row"><span class="tag">${i + 1}</span><strong>${name}</strong></div>`).join("")}
        </div>
        <p class="muted">素材审核未通过时，不会进入成品生成；平台未接真实发布 API 时，只会生成草稿或人工发布任务。</p>
      </section>
    </div>
    <section class="table-card" style="margin-top:14px">
      <h2>工作流模板</h2>
      <table class="table">
        <thead><tr><th>名称</th><th>平台</th><th>模式</th><th>状态</th><th>最近结果</th><th>操作</th></tr></thead>
        <tbody>${workflows.length ? workflows.map(workflowRow).join("") : `<tr><td colspan="6" class="empty">还没有工作流。</td></tr>`}</tbody>
      </table>
    </section>
    <section class="table-card" style="margin-top:14px">
      <h2>运行记录与异常任务</h2>
      <table class="table">
        <thead><tr><th>类型</th><th>对象</th><th>状态</th><th>当前节点/原因</th><th>时间</th></tr></thead>
        <tbody>
          ${runs.slice(0, 8).map((run) => `<tr><td>运行</td><td>${esc(run.workflowId)}</td><td>${esc(run.status)}</td><td>${esc(run.currentNode || run.summary || "")}</td><td>${esc(formatDateTime(run.createdAt))}</td></tr>`).join("")}
          ${exceptions.slice(0, 8).map((ex) => `<tr><td>异常</td><td>${esc(ex.workflowId)}</td><td>${esc(ex.status)}</td><td>${esc(ex.node)}：${esc(ex.error)}</td><td>${esc(formatDateTime(ex.createdAt))}</td></tr>`).join("")}
          ${!runs.length && !exceptions.length ? `<tr><td colspan="5" class="empty">暂无运行记录和异常。</td></tr>` : ""}
        </tbody>
      </table>
    </section>
    <div id="jobProgress"></div>
  `;

  const workflowForm = root.querySelector("#workflowForm");
  const accountInputs = [...workflowForm.querySelectorAll('input[name="platformAccountIds"]')];
  const platformInputs = [...workflowForm.querySelectorAll('input[name="targetPlatforms"]')];
  const characterSelector = createWorkflowCharacterSelector({
    projectId: project.id,
    accountInputs,
    select: workflowForm.querySelector("[data-workflow-character]"),
    status: workflowForm.querySelector("[data-workflow-character-status]"),
    retry: workflowForm.querySelector("[data-workflow-character-retry]"),
    initialCharacterId: editDefaults.characterId
  });
  accountInputs.forEach((input) => input.addEventListener("change", () => {
    characterSelector.clearSelection();
    syncCharacterWorkflowPlatforms(accountInputs, platformInputs, platformAccounts);
    characterSelector.refresh().catch(() => {});
  }));
  syncCharacterWorkflowPlatforms(accountInputs, platformInputs, platformAccounts);
  if (accountInputs.filter((input) => input.checked).length === 1) characterSelector.refresh().catch(() => {});
  const m3Toggle = workflowForm.querySelector("[data-m3-enabled]");
  const m3Controls = [...workflowForm.querySelectorAll("[data-m3-settings] input, [data-m3-settings] select")];
  const syncM3Controls = () => {
    const enabled = Boolean(m3Toggle?.checked);
    m3Controls.forEach((control) => { control.disabled = !enabled; });
    let selectionChanged = false;
    accountInputs.forEach((input) => {
      const unavailable = enabled && input.dataset.m3Operable !== "true";
      input.closest("label").hidden = unavailable;
      input.disabled = unavailable;
      if (unavailable && input.checked) {
        input.checked = false;
        selectionChanged = true;
      }
    });
    if (selectionChanged) {
      characterSelector.clearSelection();
      syncCharacterWorkflowPlatforms(accountInputs, platformInputs, platformAccounts);
      characterSelector.refresh().catch(() => {});
    }
  };
  m3Toggle?.addEventListener("change", syncM3Controls);
  syncM3Controls();

  workflowForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (m3Toggle?.checked) {
      if (selectedAccountIds(accountInputs).length !== 1) {
        alert("启用短视频分镜时，请只选择一个项目账号。");
        return;
      }
      if (!m3AccountIds.has(selectedAccountIds(accountInputs)[0])) {
        alert("当前用户无权操作该项目账号。");
        return;
      }
      if (!workflowForm.querySelector("[data-workflow-character]")?.value) {
        alert("启用短视频分镜时，请选择该账号当前可用的主角色。");
        return;
      }
    }
    const formData = new FormData(form);
    const fullPayload = workflowPayloadFromFormData(formData);
    const data = editingWorkflow ? workflowCharacterPatchPayload(fullPayload) : fullPayload;
    try {
      const response = editingWorkflow
        ? await api.patch(`/api/projects/${project.id}/workflows/${editingWorkflow.id}`, data)
        : await api.post(`/api/projects/${project.id}/workflows`, data);
      if (editingWorkflow) {
        const index = state.workflows.findIndex((item) => item.id === editingWorkflow.id);
        if (index >= 0) state.workflows[index] = response.item;
      } else {
        state.workflows.unshift(response.item);
      }
      form.reset();
      renderWorkflows(root);
    } catch (error) {
      alert(`${editingWorkflow ? "保存" : "创建"}失败：${error.message}`);
    }
  });

  root.querySelectorAll("[data-run]").forEach((btn) => btn.addEventListener("click", () => runWorkflow(btn.dataset.run, root)));
  root.querySelectorAll("[data-edit-workflow]").forEach((btn) => btn.addEventListener("click", () => {
    renderWorkflows(root, { editingWorkflowId: btn.dataset.editWorkflow });
  }));
  root.querySelector("[data-cancel-workflow-edit]")?.addEventListener("click", () => renderWorkflows(root));
}

function workflowRow(item) {
  const statusClass = item.status === "已完成" ? "green" : item.status === "失败" ? "red" : item.status === "等待素材审核" ? "gold" : "gold";
  return `
    <tr>
      <td><strong>${esc(item.name)}</strong><br /><span class="small muted">${esc(item.purpose || item.type || "日常内容运营")}</span></td>
      <td>${esc((item.platformAccounts || []).map((account) => `${account.platform}/${account.contentType || DEFAULT_CONTENT_TYPES[account.platform] || "内容"}`).join("、") || (item.targetPlatforms || []).join("、"))}</td>
      <td>${esc(item.runMode || "半自动")}</td>
      <td><span class="tag ${statusClass}">${esc(item.status)}</span></td>
      <td>${esc(item.auditSummary || "未运行")}</td>
      <td><div class="button-row"><button class="secondary" type="button" data-edit-workflow="${esc(item.id)}">编辑角色</button><button class="secondary" type="button" data-run="${esc(item.id)}">立即运行/继续</button></div></td>
    </tr>
  `;
}

async function runWorkflow(workflowId, root) {
  const progressEl = root.querySelector("#jobProgress");
  try {
    const response = await api.post(`/api/workflows/${workflowId}/run`, {});
    progressEl.innerHTML = `<p class="muted">任务已排队，进度：0/0</p>`;
    const job = await pollJob(response.jobId, {
      onProgress: (job) => {
        progressEl.innerHTML = `<p class="muted">第 ${job.progress.done}/${job.progress.total} 个节点处理中，状态：${esc(job.status)}</p>`;
      },
      timeoutMs: 180000
    });
    if (job.status === "成功") {
      progressEl.innerHTML = `<p class="tag green">完成：${esc(job.result?.runId || "结果已写入运行记录")}。如状态为等待素材审核，请到审核中心通过素材后再继续运行。</p>`;
    } else {
      progressEl.innerHTML = `<p class="tag red">失败：${esc(job.error || "未知错误")}</p>`;
    }
  } catch (error) {
    progressEl.innerHTML = `<p class="tag red">运行失败：${esc(error.message)}</p>`;
  }
}
