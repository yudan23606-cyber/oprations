const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

const {
  composeCharacterContext,
  resolveWorkflowCharacterSelection,
  validateWorkflowExecutionCharacter
} = require("../server/characterPrompt");
const { executeWorkflowNode } = require("../server/workflowAi");
const { callRealModel } = require("../server/modelGateway");
const { runContentRevision } = require("../server/contentRevision");
const { safeCharacterExecutionSnapshot } = require("../server/characterSnapshot");
const { checkSchedules, validateScheduledWorkflow } = require("../server/scheduler");
const { createTempDataDir } = require("./helpers/temp-db");

function model(id) {
  return {
    id,
    modelName: `${id}-name`,
    provider: "test",
    capabilities: ["text_generation", "review", "reasoning"],
    status: "enabled"
  };
}

function fixtureDb() {
  return {
    projects: [
      {
        id: "owner-project",
        name: "Owner project",
        brandTone: "OWNER BRAND MUST NOT LEAK",
        forbiddenWords: "owner-only"
      },
      {
        id: "consumer-project",
        name: "Consumer project",
        brandTone: "CONSUMER BRAND",
        forbiddenWords: "consumer-forbidden"
      }
    ],
    platformAccounts: [
      {
        id: "owner-account",
        projectId: "owner-project",
        platform: "douyin",
        accountName: "Owner account",
        status: "active"
      },
      {
        id: "consumer-account",
        projectId: "consumer-project",
        platform: "wechat",
        accountName: "Consumer account",
        status: "active"
      },
      {
        id: "consumer-account-2",
        projectId: "consumer-project",
        platform: "web",
        accountName: "Consumer account 2",
        status: "active"
      }
    ],
    characters: [{
      id: "character-1",
      projectId: "owner-project",
      ownerAccountId: "owner-account",
      name: "Helpful expert",
      type: "creator",
      status: "active",
      currentPromptVersionId: "prompt-v1",
      visualIdentity: {
        appearance: "calm",
        clothing: "portrait final.svg",
        assetPath: "C:\\private\\portrait.png",
        apiSecret: "API-SECRET-LEAK",
        appearanceSummary: "private folder/portrait final.svg"
      },
      voiceConfig: {
        style: "warm",
        provider: ".voice",
        emotion: "private/voice.json",
        voiceSecret: "VOICE-SECRET-LEAK",
        voiceId: "sk-live-credential-value",
        apiToken: "voice-secret",
        sampleBytes: Buffer.from("private"),
        sample: { type: "Buffer", data: [112, 114, 105, 118, 97, 116, 101] }
      },
      prohibitedExpressions: ["never promise"],
      knowledgeRules: []
    }],
    characterPromptVersions: [
      {
        id: "prompt-v1",
        characterId: "character-1",
        version: 1,
        prompt: "CHARACTER PROMPT V1",
        createdAt: "2026-07-27T00:00:00.000Z"
      },
      {
        id: "prompt-v2",
        characterId: "character-1",
        version: 2,
        prompt: "CHARACTER PROMPT V2",
        createdAt: "2026-07-27T01:00:00.000Z"
      }
    ],
    characterGrants: [{
      id: "grant-1",
      characterId: "character-1",
      ownerProjectId: "owner-project",
      targetProjectId: "consumer-project",
      allowedAccountIds: ["consumer-account"],
      status: "active",
      startsAt: null,
      expiresAt: null,
      revokedAt: null
    }],
    characterUsageLogs: [],
    knowledgeBase: [
      {
        id: "knowledge-owner",
        projectId: "owner-project",
        title: "Owner secret knowledge",
        content: "OWNER KNOWLEDGE MUST NOT LEAK",
        status: "enabled"
      },
      {
        id: "knowledge-consumer",
        projectId: "consumer-project",
        title: "Consumer knowledge",
        content: "CONSUMER KNOWLEDGE",
        status: "enabled"
      },
      {
        id: "knowledge-consumer-disabled-zh",
        projectId: "consumer-project",
        title: "DISABLED CHINESE KNOWLEDGE",
        content: "DISABLED CHINESE KNOWLEDGE MUST NOT REACH MODEL",
        status: "停用"
      },
      {
        id: "knowledge-consumer-stopped-zh",
        projectId: "consumer-project",
        title: "STOPPED CHINESE KNOWLEDGE",
        content: "STOPPED CHINESE KNOWLEDGE MUST NOT REACH MODEL",
        status: "已停用"
      }
    ],
    aiModels: [model("owner-model"), model("consumer-model")],
    accountAiConfigs: [
      {
        projectId: "owner-project",
        accountId: "owner-account",
        defaults: {
          text_generation: { primaryModelId: "owner-model", retryCount: 0 }
        }
      },
      {
        projectId: "consumer-project",
        accountId: "consumer-account",
        defaults: {
          text_generation: { primaryModelId: "consumer-model", retryCount: 0 },
          review: { primaryModelId: "consumer-model", retryCount: 0 }
        }
      }
    ],
    projectAiConfigs: [],
    modelRoutes: [],
    aiExecutionLogs: [],
    aiCostLogs: []
  };
}

function characterWorkflow(overrides = {}) {
  return {
    id: "workflow-1",
    projectId: "consumer-project",
    platformAccountIds: ["consumer-account"],
    targetPlatforms: ["wechat"],
    platformAccounts: [{
      accountId: "consumer-account",
      platform: "wechat",
      accountName: "Consumer account"
    }],
    characterId: "character-1",
    characterSnapshot: {
      name: "stale client name",
      ownerAccountId: "attacker-account",
      promptVersionId: "attacker-version"
    },
    nodeAiConfig: {
      content: {
        retryCount: 0
      }
    },
    ...overrides
  };
}

async function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForServer(baseUrl, child) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("server did not become ready");
}

