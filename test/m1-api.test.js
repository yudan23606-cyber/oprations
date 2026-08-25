const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { createTempDataDir } = require("./helpers/temp-db");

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

async function request(baseUrl, method, pathname, token, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const payload = response.status === 204 ? null : await response.json();
  return { status: response.status, body: payload };
}

test("M1 account and AI configuration API contracts", async (t) => {
  const temp = createTempDataDir();
  const originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = temp.dataDir;
  const { defaultDatabase, hashPassword } = require("../server/db");
  const { ROLES } = require("../server/permissions");
  const db = defaultDatabase();
  db.aiModels.push({
    id: "model_production_fixture",
    provider: "doubao",
    modelName: "doubao-production-fixture",
    displayName: "Doubao Production Fixture",
    capabilities: ["text_generation", "reasoning", "review"],
    status: "enabled"
  });
  const admin = db.users[0];
  const member = {
    id: "user_member",
    name: "Member",
    phone: "member",
    passwordHash: hashPassword("member-password"),
    role: ROLES.OPERATOR,
    status: admin.status,
    createdAt: new Date().toISOString()
  };
  const projectId = db.projects[0].id;
  const otherProjectId = "project_other";
  const opaqueLogToken = "abcdefghijklmnopqrstuvwxyz1234567890";
  const unsafeProjectId = `Bearer_${opaqueLogToken}`;
  const directCredential = "sk-aaaaaaaa";
  const jwtCredential = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123";
  const vendorCredentials = [
    "ghp_abcdefghijklmnopqrstuvwxyz123456",
    "AKIA1234567890ABCDEF",
    `AIza${"a".repeat(20)}`,
    `xoxb-${"a".repeat(12)}`
  ];
  const credentialLogAttacks = [
    { name: "plaintext-sk", value: directCredential },
    { name: "base64-padded-sk", value: Buffer.from(directCredential).toString("base64") },
    { name: "base64-unpadded-pk", value: Buffer.from("pk-bbbbbbbb").toString("base64").replace(/=+$/u, "") },
    { name: "base64url-rk", value: Buffer.from("rk-cccccccc").toString("base64url") },
    { name: "base64-jwt", value: Buffer.from(jwtCredential).toString("base64") },
    ...vendorCredentials.map((value, index) => ({
      name: `base64url-vendor-${index}`,
      value: Buffer.from(value).toString("base64url")
    }))
  ];
  const unsafeCredentialProjectIds = [
    directCredential,
    Buffer.from(directCredential).toString("base64"),
    Buffer.from("pk-bbbbbbbb").toString("base64url")
  ];
  const adminToken = "token_admin";
  const memberToken = "token_member";
  db.users.push(member);
  db.projects.push({ id: otherProjectId, name: "Other", ownerId: admin.id, status: "active" });
  db.projects.push({ id: unsafeProjectId, name: "Unsafe identifier fixture", ownerId: admin.id, status: "active" });
  unsafeCredentialProjectIds.forEach((projectAttackId, index) => {
    db.projects.push({
      id: projectAttackId,
      name: `Unsafe credential project fixture ${index}`,
      ownerId: admin.id,
      status: "active"
    });
  });
  db.platformAccounts.push({ id: "account_other", projectId: otherProjectId, platform: "douyin", accountName: "Other account", status: "active" });
  db.projectAiConfigs.push({
    id: "legacy-mock-config",
    projectId: otherProjectId,
    defaults: {
      reasoning: { primaryModelId: db.aiModels[0].id, fallbackModelId: db.aiModels[1].id },
      video_generation: { primaryModelId: db.aiModels[0].id }
    }
  });
  db.modelRoutes.unshift({
    id: "route_reasoning",
    capability: "reasoning",
    modelName: db.aiModels[0].modelName,
    provider: db.aiModels[0].provider,
    status: "enabled"
  });
  db.modelRoutes.unshift({
    id: "route_disabled_only",
    capability: "disabled_only",
    modelName: "missing-disabled-model",
    provider: "test",
    status: "disabled"
  });
  db.projectMembers.push({ id: "pm_member", projectId, userId: member.id, role: ROLES.OPERATOR });
  db.sessions.push(
    { id: "session_admin", token: adminToken, userId: admin.id, expiresAt: "2999-01-01T00:00:00.000Z" },
    { id: "session_member", token: memberToken, userId: member.id, expiresAt: "2999-01-01T00:00:00.000Z" }
  );
  db.aiExecutionLogs.push({
    id: "ai_exec_public_contract",
    invocationId: "ai_invocation_must_stay_internal",
    parentInvocationId: "parent_invocation_must_stay_internal",
    rootInvocationId: "root_invocation_must_stay_internal",
    projectId,
    accountId: "account_public_contract",
    workflowId: "workflow_public_contract",
    workflowRunId: "trace_must_stay_internal",
    nodeKey: "video_script",
    taskType: "storyboard.script.generate",
    capability: "text_generation",
    provider: "openai",
    modelId: db.aiModels[0].id,
    modelName: db.aiModels[0].modelName,
    configSource: "account",
    promptHash: "prompt_hash_must_stay_internal",
    inputSnapshot: {
      systemPrompt: "server composed prompt must stay internal",
      userPrompt: "consumer context must stay internal"
    },
    outputSnapshot: { title: "generated output must stay internal" },
    tokenUsage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    cost: 0.02,
    durationMs: 125,
    status: "failed",
    error: {
      name: "Error",
      code: "E_PROVIDER",
      message: "provider failed at C:\\private\\model.log with bearer-secret-value",
      secret: "nested-error-secret"
    },
    createdAt: "2026-08-21T00:00:00.000Z"
  }, {
    id: "C:\\private\\execution.json",
    invocationId: "polluted-invocation",
    projectId,
    accountId: "Bearer ghp_abcdefghijklmnopqrstuvwxyz123456",
    workflowId: "workflow_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nodeKey: "prompt=top-secret",
    taskType: "C:\\private\\task",
    capability: "context=private-facts",
    provider: "Bearer provider-secret",
    modelId: "../models/private",
    modelName: "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
    configSource: "ghp_abcdefghijklmnopqrstuvwxyz123456",
    tokenUsage: {
      prompt_tokens: 11,
      completion_tokens: 12,
      total_tokens: 23,
      prompt_tokens_details: {
        cached_tokens: 4,
        privatePathToken: 456,
        attackerNumeric: 999
      },
      completion_tokens_details: {
        reasoning_tokens: 2,
        bearerToken: 123
      },
      bearerToken: 321,
      nested: { privatePathToken: 654 },
      attackerArray: [{ total_tokens: 777 }]
    },
    cost: 1.25,
    durationMs: 250,
    status: "failed",
    error: {
      name: "sk-proj-errorcredential",
      code: "BearerSecretToken",
      message: "C:\\private\\provider.log prompt=top-secret"
    },
    createdAt: "C:\\private\\timestamp"
  }, {
    id: `Bearer_${opaqueLogToken}`,
    projectId,
    accountId: `bearer-${opaqueLogToken}`,
    workflowId: `BEARER:${opaqueLogToken}`,
    nodeKey: `bearer_${opaqueLogToken}`,
    taskType: Buffer.from("prompt=top-secret").toString("base64url"),
    capability: opaqueLogToken,
    provider: `Bearer-${opaqueLogToken}`,
    modelId: Buffer.from("token=private-model-key").toString("base64url"),
    modelName: Buffer.from("context=private-model-prompt").toString("base64"),
    configSource: `bearer:${opaqueLogToken}`,
    tokenUsage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    cost: 2.5,
    durationMs: 300,
    status: "success",
    createdAt: "2026-08-21T01:00:00.000Z"
  }, ...[
    "models/private/weights",
    "../models/private/weights",
    "C:\\models\\private\\weights",
    "\\\\server\\share\\weights",
    "file:///models/private/weights",
    "https://private.example/models/weights"
  ].map((modelName, index) => ({
    id: `ai_exec_path_attack_${index}`,
    projectId,
    accountId: "account_path_attack",
    workflowId: "workflow_path_attack",
    nodeKey: "video_script",
    taskType: "storyboard.script.generate",
    capability: "text_generation",
    provider: "openai",
    modelId: "gpt-5.6-sol",
    modelName,
    configSource: "account",
    tokenUsage: { total_tokens: 1 },
    cost: 10 + index,
    durationMs: 10,
    status: "failed",
    createdAt: "2026-08-21T02:00:00.000Z"
  })), {
    id: "ai_exec_qualified_model",
    projectId,
    accountId: "account_qualified_model",
    workflowId: "workflow_qualified_model",
    nodeKey: "video_script",
    taskType: "storyboard.script.generate",
    capability: "text_generation",
    provider: "openai",
    modelId: "provider/gpt-5.6-sol",
    modelName: "GPT 5.6 Sol",
    configSource: "account",
    tokenUsage: { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 },
    cost: 0,
    durationMs: 0,
    status: "success",
    createdAt: "2026-08-21T03:00:00+08:00"
  }, {
    id: "ai_exec_benign_base64_name",
    projectId,
    accountId: "account_benign_base64_name",
    workflowId: "workflow_benign_base64_name",
    nodeKey: "video_script",
    taskType: "storyboard.script.generate",
    capability: "text_generation",
    provider: "openai",
    modelId: "gpt-5.6-sol",
    modelName: Buffer.from("ClaudeModel").toString("base64"),
    configSource: "account",
    tokenUsage: { total_tokens: 1 },
    cost: 0.1,
    durationMs: 1,
    status: "success",
    createdAt: "2026-08-21T04:00:00.000Z"
  }, ...credentialLogAttacks.map(({ name, value }, index) => ({
    id: value,
    projectId,
    accountId: value,
    workflowId: value,
    nodeKey: value,
    taskType: value,
    capability: value,
    provider: value,
    modelId: value,
    modelName: value,
    configSource: value,
    tokenUsage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    cost: 30 + index,
    durationMs: 2,
    status: "failed",
    error: null,
    createdAt: "2026-08-21T04:30:00.000Z",
    fixtureName: name
  })), {
    id: "ai_exec_unsafe_project_id",
    projectId: unsafeProjectId,
    accountId: "account_unsafe_project",
    workflowId: "workflow_unsafe_project",
    nodeKey: "video_script",
    taskType: "storyboard.script.generate",
    capability: "text_generation",
    provider: "openai",
    modelId: "gpt-5.6-sol",
    modelName: "GPT 5.6 Sol",
    configSource: "account",
    tokenUsage: { total_tokens: 1 },
    cost: 20,
    durationMs: 1,
    status: "success",
    createdAt: "2026-08-21T05:00:00.000Z"
  }, ...unsafeCredentialProjectIds.map((projectAttackId, index) => ({
    id: `ai_exec_unsafe_credential_project_${index}`,
    projectId: projectAttackId,
    accountId: "account_unsafe_credential_project",
    workflowId: "workflow_unsafe_credential_project",
    nodeKey: "video_script",
    taskType: "storyboard.script.generate",
    capability: "text_generation",
    provider: "openai",
    modelId: "gpt-5.6-sol",
    modelName: "GPT 5.6 Sol",
    configSource: "account",
    tokenUsage: { total_tokens: 1 },
    cost: 50 + index,
    durationMs: 1,
    status: "success",
    createdAt: "2026-08-21T05:30:00.000Z"
  })));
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
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    temp.cleanup();
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });
  await waitForServer(baseUrl, child).catch((error) => {
    throw new Error(`${error.message}\n${stderr}`);
  });

  await t.test("lists, creates, updates, and isolates platform accounts", async () => {
    assert.equal((await request(baseUrl, "GET", `/api/projects/${projectId}/platform-accounts`, memberToken)).status, 200);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${otherProjectId}/platform-accounts`, memberToken)).status, 403);

    const created = await request(baseUrl, "POST", `/api/projects/${projectId}/platform-accounts`, memberToken, {
      platform: "douyin",
      accountName: "Account A",
      contentTypes: ["short_video"],
      apiKey: "must-not-persist",
      credentials: {
        accessToken: "nested-access-credential",
        refreshToken: "nested-refresh-credential",
        sessionToken: "nested-session-credential",
        csrfToken: "nested-csrf-credential",
        authToken: "nested-auth-credential",
        clientSecret: "nested-client-credential",
        secret: "nested-generic-credential"
      }
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.item.projectId, projectId);
    assert.equal(created.body.item.apiKey, undefined);
    assert.deepEqual(created.body.item.credentials, {});

    const updated = await request(baseUrl, "PATCH", `/api/projects/${projectId}/platform-accounts/${created.body.item.id}`, memberToken, { status: "disabled", token: "secret" });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.item.status, "disabled");
    assert.equal(updated.body.item.token, undefined);
    assert.equal((await request(baseUrl, "PATCH", `/api/projects/${otherProjectId}/platform-accounts/${created.body.item.id}`, memberToken, { status: "active" })).status, 403);
  });

  await t.test("lists compatible models and restricts model mutations", async () => {
    const listed = await request(baseUrl, "GET", "/api/ai-models?capability=reasoning", memberToken);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.items.length > 0);
    assert.ok(listed.body.items.every((item) => item.capabilities.includes("reasoning")));
    assert.equal(listed.body.items.some((item) => item.provider === "mock"), false);

    const bootstrap = await request(baseUrl, "GET", "/api/bootstrap", memberToken);
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.body.aiModels.some((item) => item.provider === "mock"), false);
    assert.equal(bootstrap.body.modelRoutes.some((item) => item.provider === "mock"), false);
    assert.equal(bootstrap.body.settings.providers.mock, undefined);

    assert.equal((await request(baseUrl, "POST", "/api/ai-models", memberToken, {
      provider: "openai", modelName: "member-model", capabilities: ["reasoning"]
    })).status, 403);
    const created = await request(baseUrl, "POST", "/api/ai-models", adminToken, {
      provider: "openai", modelName: "admin-model", displayName: "Admin Model", capabilities: ["reasoning"],
      apiKey: "secret", key: "raw-key", providerKey: "provider-key", openaiKey: "openai-key",
      credential: "credential-value", credentials: { key: "nested-key" }
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.item.apiKey, undefined);
    for (const field of ["key", "providerKey", "openaiKey", "credential", "credentials"]) {
      assert.equal(created.body.item[field], undefined, field);
    }
    assert.equal((await request(baseUrl, "POST", "/api/ai-models", adminToken, {
      provider: "openai", modelName: "admin-model", capabilities: ["reasoning"]
    })).status, 409);
    assert.equal((await request(baseUrl, "POST", "/api/ai-models", adminToken, {
      provider: "openai", modelName: "bad-capability", capabilities: ["shell_access"]
    })).status, 400);
    assert.equal((await request(baseUrl, "POST", "/api/ai-models", adminToken, {
      provider: "mock", modelName: "production-mock", capabilities: ["text_generation"]
    })).status, 400);
    assert.equal((await request(baseUrl, "POST", "/api/model-routes", adminToken, {
      taskType: "mock-route", modelName: "mock-route", provider: "mock"
    })).status, 400);
    assert.equal((await request(baseUrl, "PATCH", `/api/ai-models/${created.body.item.id}`, adminToken, { status: "disabled" })).status, 200);
    assert.equal((await request(baseUrl, "PATCH", `/api/ai-models/${created.body.item.id}`, adminToken, {
      capabilities: ["shell_access"]
    })).status, 400);
  });

  await t.test("reads and updates project and account AI config with validation", async () => {
    const initial = await request(baseUrl, "GET", `/api/projects/${projectId}/ai-config`, memberToken);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.effective.disabled_only, undefined);
    const stageModelResponse = await request(baseUrl, "POST", "/api/ai-models", adminToken, {
      provider: "doubao", modelName: "stage-specific-model", displayName: "Stage Specific",
      capabilities: ["text_generation", "reasoning", "review"]
    });
    assert.equal(stageModelResponse.status, 201);
    const model = stageModelResponse.body.item;
    const account = (await request(baseUrl, "POST", `/api/projects/${projectId}/platform-accounts`, memberToken, {
      platform: "xiaohongshu", accountName: "Account B"
    })).body.item;
    const config = { defaults: { reasoning: { primaryModelId: model.id, retryCount: 2 } }, apiKey: "never-store" };

    const projectUpdate = await request(baseUrl, "PATCH", `/api/projects/${projectId}/ai-config`, memberToken, config);
    assert.equal(projectUpdate.status, 200);
    assert.equal(projectUpdate.body.config.apiKey, undefined);
    assert.equal(projectUpdate.body.effective.reasoning.primaryModel.id, model.id);
    const mockModelId = db.aiModels.find((item) => item.provider === "mock").id;
    assert.equal((await request(baseUrl, "PATCH", `/api/projects/${projectId}/ai-config`, memberToken, {
      defaults: { reasoning: { primaryModelId: mockModelId } }
    })).status, 400);

    const stageUpdate = await request(baseUrl, "PATCH", `/api/projects/${projectId}/ai-config`, memberToken, {
      stages: {
        topic: { primaryModelId: model.id },
        content: { primaryModelId: model.id, fallbackModelId: model.id },
        storyboard_generate: { primaryModelId: model.id }
      }
    });
    assert.equal(stageUpdate.status, 200);
    assert.equal(stageUpdate.body.config.stages.content.primaryModelId, model.id);
    assert.equal(stageUpdate.body.effectiveStages.content.primaryModel.id, model.id);
    assert.equal(stageUpdate.body.effectiveStages.content.source, "project-stage");
    assert.equal(stageUpdate.body.effectiveStages.storyboard_generate.primaryModel.id, model.id);
    const topics = await request(baseUrl, "POST", "/api/ai/topics", memberToken, {
      projectId, count: 1, trigger: "stage model routing"
    });
    assert.equal(topics.status, 200);
    assert.equal(topics.body.ai.route.modelName, model.modelName);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${otherProjectId}/ai-config`, memberToken)).status, 403);

    const accountUpdate = await request(baseUrl, "PATCH", `/api/projects/${projectId}/platform-accounts/${account.id}/ai-config`, memberToken, config);
    assert.equal(accountUpdate.status, 200);
    assert.equal(accountUpdate.body.effective.reasoning.source, "account");
    assert.equal((await request(baseUrl, "PATCH", `/api/projects/${projectId}/platform-accounts/${account.id}/ai-config`, memberToken, {
      defaults: { reasoning: { fallbackModelId: mockModelId } }
    })).status, 400);
    assert.equal((await request(baseUrl, "PATCH", `/api/ai-models/${mockModelId}`, adminToken, {
      status: "enabled"
    })).status, 400);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${otherProjectId}/platform-accounts/${account.id}/ai-config`, memberToken)).status, 403);

    const inheritedAccount = (await request(baseUrl, "POST", `/api/projects/${projectId}/platform-accounts`, memberToken, {
      platform: "wechat", accountName: "Inherited Account"
    })).body.item;
    const inherited = await request(baseUrl, "GET", `/api/projects/${projectId}/platform-accounts/${inheritedAccount.id}/ai-config`, memberToken);
    assert.equal(inherited.status, 200);
    assert.equal(inherited.body.effective.reasoning.source, "project");
    assert.equal(inherited.body.effective.reasoning.primaryModel.id, model.id);

    const systemInherited = await request(baseUrl, "GET", `/api/projects/${otherProjectId}/platform-accounts/account_other/ai-config`, adminToken);
    assert.equal(systemInherited.status, 200);
    assert.equal(systemInherited.body.effective.reasoning.source, "system-compatible");
    assert.notEqual(systemInherited.body.effective.reasoning.primaryModel.provider, "mock");
    const legacyProjectConfig = await request(baseUrl, "GET", `/api/projects/${otherProjectId}/ai-config`, adminToken);
    assert.equal(legacyProjectConfig.status, 200);
    assert.equal(legacyProjectConfig.body.effective.video_generation, null);
    assert.equal(JSON.stringify(legacyProjectConfig.body.config).includes(db.aiModels[0].id), false);
    assert.equal(JSON.stringify(legacyProjectConfig.body.config).includes(db.aiModels[1].id), false);

    const invalid = await request(baseUrl, "PATCH", `/api/projects/${projectId}/ai-config`, memberToken, {
      defaults: { video_generation: { primaryModelId: "model_missing" } }
    });
    assert.equal(invalid.status, 400);

    const invalidStage = await request(baseUrl, "PATCH", `/api/projects/${projectId}/ai-config`, memberToken, {
      stages: { unknown_stage: { primaryModelId: model.id } }
    });
    assert.equal(invalidStage.status, 400);
  });

  await t.test("lists only project execution logs and audits mutations without secrets", async () => {
    const ownLogs = await request(baseUrl, "GET", `/api/projects/${projectId}/ai-executions`, memberToken);
    assert.equal(ownLogs.status, 200);
    assert.equal(ownLogs.body.items.length, 12 + credentialLogAttacks.length);
    assert.ok(ownLogs.body.items.every((item) => item.projectId === projectId));
    const execution = ownLogs.body.items.find((item) => item.id === "ai_exec_public_contract");
    assert.deepEqual(execution, {
      id: "ai_exec_public_contract",
      projectId,
      accountId: "account_public_contract",
      workflowId: "workflow_public_contract",
      nodeKey: "video_script",
      taskType: "storyboard.script.generate",
      capability: "text_generation",
      provider: "openai",
      modelId: db.aiModels[0].id,
      modelName: db.aiModels[0].modelName,
      configSource: "account",
      tokenUsage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      cost: 0.02,
      durationMs: 125,
      status: "failed",
      error: { name: "Error", code: "AI_EXECUTION_FAILED", message: "AI model execution failed." },
      createdAt: "2026-08-21T00:00:00.000Z"
    });
    assert.deepEqual(ownLogs.body.items.find((item) => item.cost === 1.25), {
      id: "",
      projectId,
      accountId: "",
      workflowId: "",
      nodeKey: "",
      taskType: "",
      capability: "",
      provider: "",
      modelId: "",
      modelName: "",
      configSource: "",
      tokenUsage: {
        prompt_tokens: 11,
        completion_tokens: 12,
        total_tokens: 23,
        prompt_tokens_details: { cached_tokens: 4 },
        completion_tokens_details: { reasoning_tokens: 2 }
      },
      cost: 1.25,
      durationMs: 250,
      status: "failed",
      error: { name: "Error", code: "AI_EXECUTION_FAILED", message: "AI model execution failed." },
      createdAt: ""
    });
    assert.deepEqual(ownLogs.body.items.find((item) => item.cost === 2.5), {
      id: "",
      projectId,
      accountId: "",
      workflowId: "",
      nodeKey: "",
      taskType: "",
      capability: "",
      provider: "",
      modelId: "",
      modelName: "",
      configSource: "",
      tokenUsage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      cost: 2.5,
      durationMs: 300,
      status: "success",
      error: null,
      createdAt: "2026-08-21T01:00:00.000Z"
    });
    for (let index = 0; index < 6; index += 1) {
      assert.equal(ownLogs.body.items.find((item) => item.cost === 10 + index).modelName, "");
    }
    assert.deepEqual(ownLogs.body.items.find((item) => item.id === "ai_exec_qualified_model"), {
      id: "ai_exec_qualified_model",
      projectId,
      accountId: "account_qualified_model",
      workflowId: "workflow_qualified_model",
      nodeKey: "video_script",
      taskType: "storyboard.script.generate",
      capability: "text_generation",
      provider: "openai",
      modelId: "provider/gpt-5.6-sol",
      modelName: "GPT 5.6 Sol",
      configSource: "account",
      tokenUsage: { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 },
      cost: 0,
      durationMs: 0,
      status: "success",
      error: null,
      createdAt: "2026-08-20T19:00:00.000Z"
    });
    assert.equal(
      ownLogs.body.items.find((item) => item.id === "ai_exec_benign_base64_name").modelName,
      Buffer.from("ClaudeModel").toString("base64")
    );
    for (let index = 0; index < credentialLogAttacks.length; index += 1) {
      assert.deepEqual(ownLogs.body.items.find((item) => item.cost === 30 + index), {
        id: "",
        projectId,
        accountId: "",
        workflowId: "",
        nodeKey: "",
        taskType: "",
        capability: "",
        provider: "",
        modelId: "",
        modelName: "",
        configSource: "",
        tokenUsage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        cost: 30 + index,
        durationMs: 2,
        status: "failed",
        error: null,
        createdAt: "2026-08-21T04:30:00.000Z"
      }, credentialLogAttacks[index].name);
    }
    const unsafeProjectLogs = await request(
      baseUrl,
      "GET",
      `/api/projects/${unsafeProjectId}/ai-executions`,
      adminToken
    );
    assert.equal(unsafeProjectLogs.status, 200);
    assert.equal(unsafeProjectLogs.body.items.length, 1);
    assert.equal(unsafeProjectLogs.body.items[0].projectId, "");
    for (const projectAttackId of unsafeCredentialProjectIds) {
      const unsafeCredentialProjectLogs = await request(
        baseUrl,
        "GET",
        `/api/projects/${projectAttackId}/ai-executions`,
        adminToken
      );
      assert.equal(unsafeCredentialProjectLogs.status, 200);
      assert.equal(unsafeCredentialProjectLogs.body.items.length, 1);
      assert.equal(unsafeCredentialProjectLogs.body.items[0].projectId, "");
    }
    assert.doesNotMatch(
      JSON.stringify(ownLogs.body),
      /"(?:invocationId|parentInvocationId|rootInvocationId|workflowRunId|promptHash|inputSnapshot|outputSnapshot|bearerToken|privatePathToken|attackerNumeric|attackerArray)"|trace_must|server composed prompt|consumer context|generated output|private|bearer|sk-proj|prompt=|context=|nested-error/i
    );
    assert.equal((await request(baseUrl, "GET", `/api/projects/${otherProjectId}/ai-executions`, memberToken)).status, 403);

    const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
    const mutationAudits = persisted.auditLogs.filter((item) => ["platformAccount", "aiConfig", "aiModel"].includes(item.resourceType));
    assert.ok(mutationAudits.length >= 4);
    assert.equal(JSON.stringify(mutationAudits).includes("must-not-persist"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("never-store"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("nested-access-credential"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("nested-refresh-credential"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("nested-client-credential"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("nested-generic-credential"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("nested-session-credential"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("nested-csrf-credential"), false);
    assert.equal(JSON.stringify(mutationAudits).includes("nested-auth-credential"), false);
    assert.equal(JSON.stringify(persisted).includes("must-not-persist"), false);
    assert.equal(JSON.stringify(persisted).includes("never-store"), false);
    assert.equal(JSON.stringify(persisted).includes("nested-access-credential"), false);
    assert.equal(JSON.stringify(persisted).includes("nested-refresh-credential"), false);
    assert.equal(JSON.stringify(persisted).includes("nested-client-credential"), false);
    assert.equal(JSON.stringify(persisted).includes("nested-generic-credential"), false);
    assert.equal(JSON.stringify(persisted).includes("nested-session-credential"), false);
    assert.equal(JSON.stringify(persisted).includes("nested-csrf-credential"), false);
    assert.equal(JSON.stringify(persisted).includes("nested-auth-credential"), false);
  });

  await t.test("admin settings PATCH is independent from workflow account validation", async () => {
    const response = await request(baseUrl, "PATCH", "/api/admin/settings", adminToken, {
      autoMode: true,
      featureFlags: { auditLog: true }
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.settings.autoMode, true);
    assert.equal((await request(baseUrl, "PATCH", "/api/admin/settings", adminToken, {
      apiMode: "mock", activeProvider: "mock"
    })).status, 400);
    assert.equal((await request(baseUrl, "PATCH", "/api/admin/settings", adminToken, {
      providers: { mock: { enabled: true } }
    })).status, 400);
  });

  await t.test("workflow PATCH resolves account snapshots and rejects invalid references", async () => {
    const active = (await request(baseUrl, "POST", `/api/projects/${projectId}/platform-accounts`, memberToken, {
      platform: "douyin", accountName: "Workflow Active", status: "active"
    })).body.item;
    const replacement = (await request(baseUrl, "POST", `/api/projects/${projectId}/platform-accounts`, memberToken, {
      platform: "wechat", accountName: "Workflow Replacement", status: "active"
    })).body.item;
    const inactive = (await request(baseUrl, "POST", `/api/projects/${projectId}/platform-accounts`, memberToken, {
      platform: "xiaohongshu", accountName: "Workflow Inactive", status: "inactive"
    })).body.item;
    const workflow = await request(baseUrl, "POST", `/api/projects/${projectId}/workflows`, memberToken, {
      name: "M1 workflow patch contract",
      targetPlatforms: ["douyin"],
      platformAccountIds: [active.id],
      nodeAiConfig: {
        material: { primaryModelId: db.aiModels[0].id, fallbackModelId: db.aiModels[1].id }
      }
    });
    assert.equal(workflow.status, 201);
    assert.deepEqual(workflow.body.item.nodeAiConfig.material, {
      executionMode: "使用项目默认AI",
      agentId: "",
      modelId: "",
      primaryModelId: db.aiModels[0].id,
      fallbackModelId: db.aiModels[1].id
    });

    for (const accountId of ["account_other", inactive.id, "account_missing"]) {
      const invalid = await request(baseUrl, "PATCH", `/api/projects/${projectId}/workflows/${workflow.body.item.id}`, memberToken, {
        platformAccountIds: [accountId]
      });
      assert.equal(invalid.status, 400, accountId);
    }

    const updated = await request(baseUrl, "PATCH", `/api/projects/${projectId}/workflows/${workflow.body.item.id}`, memberToken, {
      platformAccountIds: [replacement.id]
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.item.platformAccountIds, [replacement.id]);
    assert.equal(updated.body.item.platformAccounts[0].accountId, replacement.id);
    assert.equal(updated.body.item.platformAccounts[0].accountName, "Workflow Replacement");

    assert.equal((await request(baseUrl, "PATCH", `/api/projects/${projectId}/platform-accounts/${replacement.id}`, memberToken, {
      status: "inactive"
    })).status, 200);
    const rejectedRun = await request(baseUrl, "POST", `/api/workflows/${workflow.body.item.id}/run`, memberToken, {});
    assert.equal(rejectedRun.status, 400);
    assert.match(rejectedRun.body.error, new RegExp(`${replacement.id}.*inactive|inactive.*${replacement.id}`, "i"));
  });
});
