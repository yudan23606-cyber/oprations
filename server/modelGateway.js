const { config } = require("./config");
const { id, readDatabase, transaction } = require("./db");

const REQUEST_TIMEOUT_MS = 60 * 1000;
const MAX_OUTPUT_TOKENS = 2000;

function routeFor(taskType) {
  const db = readDatabase();
  const settings = db.settings || {};
  const activeProvider = config.aiProvider !== "mock" ? config.aiProvider : settings.activeProvider || "mock";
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

async function runModel({ projectId, taskType, input }) {
  const result = await buildModelResult({ taskType, input });

  transaction((db) => {
    db.aiCostLogs.unshift(costLogFromResult(projectId, result));
  });

  return result;
}

async function buildModelResult({ taskType, input }) {
  const route = routeFor(taskType);
  const providerStatus = providerRuntimeStatus(route.provider);
  const prompt = typeof input === "string" ? input : JSON.stringify(input);
  const estimatedTokens = estimateTokens(prompt);
  let output;
  let runtime = providerStatus;
  let actualTokens = null;
  let source = "mock";

  if (providerStatus.mode === "real-ready") {
    // 真实模式下调用失败不再静默回退 Mock：直接抛错，由调用方（job）标记失败。
    const real = await callRealModel({ route, taskType, input });
    output = real.output;
    actualTokens = real.usage?.total_tokens ?? null;
    runtime = { ...providerStatus, message: "已调用真实模型" };
    source = "real";
  } else {
    output = mockOutput(taskType, input);
  }

  const tokens = actualTokens ?? estimatedTokens;
  const cost = Number(((tokens / 1000) * Number(route.unitCost || 0.01)).toFixed(4));

  return {
    source,
    route: {
      taskType: route.taskType,
      modelName: route.modelName,
      provider: route.provider,
      policy: route.policy,
      runtime
    },
    usage: { tokens, cost },
    output
  };
}

async function callRealModel({ route, taskType, input }) {
  const provider = route.provider || "mock";
  const apiKey = keyForProvider(provider);
  const baseUrl = baseUrlForProvider(provider);
  if (!apiKey) throw new Error(`${provider} API Key 未配置`);
  if (!baseUrl) throw new Error(`${provider} Base URL 未配置`);

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: route.modelName || defaultModelForProvider(provider),
        temperature: taskType === "风险审核" ? 0.2 : 0.75,
        max_tokens: MAX_OUTPUT_TOKENS,
        messages: [
          { role: "system", content: systemPromptForTask(taskType) },
          { role: "user", content: userPromptForTask(taskType, input) }
        ],
        response_format: { type: "json_object" }
      }),
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`${provider} 模型调用超时（超过 ${REQUEST_TIMEOUT_MS / 1000} 秒）`);
    }
    throw error;
  } finally {
    clearTimeout(timeoutHandle);
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error?.message || `${response.status} ${response.statusText}`);
  }
  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new Error("模型没有返回内容");
  return { output: parseJsonObject(content), usage: payload.usage };
}

function systemPromptForTask(taskType) {
  if (taskType === "选题生成") {
    return "你是资深增长运营选题策划。只输出 JSON，不要输出 Markdown。JSON 格式：{\"topics\":[{\"title\":\"\",\"targetUser\":\"\",\"goal\":\"\",\"platform\":\"\",\"painPoint\":\"\",\"hook\":\"\",\"cta\":\"\",\"priority\":\"高|中|低\",\"status\":\"备选\"}]}。";
  }
  if (taskType === "风险审核") {
    return "你是内容合规审核员。只输出 JSON。JSON 格式：{\"riskLevel\":\"低风险|中风险|高风险\",\"summary\":\"\",\"suggestions\":[\"\"]}。";
  }
  if (taskType === "数据复盘") {
    return "你是运营数据分析师。只输出 JSON。JSON 格式：{\"summary\":\"\",\"nextTopics\":[\"\"],\"stopDoing\":[\"\"]}。";
  }
  return "你是多平台内容运营 AI。只输出 JSON。JSON 格式：{\"title\":\"\",\"body\":\"\",\"script\":\"\",\"coverPrompt\":\"\"}。";
}

