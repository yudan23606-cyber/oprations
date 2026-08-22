const { config } = require("./config");
const { id, readDatabase, transaction, writeDatabase } = require("./db");
const { goalHint } = require("./goals-catalog");
const { executeModel } = require("./ai/modelExecutor");
const { sanitizeUsage, totalTokenUsage } = require("./ai/executionLog");

// 从生成上下文里取出本阶段短期目标（项目上选的）+ 对应的 steering 提示。
function goalOf(input) {
  const context = input || {};
  return context.goal || context.project?.shortTermGoal || "";
}

function goalDirective(input) {
  const goal = goalOf(input);
  if (!goal) return "";
  const hint = goalHint(goal);
  return `本阶段运营目标：${goal}${hint ? `（${hint}）` : ""}。请让全部产出都服务这个目标——选题角度、钩子和转化引导都要围绕它。`;
}

// 找素材 → 出内容：写文案时把项目的知识库资料 + 可用素材清单一起喂给模型，
// 让内容基于真实资料，而不是凭空编。
function materialsFor(input) {
  const projectId = input?.project?.id;
  if (!projectId) return { knowledge: [], assets: [] };
  const db = readDatabase();
  const knowledge = db.knowledgeBase
    .filter((item) => item.projectId === projectId && item.status !== "停用")
    .slice(0, 12)
    .map((item) => ({ category: item.category, title: item.title, content: item.content }));
  const assets = db.assets
    .filter((item) => item.projectId === projectId)
    .slice(0, 20)
    .map((item) => ({ title: item.title, type: item.assetType, usageRight: item.usageRight }));
  return { knowledge, assets };
}

// 复盘时把"当前目标 + 可选目标"喂给模型，让它给出方向级建议（保持/调整）。
function retroDirective(input) {
  const goal = goalOf(input);
  if (!goal) return "";
  const opts = Array.isArray(input?.goalOptions) ? input.goalOptions : [];
  return `当前阶段目标：${goal}。可选目标：${opts.join("、") || goal}。请结合数据判断该「保持」还是「调整」到更合适的目标，并在 goalSuggestion 里给出 recommendedGoal（只能从可选目标里选）和一句理由。`;
}

const REQUEST_TIMEOUT_MS = 60 * 1000;
const MAX_OUTPUT_TOKENS = 2000;
const DEFAULT_ESTIMATED_UNIT_COST = 0.01;

function routeFor(taskType) {
  const db = readDatabase();
  const settings = db.settings || {};
  const activeProvider = settings.activeProvider || config.aiProvider || "mock";
  const realMode = isRealMode(settings);
  const route = db.modelRoutes.find((item) => item.taskType === taskType && item.status === "启用")
    || db.modelRoutes.find((item) => item.status === "启用")
    || { taskType, modelName: "mock-model", provider: "mock", unitCost: 0.01 };

  if (realMode && activeProvider !== "mock") {
    return {
      ...route,
      provider: activeProvider,
      modelName: route.provider && route.provider !== "mock" ? route.modelName : defaultModelForProvider(activeProvider)
    };
  }
  return route;
}

async function runModel(options) {
  if (options?.db && options?.context && typeof options?.invoke === "function") {
    return runResolvedModel(options);
  }

  const { projectId, taskType, input } = options;
  const result = await buildModelResult({ taskType, input });

  transaction((db) => {
    db.aiCostLogs.unshift(costLogFromResult(projectId, result));
  });

  return result;
}

async function runResolvedModel({
  db, context, request, auditRequest, invoke, now, persistDatabase = writeDatabase, onSuccessfulAttempt
}) {
  db.aiCostLogs ||= [];
  return executeModel({
    db,
    context,
    request,
    auditRequest,
    invoke,
    now,
    onSuccessfulAttempt,
    persistAttempt: async (_attemptDb, log, attempt) => {
      if (attempt?.providerResponseCompleted === true) {
        db.aiCostLogs.unshift(costLogFromExecutionLog(log, attempt, request));
      }
      await persistDatabase(db);
    }
  });
}

