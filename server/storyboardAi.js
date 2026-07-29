const { buildModelResult, runModel } = require("./modelGateway");
const { resolveModelConfig } = require("./ai/modelResolver");
const { validateModelSelection } = require("./ai/modelCatalog");
const { listAvailableCharacters } = require("./characterAccess");
const { characterUsageLog } = require("./characterPrompt");
const {
  executionCharacterSnapshot,
  sanitizeSnapshotValue
} = require("./characterSnapshot");
const { id } = require("./id");
const { isEnabledStatus } = require("./lifecycle");
const {
  createScriptVersion,
  getVideoProject
} = require("./videoProjects");
const {
  createStoryboard,
  createShotVersion,
  replaceGeneratedShots
} = require("./storyboards");
const { refreshExecutionDatabase } = require("./workflowAi");
const { JSON_SCHEMAS, NODE_TYPES, validateStoryboardOutput } = require("./storyboardSchemas");

const CLIENT_OVERRIDE_KEYS = new Set([
  "project", "projectid", "projectcontext", "consumerproject", "knowledge",
  "knowledgebase", "knowledgecontext", "consumerknowledge", "brand", "brandrules",
  "role", "roles", "rolesnapshots", "character", "characters", "characterid",
  "characterids", "characterbindings", "platformrules", "account", "accountid",
  "accountname", "platformaccount", "platformaccountid", "model", "modelid",
  "nodeaiconfig", "systemprompt", "userprompt", "prompt", "task", "nodetask",
  "outputformat", "jsonschema", "schema"
]);
const SCRIPT_PROMPT_FIELDS = Object.freeze([
  "id", "version", "title", "totalDurationSeconds", "narration", "dialogue",
  "text", "body", "script", "scenes", "referenceIds"
]);
const SCRIPT_SCENE_PROMPT_FIELDS = Object.freeze([
  "sequence", "narration", "dialogue", "text", "durationSeconds", "characterIds", "referenceIds"
]);
const SHOT_PROMPT_FIELDS = Object.freeze([
  "id", "version", "visualType", "durationSeconds", "transition", "camera", "description",
  "characterBindings", "contentKind", "requiresProductUi", "productUi", "exactText",
  "consumerFactSourceId", "factSourceId", "projectAssetId", "sourceAssetId", "assetId",
  "composition", "title", "narration", "dialogue", "voiceover", "onScreenText", "text",
  "prompt", "negativePrompt", "action", "setting", "subject", "notes", "caption", "overlay",
  "audio", "sound", "music", "style", "lighting", "chartSpec", "screenRecording", "uiDemo",
  "metadata", "referenceIds"
]);

