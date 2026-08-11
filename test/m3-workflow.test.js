const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const {
  M3_WORKFLOW_NODES,
  normalizeM3WorkflowConfiguration,
  queueM3WorkflowRun,
  validateM3WorkflowRuntime
} = require("../server/workflowAi");
const { processStoryboardJob, queueStoryboardJob } = require("../server/storyboardJobs");
const { ROLES } = require("../server/permissions");
const { createTempDataDir } = require("./helpers/temp-db");

const actor = { id: "operator-a", role: ROLES.OPERATOR };
const NODE_CAPABILITIES = {
  video_script: "text_generation",
  storyboard_generate: "text_generation",
  shot_prompt_generate: "text_generation",
  shot_route: "text_generation",
  asset_rank: "text_generation",
  storyboard_review: "review"
};

function model(id, capability) {
  return {
    id,
    provider: "test",
    modelName: `${id}-name`,
    capabilities: [capability],
    status: "active"
  };
}

function fixtureDb({ accountPolicy = "ai_auto", grantedPrimary = false } = {}) {
  const primaryProjectId = grantedPrimary ? "owner-project" : "project-a";
  const primaryAccountId = grantedPrimary ? "owner-account" : "account-a";
  const primaryCharacter = {
    id: "character-primary",
    projectId: primaryProjectId,
    ownerAccountId: primaryAccountId,
    name: "Primary presenter",
    type: "host",
    status: "active",
    currentPromptVersionId: "prompt-primary"
  };
  const nodeAiConfig = Object.fromEntries(Object.entries(NODE_CAPABILITIES).map(([nodeType, capability]) => [
    nodeType,
    {
      primaryModelId: `${nodeType}-primary`,
      fallbackModelId: `${nodeType}-fallback`,
      retryCount: 0
    }
  ]));
  const db = {
    users: [{ id: actor.id, role: actor.role, status: "active" }],
    projects: [
      { id: "project-a", ownerId: actor.id, name: "Culture project", status: "active" },
      ...(grantedPrimary ? [{ id: "owner-project", ownerId: "owner", name: "Role owner", status: "active" }] : [])
    ],
    projectMembers: [{ projectId: "project-a", userId: actor.id, role: "operator", permissions: [] }],
    platformAccounts: [
      { id: "account-a", projectId: "project-a", platform: "douyin", accountName: "Culture account", status: "active" },
      ...(grantedPrimary ? [{ id: "owner-account", projectId: "owner-project", platform: "douyin", accountName: "Owner", status: "active" }] : [])
    ],
    characters: [primaryCharacter],
    characterPromptVersions: [{
      id: "prompt-primary", characterId: "character-primary", version: 1, prompt: "Speak factually"
    }],
    characterGrants: grantedPrimary ? [{
      id: "grant-primary",
      characterId: "character-primary",
      ownerProjectId: "owner-project",
      targetProjectId: "project-a",
      allowedAccountIds: ["account-a"],
      status: "active",
      startsAt: null,
      expiresAt: null,
      revokedAt: null
    }] : [],
    storyboardReviewPolicies: [{
      id: "policy-a", projectId: "project-a", platformAccountId: "account-a", policy: accountPolicy
    }],
    aiModels: Object.entries(NODE_CAPABILITIES).flatMap(([nodeType, capability]) => [
      model(`${nodeType}-primary`, capability),
      model(`${nodeType}-fallback`, capability)
    ]),
    accountAiConfigs: [],
    projectAiConfigs: [],
    modelRoutes: [],
    workflows: [],
    topics: [{
      id: "topic-a", projectId: "project-a", title: "Summer exhibition guide", status: "active"
    }],
    knowledgeBase: [],
    assets: [],
    consumerFactSources: [],
    videoProjects: [],
    scriptVersions: [],
    storyboards: [],
    shots: [],
    shotVersions: [],
    assetCandidates: [],
    assetConfirmations: [],
    storyboardReviews: [],
    characterUsageLogs: [],
    aiExecutionLogs: [],
    aiCostLogs: [],
    jobs: []
  };
  db.workflows.push({
    id: "workflow-a",
    projectId: "project-a",
    name: "Storyboard workflow",
    status: "active",
    topicIds: ["topic-a"],
    platformAccountIds: ["account-a"],
    targetPlatforms: ["douyin"],
    characterId: "character-primary",
    nodeAiConfig,
    m3: {
      enabled: true,
      platformAccountId: "account-a",
      primaryCharacterId: "character-primary",
      targetDurationSeconds: 45,
      reviewPolicyOverride: accountPolicy
    }
  });
  return db;
}

