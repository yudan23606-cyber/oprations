const { buildModelResult, runModel } = require("./modelGateway");

const INACTIVE_STATUSES = new Set(["inactive", "disabled", "stopped", "停用", "已停用"]);

function invalidAccount(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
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
    if (INACTIVE_STATUSES.has(String(account.status || "").toLowerCase())) {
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
  persistDatabase
}) {
  if (!workflow?.id || !workflow?.projectId) throw new Error("Workflow identity is required");
  const invokeSelected = invoke || (async (model, request) => {
    const result = await buildModelResult({
      taskType: request.taskType,
      input: request.input,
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
  const result = await runModel({
    db,
    context: {
      projectId: workflow.projectId,
      accountId: accountId || "",
      workflowId: workflow.id,
      workflowRunId: workflowRunId || "",
      nodeKey,
      taskType,
      capability,
      nodeConfig: nodeConfigFor(workflow, nodeKey)
    },
    request: { taskType, input },
    invoke: invokeSelected,
    persistDatabase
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
  resolveWorkflowAccounts,
  validateWorkflowExecutionAccounts
};