async function apiRequest(baseUrl, method, pathname, token, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test("composes the exact character system-context order", () => {
  const context = composeCharacterContext({
    knowledgeContext: "KNOWLEDGE",
    platformRules: "PLATFORM",
    character: { prohibitedExpressions: ["PROHIBITED"] },
    promptVersion: { prompt: "CHARACTER" },
    brandRules: "BRAND",
    task: "TASK",
    outputFormat: "OUTPUT"
  });

  const ordered = [
    "KNOWLEDGE",
    "PLATFORM",
    "CHARACTER",
    "PROHIBITED",
    "BRAND",
    "TASK",
    "OUTPUT"
  ].map((value) => context.indexOf(value));
  assert.equal(ordered.every((position) => position >= 0), true);
  assert.deepEqual([...ordered].sort((a, b) => a - b), ordered);
});

test("persists only a server-generated display snapshot for one selected consumer account", () => {
  const db = fixtureDb();
  const selected = resolveWorkflowCharacterSelection(db, characterWorkflow(), "2026-07-27T02:00:00.000Z");

  assert.deepEqual(selected, {
    characterId: "character-1",
    characterSnapshot: {
      name: "Helpful expert",
      ownerAccountId: "owner-account",
      promptVersionId: "prompt-v1"
    }
  });

  assert.throws(
    () => resolveWorkflowCharacterSelection(db, characterWorkflow({
      platformAccountIds: ["consumer-account", "consumer-account-2"]
    })),
    /exactly one/i
  );
});

test("resolves the current character version and access at workflow execution time", () => {
  const db = fixtureDb();
  const workflow = characterWorkflow();
  const access = validateWorkflowExecutionCharacter(
    db,
    workflow,
    "consumer-account",
    "2026-07-27T02:00:00.000Z"
  );

  assert.equal(access.promptVersion.id, "prompt-v1");
  db.characters[0].currentPromptVersionId = "prompt-v2";
  assert.equal(validateWorkflowExecutionCharacter(
    db,
    workflow,
    "consumer-account",
    "2026-07-27T02:00:00.000Z"
  ).promptVersion.id, "prompt-v2");

  db.characterGrants[0].status = "revoked";
  assert.throws(
    () => validateWorkflowExecutionCharacter(
      db,
      workflow,
      "consumer-account",
      "2026-07-27T02:00:00.000Z"
    ),
    /grant/i
  );
});

test("execution snapshot preserves safe prompt text while redacting credentials and paths hidden in free text", () => {
  const snapshot = safeCharacterExecutionSnapshot({
    character: {
      id: "character-safe-snapshot",
      name: "Safe character",
      visualIdentity: {
        appearance: "calm sk-live-supersecret private/voice.wav",
        clothing: { description: "blue", note: "private/voice.wav" },
        unrestricted: "must not be copied"
      },
      voiceConfig: {
        style: "warm sk-live-supersecret",
        provider: "test",
        unrestricted: "must not be copied"
      },
      prohibitedExpressions: ["avoid sk-live-supersecret", "avoid private/voice.wav"]
    },
    promptVersion: { id: "prompt-safe-snapshot", prompt: "safe prompt text" },
    ownerAccount: { id: "owner-safe-snapshot", apiToken: "sk-live-supersecret" }
  });

  assert.equal(snapshot.prompt, "safe prompt text");
  assert.equal(JSON.stringify(snapshot).includes("sk-live"), false);
  assert.equal(JSON.stringify(snapshot).includes("private/voice.wav"), false);
  assert.equal(JSON.stringify(snapshot).includes("unrestricted"), false);
});

test("execution snapshot rejects unsafe top-level identifiers while preserving normal identifiers", () => {
  const access = {
    character: { id: "character-safe", name: "Safe", visualIdentity: {}, voiceConfig: {}, prohibitedExpressions: [] },
    promptVersion: { id: "prompt-safe", prompt: "safe prompt text" },
    ownerAccount: { id: "account-safe" }
  };
  assert.deepEqual(
    Object.fromEntries(Object.entries(safeCharacterExecutionSnapshot(access))
      .filter(([key]) => ["characterId", "promptVersionId", "ownerAccountId", "prompt"].includes(key))),
    {
      characterId: "character-safe",
      promptVersionId: "prompt-safe",
      ownerAccountId: "account-safe",
      prompt: "safe prompt text"
    }
  );

  for (const [pathName, unsafeId] of [
    ["character", "sk-live-character-secret"],
    ["promptVersion", "private/voice.wav"],
    ["ownerAccount", "C:\\private\\account.json"],
    ["character", "credential-secret-value"]
  ]) {
    const poisoned = structuredClone(access);
    poisoned[pathName].id = unsafeId;
    assert.throws(() => safeCharacterExecutionSnapshot(poisoned), /unsafe snapshot identifier/i);
  }
});

test("character workflow selection and runtime require the sole target platform to match its account", () => {
  const db = fixtureDb();
  for (const targetPlatforms of [[], ["web"], ["wechat", "web"]]) {
    assert.throws(() => resolveWorkflowCharacterSelection(db, characterWorkflow({ targetPlatforms })), /platform/i);
  }
  assert.throws(
    () => validateWorkflowExecutionCharacter(db, characterWorkflow(), ""),
    /execution account/i
  );
  assert.equal(resolveWorkflowCharacterSelection(db, characterWorkflow()).characterId, "character-1");
  assert.throws(() => validateScheduledWorkflow(db, characterWorkflow({ targetPlatforms: ["web"] })), /platform/i);
  assert.equal(validateScheduledWorkflow(db, characterWorkflow()).character.id, "character-1");
});

test("uses consumer knowledge, brand, account model config, and writes one sanitized usage snapshot", async () => {
  const db = fixtureDb();
  const requests = [];
  const selectedModels = [];

  const result = await executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "run-1",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: {
      project: db.projects[0],
      platform: "wechat",
      outputFormat: "JSON"
    },
    invoke: async (selectedModel, request) => {
      selectedModels.push(selectedModel.id);
      requests.push(request);
      return {
        output: { ok: true },
        usage: { total_tokens: 5 },
        cost: 0.1
      };
    },
    persistDatabase: () => {}
  });

  assert.deepEqual(result.output, { ok: true });
  assert.deepEqual(selectedModels, ["consumer-model"]);
  assert.equal(requests.length, 1);
  assert.match(requests[0].systemContext, /CONSUMER KNOWLEDGE/);
  assert.match(requests[0].systemContext, /CONSUMER BRAND/);
  assert.match(requests[0].systemContext, /CHARACTER PROMPT V1/);
  assert.match(requests[0].systemContext, /"title"/);
  assert.doesNotMatch(requests[0].systemContext, /OWNER KNOWLEDGE MUST NOT LEAK/);
  assert.doesNotMatch(requests[0].systemContext, /OWNER BRAND MUST NOT LEAK/);
  assert.doesNotMatch(requests[0].systemContext, /DISABLED CHINESE KNOWLEDGE/);
  assert.doesNotMatch(requests[0].systemContext, /STOPPED CHINESE KNOWLEDGE/);
  assert.equal(JSON.stringify(requests[0].input).includes("OWNER KNOWLEDGE MUST NOT LEAK"), false);
  assert.equal(JSON.stringify(requests[0].input).includes("OWNER BRAND MUST NOT LEAK"), false);
  assert.equal(requests[0].input.project.id, "consumer-project");

  assert.equal(db.characterUsageLogs.length, 1);
  const usage = db.characterUsageLogs[0];
  assert.deepEqual({
    characterId: usage.characterId,
    promptVersionId: usage.promptVersionId,
    ownerProjectId: usage.ownerProjectId,
    ownerAccountId: usage.ownerAccountId,
    consumerProjectId: usage.consumerProjectId,
    consumerAccountId: usage.consumerAccountId,
    workflowId: usage.workflowId,
    workflowRunId: usage.workflowRunId,
    nodeKey: usage.nodeKey,
    grantId: usage.grantId
  }, {
    characterId: "character-1",
    promptVersionId: "prompt-v1",
    ownerProjectId: "owner-project",
    ownerAccountId: "owner-account",
    consumerProjectId: "consumer-project",
    consumerAccountId: "consumer-account",
    workflowId: "workflow-1",
    workflowRunId: "run-1",
    nodeKey: "content",
    grantId: "grant-1"
  });
  const serializedUsage = JSON.stringify(usage);
  assert.equal(serializedUsage.includes("CHARACTER PROMPT V1"), true);
  assert.equal(serializedUsage.includes("voice-secret"), false);
  assert.equal(serializedUsage.includes("portrait.png"), false);
  assert.equal(serializedUsage.includes("private"), false);
  assert.equal(serializedUsage.includes("sampleBytes"), false);
  assert.equal(serializedUsage.includes('"data"'), false);
  assert.equal(serializedUsage.includes("API-SECRET-LEAK"), false);
  assert.equal(serializedUsage.includes("VOICE-SECRET-LEAK"), false);
  assert.deepEqual(usage.snapshot, {
    schemaVersion: 1,
    characterId: "character-1",
    promptVersionId: "prompt-v1",
    ownerAccountId: "owner-account",
    characterName: "Helpful expert",
    prompt: "CHARACTER PROMPT V1",
    visualIdentity: {
      appearance: "calm",
      clothing: "portrait final.svg"
    },
    voiceConfig: {
      provider: ".voice",
      style: "warm"
    },
    prohibitedExpressions: ["never promise"]
  });
});

