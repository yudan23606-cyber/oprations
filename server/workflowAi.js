const { buildModelResult, runModel } = require("./modelGateway");
const { readDatabase, writeDatabase } = require("./db");
const { isInactiveStatus } = require("./lifecycle");
const {
  characterUsageLog,
  consumerSafeInput,
  contextForExecution,
  validateWorkflowExecutionCharacter
} = require("./characterPrompt");

function invalidAccount(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function refreshExecutionDatabase(db, loadDatabase, mergeCollections = [
  "aiExecutionLogs", "aiCostLogs", "characterUsageLogs"
]) {
  if (!db || typeof db !== "object") throw new Error("Current database is required");
  const current = typeof loadDatabase === "function" ? loadDatabase() : db;
  if (!current || typeof current !== "object" || typeof current.then === "function") {
    throw new Error("Current database is required");
  }
  if (current === db) return db;
  const refreshed = structuredClone(current);
  for (const collection of mergeCollections) {
    refreshed[collection] ||= [];
    const knownIds = new Set(refreshed[collection].map((item) => item?.id).filter(Boolean));
    for (const item of Array.isArray(db[collection]) ? db[collection] : []) {
      if (!item?.id || knownIds.has(item.id)) continue;
      refreshed[collection].push(structuredClone(item));
      knownIds.add(item.id);
    }
  }
  for (const key of Object.keys(db)) delete db[key];
  Object.assign(db, refreshed);
  return db;
}

function resolveWorkflowAccounts(db, projectId, platformAccountIds, legacySnapshots = []) {
  const accounts = Array.isArray(db?.platformAccounts) ? db.platformAccounts : [];
  const hasStableIds = Array.isArray(platformAccountIds);
  const ids = hasStableIds
    ? [...new Set(platformAccountIds.filter(Boolean))]
    : [...new Set((Array.isArray(legacySnapshots) ? legacySnapshots : []).map((item) => item?.accountId).filter(Boolean))];

  for (const accountId of ids) {
    const account = accounts.find((item) => item.id === accountId && item.projectId === projectId);
    if (!account) throw invalidAccount(`Platform account ${accountId} was not found in project ${projectId}`);
    if (isInactiveStatus(account.status)) {
      throw invalidAccount(`Platform account ${accountId} is inactive`);
    }
  }

  if (!hasStableIds) {
    return { platformAccountIds: ids, platformAccounts: legacySnapshots };
  }

  const snapshots = ids.map((accountId) => {
    const account = accounts.find((item) => item.id === accountId && item.projectId === projectId);
    return { ...account, accountId: account.id };
  });
  return { platformAccountIds: ids, platformAccounts: snapshots };
}

function nodeConfigFor(workflow, nodeKey) {
  const config = workflow?.nodeAiConfig?.[nodeKey] || {};
  return {
    ...config,
    primaryModelId: config.primaryModelId || config.modelId || ""
  };
}

function validateWorkflowExecutionAccounts(db, workflow) {
  if (!workflow?.id || !workflow?.projectId) throw new Error("Workflow identity is required");
  return resolveWorkflowAccounts(
    db,
    workflow.projectId,
    Array.isArray(workflow.platformAccountIds) ? workflow.platformAccountIds : undefined,
    Array.isArray(workflow.platformAccounts) ? workflow.platformAccounts : []
  );
}

async function executeWorkflowNode({
  db,
  workflow,
  workflowRunId,
  accountId,
  nodeKey,
  taskType,
  capability,
  input,
  invoke,
  persistDatabase,
  loadDatabase
}) {
  if (!workflow?.id || !workflow?.projectId) throw new Error("Workflow identity is required");
  const effectivePersistDatabase = typeof persistDatabase === "function"
    ? persistDatabase
    : writeDatabase;
  const effectiveLoadDatabase = typeof loadDatabase === "function"
    ? loadDatabase
    : typeof persistDatabase === "function"
      ? () => db
      : readDatabase;
  const refreshCharacterState = () => {
    return refreshExecutionDatabase(db, effectiveLoadDatabase);
  };
  const persistExecutionDatabase = async () => {
    if (workflow.characterId) refreshCharacterState();
    await effectivePersistDatabase(db);
  };
  const invokeSelected = invoke || (async (model, request) => {
    const result = await buildModelResult({
      taskType: request.taskType,
      input: request.input,
      systemContext: request.systemContext,
      model
    });
    return {
      output: result.output,
      usage: {
        tokens: result.usage?.tokens || 0,
        total_tokens: result.usage?.tokens || 0
      },
      cost: result.usage?.cost || 0,
      source: result.source,
      route: result.route
    };
  });
  const initialCharacterAccess = workflow.characterId
    ? validateWorkflowExecutionCharacter(refreshCharacterState(), workflow, accountId)
    : null;
  const executionAccountId = initialCharacterAccess?.consumerAccount.id || accountId || "";
  let successfulCharacterAccess = null;
  const invokeAttempt = workflow.characterId
    ? async (model, request) => {
        let access;
        try {
          access = validateWorkflowExecutionCharacter(
            refreshCharacterState(),
            workflow,
            executionAccountId
          );
        } catch (error) {
          error.stopModelExecution = true;
          throw error;
        }
        const safeInput = consumerSafeInput(db, workflow, access, input);
        const response = await invokeSelected(model, {
          ...request,
          input: safeInput,
          systemContext: contextForExecution(
            db,
            workflow,
            executionAccountId,
            nodeKey,
            taskType,
            safeInput,
            access
          )
        });
        successfulCharacterAccess = access;
        return response;
      }
    : invokeSelected;
  const result = await runModel({
    db,
    context: {
      projectId: workflow.projectId,
      accountId: executionAccountId,
      workflowId: workflow.id,
      workflowRunId: workflowRunId || "",
      nodeKey,
      taskType,
      capability,
      nodeConfig: nodeConfigFor(workflow, nodeKey)
    },
    request: { taskType, input },
    invoke: invokeAttempt,
    onSuccessfulAttempt: workflow.characterId
      ? ({ invocationId }) => {
          const usage = characterUsageLog(
            db,
            workflow,
            workflowRunId,
            executionAccountId,
            nodeKey,
            successfulCharacterAccess,
            invocationId
          );
          db.characterUsageLogs ||= [];
          if (!db.characterUsageLogs.some((item) => item.id === usage.id)) {
            db.characterUsageLogs.push(usage);
          }
        }
      : undefined,
    persistDatabase: persistExecutionDatabase
  });
  return {
    ...result,
    source: result.model?.provider === "mock" ? "mock" : "real",
    route: {
      taskType,
      modelName: result.model?.modelName || "",
      provider: result.model?.provider || ""
    }
  };
}

module.exports = {
  executeWorkflowNode,
  nodeConfigFor,
  refreshExecutionDatabase,
  resolveWorkflowAccounts,
  validateWorkflowExecutionAccounts
};
