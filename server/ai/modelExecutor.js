const { resolveModelConfig } = require("./modelResolver");
const { executionLog } = require("./executionLog");
const { id } = require("../id");

async function executeModel({
  db, context, request, auditRequest, invoke, now = () => new Date(), persistAttempt, onSuccessfulAttempt
}) {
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
    let postResponseError = false;
    let providerResponseCompleted = false;
    let attemptedModel = selectedModel;
    try {
      response = await invoke(selectedModel, request, { invocationId });
      providerResponseCompleted = true;
      attemptedModel = response?.executedModel || selectedModel;
    } catch (error) {
      if (error?.stopModelExecution === true && error?.recordModelAttempt !== true) throw error;
      lastError = error;
      attemptError = error;
      response = error?.attemptResponse;
      providerResponseCompleted = Object.hasOwn(error || {}, "attemptResponse") && response !== undefined;
      attemptedModel = error?.executedModel || selectedModel;
    }

    const finishedAt = asDate(now());
    if (!attemptError && typeof onSuccessfulAttempt === "function") {
      const usageSnapshot = snapshotCharacterUsage(db);
      try {
        await onSuccessfulAttempt({ invocationId, model: attemptedModel, request, response, startedAt, finishedAt });
      } catch (error) {
        restoreCharacterUsage(db, usageSnapshot);
        lastError = error;
        attemptError = error;
        postResponseError = true;
      }
    }
    const requestForAudit = typeof auditRequest === "function"
      ? auditRequest(request)
      : auditRequest || request;
    const log = executionLog({
      invocationId,
      context,
      model: attemptedModel,
      configSource: resolved.source,
      request: requestForAudit,
      response,
      error: attemptError,
      startedAt,
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime())
    });
    db.aiExecutionLogs.push(log);
    logs.push(log);
    if (typeof persistAttempt === "function") {
      await persistAttempt(db, log, {
        providerResponseCompleted,
        estimatedTokens: safeNonNegativeNumber(response?.estimatedTokens),
        estimatedCost: safeNonNegativeNumber(response?.estimatedCost),
        unitCost: safeNonNegativeNumber(attemptedModel?.unitCost)
      });
    }

    if (postResponseError) {
      attemptError.invocationId = invocationId;
      attemptError.logs = logs;
      attemptError.executedModel = attemptedModel;
      throw attemptError;
    }

    if (attemptError?.stopModelExecution === true) {
      attemptError.invocationId = invocationId;
      attemptError.logs = logs;
      attemptError.executedModel = attemptedModel;
      attemptError.attemptResponse = response;
      throw attemptError;
    }

    if (!attemptError) {
      return {
        output: response?.output,
        usage: response?.usage,
        cost: response?.cost ?? response?.usage?.cost ?? log.cost,
        model: attemptedModel,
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

function safeNonNegativeNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function snapshotCharacterUsage(db) {
  const existed = Object.hasOwn(db, "characterUsageLogs");
  const value = db.characterUsageLogs;
  return {
    existed,
    value,
    entries: Array.isArray(value) ? value.slice() : null
  };
}

function restoreCharacterUsage(db, snapshot) {
  if (!snapshot.existed) {
    delete db.characterUsageLogs;
    return;
  }
  if (Array.isArray(snapshot.value)) {
    snapshot.value.splice(0, snapshot.value.length, ...snapshot.entries);
  }
  db.characterUsageLogs = snapshot.value;
}

module.exports = { executeModel };
