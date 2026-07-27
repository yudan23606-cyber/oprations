const { id } = require("./id");
const { resolveCharacterAccess } = require("./characterAccess");
const { isSensitiveKey } = require("./sanitize");
const { systemPromptForTask } = require("./modelGateway");

const INACTIVE_STATUSES = new Set(["inactive", "disabled", "stopped"]);
const SNAPSHOT_BLOCKED_KEY = /(prompt|credential|path|location|bytes|buffer|file|content)/i;
const VISUAL_IDENTITY_FIELDS = [
  "appearance", "clothing", "colors", "scenePreferences", "cameraPreferences", "negativePrompts"
];
const VOICE_CONFIG_FIELDS = ["provider", "voiceId", "style", "speed", "pitch", "emotion"];
const WINDOWS_ABSOLUTE_PATH = /^[a-z]:[\\/]/i;
const POSIX_ABSOLUTE_PATH = /^\//;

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

function pathLike(value) {
  if (typeof value !== "string") return false;
  return WINDOWS_ABSOLUTE_PATH.test(value)
    || POSIX_ABSOLUTE_PATH.test(value)
    || /^file:\/\//i.test(value)
    || /^[^\s]+[\\/][^\s]+$/.test(value)
    || /^[^\\/]+\.[a-z0-9]{1,12}$/i.test(value)
    || /^\.[a-z0-9_-]+$/i.test(value);
}

function blockedSnapshotKey(key) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  return isSensitiveKey(key)
    || SNAPSHOT_BLOCKED_KEY.test(key)
    || normalized.includes("secret")
    || normalized.includes("credential")
    || normalized.includes("password")
    || normalized.includes("authorization")
    || normalized.includes("token")
    || normalized.endsWith("key");
}

function sanitizeRoleSnapshotValue(value, key = "") {
  if (value === undefined || value === null) return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return undefined;
  if (value && typeof value === "object"
    && value.type === "Buffer"
    && Array.isArray(value.data)) return undefined;
  if (blockedSnapshotKey(key)) return undefined;
  if (pathLike(value)) return undefined;
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeRoleSnapshotValue(item))
      .filter((item) => item !== undefined);
  }
  if (typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .map(([nestedKey, nested]) => [nestedKey, sanitizeRoleSnapshotValue(nested, nestedKey)])
    .filter(([, nested]) => nested !== undefined));
}

function allowedFields(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(fields
    .filter((field) => Object.hasOwn(value, field))
    .map((field) => [field, value[field]]));
}

function characterUsageLog(db, workflow, workflowRunId, accountId, nodeKey, access, createdAt = new Date()) {
  const owner = (Array.isArray(db?.characters) ? db.characters : [])
    .find((item) => item.id === access.character.id);
  if (!owner) throw new Error("Character not found");
  return {
    id: id("character_usage"),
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
    snapshot: sanitizeRoleSnapshotValue({
      characterName: access.character.name,
      type: access.character.type,
      visualIdentity: allowedFields(access.character.visualIdentity, VISUAL_IDENTITY_FIELDS),
      voiceConfig: allowedFields(access.character.voiceConfig, VOICE_CONFIG_FIELDS),
      prohibitedExpressions: access.character.prohibitedExpressions || []
    }),
    createdAt: (createdAt instanceof Date ? createdAt : new Date(createdAt)).toISOString()
  };
}

module.exports = {
  characterUsageLog,
  composeCharacterContext,
  contextForExecution,
  resolveWorkflowCharacterSelection,
  validateWorkflowExecutionCharacter
};