function costLogFromExecutionLog(log, attempt = {}, request = {}) {
  const reportedTokens = totalTokenUsage(log.tokenUsage);
  const reportedCost = safeNonNegativeNumber(log.cost);
  const hasReportedAccounting = reportedCost !== null || Boolean(
    log.tokenUsage
    && typeof log.tokenUsage === "object"
    && Object.keys(log.tokenUsage).length
  );
  const usageStatus = hasReportedAccounting ? "reported" : "unreported";
  const tokens = reportedTokens;
  const estimatedTokens = tokens === null
    ? attempt.estimatedTokens ?? estimateTokens(request?.prompt)
    : null;
  const estimatedCost = reportedCost === null
    ? attempt.estimatedCost ?? costForTokens(tokens ?? estimatedTokens, attempt.unitCost)
    : null;
  const pricingStatus = reportedCost !== null
    ? "reported"
    : estimatedCost !== null
      ? "estimated"
      : "unreported";
  return {
    id: id("cost"),
    invocationId: log.invocationId || "",
    parentInvocationId: log.parentInvocationId || "",
    rootInvocationId: log.rootInvocationId || log.invocationId || "",
    projectId: log.projectId || "",
    taskType: log.taskType || "",
    modelName: log.modelName || "",
    provider: log.provider || "",
    tokens,
    cost: reportedCost,
    usageStatus,
    pricingStatus,
    estimatedTokens,
    estimatedCost,
    createdAt: log.createdAt || new Date().toISOString()
  };
}

function safeNonNegativeNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function costForTokens(tokens, unitCost) {
  if (!Number.isFinite(tokens) || tokens < 0 || !Number.isFinite(unitCost) || unitCost < 0) return null;
  return Number(((tokens / 1000) * unitCost).toFixed(4));
}

function providerResponseFromResult(result) {
  if (result.usage?.usageStatus === "unreported") {
    return {
      output: result.output,
      usageStatus: "unreported",
      pricingStatus: result.usage.pricingStatus,
      estimatedTokens: result.usage.estimatedTokens,
      estimatedCost: result.usage.estimatedCost
    };
  }
  const reportedTokens = Object.hasOwn(result.usage || {}, "reportedTokens")
    ? result.usage.reportedTokens
    : result.usage?.tokens;
  const reportedCost = Object.hasOwn(result.usage || {}, "reportedCost")
    ? result.usage.reportedCost
    : result.usage?.cost;
  return {
    output: result.output,
    usage: {
      ...(Number.isFinite(reportedTokens)
        ? { tokens: reportedTokens, total_tokens: reportedTokens }
        : {}),
      ...(Number.isFinite(reportedCost) ? { cost: reportedCost } : {})
    },
    ...(Number.isFinite(reportedCost) ? { cost: reportedCost } : {}),
    ...(result.usage?.pricingStatus ? { pricingStatus: result.usage.pricingStatus } : {}),
    ...(Number.isFinite(result.usage?.estimatedTokens)
      ? { estimatedTokens: result.usage.estimatedTokens }
      : {}),
    ...(Number.isFinite(result.usage?.estimatedCost)
      ? { estimatedCost: result.usage.estimatedCost }
      : {})
  };
}

