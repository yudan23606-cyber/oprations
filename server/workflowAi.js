const crypto = require("node:crypto");

const { buildModelResult, providerResponseFromResult, runModel } = require("./modelGateway");
const { readDatabase, writeDatabase } = require("./db");
const { isEnabledStatus, isInactiveStatus, isUsableProject } = require("./lifecycle");
const { canAccessProject, canOperatePlatformAccount } = require("./permissions");
const { validateModelSelection, validateProductionModelSelection } = require("./ai/modelCatalog");
const { resolveModelConfig } = require("./ai/modelResolver");
const { getStoryboardReviewPolicy } = require("./storyboardPolicy");
const {
  characterUsageLog,
  consumerSafeInput,
  contextForExecution,
  resolveWorkflowCharacterSelection,
  validateWorkflowExecutionCharacter
} = require("./characterPrompt");

const M3_WORKFLOW_NODE_SPECS = Object.freeze({
  video_script: "text_generation",
  storyboard_generate: "text_generation",
  shot_prompt_generate: "text_generation",
  shot_route: "text_generation",
  asset_rank: "text_generation",
  storyboard_review: "review"
});
const M3_WORKFLOW_NODES = Object.freeze(Object.keys(M3_WORKFLOW_NODE_SPECS));
const M3_WORKFLOW_RUN_JOB_TYPE = "m3.workflow.run";
const M3_JOB_TYPES = new Set([
  "video.script.generate",
  "video.storyboard.generate",
  "video.storyboard.review",
  "video.assets.plan",
  "video.shot.regenerate"
]);
const M3_MODEL_PARAMETER_FIELDS = Object.freeze([
  "temperature", "maxTokens", "timeoutMs", "retryCount"
]);

