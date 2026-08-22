const { resolveModelConfig } = require("./ai/modelResolver");
const { validateModelSelection } = require("./ai/modelCatalog");
const { runModel } = require("./modelGateway");
const { invokeLiveProvider, repairSource, validateProviderOutput } = require("./storyboardProvider");

function repairExecutionDb(db) {
  return {
    ...db,
    accountAiConfigs: [],
    projectAiConfigs: [],
    modelRoutes: [],
    aiExecutionLogs: db.aiExecutionLogs,
    aiCostLogs: db.aiCostLogs,
    characterUsageLogs: db.characterUsageLogs
  };
}

async function runStoryboardRepair(options) {
  const {
    db, context, nodeType, capability, selectedModel, malformedOutput, parentInvocationId,
    stateForAttempt, modelContext, initialResolution, composePrompt, boundParameters,
    assertLiveAssignment, invokeProvider, validateOutput, recordUsage, producerIdentity, persistDatabase
  } = options;
  const safeMalformed = repairSource(malformedOutput);
  const repairKey = `${nodeType}_repair`;
  const live = stateForAttempt();
  const executionDb = repairExecutionDb(db);
  const basePrompt = composePrompt(live.promptContext);
  const repairSuffix = "Repair the supplied malformed JSON exactly once. Return only one valid JSON object matching the schema.";
  const malformedSuffix = `## Malformed JSON\n${safeMalformed}`;
  const redactedMalformedSuffix = "## Malformed JSON\n[redacted malformed provider output]";
  const repairRequest = {
    nodeType: repairKey,
    systemPrompt: `${basePrompt.systemPrompt}\n\n## Repair Task\n${repairSuffix}`,
    userPrompt: `${basePrompt.userPrompt}\n\n${malformedSuffix}`,
    prompt: `${basePrompt.userPrompt}\n\n${malformedSuffix}`
  };
  const repairContext = {
    ...modelContext(live, context, nodeType, capability),
    nodeKey: repairKey,
    taskType: repairKey,
    parentInvocationId,
    rootInvocationId: parentInvocationId,
    nodeConfig: {
      primaryModelId: selectedModel.id,
      ...boundParameters(resolveModelConfig(
        db,
        modelContext(live, context, nodeType, capability)
      ).parameters),
      retryCount: 0
    }
  };
  let successfulState;
  let repaired;
  try {
    repaired = await runModel({
      db: executionDb,
      context: repairContext,
      request: repairRequest,
      auditRequest: (mutableRequest) => ({
        ...mutableRequest,
        userPrompt: redactRepairSource(mutableRequest.userPrompt, malformedSuffix, redactedMalformedSuffix),
        prompt: redactRepairSource(mutableRequest.prompt, malformedSuffix, redactedMalformedSuffix)
      }),
      invoke: async (repairModel, mutableRequest, metadata) => {
      let current;
      let liveModel;
      try {
        current = stateForAttempt();
        executionDb.aiExecutionLogs = db.aiExecutionLogs;
        executionDb.aiCostLogs = db.aiCostLogs;
        executionDb.characterUsageLogs = db.characterUsageLogs;
        liveModel = validateModelSelection(db, repairModel.id, capability);
        const liveResolution = resolveModelConfig(
          db,
          modelContext(current, context, nodeType, capability)
        );
        assertLiveAssignment(initialResolution, liveResolution, repairModel.id);
        const prompt = composePrompt(current.promptContext);
        Object.assign(mutableRequest, {
          systemPrompt: `${prompt.systemPrompt}\n\n## Repair Task\n${repairSuffix}`,
          userPrompt: `${prompt.userPrompt}\n\n${malformedSuffix}`,
          prompt: `${prompt.userPrompt}\n\n${malformedSuffix}`,
          parameters: { ...boundParameters(liveResolution.parameters), retryCount: 0 }
        });
        if (typeof context.beforeProviderInvocation === "function") {
          await context.beforeProviderInvocation({
            db,
            state: current,
            nodeType,
            selectedModel: liveModel
          });
        }
      } catch (error) {
        error.stopModelExecution = true;
        throw error;
      }
      const response = await invokeLiveProvider(
        invokeProvider, liveModel, mutableRequest, metadata, current
      );
      const validated = validateProviderOutput(
        response,
        nodeType,
        liveModel,
        current.validationContext,
        validateOutput
      );
      successfulState = current;
      return { ...response, output: validated, executedModel: liveModel };
      },
      onSuccessfulAttempt: async ({ invocationId, model, response }) => {
        recordUsage(db, successfulState, context, repairKey, invocationId, response?.output);
        if (typeof context.onValidatedProviderResult === "function") {
          await context.onValidatedProviderResult({
            db,
            nodeType,
            invocationId,
            output: structuredClone(response?.output),
            producer: producerIdentity(initialResolution, model)
          });
        }
        executionDb.jobs = db.jobs;
      },
      persistDatabase: async () => persistDatabase(db)
    });
  } catch (error) {
    if (error?.code === "MALFORMED_STORYBOARD_JSON" && Object.hasOwn(error, "malformedOutput")) {
      delete error.malformedOutput;
    }
    throw error;
  }
  return { ...repaired, parentInvocationId };
}

function redactRepairSource(value, malformedSuffix, redactedMalformedSuffix) {
  return typeof value === "string"
    ? value.replace(malformedSuffix, redactedMalformedSuffix)
    : value;
}

module.exports = { runStoryboardRepair };