async function buildModelResult({
  taskType, input, systemContext, userPrompt, parameters, model,
  parseOutput = true, providerTransport
}) {
  const route = model
    ? {
        ...routeFor(taskType),
        ...model,
        taskType,
        modelName: model.modelName,
        provider: model.provider,
        unitCost: model.unitCost
      }
    : routeFor(taskType);
  const providerStatus = providerRuntimeStatus(route.provider);
  const prompt = typeof input === "string" ? input : JSON.stringify(input);
  const estimatedTokens = estimateTokens(prompt);
  let output;
  let runtime = providerStatus;
  let actualTokens = null;
  let actualCost = null;
  let source = "mock";

  if (providerStatus.mode === "real-ready" || providerTransport?.fetchImpl) {
    // 真实模式下调用失败不再静默回退 Mock：直接抛错，由调用方（job）标记失败。
    const real = await callRealModel({
      route,
      taskType,
      input,
      systemContext,
      userPrompt,
      parameters,
      parseOutput,
      ...(providerTransport || {})
    });
    output = real.output;
    actualTokens = totalTokenUsage(real.usage);
    actualCost = safeNonNegativeNumber(real.cost) ?? safeNonNegativeNumber(real.usage?.cost);
    runtime = { ...providerStatus, message: "已调用真实模型" };
    source = "real";
  } else {
    output = mockOutput(taskType, input);
  }

  const liveUnitCost = safeNonNegativeNumber(route.unitCost);
  const estimatedUnitCost = liveUnitCost ?? DEFAULT_ESTIMATED_UNIT_COST;
  const reportedCost = actualCost ?? costForTokens(actualTokens, liveUnitCost);
  const usageStatus = source === "real" && actualTokens === null && reportedCost === null
    ? "unreported"
    : "reported";
  const estimatedCost = reportedCost === null
    ? costForTokens(actualTokens ?? estimatedTokens, estimatedUnitCost)
    : null;
  const pricingStatus = source !== "real" || reportedCost !== null
    ? "reported"
    : estimatedCost !== null
      ? "estimated"
      : "unreported";
  const tokens = actualTokens ?? estimatedTokens;
  const cost = reportedCost ?? (source === "real" && liveUnitCost === null ? null : estimatedCost);

  return {
    source,
    route: {
      taskType: route.taskType,
      modelName: route.modelName,
      provider: route.provider,
      policy: route.policy,
      runtime
    },
    usage: {
      tokens,
      cost,
      usageStatus,
      pricingStatus,
      reportedTokens: usageStatus === "reported" ? (source === "real" ? actualTokens : tokens) : null,
      reportedCost: usageStatus === "reported" ? (source === "real" ? reportedCost : reportedCost ?? cost) : null,
      estimatedTokens: source === "real" && actualTokens === null ? estimatedTokens : null,
      estimatedCost: source === "real" && reportedCost === null ? estimatedCost : null
    },
    output
  };
}

async function callRealModel({
  route,
  taskType,
  input,
  systemContext,
  userPrompt,
  parameters,
  parseOutput = true,
  fetchImpl = fetch,
  providerApiKey,
  providerBaseUrl
}) {
  const provider = route.provider || "mock";
  const apiKey = providerApiKey || keyForProvider(provider);
  const baseUrl = providerBaseUrl || baseUrlForProvider(provider);
  if (!apiKey) throw new Error(`${provider} API Key 未配置`);
  if (!baseUrl) throw new Error(`${provider} Base URL 未配置`);

  const safeParameters = gatewayParameters(taskType, parameters);
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), safeParameters.timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: route.modelName || defaultModelForProvider(provider),
        temperature: safeParameters.temperature,
        max_tokens: safeParameters.maxTokens,
        messages: [
          { role: "system", content: systemContext || systemPromptForTask(taskType) },
          { role: "user", content: typeof userPrompt === "string" ? userPrompt : userPromptForTask(taskType, input) }
        ],
        response_format: { type: "json_object" }
      }),
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`${provider} 模型调用超时（超过 ${safeParameters.timeoutMs / 1000} 秒）`);
    }
    throw error;
  } finally {
    clearTimeout(timeoutHandle);
  }

  const decodedPayload = await response.json().catch(() => ({}));
  const payload = decodedPayload && typeof decodedPayload === "object" && !Array.isArray(decodedPayload)
    ? decodedPayload
    : {};
  if (!response.ok) {
    const error = new Error(payload.error?.message || `${response.status} ${response.statusText}`);
    if (Number.isInteger(response.status) && response.status >= 400 && response.status <= 599) {
      error.statusCode = response.status;
    }
    throw error;
  }
  const content = payload.choices?.[0]?.message?.content;
  if (!content) {
    throw completedProviderResponseError(
      new Error("模型没有返回内容"),
      { route, input, usage: payload.usage, cost: payload.cost }
    );
  }
  const boundedContent = String(content).slice(0, 12000);
  if (!parseOutput) {
    return { output: boundedContent, usage: payload.usage, cost: safeNonNegativeNumber(payload.cost) };
  }
  try {
    return {
      output: parseJsonObject(boundedContent),
      usage: payload.usage,
      cost: safeNonNegativeNumber(payload.cost)
    };
  } catch (error) {
    throw completedProviderResponseError(error, {
      route,
      input,
      usage: payload.usage,
      cost: payload.cost
    });
  }
}

