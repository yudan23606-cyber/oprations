const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const {
  composeCharacterContext,
  resolveWorkflowCharacterSelection,
  validateWorkflowExecutionCharacter
} = require("../server/characterPrompt");
const { executeWorkflowNode } = require("../server/workflowAi");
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
        apiSecret: "API-SECRET-LEAK"
      },
      voiceConfig: {
        style: "warm",
        provider: ".voice",
        emotion: "private/voice.json",
        voiceSecret: "VOICE-SECRET-LEAK",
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
          text_generation: { primaryModelId: "consumer-model", retryCount: 0 }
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

test("uses consumer knowledge, brand, account model config, and writes one sanitized usage snapshot", async () => {
  const db = fixtureDb();
  const requests = [];
  const selectedModels = [];

  const result = await executeWorkflowNode({
    db,
    workflow: characterWorkflow(),
    workflowRunId: "run-1",
    accountId: "",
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
  assert.equal(serializedUsage.includes("CHARACTER PROMPT"), false);
  assert.equal(serializedUsage.includes("voice-secret"), false);
  assert.equal(serializedUsage.includes("portrait.png"), false);
  assert.equal(serializedUsage.includes("private"), false);
  assert.equal(serializedUsage.includes("sampleBytes"), false);
  assert.equal(serializedUsage.includes('"data"'), false);
  assert.equal(serializedUsage.includes("API-SECRET-LEAK"), false);
  assert.equal(serializedUsage.includes("VOICE-SECRET-LEAK"), false);
  assert.deepEqual(usage.snapshot.visualIdentity, { appearance: "calm" });
  assert.deepEqual(usage.snapshot.voiceConfig, { style: "warm" });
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
