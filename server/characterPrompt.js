const { resolveCharacterAccess } = require("./characterAccess");
const { systemPromptForTask } = require("./modelGateway");
const crypto = require("node:crypto");

const INACTIVE_STATUSES = new Set(["inactive", "disabled", "stopped"]);

function contextText(value) {
  if (value === undefined || value === null || value === "") return "(none)";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function composeCharacterContext({
  knowledgeContext,
  platformRules,
  character,
  promptVersion,
  brandRules,
  task,
  outputFormat
}) {
  const sections = [
    ["Knowledge Context", knowledgeContext],
    ["Platform Rules", platformRules],
    ["Character Prompt", promptVersion?.prompt],
    ["Prohibited Expressions", character?.prohibitedExpressions || []],
    ["Brand Rules", brandRules],
    ["Task", task],
    ["Output Format", outputFormat]
  ];
  return sections
    .map(([label, value]) => `## ${label}\n${contextText(value)}`)
    .join("\n\n");
}

function selectedAccountId(workflow, accountId) {
  const ids = Array.isArray(workflow?.platformAccountIds)
    ? [...new Set(workflow.platformAccountIds.filter(Boolean))]
    : [];
  if (ids.length !== 1) throw invalidWorkflowCharacter("A character workflow requires exactly one selected consumer platform account");
  if (accountId && accountId !== ids[0]) {
    throw invalidWorkflowCharacter("Character execution account must match the selected consumer platform account");
  }
  return ids[0];
}

function validateWorkflowExecutionCharacter(db, workflow, accountId, now) {
  if (!workflow?.characterId) return null;
  if (!workflow.id || !workflow.projectId) throw new Error("Workflow identity is required");
  const consumerAccountId = selectedAccountId(workflow, accountId);
  return resolveCharacterAccess(db, {
    characterId: workflow.characterId,
    consumerProjectId: workflow.projectId,
    consumerAccountId,
    now
  });
}

function resolveWorkflowCharacterSelection(db, workflow, now) {
  if (!workflow?.characterId) {
    return { characterId: "", characterSnapshot: null };
  }
  const access = validateWorkflowExecutionCharacter(db, {
    ...workflow,
    id: workflow.id || "workflow-selection"
  }, "", now);
  return {
    characterId: access.character.id,
    characterSnapshot: {
      name: access.character.name,
      ownerAccountId: access.ownerAccount.id,
      promptVersionId: access.promptVersion.id
    }
  };
}

function invalidWorkflowCharacter(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function activeKnowledge(db, consumerProjectId) {
  return (Array.isArray(db?.knowledgeBase) ? db.knowledgeBase : [])
    .filter((item) => item.projectId === consumerProjectId
      && !INACTIVE_STATUSES.has(String(item.status || "").toLowerCase()))
    .map((item) => ({
      category: item.category || "",
      title: item.title || "",
      content: item.content || ""
    }));
}

function consumerProject(db, projectId) {
  const project = (Array.isArray(db?.projects) ? db.projects : [])
    .find((item) => item.id === projectId);
  if (!project) throw invalidWorkflowCharacter("Consumer project was not found");
  return project;
}

function safeTaskInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const {
    project: ignoredProject,
    knowledge: ignoredKnowledge,
    knowledgeContext: ignoredKnowledgeContext,
    brandRules: ignoredBrandRules,
    ...taskInput
  } = input;
  return taskInput;
}

const SAFE_TASK_FIELDS = new Set([
  "topic", "platform", "contentType", "materialPack", "nodeAiConfig", "materialConfig",
  "snapshots", "publishedContent", "note", "currentGoal", "goalOptions", "outputFormat",
  "prompt", "text"
]);

function consumerProjectInput(project) {
  return {
    id: project.id,
    name: project.name || "",
    type: project.type || "",
    description: project.description || "",
    targetUsers: project.targetUsers || "",
    businessGoal: project.businessGoal || "",
    businessGoals: project.businessGoals || [],
    stageFocus: project.stageFocus || "",
    brandTone: project.brandTone || "",
    forbiddenWords: project.forbiddenWords || "",
    shortTermGoal: project.shortTermGoal || ""
  };
}

function consumerSafeInput(db, workflow, access, input) {
  if (typeof input === "string") return input;
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const projected = Object.fromEntries(Object.entries(source)
    .filter(([key]) => SAFE_TASK_FIELDS.has(key))
    .map(([key, value]) => [key, structuredClone(value)]));
  const project = consumerProject(db, workflow.projectId);
  return {
    ...projected,
    project: consumerProjectInput(project),
    knowledge: activeKnowledge(db, workflow.projectId),
    platformAccount: structuredClone(access.consumerAccount),
    workflow: {
      id: workflow.id,
      projectId: workflow.projectId,
      purpose: workflow.purpose || "",
      materialConfig: structuredClone(workflow.materialConfig || {}),
      contentConfig: structuredClone(workflow.contentConfig || {})
    }
  };
}

function contextForExecution(db, workflow, accountId, nodeKey, taskType, input, access) {
  const project = consumerProject(db, workflow.projectId);
  return composeCharacterContext({
    knowledgeContext: activeKnowledge(db, workflow.projectId),
    platformRules: {
      platform: access.consumerAccount.platform || input?.platform || "",
      accountName: access.consumerAccount.accountName || "",
      contentType: input?.contentType || "",
      contentTypes: access.consumerAccount.contentTypes || []
    },
    character: access.character,
    promptVersion: access.promptVersion,
    brandRules: {
      brandTone: project.brandTone || "",
      forbiddenWords: project.forbiddenWords || "",
      businessGoal: project.businessGoal || "",
      businessGoals: project.businessGoals || []
    },
    task: {
      nodeKey,
      taskType,
      input: safeTaskInput(input)
    },
    outputFormat: input?.outputFormat || systemPromptForTask(taskType)
  });
}

function characterUsageLog(db, workflow, workflowRunId, accountId, nodeKey, access, invocationId, createdAt = new Date()) {
  const owner = (Array.isArray(db?.characters) ? db.characters : [])
    .find((item) => item.id === access.character.id);
  if (!owner) throw new Error("Character not found");
  const identity = JSON.stringify({
    characterId: access.character.id,
    promptVersionId: access.promptVersion.id,
    workflowId: workflow.id,
    workflowRunId: workflowRunId || "",
    accountId,
    nodeKey,
    invocationId: invocationId || ""
  });
  return {
    id: `character_usage_${crypto.createHash("sha256").update(identity).digest("hex").slice(0, 24)}`,
    invocationId: invocationId || "",
    characterId: access.character.id,
    promptVersionId: access.promptVersion.id,
    ownerProjectId: owner.projectId,
    ownerAccountId: access.ownerAccount.id,
    consumerProjectId: workflow.projectId,
    consumerAccountId: accountId,
    workflowId: workflow.id,
    workflowRunId: workflowRunId || "",
    nodeKey,
    grantId: access.grant?.id || "",
    snapshot: {
      schemaVersion: 1,
      characterId: access.character.id,
      promptVersionId: access.promptVersion.id,
      ownerAccountId: access.ownerAccount.id,
      hasVisualIdentity: Boolean(access.character.visualIdentity
        && Object.keys(access.character.visualIdentity).length),
      hasVoiceConfig: Boolean(access.character.voiceConfig
        && Object.keys(access.character.voiceConfig).length),
      prohibitedExpressionCount: Array.isArray(access.character.prohibitedExpressions)
        ? access.character.prohibitedExpressions.length
        : 0
    },
    createdAt: (createdAt instanceof Date ? createdAt : new Date(createdAt)).toISOString()
  };
}

module.exports = {
  characterUsageLog,
  composeCharacterContext,
  consumerSafeInput,
  contextForExecution,
  resolveWorkflowCharacterSelection,
  validateWorkflowExecutionCharacter
};