test("default real gateway sends only the consumer-safe character projection", async () => {
  const db = fixtureDb();
  let payload;
  await executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "gateway-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "文案生成",
    capability: "text_generation",
    input: {
      project: db.projects[0],
      knowledge: [{ content: "OWNER KNOWLEDGE MUST NOT LEAK" }],
      brandRules: "OWNER BRAND MUST NOT LEAK",
      topic: { id: "topic-1", title: "Safe topic" },
      platform: "wechat"
    },
    invoke: async (_model, request) => callRealModel({
      route: { provider: "openai", modelName: "test-model" },
      taskType: request.taskType,
      input: request.input,
      systemContext: request.systemContext,
      providerApiKey: "test-key",
      providerBaseUrl: "https://model.test/v1",
      fetchImpl: async (_url, options) => {
        payload = JSON.parse(options.body);
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"title":"ok","body":"","script":"","coverPrompt":"","assetSuggestion":""}' } }],
            usage: { total_tokens: 1 }
          })
        };
      }
    }),
    persistDatabase: () => {}
  });

  assert.deepEqual(payload.messages.map((item) => item.role), ["system", "user"]);
  const serializedMessages = JSON.stringify(payload.messages);
  assert.equal(serializedMessages.includes("OWNER KNOWLEDGE MUST NOT LEAK"), false);
  assert.equal(serializedMessages.includes("OWNER BRAND MUST NOT LEAK"), false);
  assert.match(serializedMessages, /CONSUMER KNOWLEDGE/);
  assert.match(serializedMessages, /CONSUMER BRAND/);
});

test("default M1 workflow keeps completed provider responses without usage explicitly unreported", async () => {
  const db = fixtureDb();
  let providerCalls = 0;

  await executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "unreported-gateway-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "topic-unreported", title: "Safe topic" }, platform: "wechat" },
    providerTransport: {
      providerApiKey: "test-key",
      providerBaseUrl: "https://model.test/v1",
      fetchImpl: async () => {
        providerCalls += 1;
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"title":"ok","body":"","script":"","coverPrompt":"","assetSuggestion":""}' } }]
          })
        };
      }
    },
    persistDatabase: () => {}
  });

  assert.equal(providerCalls, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiExecutionLogs[0].status, "success");
  assert.equal(db.aiExecutionLogs[0].tokenUsage, null);
  assert.equal(db.aiExecutionLogs[0].cost, null);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    pricingStatus: db.aiCostLogs[0].pricingStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "unreported",
    pricingStatus: "estimated",
    tokens: null,
    cost: null
  });
  assert.ok(Number.isInteger(db.aiCostLogs[0].estimatedTokens) && db.aiCostLogs[0].estimatedTokens > 0);
  assert.ok(Number.isFinite(db.aiCostLogs[0].estimatedCost) && db.aiCostLogs[0].estimatedCost >= 0);
  assert.equal(db.aiCostLogs.reduce((sum, item) => sum + Number(item.cost || 0), 0), 0);
  assert.equal(db.characterUsageLogs.length, 1);
});

test("default M1 workflow records usage-only missing pricing as estimate-only", async () => {
  const db = fixtureDb();
  let providerCalls = 0;

  const result = await executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "missing-pricing-gateway-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "topic-missing-pricing", title: "Safe topic" }, platform: "wechat" },
    providerTransport: {
      providerApiKey: "test-key",
      providerBaseUrl: "https://model.test/v1",
      fetchImpl: async () => {
        providerCalls += 1;
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"title":"ok"}' } }],
            usage: { total_tokens: 100 }
          })
        };
      }
    },
    persistDatabase: () => {}
  });

  assert.equal(providerCalls, 1);
  assert.equal(result.cost, null);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiExecutionLogs[0].cost, null);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    pricingStatus: db.aiCostLogs[0].pricingStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "reported",
    pricingStatus: "estimated",
    tokens: 100,
    cost: null,
    estimatedTokens: null,
    estimatedCost: 0.001
  });
  assert.equal(db.aiCostLogs.reduce((sum, item) => sum + Number(item.cost || 0), 0), 0);
  assert.equal(db.characterUsageLogs.length, 1);
});

test("default M1 workflow preserves a top-level provider cost without fabricating token totals", async () => {
  const db = fixtureDb();

  await executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "top-level-cost-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "topic-cost-only" }, platform: "wechat" },
    providerTransport: {
      providerApiKey: "test-key",
      providerBaseUrl: "https://model.test/v1",
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"title":"ok"}' } }],
          cost: 0.75
        })
      })
    },
    persistDatabase: () => {}
  });

  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    pricingStatus: db.aiCostLogs[0].pricingStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "reported",
    pricingStatus: "reported",
    tokens: null,
    cost: 0.75,
    estimatedCost: null
  });
  assert.ok(Number.isInteger(db.aiCostLogs[0].estimatedTokens) && db.aiCostLogs[0].estimatedTokens > 0);
});

test("default M1 workflow honors zero and positive live unit-cost boundaries", async () => {
  for (const { unitCost, expectedCost } of [
    { unitCost: 0, expectedCost: 0 },
    { unitCost: 2, expectedCost: 0.2 }
  ]) {
    const db = fixtureDb();
    db.aiModels.find((item) => item.id === "consumer-model").unitCost = unitCost;

    await executeWorkflowNode({
      db,
      workflow: characterWorkflow(),
      workflowRunId: `unit-cost-${unitCost}-run`,
      accountId: "consumer-account",
      nodeKey: "content",
      taskType: "copy",
      capability: "text_generation",
      input: { topic: { id: `topic-unit-cost-${unitCost}` }, platform: "wechat" },
      providerTransport: {
        providerApiKey: "test-key",
        providerBaseUrl: "https://model.test/v1",
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"title":"ok"}' } }],
            usage: { total_tokens: 100 }
          })
        })
      },
      persistDatabase: () => {}
    });

    assert.equal(db.aiExecutionLogs.length, 1);
    assert.equal(db.aiCostLogs.length, 1);
    assert.deepEqual({
      usageStatus: db.aiCostLogs[0].usageStatus,
      pricingStatus: db.aiCostLogs[0].pricingStatus,
      tokens: db.aiCostLogs[0].tokens,
      cost: db.aiCostLogs[0].cost,
      estimatedCost: db.aiCostLogs[0].estimatedCost
    }, {
      usageStatus: "reported",
      pricingStatus: "reported",
      tokens: 100,
      cost: expectedCost,
      estimatedCost: null
    });
  }
});

