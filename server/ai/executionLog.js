const crypto = require("node:crypto");
const { id } = require("../id");
const { isSensitiveKey } = require("../sanitize");

const MAX_SNAPSHOT_STRING_LENGTH = 8000;
const SAFE_ERROR_CODES = new Set([
  "MALFORMED_STORYBOARD_JSON", "INVALID_STORYBOARD_OUTPUT",
  "ETIMEDOUT", "ABORT_ERR", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"
]);

function sanitizeExecutionSnapshot(value) {
  if (typeof value === "string") return value.slice(0, MAX_SNAPSHOT_STRING_LENGTH);
  if (Array.isArray(value)) return value.map(sanitizeExecutionSnapshot);
  if (value instanceof Date) return value.toISOString();
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isSensitiveKey(key))
      .map(([key, nested]) => [key, sanitizeExecutionSnapshot(nested)])
  );
}

function promptHash(request) {
  const source = typeof request?.prompt === "string"
    ? request.prompt
    : JSON.stringify(sanitizeExecutionSnapshot(request));
  return crypto.createHash("sha256").update(source || "").digest("hex");
}

function executionLog({ invocationId, context, model, configSource, request, response, error, startedAt, durationMs }) {
  const usage = response?.usage;
  const totalTokens = totalTokenUsage(usage);
  const unitCost = Number.isFinite(model.unitCost) && model.unitCost >= 0 ? model.unitCost : null;
  const derivedCost = Number.isFinite(totalTokens) && unitCost !== null
    ? Number(((totalTokens / 1000) * unitCost).toFixed(4))
    : null;

  return {
    id: id("ai_exec"),
    invocationId: invocationId || "",
    parentInvocationId: context.parentInvocationId || "",
    rootInvocationId: context.rootInvocationId || context.parentInvocationId || invocationId || "",
    projectId: context.projectId || "",
    accountId: context.accountId || "",
    workflowId: context.workflowId || "",
    workflowRunId: context.workflowRunId || "",
    nodeKey: context.nodeKey || "",
    taskType: context.taskType || "",
    capability: context.capability || "",
    provider: model.provider || "",
    modelId: model.id || "",
    modelName: model.modelName || "",
    configSource,
    promptHash: promptHash(request),
    inputSnapshot: sanitizeExecutionSnapshot(request),
    outputSnapshot: error ? null : sanitizeExecutionSnapshot(response?.output),
    tokenUsage: usage ? sanitizeUsage(usage) : null,
    cost: response?.cost ?? usage?.cost ?? derivedCost,
    durationMs,
    status: error ? "failed" : "success",
    error: error ? sanitizeError(error) : null,
    createdAt: startedAt.toISOString()
  };
}

function sanitizeUsage(usage) {
  return safeUsageSnapshot(usage);
}

function safeUsageSnapshot(value, insideUsageBranch = false, depth = 0) {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 6) return {};
  const snapshot = {};
  for (const [key, nested] of Object.entries(value).slice(0, 50)) {
    const safeBranch = insideUsageBranch || /token|cost/i.test(key);
    if (Number.isFinite(nested) && nested >= 0) {
      if (safeBranch) snapshot[key] = nested;
      continue;
    }
    const safeNested = safeUsageSnapshot(nested, safeBranch, depth + 1);
    if (Object.keys(safeNested).length) snapshot[key] = safeNested;
  }
  return snapshot;
}

function totalTokenUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  for (const direct of [usage.total_tokens, usage.tokens]) {
    if (Number.isFinite(direct) && direct >= 0) return direct;
  }
  for (const [first, second] of [
    [usage.prompt_tokens, usage.completion_tokens],
    [usage.input_tokens, usage.output_tokens]
  ]) {
    const validFirst = Number.isFinite(first) && first >= 0;
    const validSecond = Number.isFinite(second) && second >= 0;
    if (validFirst || validSecond) {
      return (validFirst ? first : 0) + (validSecond ? second : 0);
    }
  }
  return null;
}

function sanitizeError(error) {
  const statusCode = safeErrorStatus(error?.statusCode ?? error?.status);
  const rawCode = typeof error?.code === "string" && SAFE_ERROR_CODES.has(error.code)
    ? error.code
    : "";
  const rawMessage = typeof error?.message === "string" ? error.message : "";
  const invalidResponse = rawCode === "MALFORMED_STORYBOARD_JSON"
    || rawCode === "INVALID_STORYBOARD_OUTPUT"
    || rawMessage === "模型返回不是有效 JSON";
  const timeout = rawCode === "ETIMEDOUT" || rawCode === "ABORT_ERR" || /调用超时/.test(rawMessage);
  const rateLimited = statusCode === 429;
  const authentication = statusCode === 401 || statusCode === 403;
  const category = invalidResponse ? "invalid_response"
    : timeout ? "timeout"
      : rateLimited ? "rate_limit"
        : authentication ? "authentication"
          : "provider_error";
  const code = rawCode || {
    invalid_response: "INVALID_MODEL_RESPONSE",
    timeout: "AI_PROVIDER_TIMEOUT",
    rate_limit: "AI_PROVIDER_RATE_LIMIT",
    authentication: "AI_PROVIDER_AUTHENTICATION_FAILED",
    provider_error: "AI_PROVIDER_ERROR"
  }[category];
  const message = rawMessage === "模型返回不是有效 JSON"
    ? rawMessage
    : {
      invalid_response: "AI provider returned an invalid response",
      timeout: "AI provider request timed out",
      rate_limit: "AI provider rate limit was reached",
      authentication: "AI provider authentication failed",
      provider_error: "AI provider request failed"
    }[category];
  return {
    name: "Error",
    category,
    code,
    statusCode,
    message
  };
}

function safeErrorStatus(value) {
  const status = Number(value);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
}

module.exports = {
  executionLog,
  promptHash,
  sanitizeExecutionSnapshot,
  sanitizeUsage,
  totalTokenUsage
};