function userPromptForTask(taskType, input) {
  if (typeof input === "string") return input;
  const context = input || {};
  if (taskType === "选题生成") {
    return [
      "请基于以下项目资料生成 3 个可运营选题，不能使用绝对承诺或违规表达。",
      JSON.stringify(context, null, 2)
    ].join("\n\n");
  }
  if (taskType === "文案生成") {
    return [
      "请基于以下项目、知识库和选题生成可进入审核的内容草稿。",
      JSON.stringify(context, null, 2)
    ].join("\n\n");
  }
  return JSON.stringify(context, null, 2);
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error("模型返回不是有效 JSON");
  }
}

function isRealMode(settings) {
  return settings.apiMode === "real" || settings.featureFlags?.realAiGateway || config.aiProvider !== "mock";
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
  return {
    id: id("cost"),
    projectId,
    taskType: result.route.taskType,
    modelName: result.route.modelName,
    provider: result.route.provider,
    tokens: result.usage.tokens,
    cost: result.usage.cost,
    createdAt: new Date().toISOString()
  };
}

function estimateTokens(text) {
  return Math.max(120, Math.ceil(String(text || "").length / 1.6));
}

function mockOutput(taskType, input) {
  if (taskType === "选题生成") {
    const project = input?.project || {};
    const focus = project.stageFocus || project.businessGoal || "咨询";
    return {
      topics: [
        topicOutput(`${project.name || "项目"}用户最容易忽略的 3 个判断标准`, "正在比较方案的用户", focus, "小红书", "不知道如何判断服务是否靠谱", "别只看价格，这 3 点更关键", "私信领取判断清单", "高"),
        topicOutput(`${project.name || "项目"}用户最常问的 5 个问题`, "首次咨询用户", "咨询", "视频号", "担心踩坑，想先了解流程", "你问得最多的问题，我们一次讲清楚", "评论问题获取初步建议", "中"),
        topicOutput(`一个真实案例看懂${project.name || "项目"}怎么落地`, "有明确需求用户", "成交/订单", "公众号", "缺少信任和案例证明", "同样的需求，别人是这样解决的", "预约一次初步沟通", "高")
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
  if (taskType === "数据复盘") {
    return {
      summary: "建议优先复盘带来私信和线索的内容，而不是只看曝光。",
      nextTopics: ["真实案例拆解", "价格疑虑说明", "服务流程透明化"],
      stopDoing: ["空泛口号型内容", "没有转化引导的内容"]
    };
  }
  const topic = input?.topic || {};
  const platform = input?.platform || "小红书";
  const title = topic.title ? `${platform}：${topic.title}` : "AI 生成内容草稿";
  const painPoint = topic.painPoint || "用户还没找到靠谱的判断标准";
  const hook = topic.hook || "别只看表面，这 3 点更关键";
  const cta = topic.cta || "私信咨询，我们帮你梳理清楚";
  return {
    title,
    body: `${hook}\n\n很多人卡在：${painPoint}。\n\n结合项目知识库，给你 3 步建议：先明确需求，再对比方案，最后核实服务细节。\n\n${cta}`,
    script: `开头 3 秒：${hook}；中段拆解：${painPoint}；结尾引导：${cta}`,
    coverPrompt: `简洁专业封面，突出关键词“${topic.title || "痛点教育"}”，避免夸张承诺。`
  };
}

function topicOutput(title, targetUser, goal, platform, painPoint, hook, cta, priority) {
  return { title, targetUser, goal, platform, painPoint, hook, cta, priority, status: "备选" };
}

module.exports = { buildModelResult, costLogFromResult, providerRuntimeStatus, routeFor, runModel };
