const { buildModelResult, providerResponseFromResult } = require("./modelGateway");

function normalizeProviderResponse(response) {
  if (response && typeof response === "object" && Object.hasOwn(response, "output")) return response;
  return { output: response };
}

function safeNumericUsage(value, insideUsageBranch = false, depth = 0) {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > 6) return {};
  const projected = {};
  for (const [key, nested] of Object.entries(value).slice(0, 50)) {
    const safeBranch = insideUsageBranch || /token|cost/i.test(key);
    if (Number.isFinite(nested) && nested >= 0) {
      if (safeBranch) projected[key] = nested;
      continue;
    }
    const safeNested = safeNumericUsage(nested, safeBranch, depth + 1);
    if (Object.keys(safeNested).length) projected[key] = safeNested;
  }
  return projected;
}

function safeAttemptResponse(response) {
  const usage = safeNumericUsage(response?.usage);
  return {
    ...(Object.keys(usage).length ? { usage } : {}),
    ...(Number.isFinite(response?.cost) && response.cost >= 0 ? { cost: response.cost } : {}),
    ...(response?.usageStatus === "unreported" ? { usageStatus: "unreported" } : {}),
    ...(Number.isFinite(response?.estimatedTokens) && response.estimatedTokens >= 0
      ? { estimatedTokens: response.estimatedTokens }
      : {}),
    ...(Number.isFinite(response?.estimatedCost) && response.estimatedCost >= 0
      ? { estimatedCost: response.estimatedCost }
      : {})
  };
}

function attachAttemptMetadata(error, response, executedModel) {
  const attemptError = error && typeof error === "object" ? error : new Error(String(error));
  Object.defineProperties(attemptError, {
    recordModelAttempt: { value: true, enumerable: false, writable: true, configurable: true },
    attemptResponse: {
      value: safeAttemptResponse(response),
      enumerable: false,
      writable: true,
      configurable: true
    },
    executedModel: { value: executedModel, enumerable: false, writable: true, configurable: true }
  });
  return attemptError;
}

async function invokeLiveProvider(invokeProvider, liveModel, request, metadata, liveState) {
  try {
    const response = normalizeProviderResponse(await invokeProvider(
      liveModel,
      request,
      metadata,
      liveState
    ));
    response.executedModel = liveModel;
    return response;
  } catch (error) {
    if (!error || typeof error !== "object") throw error;
    if (!error.executedModel) Object.defineProperty(error, "executedModel", {
      value: liveModel,
      enumerable: false,
      writable: true,
      configurable: true
    });
    throw error;
  }
}

function malformedJsonError(nodeType, response, executedModel) {
  const error = new Error(`${nodeType} returned malformed JSON`);
  error.code = "MALFORMED_STORYBOARD_JSON";
  error.stopModelExecution = true;
  attachAttemptMetadata(error, response, executedModel);
  Object.defineProperties(error, {
    malformedOutput: {
      value: response?.output,
      enumerable: false,
      writable: true,
      configurable: true
    }
  });
  return error;
}

function parseProviderOutput(response, nodeType, executedModel) {
  if (typeof response.output !== "string") return response.output;
  try {
    return JSON.parse(response.output);
  } catch {
    throw malformedJsonError(nodeType, response, executedModel);
  }
}

function validateProviderOutput(response, nodeType, executedModel, validationContext, validateOutput) {
  const parsed = parseProviderOutput(response, nodeType, executedModel);
  try {
    return validateOutput(nodeType, parsed, validationContext);
  } catch (error) {
    const validationError = new Error(`${nodeType} provider output failed schema validation`);
    validationError.code = "INVALID_STORYBOARD_OUTPUT";
    if (Number.isInteger(error?.statusCode)) validationError.statusCode = error.statusCode;
    throw attachAttemptMetadata(validationError, response, executedModel);
  }
}

function repairSource(value) {
  const text = String(value || "").slice(0, 12000);
  if (/\b(?:sk|pk|rk)-[a-z0-9_-]{8,}\b/i.test(text)
    || /\bbearer\s+\S+/i.test(text)
    || /\b[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/i.test(text)
    || /\bgh[pousr]_[a-z0-9_]{20,}\b/i.test(text)
    || /\bxox[baprs]-[a-z0-9-]{10,}\b/i.test(text)
    || /\bAKIA[0-9A-Z]{16}\b/.test(text)
    || /(?:^|[\s"'])(?:[a-z]:[\\/]|[/\\]{1,2}|\.\.[\\/])[^\s"'<>]*/i.test(text)) {
    throw new Error("Malformed JSON contains a sensitive token or path and cannot be repaired");
  }
  return text;
}

function createStoryboardProvider({ nodeType, customInvoker, structuredMockOutput, providerTransport }) {
  if (typeof customInvoker === "function") return customInvoker;
  return async (model, providerRequest, _metadata, liveState) => {
    if (model.provider === "mock") {
      return {
        output: structuredMockOutput(liveState, nodeType),
        usage: { tokens: 1, total_tokens: 1 },
        cost: 0
      };
    }
    const result = await buildModelResult({
      taskType: nodeType,
      input: providerRequest.userPrompt,
      systemContext: providerRequest.systemPrompt,
      userPrompt: providerRequest.userPrompt,
      parameters: providerRequest.parameters,
      model,
      parseOutput: false,
      providerTransport
    });
    return providerResponseFromResult(result);
  };
}

module.exports = {
  createStoryboardProvider,
  invokeLiveProvider,
  malformedJsonError,
  normalizeProviderResponse,
  parseProviderOutput,
  repairSource,
  validateProviderOutput
};