test("default M1 workflow records malformed completed responses with and without provider usage", async () => {
  for (const { usage, usageStatus, tokens, cost } of [
    { usage: { total_tokens: 100 }, usageStatus: "reported", tokens: 100, cost: 0.2 },
    { usage: undefined, usageStatus: "unreported", tokens: null, cost: null }
  ]) {
    const db = fixtureDb();
    db.aiModels.find((item) => item.id === "consumer-model").unitCost = 2;
    let providerCalls = 0;
    let failure;

    await assert.rejects(executeWorkflowNode({
      db,
      workflow: characterWorkflow(),
      workflowRunId: "malformed-gateway-run",
      accountId: "consumer-account",
      nodeKey: "content",
      taskType: "copy",
      capability: "text_generation",
      input: { topic: { id: "topic-malformed", title: "Safe topic" }, platform: "wechat" },
      providerTransport: {
        providerApiKey: "test-key",
        providerBaseUrl: "https://model.test/v1",
        fetchImpl: async () => {
          providerCalls += 1;
          return {
            ok: true,
            json: async () => ({
              choices: [{ message: { content: '{"secret":MALFORMED_M1_RAW_SECRET}' } }],
              ...(usage ? { usage } : {})
            })
          };
        }
      },
      persistDatabase: () => {}
    }), (error) => {
      failure = error;
      assert.match(error.message, /model attempts failed|valid json/i);
      return true;
    });

    assert.equal(providerCalls, 1);
    assert.equal(db.aiExecutionLogs.length, 1);
    assert.equal(db.aiExecutionLogs[0].status, "failed");
    assert.equal(db.aiExecutionLogs[0].outputSnapshot, null);
    assert.equal(db.aiExecutionLogs[0].error.message, "模型返回不是有效 JSON");
    assert.equal(db.aiCostLogs.length, 1);
    assert.deepEqual({
      invocationId: db.aiCostLogs[0].invocationId,
      usageStatus: db.aiCostLogs[0].usageStatus,
      tokens: db.aiCostLogs[0].tokens,
      cost: db.aiCostLogs[0].cost
    }, {
      invocationId: db.aiExecutionLogs[0].invocationId,
      usageStatus,
      tokens,
      cost
    });
    if (usageStatus === "unreported") {
      assert.ok(Number.isInteger(db.aiCostLogs[0].estimatedTokens) && db.aiCostLogs[0].estimatedTokens > 0);
      assert.ok(Number.isFinite(db.aiCostLogs[0].estimatedCost) && db.aiCostLogs[0].estimatedCost > 0);
    }
    assert.equal(db.characterUsageLogs.length, 0);
    assert.doesNotMatch(JSON.stringify({ failure, logs: db.aiExecutionLogs, costs: db.aiCostLogs }), /MALFORMED_M1_RAW_SECRET/);
  }
});

test("default M1 malformed usage-only response keeps missing pricing estimate-only", async () => {
  const db = fixtureDb();
  let providerCalls = 0;

  await assert.rejects(executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "malformed-missing-pricing-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "topic-malformed-missing-pricing" }, platform: "wechat" },
    providerTransport: {
      providerApiKey: "test-key",
      providerBaseUrl: "https://model.test/v1",
      fetchImpl: async () => {
        providerCalls += 1;
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '{"secret":MALFORMED_MISSING_PRICING_RAW_SECRET}' } }],
            usage: { total_tokens: 100 }
          })
        };
      }
    },
    persistDatabase: () => {}
  }), /model attempts failed|valid json/i);

  assert.equal(providerCalls, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiExecutionLogs[0].status, "failed");
  assert.equal(db.aiExecutionLogs[0].cost, null);
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    pricingStatus: db.aiCostLogs[0].pricingStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost,
    estimatedTokens: db.aiCostLogs[0].estimatedTokens,
    estimatedCost: db.aiCostLogs[0].estimatedCost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "reported",
    pricingStatus: "estimated",
    tokens: 100,
    cost: null,
    estimatedTokens: null,
    estimatedCost: 0.001
  });
  assert.equal(db.characterUsageLogs.length, 0);
  assert.doesNotMatch(
    JSON.stringify({ logs: db.aiExecutionLogs, costs: db.aiCostLogs }),
    /MALFORMED_MISSING_PRICING_RAW_SECRET/
  );
});