function clone(value) {
  return structuredClone(value);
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
  for (let attempt = 0; attempt < 100; attempt += 1) {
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
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function waitForPersisted(dataFile, predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const db = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    if (predicate(db)) return db;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("persisted workflow result did not become ready");
}

function httpSeed() {
  const { defaultDatabase, hashPassword } = require("../server/db");
  const db = defaultDatabase();
  const now = "2026-08-11T00:00:00.000Z";
  const token = "m3-workflow-token";
  const enabled = db.users[0].status;
  db.users = [{
    id: actor.id, name: "Operator", phone: "m3-workflow", passwordHash: hashPassword("password"),
    role: actor.role, status: enabled, createdAt: now
  }];
  db.sessions = [{ id: "session-m3-workflow", token, userId: actor.id, expiresAt: "2999-01-01T00:00:00.000Z" }];
  db.projects = [{ id: "project-a", ownerId: actor.id, name: "Culture project", status: "active" }];
  db.projectMembers = [{ projectId: "project-a", userId: actor.id, role: "operator", permissions: [] }];
  db.platformAccounts = [{
    id: "account-a", projectId: "project-a", platform: "douyin", accountName: "Culture account", status: "active"
  }];
  db.characters = [{
    id: "character-primary", projectId: "project-a", ownerAccountId: "account-a", name: "Culture host",
    type: "host", status: "active", currentPromptVersionId: "prompt-primary"
  }];
  db.characterPromptVersions = [{
    id: "prompt-primary", characterId: "character-primary", version: 1, prompt: "Speak factually", createdAt: now
  }];
  db.storyboardReviewPolicies = [{
    id: "policy-a", projectId: "project-a", platformAccountId: "account-a", policy: "ai_auto"
  }];
  db.aiModels = Object.entries(NODE_CAPABILITIES).flatMap(([nodeType, capability]) => [
    model(`${nodeType}-primary`, capability), model(`${nodeType}-fallback`, capability)
  ]);
  db.topics = [{ id: "topic-a", projectId: "project-a", title: "Summer exhibition guide", status: "active" }];
  return { db, token };
}

test("legacy workflows without M3 fields remain byte-compatible", () => {
  const db = fixtureDb();
  const legacy = {
    id: "legacy-workflow",
    projectId: "project-a",
    name: "Legacy",
    platformAccountIds: ["account-a"],
    targetPlatforms: ["douyin"],
    nodeAiConfig: { content: { modelId: "legacy-model" } }
  };
  const before = JSON.stringify(legacy);

  assert.equal(normalizeM3WorkflowConfiguration(db, legacy), null);
  assert.equal(JSON.stringify(legacy), before);
});

test("normalizes one live account, derives its platform, refreshes the primary role snapshot, and keeps stable IDs", () => {
  const db = fixtureDb();
  const forged = clone(db.workflows[0]);
  forged.platformAccounts = [{ accountId: "attacker", platform: "xiaohongshu", token: "secret" }];
  forged.characterSnapshot = { name: "forged", promptVersionId: "forged" };
  const normalized = normalizeM3WorkflowConfiguration(db, forged);

  assert.deepEqual(normalized.m3, {
    enabled: true,
    platformAccountId: "account-a",
    primaryCharacterId: "character-primary",
    targetDurationSeconds: 45,
    reviewPolicyOverride: "ai_auto"
  });
  assert.deepEqual(normalized.platformAccountIds, ["account-a"]);
  assert.deepEqual(normalized.targetPlatforms, ["douyin"]);
  assert.equal(normalized.platformAccounts[0].accountId, "account-a");
  assert.equal(normalized.platformAccounts[0].accountName, "Culture account");
  assert.deepEqual(normalized.characterSnapshot, {
    name: "Primary presenter",
    ownerAccountId: "account-a",
    promptVersionId: "prompt-primary"
  });
  assert.equal(JSON.stringify(normalized).includes("attacker"), false);
  assert.equal(JSON.stringify(normalized).includes("secret"), false);
});

test("validates primary and fallback models for all six stable M3 node IDs", () => {
  const db = fixtureDb();
  const normalized = normalizeM3WorkflowConfiguration(db, db.workflows[0]);

  assert.deepEqual(M3_WORKFLOW_NODES, Object.keys(NODE_CAPABILITIES));
  assert.deepEqual(Object.keys(normalized.nodeAiConfig).sort(), Object.keys(NODE_CAPABILITIES).sort());
  for (const nodeType of M3_WORKFLOW_NODES) {
    assert.equal(normalized.nodeAiConfig[nodeType].primaryModelId, `${nodeType}-primary`);
    assert.equal(normalized.nodeAiConfig[nodeType].fallbackModelId, `${nodeType}-fallback`);
  }

  db.workflows[0].nodeAiConfig.storyboard_review.primaryModelId = "video_script-primary";
  assert.throws(
    () => normalizeM3WorkflowConfiguration(db, db.workflows[0]),
    /capability|support/i
  );
});

test("rejects malformed account, platform, role, duration, and review-policy relationships", () => {
  const cases = [
    ["account mismatch", (db, workflow) => { workflow.m3.platformAccountId = "missing"; }, /account/i],
    ["multiple accounts", (_db, workflow) => { workflow.platformAccountIds = ["account-a", "other"]; }, /exactly one|account/i],
    ["platform mismatch", (_db, workflow) => { workflow.targetPlatforms = ["xiaohongshu"]; }, /platform/i],
    ["role mismatch", (_db, workflow) => { workflow.m3.primaryCharacterId = "missing"; }, /character|role/i],
    ["duration below range", (_db, workflow) => { workflow.m3.targetDurationSeconds = 14; }, /15.*180|duration/i],
    ["duration above range", (_db, workflow) => { workflow.m3.targetDurationSeconds = 181; }, /15.*180|duration/i]
  ];
  for (const [name, mutate, pattern] of cases) {
    const db = fixtureDb();
    const workflow = clone(db.workflows[0]);
    mutate(db, workflow);
    assert.throws(() => normalizeM3WorkflowConfiguration(db, workflow), pattern, name);
  }

  const manualDb = fixtureDb({ accountPolicy: "manual" });
  manualDb.workflows[0].m3.reviewPolicyOverride = "ai_auto";
  assert.throws(
    () => normalizeM3WorkflowConfiguration(manualDb, manualDb.workflows[0]),
    /weaken|review policy/i
  );

  const stricterDb = fixtureDb({ accountPolicy: "ai_auto" });
  stricterDb.workflows[0].m3.reviewPolicyOverride = "manual";
  assert.equal(
    normalizeM3WorkflowConfiguration(stricterDb, stricterDb.workflows[0]).m3.reviewPolicyOverride,
    "manual"
  );
});

test("manual, scheduler, and revision deliveries reuse stable videoProject IDs and Task4 jobs", () => {
  for (const delivery of ["manual", "scheduler", "revision"]) {
    const db = fixtureDb();
    const workflow = db.workflows[0];
    const options = {
      workflowRunId: `${delivery}-run`,
      topics: [{ id: "topic-a", title: "Summer exhibition guide" }]
    };
    const first = queueM3WorkflowRun(db, workflow, options, actor);
    const second = queueM3WorkflowRun(db, workflow, options, actor);

    assert.equal(first.videoProjectIds.length, 1, delivery);
    assert.deepEqual(second.videoProjectIds, first.videoProjectIds, delivery);
    assert.equal(db.videoProjects.length, 1, delivery);
    assert.equal(db.jobs.length, 1, delivery);
    assert.equal(first.jobs[0].type, "video.script.generate", delivery);
    assert.equal(first.jobs[0].videoProjectId, first.videoProjectIds[0], delivery);

    const revision = queueM3WorkflowRun(db, workflow, {
      workflowRunId: `${delivery}-revision-run`,
      videoProjectId: first.videoProjectIds[0],
      jobType: "video.script.generate",
      instructions: { note: "Create a new script version" }
    }, actor);
    assert.deepEqual(revision.videoProjectIds, first.videoProjectIds, delivery);
    assert.equal(revision.jobs[0].id, first.jobs[0].id, delivery);
    assert.equal(db.videoProjects.length, 1, delivery);
    assert.equal(db.jobs.length, 1, delivery);
  }
});

test("Task4 queue entry rejects a revision whose live M3 binding drifted", () => {
  const db = fixtureDb();
  const queued = queueM3WorkflowRun(db, db.workflows[0], {
    workflowRunId: "initial-run",
    topics: [{ id: "topic-a", title: "Summer exhibition guide" }]
  }, actor);
  const videoProjectId = queued.videoProjectIds[0];
  db.workflows[0].m3.targetDurationSeconds = 90;

  assert.throws(
    () => queueStoryboardJob(
      db,
      { projectId: "project-a", videoProjectId },
      "video.script.generate",
      { instructions: { note: "Revise the script" } },
      actor
    ),
    /M3 video project|live workflow|duration|no longer matches/i
  );
  assert.equal(db.jobs.length, 1);
});

test("runtime validation rejects disabled actors and refreshes live M3 display snapshots", () => {
  const db = fixtureDb();
  db.platformAccounts[0].accountName = "Renamed live account";
  db.characters[0].name = "Renamed live role";
  const current = validateM3WorkflowRuntime(db, db.workflows[0], actor);
  assert.equal(current.platformAccounts[0].accountName, "Renamed live account");
  assert.equal(current.characterSnapshot.name, "Renamed live role");

  db.users[0].status = "inactive";
  assert.throws(() => validateM3WorkflowRuntime(db, db.workflows[0], actor), /actor|user|active/i);
});

test("runtime validation requires live operator authority for the consumer account", () => {
  const db = fixtureDb();
  db.projects[0].ownerId = "another-owner";
  db.platformAccounts[0].operatorUserIds = ["another-operator"];

  assert.throws(
    () => validateM3WorkflowRuntime(db, db.workflows[0], actor),
    /account.*authority|operator/i
  );
});

test("queue-time validity never permits provider calls or domain versions after live drift", async () => {
  const mutations = [
    ["account", (db) => { db.platformAccounts.find((item) => item.id === "account-a").status = "inactive"; }],
    ["role", (db) => { db.characters.find((item) => item.id === "character-primary").status = "inactive"; }],
    ["grant", (db) => { db.characterGrants[0].status = "revoked"; db.characterGrants[0].revokedAt = new Date().toISOString(); }, true],
    ["project", (db) => { db.projects = db.projects.filter((item) => item.id !== "project-a"); }],
    ["platform", (db) => { db.platformAccounts.find((item) => item.id === "account-a").platform = "xiaohongshu"; }],
    ["workflow disabled", (db) => { db.workflows[0].m3.enabled = false; }],
    ["workflow duration", (db) => { db.workflows[0].m3.targetDurationSeconds = 90; }],
    ["review policy", (db) => { db.storyboardReviewPolicies[0].policy = "manual"; }],
    ["model", (db) => { db.aiModels.find((item) => item.id === "video_script-primary").status = "disabled"; }],
    ["actor account authority", (db) => {
      db.projects[0].ownerId = "another-owner";
      db.platformAccounts[0].operatorUserIds = ["another-operator"];
    }],
    ["version", (db) => {
      db.scriptVersions.push({ id: "unexpected-script", videoProjectId: db.videoProjects[0].id, version: 1 });
      db.videoProjects[0].currentScriptVersionId = "unexpected-script";
    }]
  ];

  for (const [name, mutate, grantedPrimary] of mutations) {
    const db = fixtureDb({ grantedPrimary: Boolean(grantedPrimary) });
    const queued = queueM3WorkflowRun(db, db.workflows[0], {
      workflowRunId: `drift-${name}`,
      topics: [{ id: "topic-a", title: "Summer exhibition guide" }]
    }, actor);
    mutate(db);
    const before = {
      scripts: db.scriptVersions.length,
      shots: db.shotVersions.length,
      candidates: db.assetCandidates.length,
      reviews: db.storyboardReviews.length
    };
    let invocations = 0;
    await assert.rejects(processStoryboardJob(queued.jobs[0], {
      readDatabase: () => db,
      writeDatabase: async () => {},
      transaction: (mutator) => mutator(db),
      invoker: async () => {
        invocations += 1;
        return { output: {} };
      }
    }), /failed safely/i, name);
    assert.equal(invocations, 0, name);
    assert.equal(db.scriptVersions.length, before.scripts, name);
    assert.equal(db.shotVersions.length, before.shots, name);
    assert.equal(db.assetCandidates.length, before.candidates, name);
    assert.equal(db.storyboardReviews.length, before.reviews, name);
  }
});

test("HTTP workflow create, patch, and manual run persist canonical M3 bindings and queue only Task4 work", async (t) => {
  const temp = createTempDataDir();
  const dataFile = path.join(temp.dataDir, "ops-platform-db.json");
  const seed = httpSeed();
  fs.writeFileSync(dataFile, JSON.stringify(seed.db));
  const port = await availablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(__dirname, ".."),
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
  });
  await waitForServer(baseUrl, child).catch((error) => { throw new Error(`${error.message}\n${stderr}`); });

  const nodeAiConfig = Object.fromEntries(Object.keys(NODE_CAPABILITIES).map((nodeType) => [nodeType, {
    primaryModelId: `${nodeType}-primary`, fallbackModelId: `${nodeType}-fallback`, retryCount: 0
  }]));
  const created = await request(baseUrl, "POST", "/api/projects/project-a/workflows", seed.token, {
    name: "Culture storyboard workflow",
    topicIds: ["topic-a"],
    platformAccountIds: ["account-a"],
    targetPlatforms: ["douyin"],
    characterId: "character-primary",
    characterSnapshot: { name: "forged", promptVersionId: "forged" },
    platformAccounts: [{ accountId: "forged", platform: "xiaohongshu" }],
    nodeAiConfig,
    m3: {
      enabled: true,
      platformAccountId: "account-a",
      primaryCharacterId: "character-primary",
      targetDurationSeconds: 45,
      reviewPolicyOverride: "manual",
      snapshot: { token: "must-not-persist" }
    }
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.item.m3, {
    enabled: true,
    platformAccountId: "account-a",
    primaryCharacterId: "character-primary",
    targetDurationSeconds: 45,
    reviewPolicyOverride: "manual"
  });
  assert.deepEqual(created.body.item.targetPlatforms, ["douyin"]);
  assert.equal(created.body.item.platformAccounts[0].accountId, "account-a");
  assert.equal(created.body.item.characterSnapshot.name, "Culture host");
  assert.equal(JSON.stringify(created.body.item).includes("forged"), false);
  assert.equal(JSON.stringify(created.body.item).includes("must-not-persist"), false);

  const malformed = await request(
    baseUrl,
    "PATCH",
    `/api/projects/project-a/workflows/${created.body.item.id}`,
    seed.token,
    { targetPlatforms: ["xiaohongshu"] }
  );
  assert.equal(malformed.status, 400);
  const afterMalformed = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  assert.deepEqual(afterMalformed.workflows.find((item) => item.id === created.body.item.id).targetPlatforms, ["douyin"]);

  const run = await request(baseUrl, "POST", `/api/workflows/${created.body.item.id}/run`, seed.token, {});
  assert.equal(run.status, 202);
  const persisted = await waitForPersisted(dataFile, (db) => db.videoProjects.length === 1
    && db.jobs.some((item) => item.type === "video.script.generate"));
  const video = persisted.videoProjects[0];
  const storyboardJob = persisted.jobs.find((item) => item.type === "video.script.generate");
  assert.equal(video.workflowId, created.body.item.id);
  assert.equal(video.platformAccountId, "account-a");
  assert.equal(video.primaryCharacterId, "character-primary");
  assert.equal(storyboardJob.videoProjectId, video.id);
  assert.equal(persisted.contentItems.length, 0);
});