function completedProviderResponseError(error, { route, input, usage, cost }) {
  const safeUsage = sanitizeUsage(usage);
  const reportedTokens = totalTokenUsage(safeUsage);
  const unitCost = safeNonNegativeNumber(route?.unitCost);
  const reportedCost = safeNonNegativeNumber(cost)
    ?? safeNonNegativeNumber(safeUsage.cost)
    ?? costForTokens(reportedTokens, unitCost);
  const estimatedTokens = reportedTokens === null
    ? estimateTokens(typeof input === "string" ? input : JSON.stringify(input))
    : null;
  const estimatedCost = reportedCost === null
    ? costForTokens(reportedTokens ?? estimatedTokens, unitCost ?? DEFAULT_ESTIMATED_UNIT_COST)
    : null;
  const hasReportedUsage = Object.keys(safeUsage).length > 0;
  const pricingStatus = reportedCost !== null
    ? "reported"
    : estimatedCost !== null
      ? "estimated"
      : "unreported";
  const attemptResponse = {
    ...(hasReportedUsage ? { usage: safeUsage } : {}),
    ...(reportedCost !== null ? { cost: reportedCost } : {}),
    ...(!hasReportedUsage && reportedCost === null ? { usageStatus: "unreported" } : {}),
    pricingStatus,
    ...(estimatedTokens !== null ? { estimatedTokens } : {}),
    ...(estimatedCost !== null ? { estimatedCost } : {})
  };
  Object.defineProperties(error, {
    recordModelAttempt: { value: true, enumerable: false, writable: true, configurable: true },
    attemptResponse: { value: attemptResponse, enumerable: false, writable: true, configurable: true },
    executedModel: { value: route, enumerable: false, writable: true, configurable: true }
  });
  return error;
}

function gatewayParameters(taskType, parameters = {}) {
  const supplied = parameters && typeof parameters === "object" ? parameters : {};
  const defaultTemperature = taskType === "风险审核" ? 0.2 : 0.75;
  const temperature = Number.isFinite(supplied.temperature)
    && supplied.temperature >= 0 && supplied.temperature <= 2
    ? supplied.temperature
    : defaultTemperature;
  const maxTokens = Number.isInteger(supplied.maxTokens) && supplied.maxTokens > 0
    ? Math.min(supplied.maxTokens, 16000)
    : MAX_OUTPUT_TOKENS;
  const timeoutMs = Number.isInteger(supplied.timeoutMs) && supplied.timeoutMs >= 1000
    ? Math.min(supplied.timeoutMs, 120000)
    : REQUEST_TIMEOUT_MS;
  return { temperature, maxTokens, timeoutMs };
}