test("default M1 workflow treats a null HTTP 200 payload as a completed unreported response", async () => {
  const db = fixtureDb();
  db.aiModels.find((item) => item.id === "consumer-model").unitCost = 2;

  await assert.rejects(executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "null-payload-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "topic-null-payload" }, platform: "wechat" },
    providerTransport: {
      providerApiKey: "test-key",
      providerBaseUrl: "https://model.test/v1",
      fetchImpl: async () => ({ ok: true, json: async () => null })
    },
    persistDatabase: () => {}
  }));

  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiExecutionLogs[0].status, "failed");
  assert.equal(db.aiCostLogs.length, 1);
  assert.deepEqual({
    invocationId: db.aiCostLogs[0].invocationId,
    usageStatus: db.aiCostLogs[0].usageStatus,
    tokens: db.aiCostLogs[0].tokens,
    cost: db.aiCostLogs[0].cost
  }, {
    invocationId: db.aiExecutionLogs[0].invocationId,
    usageStatus: "unreported",
    tokens: null,
    cost: null
  });
  assert.ok(Number.isInteger(db.aiCostLogs[0].estimatedTokens) && db.aiCostLogs[0].estimatedTokens > 0);
  assert.ok(Number.isFinite(db.aiCostLogs[0].estimatedCost) && db.aiCostLogs[0].estimatedCost > 0);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("creates usage before first persistence and replaying that invocation persistence does not duplicate it", async () => {
  const db = fixtureDb();
  let failPersistence = true;
  let persistCalls = 0;
  const options = {
    db,
    workflow: characterWorkflow(),
    workflowRunId: "recoverable-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "topic-recovery" }, platform: "wechat" },
    invoke: async () => ({ output: "ok", usage: { total_tokens: 1 } }),
    persistDatabase: () => {
      persistCalls += 1;
      if (failPersistence) {
        failPersistence = false;
        throw new Error("disk unavailable");
      }
    }
  };

  await assert.rejects(executeWorkflowNode(options), /disk unavailable/);
  assert.equal(db.characterUsageLogs.length, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.match(db.characterUsageLogs[0].invocationId, /^ai_invocation_/);
  assert.equal(db.characterUsageLogs[0].invocationId, db.aiExecutionLogs[0].invocationId);

  await options.persistDatabase(db);
  assert.equal(db.characterUsageLogs.length, 1);
  assert.equal(persistCalls, 2);
});

test("records separate linked usage for two successful provider invocations with identical input", async () => {
  const db = fixtureDb();
  const options = {
    db,
    workflow: characterWorkflow(),
    workflowRunId: "same-input-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "same-topic" }, platform: "wechat" },
    invoke: async () => ({ output: "ok", usage: { total_tokens: 1 } }),
    persistDatabase: () => {}
  };

  await executeWorkflowNode(options);
  await executeWorkflowNode(options);

  assert.equal(db.characterUsageLogs.length, 2);
  assert.equal(db.aiExecutionLogs.length, 2);
  assert.equal(db.aiCostLogs.length, 2);
  const invocationIds = db.characterUsageLogs.map((item) => item.invocationId);
  assert.equal(new Set(invocationIds).size, 2);
  for (const invocationId of invocationIds) {
    assert.equal(db.aiExecutionLogs.filter((item) => item.invocationId === invocationId).length, 1);
    assert.equal(db.aiCostLogs.filter((item) => item.invocationId === invocationId).length, 1);
  }
});

test("M1 primary and fallback provider failures persist only stable safe error projections", async () => {
  const db = fixtureDb();
  db.accountAiConfigs[1].defaults.text_generation.fallbackModelId = "owner-model";
  const rawFailures = [
    "primary raw body Bearer PRIMARY_SECRET_123 at C:/private/primary.json",
    "fallback prompt sk-fallback-secret-123456 at ../private/fallback.json"
  ];
  let calls = 0;

  await assert.rejects(executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "safe-error-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { topic: { id: "safe-error-topic" }, platform: "wechat" },
    invoke: async () => { throw new Error(rawFailures[calls++]); },
    persistDatabase: () => {}
  }), /model attempts failed/i);

  assert.equal(calls, 2);
  assert.equal(db.aiExecutionLogs.length, 2);
  for (const log of db.aiExecutionLogs) {
    assert.deepEqual(log.error, {
      name: "Error",
      category: "provider_error",
      code: "AI_PROVIDER_ERROR",
      statusCode: null,
      message: "AI provider request failed"
    });
  }
  assert.doesNotMatch(
    JSON.stringify(db.aiExecutionLogs.map((item) => item.error)),
    /PRIMARY_SECRET|fallback-secret|private|raw body|prompt/i
  );
});

test("revalidates before each retry and logs the prompt version used by the successful attempt", async () => {
  const db = fixtureDb();
  let liveDb = db;
  const contexts = [];

  await executeWorkflowNode({
    db,
    workflow: characterWorkflow({
      nodeAiConfig: {
        content: { retryCount: 1 }
      }
    }),
    workflowRunId: "run-retry",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { project: db.projects[1] },
    invoke: async (_selectedModel, request) => {
      contexts.push(request.systemContext);
      if (contexts.length === 1) {
        liveDb = structuredClone(db);
        liveDb.characters[0].currentPromptVersionId = "prompt-v2";
        liveDb.jobs = [{ id: "concurrent-job" }];
        liveDb.characterUsageLogs = [{ id: "concurrent-usage" }];
        throw new Error("retry");
      }
      return { output: "ok", usage: { total_tokens: 1 } };
    },
    loadDatabase: () => liveDb,
    persistDatabase: (savedDb) => {
      liveDb = structuredClone(savedDb);
    }
  });

  assert.match(contexts[0], /CHARACTER PROMPT V1/);
  assert.match(contexts[1], /CHARACTER PROMPT V2/);
  assert.equal(db.characterUsageLogs.length, 2);
  assert.equal(db.characterUsageLogs.find((item) => item.workflowRunId === "run-retry").promptVersionId, "prompt-v2");
  assert.deepEqual(db.jobs, [{ id: "concurrent-job" }]);
  assert.equal(db.characterUsageLogs.some((item) => item.id === "concurrent-usage"), true);
});

