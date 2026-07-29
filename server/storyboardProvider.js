const { buildModelResult } = require("./modelGateway");

function normalizeProviderResponse(response) {
  if (response && typeof response === "object" && Object.hasOwn(response, "output")) return response;
  return { output: response };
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
  error.recordModelAttempt = true;
  Object.defineProperties(error, {
    malformedOutput: { value: response?.output, enumerable: false, writable: true },
    attemptResponse: { value: response, enumerable: false, writable: true },
    executedModel: { value: executedModel, enumerable: false, writable: true }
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
    return {
      output: result.output,
      usage: {
        tokens: result.usage?.tokens || 0,
        total_tokens: result.usage?.tokens || 0
      },
      cost: result.usage?.cost || 0
    };
  };
}

module.exports = {
  createStoryboardProvider,
  invokeLiveProvider,
  malformedJsonError,
  normalizeProviderResponse,
  parseProviderOutput,
  repairSource
};
