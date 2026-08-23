const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const {
  executeWorkflowNode,
  resolveWorkflowAccounts,
  validateWorkflowExecutionAccounts
} = require("../server/workflowAi");

function model(id, capabilities = ["text_generation", "review"]) {
  return { id, modelName: `${id}-model`, provider: "test", capabilities, status: "enabled" };
}

function fixtureDb() {
  return {
    platformAccounts: [
      { id: "account-a", projectId: "project-a", platform: "douyin", accountName: "账号 A", status: "active", contentTypes: ["短视频"] },
      { id: "account-b", projectId: "project-b", platform: "xiaohongshu", accountName: "账号 B", status: "active" },
      { id: "account-off", projectId: "project-a", platform: "wechat", accountName: "停用账号", status: "inactive" }
    ],
    aiModels: [model("account-model"), model("review-model")],
    accountAiConfigs: [{
      projectId: "project-a",
      accountId: "account-a",
      defaults: { text_generation: { primaryModelId: "account-model", retryCount: 0 } }
    }],
    projectAiConfigs: [],
    modelRoutes: [],
    aiExecutionLogs: [],
    aiCostLogs: []
  };
}

test("resolves project-owned account IDs into compatibility snapshots", () => {
  const db = fixtureDb();
  const result = resolveWorkflowAccounts(db, "project-a", ["account-a"]);

  assert.deepEqual(result.platformAccountIds, ["account-a"]);
  assert.equal(result.platformAccounts.length, 1);
  assert.deepEqual(result.platformAccounts[0], {
    ...db.platformAccounts[0],
    accountId: "account-a"
  });
  assert.notStrictEqual(result.platformAccounts[0], db.platformAccounts[0]);
});

test("rejects cross-project and inactive account references", () => {
  const db = fixtureDb();
  for (const [accountId, pattern] of [
    ["account-b", /account-b.*project-a|project-a.*account-b/i],
    ["account-off", /account-off.*inactive|inactive.*account-off/i]
  ]) {
    assert.throws(() => resolveWorkflowAccounts(db, "project-a", [accountId]), (error) => {
      assert.match(error.message, pattern);
      assert.equal(error.statusCode, 400);
      return true;
    });
  }
});

test("keeps legacy embedded account snapshots for one compatibility version", () => {
  const db = fixtureDb();
  const legacy = [{ accountId: "account-a", platform: "douyin", accountName: "旧名称", contentType: "短视频" }];
  const result = resolveWorkflowAccounts(db, "project-a", undefined, legacy);

  assert.deepEqual(result.platformAccountIds, ["account-a"]);
  assert.strictEqual(result.platformAccounts, legacy);
});

test("account inheritance and node override invoke different selected model IDs", async () => {
  const db = fixtureDb();
  const workflow = {
    id: "workflow-a",
    projectId: "project-a",
    platformAccountIds: ["account-a"],
    nodeAiConfig: {
      content: {},
      review: { modelId: "review-model", retryCount: 0 }
    }
  };
  const invoked = [];
  const invoke = async (selectedModel) => {
    invoked.push(selectedModel.id);
    return { output: { ok: true }, usage: { total_tokens: 1 }, cost: 0 };
  };
  const common = {
    db,
    workflow,
    workflowRunId: "run-a",
    accountId: "account-a",
    input: { prompt: "hello" },
    invoke,
    persistDatabase: () => {}
  };

  await executeWorkflowNode({
    ...common,
    nodeKey: "content",
    taskType: "文案生成",
    capability: "text_generation"
  });
  await executeWorkflowNode({
    ...common,
    nodeKey: "review",
    taskType: "风险审核",
    capability: "review"
  });

  assert.deepEqual(invoked, ["account-model", "review-model"]);
  assert.deepEqual(
    db.aiExecutionLogs.map((item) => ({ accountId: item.accountId, workflowId: item.workflowId, workflowRunId: item.workflowRunId, nodeKey: item.nodeKey })),
    [
      { accountId: "account-a", workflowId: "workflow-a", workflowRunId: "run-a", nodeKey: "content" },
      { accountId: "account-a", workflowId: "workflow-a", workflowRunId: "run-a", nodeKey: "review" }
    ]
  );
});

test("workflow UI serializes stable IDs and capability-filtered model selectors", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "views", "workflows.js"), "utf8");
  assert.match(source, /name="platformAccountIds"/);
  assert.match(source, /formData\.getAll\("platformAccountIds"\)/);
  assert.match(source, /model\.capabilities\.includes\(capability\)/);
  assert.match(source, /name="\$\{nodeKey\}PrimaryModelId"/);
  assert.match(source, /name="\$\{nodeKey\}FallbackModelId"/);
  assert.doesNotMatch(source, /name="platformAccountsText"/);
});

test("workflow UI serializes primary and fallback models for every M1 stage", async () => {
  global.location = { hostname: "localhost" };
  global.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const moduleUrl = `${pathToFileURL(path.join(__dirname, "..", "src", "views", "workflows.js")).href}?stage=${Date.now()}`;
  const { workflowPayloadFromFormData } = await import(moduleUrl);
  const form = new FormData();
  for (const stage of ["material", "content", "review", "retro"]) {
    form.set(`${stage}PrimaryModelId`, `${stage}-primary`);
    form.set(`${stage}FallbackModelId`, `${stage}-fallback`);
  }

  const payload = workflowPayloadFromFormData(form);
  for (const stage of ["material", "content", "review", "retro"]) {
    assert.deepEqual(payload.nodeAiConfig[stage], {
      primaryModelId: `${stage}-primary`,
      fallbackModelId: `${stage}-fallback`
    });
  }
});

test("workflow execution routes all four M1 nodes through resolved orchestration", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "server", "index.js"), "utf8");
  for (const nodeKey of ["material", "content", "review", "retro"]) {
    assert.match(source, new RegExp(`nodeKey: "${nodeKey}"`));
  }
  assert.match(source, /platformAccountIds: resolvedAccounts\.platformAccountIds/);
});

test("scheduler-queued workflow and retro handlers validate live accounts before models", () => {
  const db = fixtureDb();
  db.platformAccounts.find((item) => item.id === "account-a").status = "inactive";
  const workflow = {
    id: "workflow-a",
    projectId: "project-a",
    platformAccountIds: ["account-a"],
    platformAccounts: [{ accountId: "account-a", platform: "douyin" }]
  };
  assert.throws(
    () => validateWorkflowExecutionAccounts(db, workflow),
    /account-a.*inactive|inactive.*account-a/i
  );

  const source = fs.readFileSync(path.join(__dirname, "..", "server", "index.js"), "utf8");
  const workflowHandler = source.slice(
    source.indexOf('jobs.registerHandler("workflow.run"'),
    source.indexOf('jobs.registerHandler("topic.revise"')
  );
  assert.ok(workflowHandler.indexOf("validateWorkflowExecutionAccounts(db, workflow)") >= 0);
  assert.ok(workflowHandler.indexOf("validateWorkflowExecutionAccounts(db, workflow)") < workflowHandler.indexOf("executeWorkflowNode"));

  const retroHandler = source.slice(
    source.indexOf('jobs.registerHandler("retro.run"'),
    source.indexOf('jobs.registerHandler("retro.revise"')
  );
  assert.ok(retroHandler.indexOf("validateWorkflowExecutionAccounts") >= 0);
  assert.ok(retroHandler.indexOf("validateWorkflowExecutionAccounts") < retroHandler.indexOf("runRetroAnalysis"));
});