test("revocation immediately before an attempt prevents the invoker and usage log", async () => {
  const db = fixtureDb();
  const revokedDb = structuredClone(db);
  revokedDb.characterGrants[0].status = "revoked";
  let loads = 0;
  let invoked = 0;

  await assert.rejects(
    executeWorkflowNode({
      db,
      workflow: characterWorkflow(),
      workflowRunId: "run-revoked",
      accountId: "consumer-account",
      nodeKey: "content",
      taskType: "copy",
      capability: "text_generation",
      input: {},
      loadDatabase: () => {
        loads += 1;
        return loads === 1 ? db : revokedDb;
      },
      invoke: async () => {
        invoked += 1;
        return { output: "must not run" };
      },
      persistDatabase: () => {}
    }),
    /grant/i
  );

  assert.equal(invoked, 0);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("legacy workflows preserve the M1 request and create no character usage", async () => {
  const db = fixtureDb();
  const requests = [];
  await executeWorkflowNode({
    db,
    workflow: {
      id: "legacy-workflow",
      projectId: "consumer-project",
      platformAccountIds: ["consumer-account"],
      nodeAiConfig: { content: { retryCount: 0 } }
    },
    workflowRunId: "legacy-run",
    accountId: "consumer-account",
    nodeKey: "content",
    taskType: "copy",
    capability: "text_generation",
    input: { prompt: "legacy" },
    invoke: async (_selectedModel, request) => {
      requests.push(request);
      return { output: "legacy output", usage: { total_tokens: 1 } };
    },
    persistDatabase: () => {}
  });

  assert.deepEqual(requests, [{
    taskType: "copy",
    input: { prompt: "legacy" }
  }]);
  assert.equal(db.characterUsageLogs.length, 0);
});

test("content revision with a workflow revalidates grants and uses character nodes for generation and review", async () => {
  const db = fixtureDb();
  const workflow = characterWorkflow();
  db.workflows = [workflow];
  db.contentItems = [{
    id: "content-original", projectId: "consumer-project", topicId: "topic-1",
    workflowId: workflow.id, platform: "wechat", contentType: "article",
    title: "Old title", body: "Old body"
  }];
  db.topics = [{ id: "topic-1", projectId: "consumer-project", title: "Topic" }];
  const attempts = [];
  const executeNode = (options) => executeWorkflowNode({
    ...options,
    persistDatabase: () => {},
    invoke: async (selectedModel, request) => {
      attempts.push({ nodeKey: options.nodeKey, selectedModel: selectedModel.id, request });
      return options.nodeKey === "content"
        ? { output: { title: "Revised", body: "Safe body" }, usage: { total_tokens: 3 } }
        : { output: { riskLevel: "低风险", summary: "safe" }, usage: { total_tokens: 2 } };
    }
  });

  const result = await runContentRevision({
    db, original: db.contentItems[0], note: "make it clearer", workflowRunId: "revision-job-1"
  }, { executeNode });

  assert.equal(result.workflow.id, workflow.id);
  assert.deepEqual(attempts.map((item) => item.nodeKey), ["content", "review"]);
  assert.deepEqual(attempts.map((item) => item.selectedModel), ["consumer-model", "consumer-model"]);
  assert.match(attempts[0].request.systemContext, /CHARACTER PROMPT V1/);
  assert.match(attempts[1].request.systemContext, /CHARACTER PROMPT V1/);
  assert.equal(db.characterUsageLogs.length, 2);
  assert.deepEqual(new Set(db.characterUsageLogs.map((item) => item.workflowRunId)), new Set(["revision-job-1"]));

  const revokedDb = fixtureDb();
  revokedDb.workflows = [workflow];
  revokedDb.characterGrants[0].status = "revoked";
  let invoked = 0;
  await assert.rejects(runContentRevision({
    db: revokedDb, original: db.contentItems[0], note: "retry", workflowRunId: "revision-job-revoked"
  }, {
    executeNode: (options) => executeWorkflowNode({
      ...options,
      persistDatabase: () => {},
      invoke: async () => { invoked += 1; return { output: {} }; }
    })
  }), /grant/i);
  assert.equal(invoked, 0);
  assert.equal(revokedDb.characterUsageLogs.length, 0);
});

test("content revision uses the legacy direct path only when content has no workflow", async () => {
  const db = fixtureDb();
  db.topics = [];
  const original = {
    id: "legacy-content", projectId: "consumer-project", topicId: "missing",
    workflowId: "", platform: "wechat", title: "Old", body: "Body"
  };
  let directCalls = 0;
  const result = await runContentRevision({ db, original, note: "legacy", workflowRunId: "legacy-revise" }, {
    directGenerate: async () => {
      directCalls += 1;
      return { output: { title: "Legacy revised", body: "Legacy body" }, source: "mock" };
    },
    directReview: async () => {
      directCalls += 1;
      return { risk: { level: "低风险", summary: "safe", hits: [] }, modelResult: { source: "mock" } };
    }
  });
  assert.equal(result.workflow, null);
  assert.equal(directCalls, 2);

  await assert.rejects(runContentRevision({
    db, original: { ...original, workflowId: "missing-workflow" }, note: "unsafe fallback", workflowRunId: "missing"
  }), /工作流不存在/);
});

test("workflow-linked revision resolves one live matching account before invoking each node once", async () => {
  const db = fixtureDb();
  const workflow = characterWorkflow({ characterId: "", characterSnapshot: null });
  db.workflows = [workflow];
  const original = {
    id: "account-safe-revision", projectId: "consumer-project", topicId: "missing",
    workflowId: workflow.id, platform: "wechat", title: "Old", body: "Body"
  };
  const calls = [];
  const executeNode = async (options) => {
    calls.push({ nodeKey: options.nodeKey, accountId: options.accountId });
    return options.nodeKey === "content"
      ? { output: { title: "New", body: "Safe" } }
      : { output: { riskLevel: "low", summary: "safe" } };
  };

  await runContentRevision({ db, original, note: "revise", workflowRunId: "account-safe" }, { executeNode });
  assert.deepEqual(calls, [
    { nodeKey: "content", accountId: "consumer-account" },
    { nodeKey: "review", accountId: "consumer-account" }
  ]);

  calls.length = 0;
  await assert.rejects(
    runContentRevision({
      db,
      original: { ...original, platform: "web" },
      note: "mismatch",
      workflowRunId: "account-mismatch"
    }, { executeNode }),
    /platform/i
  );
  assert.equal(calls.length, 0);

  workflow.platformAccountIds = ["missing-account"];
  await assert.rejects(
    runContentRevision({ db, original, note: "missing", workflowRunId: "account-missing" }, { executeNode }),
    /account/i
  );
  assert.equal(calls.length, 0);
});

test("scheduler isolates one invalid workflow and logs only sanitized failure data", () => {
  const now = new Date("2026-07-29T05:30:00.000Z");
  const db = fixtureDb();
  db.workflows = [
    characterWorkflow({
      id: "invalid-schedule",
      characterId: "",
      platformAccountIds: ["sk-live-do-not-log"],
      targetPlatforms: ["private/voice.wav"],
      trigger: "* * * * *"
    }),
    characterWorkflow({ id: "valid-schedule-a", characterId: "", trigger: "* * * * *" }),
    characterWorkflow({ id: "valid-schedule-b", characterId: "", trigger: "* * * * *" })
  ];
  const created = [];
  const failures = [];

  const results = checkSchedules(now, {
    readDatabase: () => db,
    transaction: (mutator) => mutator(db),
    createJob: (job) => {
      created.push(job.payload.workflowId);
      return { id: `job-${job.payload.workflowId}` };
    },
    logFailure: (failure) => failures.push(failure)
  });

  assert.deepEqual(created, ["valid-schedule-a", "valid-schedule-b"]);
  assert.equal(results.length, 2);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].scheduleId, "invalid-schedule");
  assert.equal(JSON.stringify(failures).includes("sk-live"), false);
  assert.equal(JSON.stringify(failures).includes("private/voice.wav"), false);
});

test("scheduler isolates invalid due-state data, malformed workflows, and a throwing failure logger", () => {
  const now = new Date("2026-07-29T05:30:00.000Z");
  const db = fixtureDb();
  db.workflows = [
    characterWorkflow({
      id: "invalid-last-run",
      characterId: "",
      trigger: "* * * * *",
      lastScheduledRunAt: "not-a-date"
    }),
    null,
    characterWorkflow({ id: "valid-after-invalid", characterId: "", trigger: "* * * * *" })
  ];
  const created = [];
  let logAttempts = 0;

  assert.doesNotThrow(() => checkSchedules(now, {
    readDatabase: () => db,
    transaction: (mutator) => mutator(db),
    createJob: (job) => {
      created.push(job.payload.workflowId);
      return { id: `job-${job.payload.workflowId}` };
    },
    logFailure: () => {
      logAttempts += 1;
      throw new Error("C:\\private\\logger.txt sk-live-logger-secret");
    }
  }));

  assert.equal(logAttempts, 2);
  assert.deepEqual(created, ["valid-after-invalid"]);
});

test("the default workflow persistence writes character usage to disk", () => {
  const temp = createTempDataDir();
  try {
    const script = `
      const { writeDatabase } = require("./server/db");
      const { executeWorkflowNode } = require("./server/workflowAi");
      const db = ${JSON.stringify(fixtureDb())};
      db.accountAiConfigs[1].defaults.text_generation.retryCount = 0;
      writeDatabase(db);
      executeWorkflowNode({
        db,
        workflow: ${JSON.stringify(characterWorkflow())},
        workflowRunId: "persisted-run",
        accountId: "consumer-account",
        nodeKey: "content",
        taskType: "copy",
        capability: "text_generation",
        input: {},
        invoke: async () => ({ output: "ok", usage: { total_tokens: 1 } })
      }).catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
    `;
    execFileSync(process.execPath, ["-e", script], {
      cwd: path.resolve(__dirname, ".."),
      env: { ...process.env, DATA_DIR: temp.dataDir },
      stdio: "pipe"
    });
    const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));

    assert.equal(persisted.characterUsageLogs.length, 1);
    assert.equal(persisted.characterUsageLogs[0].workflowRunId, "persisted-run");
  } finally {
    temp.cleanup();
  }
});

