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
  const contentType = response.headers.get("content-type") || "";
  const payload = contentType.startsWith("application/json")
    ? await response.json()
    : Buffer.from(await response.arrayBuffer());
  return { status: response.status, body: payload, headers: response.headers };
}

function member(id, projectId, permissions = []) {
  return {
    id: `pm_${id}_${projectId}`,
    projectId,
    userId: id,
    role: permissions.includes("project:admin") ? "项目负责人" : "运营人员",
    permissions,
    createdAt: "2026-07-27T00:00:00.000Z"
  };
}

test("M2 character API contracts", async (t) => {
  const temp = createTempDataDir();
  const originalDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = temp.dataDir;
  const { defaultDatabase, hashPassword } = require("../server/db");
  const { ROLES } = require("../server/permissions");
  const db = defaultDatabase();
  const now = "2026-07-27T00:00:00.000Z";
  const ownerProjectId = "project_owner";
  const consumerProjectId = "project_consumer";
  const unrelatedProjectId = "project_unrelated";
  const ownerAccountId = "account_owner";
  const consumerAccountId = "account_consumer";
  const seededCharacterId = "character_seed";
  const seededVersionId = "character_prompt_version_seed";
  const foreignCharacterId = "character_foreign_invisible";
  const foreignVersionId = "character_prompt_version_foreign";
  const brokenReferenceId = "reference_io_failure";
  const brokenRelativePath = `assets/projects/${ownerProjectId}/characters/${seededCharacterId}/broken.png`;
  const tokens = {
    ownerAdmin: "token_owner_admin",
    ownerMember: "token_owner_member",
    consumer: "token_consumer",
    consumerMember: "token_consumer_member",
    unrelated: "token_unrelated"
  };
  const users = [
    ["user_owner_admin", "Owner admin"],
    ["user_owner_member", "Owner member"],
    ["user_consumer", "Consumer member"],
    ["user_unrelated", "Unrelated member"],
    ["user_consumer_member", "Consumer ordinary member"]
  ].map(([id, name]) => ({
    id,
    name,
    phone: id,
    passwordHash: hashPassword("test-password"),
    role: ROLES.OPERATOR,
    status: "启用",
    createdAt: now
  }));

  db.users = users;
  db.projects = [
    { id: ownerProjectId, name: "Owner", ownerId: users[0].id, status: "active", createdAt: now },
    { id: consumerProjectId, name: "Consumer", ownerId: users[2].id, status: "active", createdAt: now },
    { id: unrelatedProjectId, name: "Unrelated", ownerId: users[3].id, status: "active", createdAt: now }
  ];
  db.projectMembers = [
    member(users[0].id, ownerProjectId, ["project:admin"]),
    member(users[1].id, ownerProjectId),
    member(users[2].id, consumerProjectId),
    member(users[3].id, unrelatedProjectId),
    member(users[4].id, consumerProjectId)
  ];
  db.platformAccounts = [
    { id: ownerAccountId, projectId: ownerProjectId, platform: "douyin", accountName: "Owner account", status: "active" },
    { id: consumerAccountId, projectId: consumerProjectId, platform: "wechat", accountName: "Consumer account", status: "active" },
    { id: "account_unrelated", projectId: unrelatedProjectId, platform: "web", accountName: "Unrelated account", status: "active" },
    { id: "account_unrelated_inactive", projectId: unrelatedProjectId, platform: "web", accountName: "Inactive unrelated", status: "inactive" },
    { id: "account_unrelated_pending", projectId: unrelatedProjectId, platform: "web", accountName: "Pending unrelated", status: "pending" }
  ];
  db.characters = [{
    id: seededCharacterId,
    projectId: ownerProjectId,
    ownerAccountId,
    name: "Seed role",
    type: "human",
    summary: "seeded",
    status: "active",
    currentPromptVersionId: seededVersionId,
    visualIdentity: {},
    voiceConfig: {},
    prohibitedExpressions: [],
    knowledgeRules: [],
    diagnostic: { location: "private/voice.json" },
    extraField: "must-not-enter-api",
    createdBy: users[0].id,
    createdAt: now,
    updatedAt: now
  }, {
    id: foreignCharacterId,
    projectId: unrelatedProjectId,
    ownerAccountId: "account_unrelated",
    name: "Foreign invisible role",
    type: "human",
    status: "active",
    currentPromptVersionId: foreignVersionId,
    visualIdentity: {},
    voiceConfig: {},
    prohibitedExpressions: [],
    knowledgeRules: [],
    createdBy: users[3].id,
    createdAt: now,
    updatedAt: now
  }];
  db.characterPromptVersions = [{
    id: seededVersionId,
    characterId: seededCharacterId,
    version: 1,
    prompt: "Seed prompt",
    changeSummary: "Initial prompt",
    sourceVersionId: null,
    createdBy: users[0].id,
    createdAt: now
  }, {
    id: foreignVersionId,
    characterId: foreignCharacterId,
    version: 1,
    prompt: "Foreign prompt",
    changeSummary: "Initial prompt",
    sourceVersionId: null,
    createdBy: users[3].id,
    createdAt: now
  }];
  db.characterReferences = [{
    id: brokenReferenceId,
    characterId: seededCharacterId,
    filename: "broken.png",
    mimeType: "image/png",
    referenceType: "face",
    sizeBytes: 0,
    sha256: "broken",
    relativePath: brokenRelativePath,
    status: "active",
    createdBy: users[0].id,
    createdAt: now,
    updatedAt: now
  }];
  db.characterGrants = [{
    id: "grant_revoked",
    characterId: seededCharacterId,
    ownerProjectId,
    targetProjectId: consumerProjectId,
    allowedAccountIds: [consumerAccountId],
    status: "revoked",
    startsAt: null,
    expiresAt: null,
    revokedAt: now,
    revokedBy: users[0].id,
    createdBy: users[0].id,
    createdAt: now,
    updatedAt: now
  }];
  db.characterUsageLogs = [{
    id: "usage_seed",
    characterId: seededCharacterId,
    promptVersionId: seededVersionId,
    ownerProjectId,
    ownerAccountId,
    consumerProjectId,
    consumerAccountId,
    workflowId: "workflow_seed",
    workflowRunId: "workflow_run_seed",
    nodeKey: "content",
    grantId: "grant_revoked",
    snapshot: {
      characterName: "Seed role",
      prompt: "templates/prompt.md",
      apiToken: "must-not-leak",
      absolutePath: "C:\\secret\\asset.png",
      diagnostic: { location: "private/usage.json" }
    },
    createdAt: now
  }];
  db.sessions = Object.entries(tokens).map(([key, token]) => ({
    id: `session_${key}`,
    token,
    userId: {
      ownerAdmin: users[0].id,
      ownerMember: users[1].id,
      consumer: users[2].id,
      consumerMember: users[4].id,
      unrelated: users[3].id
    }[key],
    expiresAt: "2999-01-01T00:00:00.000Z"
  }));
  fs.writeFileSync(path.join(temp.dataDir, "ops-platform-db.json"), JSON.stringify(db));
  fs.mkdirSync(path.join(temp.dataDir, ...brokenRelativePath.split("/")), { recursive: true });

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

  let createdCharacter;
  let initialVersion;
  let secondVersion;
  let activeGrant;
  let reference;
  const secretPrompt = "templates/prompt.md";
  const referenceBytes = Buffer.from("safe-image-bytes");

  await t.test("malformed JSON is a stable client error", async () => {
    const response = await fetch(`${baseUrl}/api/projects/${ownerProjectId}/characters`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.ownerAdmin}`,
        "Content-Type": "application/json"
      },
      body: "{"
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Invalid JSON body" });
  });

  await t.test("missing and foreign invisible reads converge to 404 without account leakage", async () => {
    const paths = [
      `/api/projects/${consumerProjectId}/characters/missing`,
      `/api/projects/${consumerProjectId}/characters/missing/references`,
      `/api/projects/${consumerProjectId}/characters/missing/references/missing/content`,
      `/api/projects/${consumerProjectId}/characters/${seededCharacterId}`
    ];
    for (const pathname of paths) {
      const response = await request(baseUrl, "GET", pathname, tokens.consumerMember);
      assert.equal(response.status, 404, pathname);
      assert.deepEqual(response.body, { error: "Character not found" }, pathname);
    }

    const foreign = await request(
      baseUrl,
      "GET",
      `/api/projects/${consumerProjectId}/characters/${foreignCharacterId}?accountId=${consumerAccountId}`,
      tokens.consumerMember
    );
    assert.equal(foreign.status, 404);
    assert.deepEqual(foreign.body, { error: "Character not found" });
    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/available-characters`, tokens.consumerMember)).status, 400);
    const blankAccount = await request(
      baseUrl,
      "GET",
      `/api/projects/${ownerProjectId}/characters?accountId=%20`,
      tokens.ownerMember
    );
    assert.equal(blankAccount.status, 400);
    assert.deepEqual(blankAccount.body, { error: "accountId is required" });
  });

  await t.test("unexpected reference I/O failures return a stable path-free 500", async () => {
    const response = await request(
      baseUrl,
      "GET",
      `/api/projects/${ownerProjectId}/characters/${seededCharacterId}/references/${brokenReferenceId}/content`,
      tokens.ownerAdmin
    );
    assert.equal(response.status, 500);
    assert.deepEqual(response.body, { error: "Internal Server Error" });
    assert.equal(JSON.stringify(response.body).includes(temp.dataDir), false);
    assert.equal(stderr.includes(temp.dataDir), false);
  });

  await t.test("owner members list and read characters while only project admins create or update", async () => {
    const listed = await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters`, tokens.ownerMember);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.items.map((item) => item.id), [seededCharacterId]);
    assert.equal(listed.body.items[0].diagnostic, undefined);
    assert.equal(listed.body.items[0].extraField, undefined);

    const deniedCreate = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters`, tokens.ownerMember, {
      ownerAccountId,
      name: "Denied",
      type: "human",
      prompt: secretPrompt
    });
    assert.equal(deniedCreate.status, 403);

    const created = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters`, tokens.ownerAdmin, {
      ownerAccountId,
      name: "API role",
      type: "human",
      prompt: secretPrompt,
      status: "active",
      absolutePath: "C:\\private\\character.json",
      diagnostic: { location: "private/voice.json" },
      extraField: "must-not-persist",
      apiToken: "character-token",
      knowledgeRules: [{
        sourceUrl: "https://example.com/knowledge/guide.md",
        rule: "Keep source URLs intact",
        relativePath: "assets/private/guide.md",
        absolutePath: "C:\\private\\guide.md",
        cachePath: "runtime/cache/guide.md"
      }],
      voiceConfig: {
        provider: "voice-provider",
        style: "calm",
        sampleLocation: "private/voice.json",
        credentials: { apiKey: "voice-key", token: "voice-token" }
      }
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.item.name, "API role");
    assert.equal(created.body.item.absolutePath, undefined);
    assert.equal(created.body.item.apiToken, undefined);
    assert.equal(created.body.item.voiceConfig.credentials, undefined);
    assert.equal(created.body.item.voiceConfig.sampleLocation, undefined);
    assert.equal(created.body.item.diagnostic, undefined);
    assert.equal(created.body.item.extraField, undefined);
    assert.equal(created.body.item.knowledgeRules[0].sourceUrl, "https://example.com/knowledge/guide.md");
    assert.equal(created.body.item.knowledgeRules[0].rule, "Keep source URLs intact");
    assert.equal(created.body.item.knowledgeRules[0].relativePath, undefined);
    assert.equal(created.body.item.knowledgeRules[0].absolutePath, undefined);
    assert.equal(created.body.item.knowledgeRules[0].cachePath, undefined);
    createdCharacter = created.body.item;

    const detail = await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}`, tokens.ownerMember);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.item.id, createdCharacter.id);

    assert.equal((await request(baseUrl, "PATCH", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}`, tokens.ownerMember, {
      summary: "denied"
    })).status, 403);
    const updated = await request(baseUrl, "PATCH", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}`, tokens.ownerAdmin, {
      summary: "updated",
      sessionToken: "must-not-persist",
      storagePath: "C:\\private\\updated.json",
      diagnostic: { location: "private/update.json" },
      extraField: "must-not-persist"
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.item.summary, "updated");
    assert.equal(updated.body.item.sessionToken, undefined);
    assert.equal(updated.body.item.storagePath, undefined);
    assert.equal(updated.body.item.diagnostic, undefined);
    assert.equal(updated.body.item.extraField, undefined);

    const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
    const persistedCharacter = persisted.characters.find((item) => item.id === createdCharacter.id);
    assert.equal(persistedCharacter.diagnostic, undefined);
    assert.equal(persistedCharacter.extraField, undefined);
    assert.equal(persistedCharacter.voiceConfig.sampleLocation, undefined);
  });

  await t.test("prompt versions are immutable, incrementing, and rollback creates a new version", async () => {
    const initial = await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/prompt-versions`, tokens.ownerMember);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.items.length, 1);
    initialVersion = initial.body.items[0];
    assert.equal(initialVersion.prompt, "templates/prompt.md");

    assert.equal((await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/prompt-versions`, tokens.ownerMember, {
      prompt: "Denied V2",
      expectedCurrentVersionId: initialVersion.id
    })).status, 403);
    const created = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/prompt-versions`, tokens.ownerAdmin, {
      prompt: "Prompt V2 private audit text",
      changeSummary: "V2",
      expectedCurrentVersionId: initialVersion.id,
      authToken: "must-not-persist"
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.item.version, 2);
    secondVersion = created.body.item;

    const conflict = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/prompt-versions`, tokens.ownerAdmin, {
      prompt: "stale",
      expectedCurrentVersionId: initialVersion.id
    });
    assert.equal(conflict.status, 409);

    const rollback = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/rollback`, tokens.ownerAdmin, {
      sourceVersionId: initialVersion.id,
      expectedCurrentVersionId: secondVersion.id
    });
    assert.equal(rollback.status, 201);
    assert.equal(rollback.body.item.version, 3);
    assert.equal(rollback.body.item.sourceVersionId, initialVersion.id);
  });

  await t.test("owner admins manage grants and consumers cannot regrant", async () => {
    assert.equal((await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants`, tokens.ownerMember)).status, 403);
    const invalidWindow = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants`, tokens.ownerAdmin, {
      targetProjectId: consumerProjectId,
      allowedAccountIds: [consumerAccountId],
      startsAt: "2030-01-01T12:00:00.000Z",
      expiresAt: "2030-01-01T12:00:00.000Z"
    });
    assert.equal(invalidWindow.status, 400);
    assert.deepEqual(invalidWindow.body, { error: "expiresAt must be later than startsAt" });
    const created = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants`, tokens.ownerAdmin, {
      targetProjectId: consumerProjectId,
      allowedAccountIds: [consumerAccountId],
      status: "active",
      credentials: { accessToken: "grant-secret" }
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.item.targetProjectId, consumerProjectId);
    activeGrant = created.body.item;

    const listed = await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants`, tokens.ownerAdmin);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.items.map((item) => item.id), [activeGrant.id]);

    const updated = await request(baseUrl, "PATCH", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants/${activeGrant.id}`, tokens.ownerAdmin, {
      expiresAt: "2999-01-01T00:00:00.000Z",
      privateKey: "grant-private-key"
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.item.expiresAt, "2999-01-01T00:00:00.000Z");
    const invalidPartial = await request(baseUrl, "PATCH", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants/${activeGrant.id}`, tokens.ownerAdmin, {
      startsAt: "2999-01-01T00:00:00.000Z"
    });
    assert.equal(invalidPartial.status, 400);
    assert.deepEqual(invalidPartial.body, { error: "expiresAt must be later than startsAt" });
    const clearedExpiry = await request(baseUrl, "PATCH", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants/${activeGrant.id}`, tokens.ownerAdmin, {
      expiresAt: null
    });
    assert.equal(clearedExpiry.status, 200);
    assert.equal(clearedExpiry.body.item.expiresAt, null);

    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/grants`, tokens.consumerMember)).status, 403);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/grants?accountId=${consumerAccountId}`, tokens.consumer)).status, 404);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/usage`, tokens.consumerMember)).status, 403);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/usage?accountId=${consumerAccountId}`, tokens.consumer)).status, 404);

    const prohibited = await request(baseUrl, "POST", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/grants?accountId=${consumerAccountId}`, tokens.consumer, {
      targetProjectId: unrelatedProjectId,
      allowedAccountIds: ["account_unrelated"]
    });
    assert.equal(prohibited.status, 403);

    assert.equal((await request(baseUrl, "POST", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/grants`, tokens.consumer, {
      targetProjectId: unrelatedProjectId,
      allowedAccountIds: ["account_unrelated"]
    })).status, 403);
    assert.equal((await request(baseUrl, "PATCH", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/grants/${activeGrant.id}`, tokens.consumer, {
      status: "revoked"
    })).status, 403);
    assert.equal((await request(baseUrl, "PATCH", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}`, tokens.consumer, {
      summary: "prohibited"
    })).status, 403);
    assert.equal((await request(baseUrl, "POST", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/prompt-versions`, tokens.consumer, {
      prompt: "prohibited",
      expectedCurrentVersionId: secondVersion.id
    })).status, 403);
    assert.equal((await request(baseUrl, "POST", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/rollback`, tokens.consumer, {
      sourceVersionId: initialVersion.id,
      expectedCurrentVersionId: secondVersion.id
    })).status, 403);
  });

  await t.test("owner admins can discover minimal grant targets and active target-account names", async () => {
    const targetsPath = `/api/projects/${ownerProjectId}/character-grant-targets`;
    const targets = await request(baseUrl, "GET", targetsPath, tokens.ownerAdmin);
    assert.equal(targets.status, 200);
    assert.deepEqual(targets.body.items, [
      { id: ownerProjectId, name: "Owner" },
      { id: consumerProjectId, name: "Consumer" },
      { id: unrelatedProjectId, name: "Unrelated" }
    ]);
    assert.equal(JSON.stringify(targets.body).includes("ownerId"), false);
    assert.equal(JSON.stringify(targets.body).includes("status"), false);
    assert.equal((await request(baseUrl, "GET", targetsPath, tokens.ownerMember)).status, 403);
    assert.equal((await request(baseUrl, "GET", targetsPath, tokens.consumer)).status, 403);

    const accounts = await request(
      baseUrl,
      "GET",
      `${targetsPath}/${unrelatedProjectId}/accounts`,
      tokens.ownerAdmin
    );
    assert.equal(accounts.status, 200);
    assert.deepEqual(accounts.body.items, [{ id: "account_unrelated", accountName: "Unrelated account" }]);
    assert.equal(JSON.stringify(accounts.body).includes("platform"), false);
    assert.equal(JSON.stringify(accounts.body).includes("projectId"), false);
    assert.equal((await request(baseUrl, "GET", `${targetsPath}/missing/accounts`, tokens.ownerAdmin)).status, 404);
  });

  await t.test("effective grants expose available character reads but revoked access stays unusable", async () => {
    const available = await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/available-characters?accountId=${consumerAccountId}`, tokens.consumerMember);
    assert.equal(available.status, 200);
    assert.deepEqual(available.body.items.map((item) => item.character.id), [createdCharacter.id]);

    const detail = await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}?accountId=${consumerAccountId}`, tokens.consumerMember);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.item.id, createdCharacter.id);
    assert.equal(detail.body.item.accessSource, "granted");
    assert.equal(detail.body.item.grant, undefined);

    const revoked = await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${seededCharacterId}?accountId=${consumerAccountId}`, tokens.consumer);
    assert.equal(revoked.status, 400);

    const unrelated = await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters/missing`, tokens.unrelated);
    assert.equal(unrelated.status, 403);
    const foreignInvisible = await request(
      baseUrl,
      "GET",
      `/api/projects/${unrelatedProjectId}/characters/${createdCharacter.id}?accountId=account_unrelated`,
      tokens.unrelated
    );
    assert.equal(foreignInvisible.status, 404);
  });

  await t.test("reference metadata and bytes stay behind effective access checks", async () => {
    assert.equal((await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/references`, tokens.ownerMember, {
      filename: "denied.png",
      mimeType: "image/png",
      referenceType: "face",
      contentBase64: referenceBytes.toString("base64")
    })).status, 403);
    const uploaded = await request(baseUrl, "POST", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/references`, tokens.ownerAdmin, {
      filename: "face.png",
      mimeType: "image/png",
      referenceType: "face",
      contentBase64: referenceBytes.toString("base64"),
      token: "upload-secret"
    });
    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.body.item.relativePath, undefined);
    assert.equal(uploaded.body.item.contentBase64, undefined);
    reference = uploaded.body.item;

    const listed = await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/references?accountId=${consumerAccountId}`, tokens.consumerMember);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.items.map((item) => item.id), [reference.id]);
    assert.equal(JSON.stringify(listed.body).includes(temp.dataDir), false);

    const content = await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/references/${reference.id}/content?accountId=${consumerAccountId}`, tokens.consumerMember);
    assert.equal(content.status, 200);
    assert.equal(content.headers.get("content-type"), "image/png");
    assert.equal(content.headers.get("content-length"), String(referenceBytes.length));
    assert.equal(content.headers.get("content-disposition"), "inline");
    assert.deepEqual(content.body, referenceBytes);

    assert.equal((await request(baseUrl, "DELETE", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/references/${reference.id}?accountId=${consumerAccountId}`, tokens.consumer)).status, 403);
    const revoked = await request(baseUrl, "PATCH", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/grants/${activeGrant.id}`, tokens.ownerAdmin, {
      status: "revoked"
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.item.status, "revoked");

    const afterRevokeAvailable = await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/available-characters?accountId=${consumerAccountId}`, tokens.consumerMember);
    assert.equal(afterRevokeAvailable.status, 200);
    assert.deepEqual(afterRevokeAvailable.body.items, []);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}?accountId=${consumerAccountId}`, tokens.consumerMember)).status, 400);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/references?accountId=${consumerAccountId}`, tokens.consumerMember)).status, 400);
    assert.equal((await request(baseUrl, "GET", `/api/projects/${consumerProjectId}/characters/${createdCharacter.id}/references/${reference.id}/content?accountId=${consumerAccountId}`, tokens.consumerMember)).status, 400);

    const deactivated = await request(baseUrl, "DELETE", `/api/projects/${ownerProjectId}/characters/${createdCharacter.id}/references/${reference.id}`, tokens.ownerAdmin);
    assert.equal(deactivated.status, 200);
    assert.equal(deactivated.body.item.status, "inactive");
  });

  await t.test("full usage is owner-admin only and response redaction is recursive", async () => {
    assert.equal((await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters/${seededCharacterId}/usage`, tokens.ownerMember)).status, 403);
    const usage = await request(baseUrl, "GET", `/api/projects/${ownerProjectId}/characters/${seededCharacterId}/usage`, tokens.ownerAdmin);
    assert.equal(usage.status, 200);
    assert.equal(usage.body.items.length, 1);
    assert.equal(usage.body.items[0].snapshot.prompt, "templates/prompt.md");
    assert.equal(usage.body.items[0].snapshot.apiToken, undefined);
    assert.equal(usage.body.items[0].snapshot.absolutePath, undefined);
    assert.equal(usage.body.items[0].snapshot.diagnostic, undefined);
  });

  await t.test("mutation audits contain identifiers and status without payload secrets", async () => {
    const persisted = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8"));
    const actions = [
      "character.create",
      "character.update",
      "character.prompt.version",
      "character.prompt.rollback",
      "character.reference.create",
      "character.reference.deactivate",
      "character.grant.create",
      "character.grant.update"
    ];
    const audits = persisted.auditLogs.filter((item) => actions.includes(item.action));
    assert.deepEqual([...new Set(audits.map((item) => item.action))].sort(), [...actions].sort());
    assert.ok(audits.every((item) => Object.keys(item.detail).every((key) => /id$|status/i.test(key))));
    const serialized = JSON.stringify(audits);
    for (const secret of [
      secretPrompt,
      "Prompt V2 private audit text",
      referenceBytes.toString("base64"),
      temp.dataDir,
      "voice-key",
      "voice-token",
      "character-token",
      "grant-secret",
      "grant-private-key",
      "must-not-persist"
    ]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
  });
});

test("API sanitizer rejects binary containers before object recursion", () => {
  const { apiSafe } = require("../server/routes/characterRoutes");
  assert.equal(apiSafe(Buffer.from("secret-bytes")), undefined);
  assert.equal(apiSafe(new Uint8Array([1, 2, 3])), undefined);
  assert.deepEqual(apiSafe({ safe: "value", nested: Buffer.from("secret") }), { safe: "value" });
  assert.deepEqual(apiSafe({
    prompt: "templates/prompt.md",
    sourceUrl: "https://example.com/knowledge/guide.md",
    relativePath: "assets/private/guide.md",
    absolutePath: "C:\\private\\guide.md",
    cachePath: "runtime/cache/guide.md"
  }), {
    prompt: "templates/prompt.md",
    sourceUrl: "https://example.com/knowledge/guide.md"
  });
});