function invalidAccount(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function invalidM3(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function requiredM3Text(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw invalidM3(`${field} is required`);
  return normalized;
}

function activeM3Actor(db, actor) {
  const actorId = requiredM3Text(actor?.id, "actorId");
  const live = (Array.isArray(db?.users) ? db.users : [])
    .find((item) => item?.id === actorId);
  if (!live || !isEnabledStatus(live.status)) {
    throw invalidM3("M3 workflow actor is not active", 403);
  }
  return { id: live.id, role: live.role };
}

function validateM3WorkflowActorAccount(db, workflow, actor) {
  if (!workflow?.m3?.enabled) return null;
  const liveActor = activeM3Actor(db, actor);
  const projectId = requiredM3Text(workflow.projectId, "projectId");
  const accountId = requiredM3Text(workflow.m3.platformAccountId, "M3 platform account ID");
  if (!canOperatePlatformAccount(liveActor, projectId, accountId, db)) {
    throw invalidM3("M3 workflow actor lacks consumer account operator authority", 403);
  }
  return liveActor;
}

function normalizeM3Duration(value) {
  if (!Number.isInteger(value) || value < 15 || value > 180) {
    throw invalidM3("M3 target duration must be an integer from 15 through 180 seconds");
  }
  return value;
}

function normalizedM3ModelConfig(db, nodeType, value, { production = false } = {}) {
  if (value == null) value = {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw invalidM3(`M3 model configuration for ${nodeType} is invalid`);
  }
  const capability = M3_WORKFLOW_NODE_SPECS[nodeType];
  const primaryModelId = value.primaryModelId || value.modelId || "";
  const fallbackModelId = value.fallbackModelId || "";
  const validateSelection = production ? validateProductionModelSelection : validateModelSelection;
  try {
    if (primaryModelId) validateSelection(db, primaryModelId, capability);
    if (fallbackModelId) validateSelection(db, fallbackModelId, capability);
  } catch (error) {
    if (production && error.code === "MOCK_MODEL_NOT_ALLOWED") throw invalidM3(error.message);
    throw error;
  }
  const normalized = {};
  if (primaryModelId) normalized.primaryModelId = primaryModelId;
  if (fallbackModelId) normalized.fallbackModelId = fallbackModelId;
  for (const field of M3_MODEL_PARAMETER_FIELDS) {
    if (value[field] !== undefined) normalized[field] = value[field];
  }
  return normalized;
}

function normalizeM3ReviewOverride(db, projectId, accountId, value) {
  const accountPolicy = getStoryboardReviewPolicy(db, projectId, accountId).policy;
  if (value === undefined || value === null || value === "") return undefined;
  const override = requiredM3Text(value, "M3 review policy override");
  if (!["manual", "ai_auto"].includes(override)) {
    throw invalidM3("M3 review policy override is invalid");
  }
  if (accountPolicy === "manual" && override === "ai_auto") {
    throw invalidM3("M3 workflow cannot weaken the live account review policy");
  }
  return override;
}

function normalizeM3WorkflowConfiguration(db, workflow, { production = false } = {}) {
  if (!workflow || typeof workflow !== "object") throw invalidM3("Workflow identity is required");
  if (!Object.hasOwn(workflow, "m3")) return null;
  const config = workflow.m3;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw invalidM3("M3 workflow configuration is invalid");
  }
  if (config.enabled !== true) {
    if (production) {
      const nodeAiConfig = workflow.nodeAiConfig || {};
      for (const nodeType of M3_WORKFLOW_NODES) {
        normalizedM3ModelConfig(db, nodeType, nodeAiConfig[nodeType], { production: true });
      }
    }
    return { m3: { enabled: false } };
  }

  const projectId = requiredM3Text(workflow.projectId, "projectId");
  const project = (Array.isArray(db?.projects) ? db.projects : [])
    .find((item) => item?.id === projectId);
  if (!isUsableProject(project)) throw invalidM3("M3 consumer project is not active");
  const accountId = requiredM3Text(config.platformAccountId, "M3 platform account ID");
  const declaredAccountIds = Array.isArray(workflow.platformAccountIds)
    ? [...new Set(workflow.platformAccountIds.filter(Boolean))]
    : [];
  if (declaredAccountIds.length !== 1 || declaredAccountIds[0] !== accountId) {
    throw invalidM3("M3 workflow requires exactly one matching platform account");
  }
  const resolvedAccounts = resolveWorkflowAccounts(db, projectId, [accountId]);
  const account = resolvedAccounts.platformAccounts[0];
  const platform = requiredM3Text(account?.platform, "M3 platform account platform");
  const declaredPlatforms = Array.isArray(workflow.targetPlatforms)
    ? [...new Set(workflow.targetPlatforms.filter(Boolean))]
    : [];
  if (declaredPlatforms.length !== 1 || declaredPlatforms[0] !== platform) {
    throw invalidM3("M3 workflow target platform must exactly match the live account platform");
  }
  const characterId = requiredM3Text(config.primaryCharacterId, "M3 primary character ID");
  if (workflow.characterId && workflow.characterId !== characterId) {
    throw invalidM3("M3 primary character does not match the workflow character");
  }
  const characterSelection = resolveWorkflowCharacterSelection(db, {
    id: workflow.id || "m3-workflow",
    projectId,
    platformAccountIds: [accountId],
    targetPlatforms: [platform],
    characterId
  });
  const reviewPolicyOverride = normalizeM3ReviewOverride(
    db, projectId, accountId, config.reviewPolicyOverride
  );
  const nodeAiConfig = { ...(workflow.nodeAiConfig || {}) };
  for (const nodeType of M3_WORKFLOW_NODES) {
    nodeAiConfig[nodeType] = normalizedM3ModelConfig(db, nodeType, nodeAiConfig[nodeType], { production });
  }
  const m3 = {
    enabled: true,
    platformAccountId: accountId,
    primaryCharacterId: characterId,
    targetDurationSeconds: normalizeM3Duration(config.targetDurationSeconds)
  };
  if (reviewPolicyOverride !== undefined) m3.reviewPolicyOverride = reviewPolicyOverride;
  return {
    m3,
    platformAccountIds: [accountId],
    targetPlatforms: [platform],
    platformAccounts: resolvedAccounts.platformAccounts,
    characterId,
    characterSnapshot: characterSelection.characterSnapshot,
    nodeAiConfig
  };
}

function safeM3Identifier(value, field) {
  const normalized = requiredM3Text(value, field);
  if (!/^[a-z0-9_-]{1,200}$/i.test(normalized)) {
    throw invalidM3(`${field} is not a safe stable ID`);
  }
  return normalized;
}

function m3WorkflowSnapshotId(db, workflow) {
  const normalized = normalizeM3WorkflowConfiguration(db, workflow);
  if (!normalized?.m3?.enabled) throw invalidM3("M3 workflow is not enabled");
  const projectId = safeM3Identifier(workflow.projectId, "projectId");
  const accountId = safeM3Identifier(normalized.m3.platformAccountId, "M3 platform account ID");
  const effectiveReviewPolicy = normalized.m3.reviewPolicyOverride || getStoryboardReviewPolicy(
    db, projectId, accountId
  ).policy;
  const models = M3_WORKFLOW_NODES.map((nodeType) => {
    const resolution = resolveModelConfig(db, {
      projectId,
      accountId,
      workflowId: safeM3Identifier(workflow.id, "workflowId"),
      nodeKey: nodeType,
      taskType: nodeType,
      capability: M3_WORKFLOW_NODE_SPECS[nodeType],
      nodeConfig: normalized.nodeAiConfig[nodeType]
    });
    return {
      nodeType,
      source: resolution.source,
      primaryModelId: safeM3Identifier(resolution.primaryModel.id, `${nodeType} primary model ID`),
      fallbackModelId: resolution.fallbackModel
        ? safeM3Identifier(resolution.fallbackModel.id, `${nodeType} fallback model ID`)
        : "",
      parameters: resolution.parameters
    };
  });
  const snapshot = {
    schemaVersion: 1,
    workflowId: safeM3Identifier(workflow.id, "workflowId"),
    projectId,
    platformAccountId: accountId,
    platform: requiredM3Text(normalized.platformAccounts[0]?.platform, "M3 platform"),
    primaryCharacterId: safeM3Identifier(normalized.m3.primaryCharacterId, "M3 primary character ID"),
    primaryPromptVersionId: safeM3Identifier(
      normalized.characterSnapshot?.promptVersionId,
      "M3 primary prompt version ID"
    ),
    targetDurationSeconds: normalized.m3.targetDurationSeconds,
    reviewPolicy: effectiveReviewPolicy,
    models
  };
  return crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

function buildWorkflowRunDelivery(db, workflow, options = {}, actor = {}) {
  if (!workflow?.id || !workflow?.projectId) throw invalidM3("Workflow identity is required");
  const workflowId = safeM3Identifier(workflow.id, "workflowId");
  const projectId = safeM3Identifier(workflow.projectId, "projectId");
  const userId = safeM3Identifier(options.userId || actor.id, "userId");
  const reviewerName = typeof options.reviewerName === "string"
    ? options.reviewerName.slice(0, 200)
    : "";
  if (workflow.m3?.enabled === true) {
    validateM3WorkflowRuntime(db, workflow, { id: userId });
    const storyboardJobType = options.jobType || "video.script.generate";
    if (!M3_JOB_TYPES.has(storyboardJobType)) throw invalidM3("M3 workflow job type is invalid");
    const rawInput = {
      ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
      ...(options.shotId ? { shotId: options.shotId } : {})
    };
    const storyboardInput = require("./storyboardJobs")
      .sanitizeStoryboardJobInput(storyboardJobType, rawInput);
    return {
      type: M3_WORKFLOW_RUN_JOB_TYPE,
      projectId,
      payload: {
        executionMode: "m3",
        workflowId,
        userId,
        reviewerName,
        m3SnapshotId: m3WorkflowSnapshotId(db, workflow),
        storyboardJobType,
        ...(options.videoProjectId
          ? { videoProjectId: safeM3Identifier(options.videoProjectId, "videoProjectId") }
          : {}),
        ...(Object.keys(storyboardInput).length ? { storyboardInput } : {})
      }
    };
  }
  return {
    type: workflow.type === "数据复盘" ? "retro.run" : "workflow.run",
    projectId,
    payload: {
      executionMode: "legacy",
      workflowId,
      platforms: Array.isArray(options.platforms)
        ? options.platforms.filter((item) => typeof item === "string").slice(0, 20)
        : undefined,
      userId,
      reviewerName
    }
  };
}

function executeM3WorkflowDelivery(db, job) {
  if (job?.type !== M3_WORKFLOW_RUN_JOB_TYPE || job?.payload?.executionMode !== "m3") {
    throw invalidM3("Queued M3 workflow delivery intent is invalid", 409);
  }
  const workflowId = safeM3Identifier(job.payload.workflowId, "workflowId");
  const projectId = safeM3Identifier(job.projectId, "projectId");
  const queuedSnapshotId = safeM3Identifier(job.payload.m3SnapshotId, "M3 snapshot ID");
  const workflow = (Array.isArray(db?.workflows) ? db.workflows : [])
    .find((item) => item?.id === workflowId && item?.projectId === projectId);
  if (!workflow) throw invalidM3("M3 workflow is not available");
  validateM3WorkflowRuntime(db, workflow, { id: job.payload.userId });
  if (m3WorkflowSnapshotId(db, workflow) !== queuedSnapshotId) {
    throw invalidM3("Queued M3 workflow snapshot no longer matches live configuration", 409);
  }
  return queueM3WorkflowRun(db, workflow, {
    workflowRunId: safeM3Identifier(job.id, "workflowRunId"),
    videoProjectId: job.payload.videoProjectId || undefined,
    jobType: job.payload.storyboardJobType || "video.script.generate",
    storyboardInput: job.payload.storyboardInput || undefined
  }, { id: job.payload.userId });
}

function validateM3WorkflowRuntime(db, workflow, actor) {
  if (!workflow?.id || !workflow?.projectId) throw invalidM3("Workflow identity is required");
  const liveWorkflow = (Array.isArray(db?.workflows) ? db.workflows : [])
    .find((item) => item?.id === workflow.id && item?.projectId === workflow.projectId);
  if (!liveWorkflow) throw invalidM3("M3 workflow is not available");
  if (!isEnabledStatus(liveWorkflow.status, { missingIsEnabled: true })) {
    throw invalidM3("M3 workflow is not active");
  }
  const liveActor = activeM3Actor(db, actor);
  if (!canAccessProject(liveActor, liveWorkflow.projectId, db)) {
    throw invalidM3("M3 workflow actor lacks project authority", 403);
  }
  const normalized = normalizeM3WorkflowConfiguration(db, liveWorkflow);
  if (!normalized?.m3?.enabled) throw invalidM3("M3 workflow is not enabled");
  validateM3WorkflowActorAccount(db, { ...liveWorkflow, m3: normalized.m3 }, liveActor);
  return normalized;
}

function validateM3VideoProjectWorkflowBinding(db, workflow, videoProject) {
  if (!workflow?.m3) return null;
  const normalized = normalizeM3WorkflowConfiguration(db, workflow);
  if (!normalized?.m3?.enabled) throw invalidM3("M3 workflow is no longer enabled");
  const livePlatform = normalized.platformAccounts[0]?.platform || "";
  if (videoProject?.workflowId !== workflow.id
    || videoProject?.projectId !== workflow.projectId
    || videoProject?.platformAccountId !== normalized.m3.platformAccountId
    || videoProject?.platform !== livePlatform
    || videoProject?.primaryCharacterId !== normalized.m3.primaryCharacterId
    || videoProject?.targetDurationSeconds !== normalized.m3.targetDurationSeconds) {
    throw invalidM3("M3 video project no longer matches its live workflow configuration", 409);
  }
  const accountPolicy = getStoryboardReviewPolicy(
    db, workflow.projectId, normalized.m3.platformAccountId
  ).policy;
  const workflowPolicy = normalized.m3.reviewPolicyOverride || accountPolicy;
  if (workflowPolicy === "manual" && videoProject.reviewPolicySnapshot !== "manual") {
    throw invalidM3("M3 video project review policy no longer matches its stricter workflow policy", 409);
  }
  return normalized;
}

function workflowRunTopics(db, workflow, suppliedTopics) {
  const source = Array.isArray(suppliedTopics)
    ? suppliedTopics
    : (Array.isArray(db?.topics) ? db.topics : []).filter((item) => item?.projectId === workflow.projectId
      && Array.isArray(workflow.topicIds) && workflow.topicIds.includes(item.id));
  const seen = new Set();
  return source.map((topic) => {
    const topicId = requiredM3Text(topic?.id, "M3 topic ID");
    if (seen.has(topicId)) throw invalidM3("M3 workflow topics must be unique");
    seen.add(topicId);
    return { id: topicId, title: requiredM3Text(topic?.title, "M3 topic title") };
  });
}

function queueM3WorkflowRun(db, workflow, options = {}, actor = {}, dependencies = {}) {
  if (!db || typeof db !== "object") throw invalidM3("database is required");
  const before = structuredClone(db);
  try {
    const liveWorkflow = (Array.isArray(db.workflows) ? db.workflows : [])
      .find((item) => item?.id === workflow?.id && item?.projectId === workflow?.projectId);
    if (!liveWorkflow) throw invalidM3("M3 workflow is not available");
    const normalized = validateM3WorkflowRuntime(db, liveWorkflow, actor);
    const liveActor = activeM3Actor(db, actor);
    const workflowRunId = requiredM3Text(options.workflowRunId, "workflowRunId");
    const createVideoProject = dependencies.createVideoProject
      || require("./videoProjects").createVideoProject;
    const queueStoryboardJob = dependencies.queueStoryboardJob
      || require("./storyboardJobs").queueStoryboardJob;
    const videos = [];

    if (options.videoProjectId) {
      const videoProjectId = requiredM3Text(options.videoProjectId, "videoProjectId");
      const existing = (Array.isArray(db.videoProjects) ? db.videoProjects : [])
        .find((item) => item?.id === videoProjectId && item?.projectId === liveWorkflow.projectId);
      if (!existing || existing.workflowId !== liveWorkflow.id
        || existing.platformAccountId !== normalized.m3.platformAccountId
        || existing.primaryCharacterId !== normalized.m3.primaryCharacterId) {
        throw invalidM3("M3 video project is not bound to this live workflow");
      }
      videos.push(existing);
    } else {
      const topics = workflowRunTopics(db, liveWorkflow, options.topics);
      if (!topics.length) throw invalidM3("M3 workflow requires at least one selected topic");
      for (const topic of topics) {
        let video = (Array.isArray(db.videoProjects) ? db.videoProjects : [])
          .find((item) => item?.workflowId === liveWorkflow.id
            && item?.workflowRunId === workflowRunId && item?.sourceTopicId === topic.id);
        if (!video) {
          const created = createVideoProject(db, {
            projectId: liveWorkflow.projectId,
            platformAccountId: normalized.m3.platformAccountId,
            primaryCharacterId: normalized.m3.primaryCharacterId,
            workflowId: liveWorkflow.id,
            title: topic.title,
            topic: topic.title,
            aspectRatio: "9:16",
            targetDurationSeconds: normalized.m3.targetDurationSeconds,
            reviewPolicyOverride: normalized.m3.reviewPolicyOverride
          }, liveActor);
          video = db.videoProjects.find((item) => item.id === created.id);
          video.workflowRunId = workflowRunId;
          video.sourceTopicId = topic.id;
        }
        videos.push(video);
      }
    }

    const jobType = options.jobType || "video.script.generate";
    if (!M3_JOB_TYPES.has(jobType)) throw invalidM3("M3 workflow job type is invalid");
    const jobInput = options.storyboardInput === undefined
      ? (options.instructions === undefined ? {} : { instructions: options.instructions })
      : options.storyboardInput;
    const queued = videos.map((video) => queueStoryboardJob(
      db,
      { projectId: liveWorkflow.projectId, videoProjectId: video.id },
      jobType,
      jobInput,
      liveActor
    ));
    return {
      workflowId: liveWorkflow.id,
      workflowRunId,
      videoProjectIds: videos.map((item) => item.id),
      jobs: queued
    };
  } catch (error) {
    for (const key of Object.keys(db)) delete db[key];
    Object.assign(db, before);
    throw error;
  }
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
  providerTransport,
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
      model,
      providerTransport
    });
    return {
      ...providerResponseFromResult(result),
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
  M3_WORKFLOW_RUN_JOB_TYPE,
  M3_WORKFLOW_NODE_SPECS,
  M3_WORKFLOW_NODES,
  buildWorkflowRunDelivery,
  executeM3WorkflowDelivery,
  executeWorkflowNode,
  m3WorkflowSnapshotId,
  nodeConfigFor,
  normalizeM3WorkflowConfiguration,
  queueM3WorkflowRun,
  refreshExecutionDatabase,
  resolveWorkflowAccounts,
  validateM3WorkflowActorAccount,
  validateM3WorkflowRuntime,
  validateM3VideoProjectWorkflowBinding,
  validateWorkflowExecutionAccounts
};