function systemPromptForTask(taskType) {
  if (taskType === "选题生成") {
    return "你是资深增长运营选题策划。只输出 JSON，不要输出 Markdown。JSON 格式：{\"topics\":[{\"title\":\"\",\"targetUser\":\"\",\"goal\":\"\",\"platform\":\"\",\"painPoint\":\"\",\"hook\":\"\",\"cta\":\"\",\"priority\":\"高|中|低\",\"status\":\"备选\"}]}。";
  }
  if (taskType === "风险审核") {
    return "你是内容合规审核员。只输出 JSON。JSON 格式：{\"riskLevel\":\"低风险|中风险|高风险\",\"summary\":\"\",\"suggestions\":[\"\"]}。";
  }
  if (taskType === "素材整理") {
    return "你是运营素材整理Agent。只输出 JSON。JSON 格式：{\"key_points\":[],\"facts\":[],\"data\":[],\"cases\":[],\"quotes\":[],\"knowledge_base_items\":[],\"image_assets\":[],\"brand_assets\":[],\"risk_rules\":[],\"forbidden_expressions\":[],\"sources\":[],\"missing_information\":[]}。只整理给定资料，不得编造事实、价格、案例或承诺。";
  }
  if (taskType === "知识整理") {
    return "你是知识库整理Agent。只输出 JSON。JSON 格式：{\"items\":[{\"title\":\"\",\"category\":\"项目介绍|产品服务|价格体系|用户画像|服务流程|常见问题|风险规则|案例资料|内容禁区\",\"knowledgeType\":\"事实|规则|价格|流程|FAQ|案例|风险|禁止表达|品牌语气|产品说明\",\"question\":\"\",\"answer\":\"\",\"summary\":\"\",\"keywords\":[\"\"],\"tags\":[\"\"],\"riskLevel\":\"低|中|高\",\"importance\":\"低|中|高\",\"sourceLocation\":\"\"}],\"duplicates\":[],\"conflicts\":[],\"missing_information\":[]}。禁止创造原资料中不存在的价格、退款规则、案例和服务承诺。";
  }
  if (taskType === "数据复盘") {
    return "你是运营数据分析师。只输出 JSON。JSON 格式：{\"summary\":\"\",\"nextTopics\":[\"\"],\"stopDoing\":[\"\"],\"goalSuggestion\":{\"action\":\"保持|调整\",\"recommendedGoal\":\"\",\"reason\":\"\"}}。goalSuggestion 用于判断下阶段运营方向该保持还是调整；recommendedGoal 必须从用户给出的可选目标里选，reason 用一句话说明依据。";
  }
  return "你是多平台内容运营 AI。只输出 JSON。JSON 格式：{\"title\":\"\",\"body\":\"\",\"script\":\"\",\"coverPrompt\":\"\",\"assetSuggestion\":\"\"}。只依据提供的知识库资料，不要编造价格、承诺或案例；assetSuggestion 从「可用素材」清单里点名一个最该配的素材，没有合适的就留空。";
}

function userPromptForTask(taskType, input) {
  if (typeof input === "string") return input;
  const context = input || {};
  if (taskType === "选题生成") {
    return [
      goalDirective(context),
      "请基于以下项目资料生成可运营选题，不能使用绝对承诺或违规表达。",
      JSON.stringify(context, null, 2)
    ].filter(Boolean).join("\n\n");
  }
  if (taskType === "文案生成") {
    const materials = materialsFor(context);
    return [
      goalDirective(context),
      `请基于以下项目、选题、已审核素材包、知识库资料和可用素材生成接近发布状态的成品草稿。目标平台：${context.platform || "未指定"}；内容类型：${context.contentType || "未指定"}。只使用提供的资料，不要编造价格、承诺或案例；不同平台和内容类型要做表达适配，不要原样复制。`,
      JSON.stringify({ ...context, 知识库: materials.knowledge, 可用素材: materials.assets }, null, 2)
    ].filter(Boolean).join("\n\n");
  }
  if (taskType === "素材整理") {
    const materials = materialsFor(context);
    return [
      "请围绕选题整理一个成品生成前可审核的素材包。输出必须可供人工确认事实、案例、风险和缺失信息。",
      JSON.stringify({ ...context, 正式知识库: materials.knowledge, 可用素材: materials.assets }, null, 2)
    ].join("\n\n");
  }
  if (taskType === "知识整理") {
    return [
      "请把原始资料拆分成多条结构化知识卡片。必须保留可追溯来源；资料未说明时写“知识缺失 / 需要人工补充 / 原资料未明确说明”。",
      JSON.stringify(context, null, 2)
    ].join("\n\n");
  }
  if (taskType === "数据复盘") {
    return [
      retroDirective(context),
      "请基于以下数据做复盘，并判断下阶段运营方向该保持还是调整。",
      JSON.stringify(context, null, 2)
    ].filter(Boolean).join("\n\n");
  }
  return JSON.stringify(context, null, 2);
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {}
    }
    throw new Error("模型返回不是有效 JSON");
  }
}

