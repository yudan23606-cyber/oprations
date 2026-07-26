const { resolveModelConfig } = require("./modelResolver");
const { executionLog } = require("./executionLog");

async function executeModel({ db, context, request, invoke, now = () => new Date() }) {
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
    const startedAt = asDate(now());
    try {
      const response = await invoke(selectedModel, request);
      const finishedAt = asDate(now());
      const log = executionLog({
        context,
        model: selectedModel,
        configSource: resolved.source,
        request,
        response,
        startedAt,
        durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime())
      });
      db.aiExecutionLogs.push(log);
      logs.push(log);
      return {
        output: response?.output,
        usage: response?.usage,
        cost: response?.cost ?? response?.usage?.cost ?? log.cost,
        model: selectedModel,
        logs
      };
    } catch (error) {
      lastError = error;
      const finishedAt = asDate(now());
      const log = executionLog({
        context,
        model: selectedModel,
        configSource: resolved.source,
        request,
        error,
        startedAt,
        durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime())
      });
      db.aiExecutionLogs.push(log);
      logs.push(log);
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