test("manual queue, workflow.run, and retro.run handlers revalidate character access", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "server", "index.js"), "utf8");
  const manualQueue = source.slice(
    source.indexOf("async function routeWorkflowRun"),
    source.indexOf('jobs.registerHandler("workflow.run"')
  );
  assert.match(manualQueue, /validateWorkflowExecutionCharacter/);

  const workflowHandler = source.slice(
    source.indexOf('jobs.registerHandler("workflow.run"'),
    source.indexOf('jobs.registerHandler("topic.revise"')
  );
  assert.ok(workflowHandler.indexOf("validateWorkflowExecutionCharacter") >= 0);
  assert.ok(workflowHandler.indexOf("validateWorkflowExecutionCharacter") < workflowHandler.indexOf("executeWorkflowNode"));

  const retroHandler = source.slice(
    source.indexOf('jobs.registerHandler("retro.run"'),
    source.indexOf('jobs.registerHandler("retro.revise"')
  );
  assert.ok(retroHandler.indexOf("validateWorkflowExecutionCharacter") >= 0);
  assert.ok(retroHandler.indexOf("validateWorkflowExecutionCharacter") < retroHandler.indexOf("runRetroAnalysis"));
});

test("workflow HTTP API filters selectable characters and owns every persisted snapshot", async (t) => {
  const temp = createTempDataDir();
  const originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = temp.dataDir;
  const { defaultDatabase, hashPassword } = require("../server/db");
  const { ROLES } = require("../server/permissions");
  const db = defaultDatabase();
  const token = "workflow-character-http-token";
  const now = "2026-07-28T00:00:00.000Z";
  const userId = "workflow-character-admin";
  db.users = [{
    id: userId, name: "Workflow admin", phone: userId,
    passwordHash: hashPassword("test-password"), role: ROLES.SUPER_ADMIN,
    status: "启用", createdAt: now
  }];
  db.sessions = [{ id: "workflow-character-session", token, userId, expiresAt: "2999-01-01T00:00:00.000Z" }];
  db.projects = [
    { id: "workflow-owner-project", name: "Owner project", ownerId: userId, status: "active" },
    { id: "workflow-consumer-project", name: "Consumer project", ownerId: userId, status: "active" },
    { id: "workflow-active-project", name: "Active video project", ownerId: userId, status: "active" }
  ];
  db.videoGenerationTasks = [{
    id: "owner-active-video-task", projectId: "workflow-active-project",
    accountId: "workflow-owner-account", videoProjectId: "active-video-project",
    storyboardId: "active-storyboard", shotId: "active-shot", shotVersionId: "active-shot-version",
    modelId: "active-seedance-model", actorId: userId, provider: "seedance",
    controlledInput: { prompt: "controlled" }, controlledInputHash: "a".repeat(64),
    idempotencyKey: "b".repeat(64), characterSnapshots: [], assetSnapshots: [],
    status: "GENERATING", providerTaskId: "supplier-owner-active"
  }];
  db.jobs ||= [];
  db.jobs.push({
    id: "owner-active-video-job", projectId: "workflow-active-project", type: "video.shot.generate",
    payload: { videoGenerationTaskId: "owner-active-video-task" }, status: "QUEUED"
  });
  db.platformAccounts = [
    { id: "workflow-owner-account", projectId: "workflow-owner-project", platform: "web", accountName: "Owner Name", status: "active" },
    { id: "workflow-consumer-account", projectId: "workflow-consumer-project", platform: "wechat", accountName: "Consumer One", status: "active" },
    { id: "workflow-consumer-account-2", projectId: "workflow-consumer-project", platform: "wechat", accountName: "Consumer Two", status: "active" }
  ];
  const characterRows = [
    ["workflow-owned-character", "workflow-consumer-project", "workflow-consumer-account", "Owned Character", "active"],
    ["workflow-granted-character", "workflow-owner-project", "workflow-owner-account", "Granted Character", "active"],
    ["workflow-inactive-character", "workflow-owner-project", "workflow-owner-account", "Inactive Character", "inactive"],
    ["workflow-future-character", "workflow-owner-project", "workflow-owner-account", "Future Character", "active"],
    ["workflow-expired-character", "workflow-owner-project", "workflow-owner-account", "Expired Character", "active"],
    ["workflow-revoked-character", "workflow-owner-project", "workflow-owner-account", "Revoked Character", "active"]
  ];
  db.characters = characterRows.map(([idValue, projectId, ownerAccountId, name, status], index) => ({
    id: idValue, projectId, ownerAccountId, name, type: "creator", status,
    currentPromptVersionId: `workflow-prompt-${index}`,
    visualIdentity: {}, voiceConfig: {}, prohibitedExpressions: [], knowledgeRules: [],
    createdBy: userId, createdAt: now, updatedAt: now
  }));
  db.characterPromptVersions = characterRows.map(([characterId], index) => ({
    id: `workflow-prompt-${index}`, characterId, version: 1, prompt: `Prompt ${index}`,
    changeSummary: "seed", createdBy: userId, createdAt: now
  }));
  db.characterGrants = [
    ["workflow-grant-active", "workflow-granted-character", "active", null, null, null],
    ["workflow-grant-inactive-character", "workflow-inactive-character", "active", null, null, null],
    ["workflow-grant-future", "workflow-future-character", "active", "2999-01-01T00:00:00.000Z", null, null],
    ["workflow-grant-expired", "workflow-expired-character", "active", null, "2000-01-01T00:00:00.000Z", null],
    ["workflow-grant-revoked", "workflow-revoked-character", "revoked", null, null, now]
  ].map(([idValue, characterId, status, startsAt, expiresAt, revokedAt]) => ({
    id: idValue, characterId, ownerProjectId: "workflow-owner-project",
    targetProjectId: "workflow-consumer-project", allowedAccountIds: ["workflow-consumer-account"],
    status, startsAt, expiresAt, revokedAt, createdBy: userId, createdAt: now, updatedAt: now
  }));
  fs.writeFileSync(path.join(temp.dataDir, "ops-platform-db.json"), JSON.stringify(db));

  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, DATA_DIR: temp.dataDir, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    temp.cleanup();
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });
  await waitForServer(baseUrl, child).catch((error) => { throw new Error(`${error.message}\n${stderr}`); });

  const available = await apiRequest(baseUrl, "GET",
    "/api/projects/workflow-consumer-project/available-characters?accountId=workflow-consumer-account", token);
  assert.equal(available.status, 200);
  assert.deepEqual(
    available.body.items.map((item) => [item.character.name, item.ownerAccount.accountName]).sort(),
    [["Granted Character", "Owner Name"], ["Owned Character", "Consumer One"]]
  );

  const created = await apiRequest(baseUrl, "POST", "/api/projects/workflow-consumer-project/workflows", token, {
    name: "Character workflow", platformAccountIds: ["workflow-consumer-account"], targetPlatforms: ["wechat"],
    characterId: "workflow-granted-character",
    characterSnapshot: { name: "Forged", ownerAccountId: "forged", promptVersionId: "forged" },
    promptSnapshot: "must not persist"
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.item.characterId, "workflow-granted-character");
  assert.deepEqual(created.body.item.characterSnapshot, {
    name: "Granted Character", ownerAccountId: "workflow-owner-account", promptVersionId: "workflow-prompt-1"
  });
  assert.equal(Object.hasOwn(created.body.item, "promptSnapshot"), false);

  const mismatchedCreate = await apiRequest(baseUrl, "POST", "/api/projects/workflow-consumer-project/workflows", token, {
    name: "Mismatched character workflow", platformAccountIds: ["workflow-consumer-account"],
    targetPlatforms: ["web"], characterId: "workflow-granted-character"
  });
  assert.equal(mismatchedCreate.status, 400);
  assert.match(mismatchedCreate.body.error, /platform/i);

  const accountFirst = await apiRequest(baseUrl, "POST", "/api/projects/workflow-consumer-project/workflows", token, {
    name: "Invalid account first", platformAccountIds: ["account-does-not-exist"],
    characterId: "character-does-not-exist"
  });
  assert.equal(accountFirst.status, 400);
  assert.match(accountFirst.body.error, /account/i);

  const refreshedSnapshot = await apiRequest(baseUrl, "PATCH",
    `/api/projects/workflow-consumer-project/workflows/${created.body.item.id}`, token,
    {
      characterId: "workflow-granted-character",
      characterSnapshot: { name: "FORGED-PATCH-CHARACTER" },
      promptSnapshot: "FORGED-PATCH-PROMPT"
    });
  assert.equal(refreshedSnapshot.status, 200);
  assert.deepEqual(refreshedSnapshot.body.item.characterSnapshot, {
    name: "Granted Character", ownerAccountId: "workflow-owner-account", promptVersionId: "workflow-prompt-1"
  });

  const mismatchedPatch = await apiRequest(baseUrl, "PATCH",
    `/api/projects/workflow-consumer-project/workflows/${created.body.item.id}`, token,
    { targetPlatforms: ["web"] });
  assert.equal(mismatchedPatch.status, 400);
  assert.match(mismatchedPatch.body.error, /platform/i);

  const invalidSwitch = await apiRequest(baseUrl, "PATCH",
    `/api/projects/workflow-consumer-project/workflows/${created.body.item.id}`, token,
    { platformAccountIds: ["workflow-consumer-account-2"] });
  assert.equal(invalidSwitch.status, 400);

  const removed = await apiRequest(baseUrl, "PATCH",
    `/api/projects/workflow-consumer-project/workflows/${created.body.item.id}`, token,
    {
      characterId: "",
      characterSnapshot: { name: "CLIENT-CHARACTER-SNAPSHOT-MUST-NOT-PERSIST" },
      promptSnapshot: "CLIENT-PROMPT-SNAPSHOT-MUST-NOT-PERSIST"
    });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.item.characterId, "");
  assert.equal(removed.body.item.characterSnapshot, null);
  assert.equal(Object.hasOwn(removed.body.item, "promptSnapshot"), false);
  const persistedAfterRemoval = fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8");
  assert.doesNotMatch(
    persistedAfterRemoval,
    /CLIENT-(?:CHARACTER|PROMPT)-SNAPSHOT-MUST-NOT-PERSIST|FORGED-PATCH-(?:CHARACTER|PROMPT)/
  );

  const legacy = await apiRequest(baseUrl, "POST", "/api/projects/workflow-consumer-project/workflows", token, {
    name: "Legacy workflow",
    platformAccountIds: ["workflow-consumer-account", "workflow-consumer-account-2"]
  });
  assert.equal(legacy.status, 201);
  assert.equal(Boolean(legacy.body.item.characterId), false);

  const uploaded = await apiRequest(baseUrl, "POST",
    "/api/projects/workflow-owner-project/characters/workflow-granted-character/references", token, {
      filename: "deletion-proof.png", mimeType: "image/png", referenceType: "identity",
      contentBase64: Buffer.from("deletion-proof").toString("base64")
    });
  assert.equal(uploaded.status, 201);
  const deletionWorkflow = await apiRequest(baseUrl, "POST", "/api/projects/workflow-consumer-project/workflows", token, {
    name: "Owner deletion workflow", platformAccountIds: ["workflow-consumer-account"],
    targetPlatforms: ["wechat"], characterId: "workflow-granted-character"
  });
  assert.equal(deletionWorkflow.status, 201);
  const executionCountBeforeDelete = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8")).aiExecutionLogs.length;

  const activeTaskDbPath = path.join(temp.dataDir, "ops-platform-db.json");
  const blockedDelete = await apiRequest(baseUrl, "DELETE", "/api/projects/workflow-active-project", token);
  assert.equal(blockedDelete.status, 409);
  const afterBlockedDelete = JSON.parse(fs.readFileSync(activeTaskDbPath, "utf8"));
  assert.equal(afterBlockedDelete.projects.some((item) => item.id === "workflow-active-project"), true);
  assert.equal(afterBlockedDelete.videoGenerationTasks.some((item) => item.id === "owner-active-video-task"), true);
  assert.equal(afterBlockedDelete.jobs.some((item) => item.id === "owner-active-video-job"), true);

  const deletedOwner = await apiRequest(baseUrl, "DELETE", "/api/projects/workflow-owner-project", token);
  assert.equal(deletedOwner.status, 200);
  assert.equal((await apiRequest(baseUrl, "GET",
    "/api/projects/workflow-consumer-project/characters/workflow-granted-character?accountId=workflow-consumer-account", token)).status >= 400, true);
  assert.equal((await apiRequest(baseUrl, "GET",
    "/api/projects/workflow-consumer-project/characters/workflow-granted-character/references?accountId=workflow-consumer-account", token)).status >= 400, true);
  assert.equal((await apiRequest(baseUrl, "GET",
    `/api/projects/workflow-consumer-project/characters/workflow-granted-character/references/${uploaded.body.item.id}/content?accountId=workflow-consumer-account`, token)).status >= 400, true);
  assert.equal((await apiRequest(baseUrl, "POST", `/api/workflows/${deletionWorkflow.body.item.id}/run`, token, {})).status >= 400, true);
  const afterDelete = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
  assert.equal(afterDelete.aiExecutionLogs.length, executionCountBeforeDelete);
  assert.equal(fs.existsSync(path.join(temp.dataDir, "assets", "projects", "workflow-owner-project")), false);
});