function isRealMode(settings) {
  return settings.apiMode === "real" || settings.featureFlags?.realAiGateway;
}

function providerRuntimeStatus(provider = "mock") {
  const db = readDatabase();
  const settings = db.settings || {};
  const keyConfigured = isProviderKeyConfigured(provider);
  const realMode = isRealMode(settings);
  return {
    mode: realMode && keyConfigured && provider !== "mock" ? "real-ready" : "mock",
    keyConfigured,
    message: provider === "mock"
      ? "使用内置 Mock 模型"
      : keyConfigured
        ? "API Key 已通过环境变量配置，可接入真实模型调用"
        : "未检测到 API Key，自动回退 Mock"
  };
}

function keyForProvider(provider) {
  if (provider === "openai") return config.openaiApiKey;
  if (provider === "deepseek") return config.deepseekApiKey;
  if (provider === "doubao") return config.doubaoApiKey;
  return config.aiApiKey;
}

function baseUrlForProvider(provider) {
  const settings = readDatabase().settings || {};
  const configured = settings.providers?.[provider]?.baseUrl;
  if (configured) return configured;
  if (provider === "openai") return "https://api.openai.com/v1";
  if (provider === "deepseek") return "https://api.deepseek.com";
  if (provider === "doubao") return settings.providers?.doubao?.baseUrl || "";
  return "";
}

function defaultModelForProvider(provider) {
  if (provider === "openai") return config.openaiModel;
  if (provider === "deepseek") return config.deepseekModel;
  if (provider === "doubao") return config.doubaoModel;
  return "mock-model";
}

function isProviderKeyConfigured(provider) {
  if (provider === "openai") return Boolean(config.openaiApiKey);
  if (provider === "deepseek") return Boolean(config.deepseekApiKey);
  if (provider === "doubao") return Boolean(config.doubaoApiKey);
  if (provider === "mock") return true;
  return Boolean(config.aiApiKey);
}

function costLogFromResult(projectId, result) {
  const usageStatus = result.usage?.usageStatus === "unreported" ? "unreported" : "reported";
  const hasReportedTokens = Object.hasOwn(result.usage || {}, "reportedTokens");
  const hasReportedCost = Object.hasOwn(result.usage || {}, "reportedCost");
  const tokens = usageStatus === "reported"
    ? hasReportedTokens
      ? safeNonNegativeNumber(result.usage?.reportedTokens)
      : safeNonNegativeNumber(result.usage?.tokens)
    : null;
  const cost = usageStatus === "reported"
    ? hasReportedCost
      ? safeNonNegativeNumber(result.usage?.reportedCost)
      : safeNonNegativeNumber(result.usage?.cost)
    : null;
  const estimatedTokens = safeNonNegativeNumber(result.usage?.estimatedTokens)
    ?? (usageStatus === "unreported" ? safeNonNegativeNumber(result.usage?.tokens) : null);
  const estimatedCost = safeNonNegativeNumber(result.usage?.estimatedCost)
    ?? (usageStatus === "unreported" ? safeNonNegativeNumber(result.usage?.cost) : null);
  const pricingStatus = cost !== null
    ? "reported"
    : estimatedCost !== null
      ? "estimated"
      : "unreported";
  return {
    id: id("cost"),
    projectId,
    taskType: result.route.taskType,
    modelName: result.route.modelName,
    provider: result.route.provider,
    tokens,
    cost,
    usageStatus,
    pricingStatus,
    estimatedTokens,
    estimatedCost,
    createdAt: new Date().toISOString()
  };
}

function estimateTokens(text) {
  return Math.max(120, Math.ceil(String(text || "").length / 1.6));
}

// Mock 也按目标走一套钩子/引导，让「联动」在 Mock 下就能看出来。
const MOCK_GOAL_FLAVOR = {
  品牌曝光: { hook: "这件事 90% 的人都理解错了", cta: "转发给需要的朋友", priority: "中" },
  获取用户: { hook: "别只看价格，这 3 点更关键", cta: "关注我，后面还有干货", priority: "高" },
  获取线索: { hook: "免费整理了一份判断清单", cta: "评论「清单」或私信领取", priority: "高" },
  获取订单: { hook: "同样的需求，别人是这样解决的", cta: "点这里预约，本周还有名额", priority: "高" },
  入驻合作: { hook: "为什么越来越多机构选择和我们共建", cta: "渠道/机构合作，私信洽谈", priority: "中" },
  复购转介: { hook: "老客户专属：这次给你留了权益", cta: "带朋友一起来，双方都有礼", priority: "中" }
};