function normalizedInstructionKey(key) {
  return String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function allowedInstructions(value) {
  const sanitized = sanitizeSnapshotValue(value);
  if (Array.isArray(sanitized)) return sanitized.map(allowedInstructions).filter((item) => item !== undefined);
  if (!sanitized || typeof sanitized !== "object") return sanitized;
  return Object.fromEntries(Object.entries(sanitized)
    .filter(([key]) => !CLIENT_OVERRIDE_KEYS.has(normalizedInstructionKey(key)))
    .map(([key, nested]) => [key, allowedInstructions(nested)]));
}

function allowlistedPromptRecord(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.fromEntries(fields.flatMap((field) => {
    if (!Object.hasOwn(value, field)) return [];
    const safe = sanitizeSnapshotValue(value[field]);
    return safe === undefined ? [] : [[field, safe]];
  }));
}

function scriptPromptSnapshot(value) {
  const snapshot = allowlistedPromptRecord(value, SCRIPT_PROMPT_FIELDS);
  if (!snapshot) return null;
  if (Array.isArray(snapshot.scenes)) {
    snapshot.scenes = snapshot.scenes
      .map((scene) => allowlistedPromptRecord(scene, SCRIPT_SCENE_PROMPT_FIELDS))
      .filter(Boolean);
  }
  return snapshot;
}

function shotPromptSnapshot(value) {
  const snapshot = allowlistedPromptRecord(value, SHOT_PROMPT_FIELDS);
  if (!snapshot) return null;
  if (snapshot.camera && typeof snapshot.camera === "object" && !Array.isArray(snapshot.camera)) {
    snapshot.camera = allowlistedPromptRecord(snapshot.camera, ["shotSize", "angle", "movement"]);
  }
  if (Array.isArray(snapshot.characterBindings)) {
    snapshot.characterBindings = snapshot.characterBindings
      .map((binding) => allowlistedPromptRecord(
        binding,
        ["role", "characterId", "promptVersionId", "accessSource", "grantId"]
      ))
      .filter(Boolean);
  }
  return snapshot;
}

function section(label, value) {
  return `## ${label}\n${JSON.stringify(sanitizeSnapshotValue(value) ?? null, null, 2)}`;
}

function composeStoryboardPrompt(context = {}) {
  const nodeType = context.nodeType;
  if (!JSON_SCHEMAS[nodeType]) throw new Error(`Unsupported storyboard node type "${nodeType}"`);
  return {
    systemPrompt: [
      section("Consumer Knowledge", context.consumerKnowledge || []),
      section("Platform Rules", context.platformRules || {}),
      section("Server-resolved Role Snapshots", context.roleSnapshots || []),
      section("Brand Rules", context.brandRules || {}),
      section("Prohibited Rules", context.prohibitedRules || []),
      section("Node Task", { nodeType }),
      section("JSON Schema", JSON_SCHEMAS[nodeType])
    ].join("\n\n"),
    userPrompt: [
      section("Topic", context.topic || ""),
      section("Confirmed Script", context.confirmedScript || null),
      section("Current Shot", context.currentShot || null),
      section("Allowed Instructions", allowedInstructions(context.instructions || {}))
    ].join("\n\n")
  };
}

function boundModelParameters(parameters = {}) {
  return {
    temperature: Number.isFinite(parameters.temperature)
      ? Math.min(2, Math.max(0, parameters.temperature))
      : 0.7,
    maxTokens: Number.isInteger(parameters.maxTokens) && parameters.maxTokens > 0
      ? Math.min(parameters.maxTokens, 16000)
      : 2000,
    timeoutMs: Number.isInteger(parameters.timeoutMs) && parameters.timeoutMs > 0
      ? Math.min(120000, Math.max(1000, parameters.timeoutMs))
      : 60000,
    retryCount: Number.isInteger(parameters.retryCount) && parameters.retryCount >= 0
      ? Math.min(parameters.retryCount, 2)
      : 1
  };
}

function boundedExecutionDb(db) {
  return {
    ...db,
    accountAiConfigs: structuredClone(collection(db, "accountAiConfigs")),
    projectAiConfigs: structuredClone(collection(db, "projectAiConfigs")),
    modelRoutes: structuredClone(collection(db, "modelRoutes")),
    aiExecutionLogs: db.aiExecutionLogs,
    aiCostLogs: db.aiCostLogs,
    characterUsageLogs: db.characterUsageLogs
  };
}

function assertLiveModelAssignment(initialResolution, liveResolution, selectedModelId) {
  if (liveResolution.source !== initialResolution.source) {
    throw new Error(`Live model configuration source changed from ${initialResolution.source} to ${liveResolution.source}`);
  }
  let slot;
  if (initialResolution.primaryModel.id === selectedModelId) slot = "primaryModel";
  else if (initialResolution.fallbackModel?.id === selectedModelId) slot = "fallbackModel";
  else throw new Error(`Model assignment changed before invoking ${selectedModelId}`);
  if (liveResolution[slot]?.id !== selectedModelId) {
    throw new Error(`Live model assignment changed for ${slot}`);
  }
}

async function executeStoryboardNode(db, context = {}, nodeType, input = {}, invoker) {
  if (!NODE_TYPES.includes(nodeType)) throw new Error(`Unsupported storyboard node type "${nodeType}"`);
  if (!db || typeof db !== "object") throw new Error("Structured storyboard execution requires a database");

  const persistDatabase = typeof context.persistDatabase === "function"
    ? context.persistDatabase
    : require("./db").writeDatabase;
  const loadDatabase = typeof context.loadDatabase === "function"
    ? context.loadDatabase
    : typeof context.persistDatabase === "function"
      ? () => db
      : require("./db").readDatabase;
  const capability = nodeType === "storyboard_review" ? "review" : "text_generation";
  let successfulState;
  let repairUsed = false;

  const stateForAttempt = () => {
    refreshExecutionDatabase(db, loadDatabase);
    const state = liveStoryboardState(db, context, nodeType, input);
    state.capability = capability;
    return state;
  };
  const initial = stateForAttempt();
  const initialModelContext = modelContext(initial, context, nodeType, capability);
  const initialResolution = resolveModelConfig(db, initialModelContext);
  db.aiExecutionLogs ||= [];
  db.aiCostLogs ||= [];
  db.characterUsageLogs ||= [];
  const executionModelContext = {
    ...initialModelContext,
    nodeConfig: {
      ...initialModelContext.nodeConfig,
      ...boundModelParameters(initialResolution.parameters)
    }
  };
  const executionDb = boundedExecutionDb(db);
  const initialPrompt = composeStoryboardPrompt(initial.promptContext);
  const request = {
    nodeType,
    systemPrompt: initialPrompt.systemPrompt,
    userPrompt: initialPrompt.userPrompt,
    prompt: initialPrompt.userPrompt,
    parameters: boundModelParameters(initialResolution.parameters)
  };
  const invokeProvider = typeof invoker === "function"
    ? invoker
    : async (model, providerRequest, _metadata, liveState) => {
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
          model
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

  const repairMalformed = async (selectedModel, malformedOutput) => {
    if (repairUsed) throw malformedJsonError(nodeType);
    repairUsed = true;
    const safeMalformed = repairSource(malformedOutput);
    const repairKey = `${nodeType}_repair`;
    const live = stateForAttempt();
    const repairDb = singleModelExecutionDb(db);
    const basePrompt = composeStoryboardPrompt(live.promptContext);
    const repairRequest = {
      nodeType: repairKey,
      systemPrompt: `${basePrompt.systemPrompt}\n\n## Repair Task\nRepair the supplied malformed JSON exactly once. Return only one valid JSON object matching the schema.`,
      userPrompt: `${basePrompt.userPrompt}\n\n## Malformed JSON\n${safeMalformed}`,
      prompt: `${basePrompt.userPrompt}\n\n## Malformed JSON\n${safeMalformed}`
    };
    const repairContext = {
      ...modelContext(live, context, nodeType, capability),
      nodeKey: repairKey,
      taskType: repairKey,
      nodeConfig: {
        primaryModelId: selectedModel.id,
        ...boundModelParameters(resolveModelConfig(
          db,
          modelContext(live, context, nodeType, capability)
        ).parameters),
        retryCount: 0
      }
    };
    const repaired = await runModel({
      db: repairDb,
      context: repairContext,
      request: repairRequest,
      invoke: async (repairModel, mutableRequest, metadata) => {
        let current;
        try {
          current = stateForAttempt();
          repairDb.aiExecutionLogs = db.aiExecutionLogs;
          repairDb.aiCostLogs = db.aiCostLogs;
          repairDb.characterUsageLogs = db.characterUsageLogs;
          validateModelSelection(db, repairModel.id, capability);
          const liveResolution = resolveModelConfig(
            db,
            modelContext(current, context, nodeType, capability)
          );
          assertLiveModelAssignment(initialResolution, liveResolution, repairModel.id);
          const prompt = composeStoryboardPrompt(current.promptContext);
          Object.assign(mutableRequest, {
            systemPrompt: `${prompt.systemPrompt}\n\n## Repair Task\nRepair the supplied malformed JSON exactly once. Return only one valid JSON object matching the schema.`,
            userPrompt: `${prompt.userPrompt}\n\n## Malformed JSON\n${safeMalformed}`,
            prompt: `${prompt.userPrompt}\n\n## Malformed JSON\n${safeMalformed}`,
            parameters: {
              ...boundModelParameters(liveResolution.parameters),
              retryCount: 0
            }
          });
        } catch (error) {
          error.stopModelExecution = true;
          throw error;
        }
        const response = normalizeProviderResponse(await invokeProvider(
          repairModel, mutableRequest, metadata, current
        ));
        const parsed = parseProviderOutput(response.output, nodeType);
        const validated = validateStoryboardOutput(nodeType, parsed, current.validationContext);
        successfulState = current;
        return { ...response, output: validated };
      },
      onSuccessfulAttempt: ({ invocationId, response }) => recordCharacterUsage(
        db,
        successfulState,
        context,
        repairKey,
        invocationId,
        response?.output
      ),
      persistDatabase: async () => persistDatabase(db)
    });
    return repaired.output;
  };

  const result = await runModel({
    db: executionDb,
    context: executionModelContext,
    request,
    invoke: async (selectedModel, mutableRequest, metadata) => {
      let live;
      try {
        live = stateForAttempt();
        executionDb.aiExecutionLogs = db.aiExecutionLogs;
        executionDb.aiCostLogs = db.aiCostLogs;
        executionDb.characterUsageLogs = db.characterUsageLogs;
        validateModelSelection(db, selectedModel.id, capability);
        const resolved = resolveModelConfig(db, modelContext(live, context, nodeType, capability));
        assertLiveModelAssignment(initialResolution, resolved, selectedModel.id);
        const prompt = composeStoryboardPrompt(live.promptContext);
        Object.assign(mutableRequest, {
          systemPrompt: prompt.systemPrompt,
          userPrompt: prompt.userPrompt,
          prompt: prompt.userPrompt,
          parameters: boundModelParameters(resolved.parameters)
        });
      } catch (error) {
        error.stopModelExecution = true;
        throw error;
      }
      const response = normalizeProviderResponse(await invokeProvider(
        selectedModel, mutableRequest, metadata, live
      ));
      let parsed;
      try {
        parsed = parseProviderOutput(response.output, nodeType);
      } catch (error) {
        if (error?.code !== "MALFORMED_STORYBOARD_JSON") throw error;
        parsed = await repairMalformed(selectedModel, response.output);
      }
      const validated = validateStoryboardOutput(nodeType, parsed, live.validationContext);
      successfulState = live;
      executionDb.aiExecutionLogs = db.aiExecutionLogs;
      executionDb.aiCostLogs = db.aiCostLogs;
      executionDb.characterUsageLogs = db.characterUsageLogs;
      return { ...response, output: validated };
    },
    onSuccessfulAttempt: ({ invocationId, response }) => recordCharacterUsage(
      db,
      successfulState,
      context,
      nodeType,
      invocationId,
      response?.output
    ),
    persistDatabase
  });

  const current = stateForAttempt();
  result.output = validateStoryboardOutput(nodeType, result.output, current.validationContext);
  if (context.persistOutput !== false) result.persisted = await persistValidatedOutput(
    db,
    current,
    context,
    nodeType,
    result.output,
    result.invocationId,
    persistDatabase
  );
  return result;
}

function requiredText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Error(`${field} is required`);
  return text;
}

function collection(db, name) {
  const value = db?.[name];
  if (!Array.isArray(value)) return [];
  return value;
}

function currentShotState(db, videoProject, context, input) {
  let requestedId = context.currentShotId || context.shotId || input?.shotId || "";
  if (!requestedId) {
    const active = collection(db, "shots").filter((item) => item.videoProjectId === videoProject.id
      && item.status !== "INACTIVE");
    if (active.length === 1) requestedId = active[0].id;
  }
  if (!requestedId) return { shot: null, version: null };
  const shot = collection(db, "shots").find((item) => item.id === requestedId
    && item.videoProjectId === videoProject.id
    && item.status !== "INACTIVE");
  if (!shot) throw new Error("Current shot is not available");
  const version = collection(db, "shotVersions")
    .find((item) => item.id === shot.currentVersionId && item.shotId === shot.id);
  if (!version) throw new Error("Current shot version is not available");
  return { shot, version };
}

function activeCandidates(db, videoProject, shot) {
  return collection(db, "assetCandidates").filter((candidate) => {
    if (candidate.projectId && candidate.projectId !== videoProject.projectId) return false;
    if (candidate.videoProjectId && candidate.videoProjectId !== videoProject.id) return false;
    if (candidate.storyboardId && candidate.storyboardId !== videoProject.storyboardId) return false;
    if (candidate.shotId) {
      if (!shot || candidate.shotId !== shot.id) return false;
    } else if (!candidate.storyboardId && !candidate.videoProjectId) {
      return false;
    }
    return isEnabledStatus(candidate.status, { missingIsEnabled: true });
  });
}

function liveStoryboardState(db, context, nodeType, input) {
  const projectId = requiredText(context.projectId, "projectId");
  const videoProjectId = requiredText(context.videoProjectId || context.id, "videoProjectId");
  const videoProject = getVideoProject(db, projectId, videoProjectId);
  const project = collection(db, "projects").find((item) => item.id === projectId);
  if (!project || !isEnabledStatus(project.status, { missingIsEnabled: true })) {
    throw new Error("Consumer project is not active");
  }
  const account = collection(db, "platformAccounts").find((item) => item.id === videoProject.platformAccountId
    && item.projectId === projectId && isEnabledStatus(item.status));
  if (!account) throw new Error("Consumer account is not active");
  const workflow = videoProject.workflowId
    ? collection(db, "workflows").find((item) => item.id === videoProject.workflowId && item.projectId === projectId)
    : null;
  if (videoProject.workflowId && !workflow) throw new Error("Video workflow is not available");
  const confirmedScript = videoProject.currentScriptVersionId
    ? collection(db, "scriptVersions").find((item) => item.id === videoProject.currentScriptVersionId
      && item.videoProjectId === videoProject.id)
    : null;
  if (nodeType !== "video_script" && !confirmedScript) throw new Error("Confirmed script is not available");
  const current = currentShotState(db, videoProject, context, input);
  const available = listAvailableCharacters(db, projectId, account.id);
  const allowedCharacterIds = Array.isArray(context.allowedCharacterIds)
    ? [...new Set(context.allowedCharacterIds)]
    : available.map((access) => access.character.id);
  const accessById = new Map(available.map((access) => [access.character.id, access]));
  const roleAccesses = allowedCharacterIds.map((characterId) => {
    const access = accessById.get(characterId);
    if (!access) throw new Error(`Character ${characterId} is not currently allowed`);
    return access;
  });
  if (!allowedCharacterIds.includes(videoProject.primaryCharacterId)) {
    throw new Error("Primary character is not currently allowed");
  }
  const candidates = activeCandidates(db, videoProject, current.shot);
  const candidateIds = Array.isArray(context.allowedCandidateIds)
    ? [...new Set(context.allowedCandidateIds)]
    : candidates.map((item) => item.id);
  for (const candidateId of candidateIds) {
    if (!candidates.some((item) => item.id === candidateId)) {
      throw new Error(`Asset candidate ${candidateId} is not currently offered`);
    }
  }
  const assets = collection(db, "assets").filter((item) => item.projectId === projectId
    && isEnabledStatus(item.status, { missingIsEnabled: true }));
  const facts = collection(db, "consumerFactSources").filter((item) => item.projectId === projectId
    && isEnabledStatus(item.status, { missingIsEnabled: true }));
  const shots = collection(db, "shots").filter((item) => item.videoProjectId === videoProject.id
    && item.status !== "INACTIVE");
  const knowledge = collection(db, "knowledgeBase").filter((item) => item.projectId === projectId
    && isEnabledStatus(item.status, { missingIsEnabled: true }))
    .map((item) => ({ id: item.id, title: item.title || "", content: item.content || "" }));
  const instructions = allowedInstructions(input?.instructions ?? input?.note ?? {});
  const roleSnapshots = roleAccesses.map(executionCharacterSnapshot);
  const currentShot = current.shot ? {
    ...shotPromptSnapshot(current.version),
    id: current.shot.id,
    shotVersionId: current.version.id,
    sequence: current.shot.sequence
  } : null;
  const serverInstructions = {
    requested: instructions,
    allowedCandidates: candidates.filter((item) => candidateIds.includes(item.id)).map((item) => ({
      id: item.id,
      assetId: item.assetId || "",
      title: item.title || ""
    })),
    allowedAssets: assets.map((item) => ({ id: item.id, title: item.title || "" })),
    allowedFactSources: facts.map((item) => ({ id: item.id, title: item.title || "" }))
  };
  const promptContext = {
    nodeType,
    consumerKnowledge: knowledge,
    platformRules: {
      platform: account.platform || videoProject.platform,
      accountName: account.accountName || "",
      aspectRatio: videoProject.aspectRatio,
      targetDurationSeconds: videoProject.targetDurationSeconds
    },
    roleSnapshots,
    brandRules: {
      brandTone: project.brandTone || "",
      businessGoal: project.businessGoal || "",
      businessGoals: project.businessGoals || []
    },
    prohibitedRules: [
      project.forbiddenWords || "",
      ...roleAccesses.flatMap((access) => access.character.prohibitedExpressions || [])
    ].filter(Boolean),
    topic: videoProject.topic,
    confirmedScript: scriptPromptSnapshot(confirmedScript),
    currentShot,
    instructions: serverInstructions
  };
  const provenanceText = JSON.stringify({
    promptContext,
    assets: assets.map((item) => ({ id: item.id, title: item.title || "" })),
    facts: facts.map((item) => ({ id: item.id, title: item.title || "" }))
  });
  const sourceTextById = Object.fromEntries([
    ...knowledge.map((item) => [item.id, JSON.stringify(item)]),
    ...(confirmedScript ? [[confirmedScript.id, JSON.stringify(scriptPromptSnapshot(confirmedScript))]] : []),
    ...(current.version ? [[current.version.id, JSON.stringify(shotPromptSnapshot(current.version))]] : []),
    [videoProject.id, JSON.stringify({ title: videoProject.title || "", topic: videoProject.topic || "" })]
  ]);
  return {
    project,
    account,
    workflow,
    videoProject,
    confirmedScript,
    currentShot: current,
    candidates,
    assets,
    facts,
    knowledge,
    shots,
    roleAccesses,
    promptContext,
    validationContext: {
      targetDurationSeconds: videoProject.targetDurationSeconds,
      allowedCharacterIds,
      allowedCandidateIds: candidateIds,
      allowedAssetIds: assets.map((item) => item.id),
      allowedFactSourceIds: facts.map((item) => item.id),
      allowedSourceIds: [
        ...knowledge.map((item) => item.id),
        confirmedScript?.id,
        current.version?.id,
        videoProject.id
      ].filter(Boolean),
      allowedShotIds: shots.map((item) => item.id),
      currentShotId: current.shot?.id || "",
      provenanceText,
      sourceTextById
    },
    nodeConfig: {
      ...(workflow?.nodeAiConfig?.[nodeType] || {}),
      ...(context.nodeAiConfig?.[nodeType] || {}),
      ...(context.nodeConfig || {})
    }
  };
}

function modelContext(state, context, nodeType, capability) {
  return {
    projectId: state.videoProject.projectId,
    accountId: state.account.id,
    workflowId: state.workflow?.id || state.videoProject.id,
    workflowRunId: context.workflowRunId || "",
    nodeKey: nodeType,
    taskType: nodeType,
    capability,
    nodeConfig: state.nodeConfig
  };
}

function structuredMockOutput(state, nodeType) {
  const topic = state.videoProject.topic;
  const durationSeconds = state.videoProject.targetDurationSeconds;
  const characterId = state.videoProject.primaryCharacterId;
  const referenceIds = [
    state.knowledge?.[0]?.id,
    state.confirmedScript?.id,
    state.videoProject.id
  ].filter(Boolean).slice(0, 1);
  if (nodeType === "video_script") {
    return {
      title: topic,
      totalDurationSeconds: durationSeconds,
      referenceIds,
      scenes: [{
        sequence: 1,
        narration: state.confirmedScript?.narration || topic,
        durationSeconds,
        characterIds: [characterId]
      }]
    };
  }
  if (nodeType === "storyboard_generate") {
    return {
      totalDurationSeconds: durationSeconds,
      referenceIds,
      shots: [{
        visualType: "ai_video",
        durationSeconds,
        transition: "cut",
        description: topic,
        characterBindings: [{ role: "primary", characterId }]
      }]
    };
  }
  const shotId = state.currentShot?.shot?.id;
  if (!shotId) throw new Error(`Current shot is required for ${nodeType}`);
  if (nodeType === "shot_prompt_generate") {
    return {
      shotId,
      prompt: state.currentShot.version.description || topic,
      negativePrompt: state.promptContext.prohibitedRules.join("; "),
      referenceIds
    };
  }
  if (nodeType === "shot_route") {
    const current = state.currentShot.version;
    return {
      shotId,
      visualType: current.visualType,
      durationSeconds: current.durationSeconds,
      transition: current.transition || "cut",
      ...(current.projectAssetId ? { projectAssetId: current.projectAssetId } : {}),
      ...(current.consumerFactSourceId ? { consumerFactSourceId: current.consumerFactSourceId } : {})
    };
  }
  if (nodeType === "asset_rank") {
    return {
      shotId,
      rankings: state.candidates.map((candidate, index) => ({
        candidateId: candidate.id,
        rank: index + 1,
        score: Math.max(0, Number((1 - index * 0.1).toFixed(2))),
        reason: `Matches ${topic}`
      }))
    };
  }
  return {
    decision: "approve",
    summary: `Storyboard review for ${topic}`,
    referenceIds,
    issues: []
  };
}

function normalizeProviderResponse(response) {
  if (response && typeof response === "object" && Object.hasOwn(response, "output")) return response;
  return { output: response };
}

function parseProviderOutput(output, nodeType) {
  if (typeof output !== "string") return output;
  try {
    return JSON.parse(output);
  } catch {
    throw malformedJsonError(nodeType);
  }
}

function malformedJsonError(nodeType) {
  const error = new Error(`${nodeType} returned malformed JSON`);
  error.code = "MALFORMED_STORYBOARD_JSON";
  return error;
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

function singleModelExecutionDb(db) {
  return {
    ...db,
    accountAiConfigs: [],
    projectAiConfigs: [],
    modelRoutes: [],
    aiExecutionLogs: db.aiExecutionLogs,
    aiCostLogs: db.aiCostLogs
  };
}

function referencedCharacterIds(value, ids = new Set()) {
  if (Array.isArray(value)) {
    value.forEach((item) => referencedCharacterIds(item, ids));
    return ids;
  }
  if (!value || typeof value !== "object") return ids;
  for (const [key, nested] of Object.entries(value)) {
    const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (["characterid", "primarycharacterid"].includes(normalized) && typeof nested === "string") {
      ids.add(nested);
    }
    if (["characterids", "supportingcharacterids"].includes(normalized) && Array.isArray(nested)) {
      nested.filter((item) => typeof item === "string").forEach((item) => ids.add(item));
    }
    referencedCharacterIds(nested, ids);
  }
  return ids;
}

function recordCharacterUsage(db, state, context, nodeKey, invocationId, output) {
  if (!state) return;
  const involved = referencedCharacterIds(output);
  involved.add(state.videoProject.primaryCharacterId);
  for (const binding of state.currentShot?.version?.characterBindings || []) {
    if (binding?.characterId) involved.add(binding.characterId);
  }
  const accessById = new Map(state.roleAccesses.map((access) => [access.character.id, access]));
  const workflow = {
    id: state.workflow?.id || state.videoProject.id,
    projectId: state.videoProject.projectId
  };
  for (const characterId of involved) {
    const access = accessById.get(characterId);
    if (!access) continue;
    const usage = characterUsageLog(
      db,
      workflow,
      context.workflowRunId,
      state.account.id,
      nodeKey,
      access,
      invocationId
    );
    db.characterUsageLogs ||= [];
    if (!db.characterUsageLogs.some((item) => item.id === usage.id)) db.characterUsageLogs.push(usage);
  }
}

const DOMAIN_COLLECTIONS = [
  "videoProjects", "scriptVersions", "storyboards", "shots", "shotVersions",
  "assetCandidates", "assetConfirmations", "storyboardReviews"
];

function persistenceContext(state) {
  return {
    projectId: state.videoProject.projectId,
    videoProjectId: state.videoProject.id,
    consumerFactSourceIds: state.facts.map((item) => item.id)
  };
}

function currentVersionInput(state, output) {
  if (!state.currentShot?.shot || !state.currentShot?.version) {
    throw new Error("Current shot is required for this storyboard node");
  }
  const merged = {
    ...structuredClone(state.currentShot.version),
    ...structuredClone(output)
  };
  for (const key of ["id", "shotId", "version", "sourceVersionId", "createdAt", "createdBy"]) {
    delete merged[key];
  }
  return merged;
}

function applyValidatedOutput(db, state, context, nodeType, output, invocationId) {
  const actor = context.actor || { id: context.actorId || "storyboard-ai" };
  const domainContext = persistenceContext(state);
  if (nodeType === "video_script") {
    return createScriptVersion(db, domainContext, {
      ...structuredClone(output),
      expectedCurrentVersionId: state.videoProject.currentScriptVersionId
    }, actor);
  }
  if (nodeType === "storyboard_generate") {
    if (state.videoProject.storyboardId) {
      const board = db.storyboards.find((item) => item.id === state.videoProject.storyboardId
        && item.videoProjectId === state.videoProject.id);
      if (!board) throw new Error("Current storyboard is not available");
      return replaceGeneratedShots(db, domainContext, {
        expectedRevision: board.revision,
        shots: structuredClone(output.shots)
      }, actor);
    }
    return createStoryboard(db, domainContext, { shots: structuredClone(output.shots) }, actor);
  }
  if (["shot_prompt_generate", "shot_route"].includes(nodeType)) {
    return createShotVersion(
      db,
      domainContext,
      state.currentShot.shot.id,
      currentVersionInput(state, output),
      state.currentShot.shot.currentVersionId,
      actor
    );
  }
  if (nodeType === "asset_rank") {
    const rankedAt = new Date().toISOString();
    const updated = output.rankings.map((ranking) => {
      const candidate = db.assetCandidates.find((item) => item.id === ranking.candidateId
        && state.candidates.some((offered) => offered.id === item.id));
      if (!candidate) throw new Error(`Asset candidate ${ranking.candidateId} is no longer offered`);
      Object.assign(candidate, {
        rank: ranking.rank,
        score: ranking.score,
        rankReason: ranking.reason,
        rankedByInvocationId: invocationId,
        rankedAt
      });
      return structuredClone(candidate);
    });
    return updated;
  }
  if (nodeType === "storyboard_review") {
    const review = {
      ...structuredClone(output),
      id: id("storyboard_review"),
      invocationId,
      projectId: state.videoProject.projectId,
      videoProjectId: state.videoProject.id,
      storyboardId: state.videoProject.storyboardId,
      createdBy: actor.id,
      createdAt: new Date().toISOString()
    };
    db.storyboardReviews ||= [];
    db.storyboardReviews.push(review);
    return structuredClone(review);
  }
  throw new Error(`Unsupported storyboard node type "${nodeType}"`);
}

async function persistValidatedOutput(db, state, context, nodeType, output, invocationId, persistDatabase) {
  const before = Object.fromEntries(DOMAIN_COLLECTIONS.map((name) => [
    name,
    structuredClone(Array.isArray(db[name]) ? db[name] : [])
  ]));
  try {
    const persisted = applyValidatedOutput(db, state, context, nodeType, output, invocationId);
    await persistDatabase(db);
    return structuredClone(persisted);
  } catch (error) {
    for (const [name, snapshot] of Object.entries(before)) db[name] = snapshot;
    throw error;
  }
}

module.exports = {
  composeStoryboardPrompt,
  executeStoryboardNode,
  validateStoryboardOutput
};
