const { resolveModelConfig } = require("./modelResolver");
const { executionLog } = require("./executionLog");
const { id } = require("../id");

async function executeModel({ db, context, request, invoke, now = () => new Date(), persistAttempt, onSuccessfulAttempt }) {
  if (!db || typeof db !== "object") throw new Error("AI model execution requires a database");
  if (typeof invoke !== "function") throw new Error("AI model execution requires an invoke function");

  const resolved = resolveModelConfig(db, context);
  const primaryAttempts = resolved.parameters.retryCount + 1;
  const sequence = Array.from({ length: primaryAttempts }, () => resolved.primaryModel);
  if (resolved.fallbackModel) sequence.push(resolved.fallbackModel);
  db.aiExecutionLogs ||= [];

  const logs = [];
  let lastError;
  for (const selectedModel of sequence) {
    const invocationId = id("ai_invocation");
    const startedAt = asDate(now());
    let response;
    let attemptError;
    try {
      response = await invoke(selectedModel, request, { invocationId });
    } catch (error) {
      if (error?.stopModelExecution === true) throw error;
      lastError = error;
      attemptError = error;
    }

    const finishedAt = asDate(now());
    if (!attemptError && typeof onSuccessfulAttempt === "function") {
      await onSuccessfulAttempt({ invocationId, model: selectedModel, request, response, startedAt, finishedAt });
    }
    const log = executionLog({
      invocationId,
      context,
      model: selectedModel,
      configSource: resolved.source,
      request,
      response,
      error: attemptError,
      startedAt,
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime())
    });
    db.aiExecutionLogs.push(log);
    logs.push(log);
    if (typeof persistAttempt === "function") await persistAttempt(db, log);

    if (!attemptError) {
      return {
        output: response?.output,
        usage: response?.usage,
        cost: response?.cost ?? response?.usage?.cost ?? log.cost,
        model: selectedModel,
        invocationId,
        logs
      };
    }
  }

  const failure = new Error("All model attempts failed", { cause: lastError });
  failure.logs = logs;
  throw failure;
}

function asDate(value) {
  return value instanceof Date ? value : new Date(value);
}

module.exports = { executeModel };