function mockFlavor(goal) {
  return MOCK_GOAL_FLAVOR[goal] || { hook: "别只看表面，这 3 点更关键", cta: "私信咨询，我们帮你梳理清楚", priority: "中" };
}

function mockOutput(taskType, input) {
  if (taskType === "选题生成") {
    const project = input?.project || {};
    const goal = goalOf(input) || project.stageFocus || project.businessGoal || "获取用户";
    const flavor = mockFlavor(goal);
    return {
      topics: [
        topicOutput(`${project.name || "项目"}用户最容易忽略的 3 个判断标准`, "正在比较方案的用户", goal, "小红书", "不知道如何判断服务是否靠谱", flavor.hook, flavor.cta, flavor.priority),
        topicOutput(`${project.name || "项目"}用户最常问的 5 个问题`, "首次接触用户", goal, "视频号", "担心踩坑，想先了解清楚", flavor.hook, flavor.cta, "中"),
        topicOutput(`一个真实案例看懂${project.name || "项目"}怎么落地`, "有明确需求用户", goal, "公众号", "缺少信任和案例证明", flavor.hook, flavor.cta, flavor.priority)
      ]
    };
  }
  if (taskType === "风险审核") {
    const text = typeof input === "string" ? input : JSON.stringify(input);
    const highRisk = /包过|保证录取|最低价|官方指定|内部渠道|百分百/.test(text);
    const mediumRisk = /价格|退款|定金|收费|优惠/.test(text);
    return {
      riskLevel: highRisk ? "高风险" : mediumRisk ? "中风险" : "低风险",
      summary: highRisk ? "存在绝对承诺或敏感宣传，需要退回修改。" : mediumRisk ? "涉及价格或服务规则，需要人工核对知识库。" : "未发现明显高风险表达。",
      suggestions: highRisk ? ["删除绝对化承诺", "改为可验证的服务说明"] : ["人工确认后再发布"]
    };
  }
  if (taskType === "素材整理") {
    const project = input?.project || {};
    const topic = input?.topic || {};
    const forbidden = String(project.forbiddenWords || "").split(/[、,，/]/).map((item) => item.trim()).filter(Boolean);
    return {
      key_points: [`围绕「${topic.title || "选题"}」解释用户关心的问题`, "优先引用项目正式知识库，不使用未经确认的价格或承诺"],
      facts: [project.description || "项目资料不足，需要补充"],
      data: [],
      cases: [],
      quotes: [],
      knowledge_base_items: (input?.knowledge || []).slice(0, 5).map((item) => ({ id: item.id, title: item.title, category: item.category })),
      image_assets: [],
      brand_assets: [],
      risk_rules: forbidden.map((word) => `避免使用：${word}`),
      forbidden_expressions: forbidden,
      sources: ["项目正式知识库", "工作流配置"],
      missing_information: ["如涉及价格、退款、承诺或案例，请人工补充正式资料"]
    };
  }
  if (taskType === "知识整理") {
    const raw = String(input?.rawText || input?.content || "");
    const chunks = raw.split(/\n{2,}|[。！？]\s*/).map((item) => item.trim()).filter(Boolean).slice(0, 8);
    const items = (chunks.length ? chunks : [raw.slice(0, 300) || "原资料为空"]).map((text, index) => {
      const highRisk = /价格|收费|退款|保证|承诺|赔付|违约|隐私|处罚/.test(text);
      return {
        title: text.slice(0, 28) || `知识卡片 ${index + 1}`,
        category: highRisk ? "风险规则" : "项目介绍",
        knowledgeType: highRisk ? "规则" : "事实",
        question: "",
        answer: text,
        summary: text.slice(0, 120),
        keywords: text.split(/[，、,.\s]/).filter(Boolean).slice(0, 6),
        tags: [],
        riskLevel: highRisk ? "高" : "低",
        importance: highRisk ? "高" : "中",
        sourceLocation: `段落 ${index + 1}`
      };
    });
    return { items, duplicates: [], conflicts: [], missing_information: [] };
  }
  if (taskType === "数据复盘") {
    const goal = goalOf(input) || input?.project?.shortTermGoal || "获取用户";
    const opts = Array.isArray(input?.goalOptions) ? input.goalOptions : [];
    return {
      summary: "建议优先复盘带来私信和线索的内容，而不是只看曝光。",
      nextTopics: ["真实案例拆解", "价格疑虑说明", "服务流程透明化"],
      stopDoing: ["空泛口号型内容", "没有转化引导的内容"],
      goalSuggestion: mockGoalSuggestion(goal, input?.snapshots || [], opts)
    };
  }
  const topic = input?.topic || {};
  const platform = input?.platform || "小红书";
  const contentType = input?.contentType || "图文文章";
  const goal = goalOf(input) || input?.project?.shortTermGoal || "获取用户";
  const flavor = mockFlavor(goal);
  const materials = materialsFor(input);
  const kb = materials.knowledge[0];
  const assetName = materials.assets[0]?.title || "";
  const title = topic.title ? `${platform}${contentType ? `/${contentType}` : ""}：${topic.title}` : "AI 生成内容草稿";
  const painPoint = topic.painPoint || "用户还没找到靠谱的判断标准";
  const hook = topic.hook || flavor.hook;
  const cta = topic.cta || flavor.cta;
  const grounding = kb ? `结合我们的《${kb.title}》：${String(kb.content).slice(0, 40)}…\n\n` : "";
  return {
    title,
    body: `${hook}\n\n很多人卡在：${painPoint}。\n\n${grounding}给你 3 步建议：先明确需求，再对比方案，最后核实服务细节。\n\n（本阶段目标：${goal}）${cta}`,
    script: `开头 3 秒：${hook}；中段拆解：${painPoint}；结尾引导：${cta}`,
    coverPrompt: `简洁专业封面，突出关键词“${topic.title || "痛点教育"}”，避免夸张承诺。`,
    assetSuggestion: assetName ? `建议配：${assetName}` : ""
  };
}

function topicOutput(title, targetUser, goal, platform, painPoint, hook, cta, priority) {
  return { title, targetUser, goal, platform, painPoint, hook, cta, priority, status: "备选" };
}

// Mock 的方向建议：按漏斗推进——上游有量但下游没转化，就建议往下一层走。
function mockGoalSuggestion(goal, snapshots, opts) {
  const sum = (key) => (snapshots || []).reduce((total, s) => total + Number(s.metrics?.[key] || 0), 0);
  const upstream = sum("visits") + sum("views");
  const leads = sum("leads");
  const orders = sum("orders");
  const canPick = (g) => !opts.length || opts.includes(g);
  if (goal === "获取用户" && upstream > 0 && leads === 0 && canPick("获取线索")) {
    return { action: "调整", recommendedGoal: "获取线索", reason: "已经有流量但还没留下线索，下一步把流量转成线索。" };
  }
  if (goal === "获取线索" && leads > 0 && orders === 0 && canPick("获取订单")) {
    return { action: "调整", recommendedGoal: "获取订单", reason: "线索在进来但还没成交，下一步重点推动转化下单。" };
  }
  if (goal === "获取订单" && orders > 0 && canPick("复购转介")) {
    return { action: "调整", recommendedGoal: "复购转介", reason: "已经有成交，下一步做复购和转介绍放大结果。" };
  }
  return { action: "保持", recommendedGoal: goal, reason: "当前方向数据仍在积累，建议先保持并继续观察。" };
}

module.exports = {
  buildModelResult,
  callRealModel,
  costLogFromResult,
  providerResponseFromResult,
  providerRuntimeStatus,
  routeFor,
  runModel,
  systemPromptForTask
};
