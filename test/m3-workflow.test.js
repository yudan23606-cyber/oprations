const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const {
  M3_WORKFLOW_RUN_JOB_TYPE,
  M3_WORKFLOW_NODES,
  buildWorkflowRunDelivery,
  executeM3WorkflowDelivery,
  normalizeM3WorkflowConfiguration,
  queueM3WorkflowRun,
  validateM3WorkflowRuntime
} = require("../server/workflowAi");
const { workflowJobDto } = require("../server/jobs");
const { checkSchedules } = require("../server/scheduler");
const {
  processStoryboardJob,
  queueStoryboardJob,
  sanitizeStoryboardJobInput
} = require("../server/storyboardJobs");
const { collectRawSensitiveNumericLexemes } = require("../server/characterSnapshot");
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

async function waitForServer(baseUrl, child, deadlineAt) {
  let attempt = 0;
  while (deadlineAt === undefined ? attempt < 100 : Date.now() < deadlineAt) {
    attempt += 1;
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

async function requestRawJson(baseUrl, method, pathname, token, rawBody) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: rawBody
  });
  return { status: response.status, body: await response.json() };
}

async function waitForPersisted(dataFile, predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const db = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    if (predicate(db)) return db;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("persisted workflow result did not become ready");
}

async function waitForWorkflowJobTerminal(baseUrl, jobId, token, deadlineAt, diagnostics = () => "") {
  const startedAt = Date.now();
  let lastHttpStatus = "not requested";
  let lastJobStatus = "not observed";
  let lastError = "";
  while (Date.now() < deadlineAt) {
    try {
      const response = await request(baseUrl, "GET", `/api/jobs/${jobId}`, token);
      lastHttpStatus = String(response.status);
      if (response.status === 200) {
        lastJobStatus = String(response.body.job?.status || "missing");
        if (lastJobStatus === "成功") return response.body.job;
        if (lastJobStatus === "失败") {
          throw new Error(`workflow job ${jobId} failed: ${response.body.job?.error || "unknown error"}`);
        }
      }
    } catch (error) {
      if (lastJobStatus === "失败") throw error;
      lastError = error?.message || String(error);
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, remainingMs)));
    }
  }
  const detail = diagnostics();
  throw new Error([
    `workflow job ${jobId} did not reach a successful terminal state within ${Date.now() - startedAt}ms`,
    `last HTTP status: ${lastHttpStatus}`,
    `last job status: ${lastJobStatus}`,
    lastError ? `last request error: ${lastError}` : "",
    detail ? `server stderr: ${detail}` : ""
  ].filter(Boolean).join("\n"));
}

function httpSeed() {
  const { defaultDatabase, hashPassword } = require("../server/db");
  const db = defaultDatabase();
  const now = "2026-08-11T00:00:00.000Z";
  const token = "m3-workflow-token";
  const enabled = db.users[0].status;
  const memberToken = "m3-workflow-member-token";
  db.users = [{
    id: actor.id, name: "Operator", phone: "m3-workflow", passwordHash: hashPassword("password"),
    role: actor.role, status: enabled, createdAt: now
  }, {
    id: "member-without-account", name: "Member", phone: "m3-workflow-member",
    passwordHash: hashPassword("password"), role: actor.role, status: enabled, createdAt: now
  }];
  db.sessions = [
    { id: "session-m3-workflow", token, userId: actor.id, expiresAt: "2999-01-01T00:00:00.000Z" },
    { id: "session-m3-workflow-member", token: memberToken, userId: "member-without-account", expiresAt: "2999-01-01T00:00:00.000Z" }
  ];
  db.projects = [{ id: "project-a", ownerId: actor.id, name: "Culture project", status: "active" }];
  db.projectMembers = [
    { projectId: "project-a", userId: actor.id, role: "operator", permissions: [] },
    { projectId: "project-a", userId: "member-without-account", role: "operator", permissions: [] }
  ];
  db.platformAccounts = [{
    id: "account-a", projectId: "project-a", platform: "douyin", accountName: "Culture account",
    status: "active", operatorUserIds: [actor.id]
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
  return { db, token, memberToken };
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

test("queued M3 delivery keeps an immutable mode and snapshot and fails closed after disable", () => {
  const db = fixtureDb();
  const descriptor = buildWorkflowRunDelivery(db, db.workflows[0], {
    userId: actor.id,
    reviewerName: "Operator",
    instructions: { note: "Use the approved angle", apiKey: "must-not-persist" }
  }, actor);
  assert.equal(descriptor.type, M3_WORKFLOW_RUN_JOB_TYPE);
  assert.equal(descriptor.payload.executionMode, "m3");
  assert.match(descriptor.payload.m3SnapshotId, /^[a-f0-9]{64}$/);
  assert.deepEqual(descriptor.payload.storyboardInput, {
    instructions: { note: "Use the approved angle" }
  });
  assert.equal(JSON.stringify(descriptor).includes("must-not-persist"), false);

  db.workflows[0].m3.enabled = false;
  assert.throws(
    () => executeM3WorkflowDelivery(db, {
      id: "queued-m3-wrapper",
      projectId: "project-a",
      ...descriptor
    }),
    /disabled|enabled|snapshot|M3/i
  );
  assert.equal(db.videoProjects.length, 0);
  assert.equal(db.materialPacks?.length || 0, 0);
  assert.equal(db.jobs.length, 0);
  assert.equal(db.aiExecutionLogs.length, 0);
});

test("workflow instruction projection removes sensitive field values wherever they are repeated", () => {
  const apiKey = "LEAKED-API-KEY-VALUE";
  const nestedToken = `${apiKey}-LONGER-TOKEN`;
  const nestedPassword = "LEAKED-NESTED-PASSWORD-VALUE";
  const compactSecret = "LEAKED-COMPACT-SECRET-VALUE";
  const projected = sanitizeStoryboardJobInput("video.script.generate", {
    instructions: {
      note: `Keep the ordinary exhibition angle; never repeat ${apiKey} or ${compactSecret}.`,
      constraints: [
        "Keep every ordinary claim sourced",
        `Never expose ${nestedToken}`,
        `Never expose ${nestedPassword}`,
        "Never expose Bearer abcdefghijklmnopqrstuvwxyz"
      ],
      keywords: ["museum", apiKey],
      apiKey,
      nested: {
        token: nestedToken,
        credentials: { password: nestedPassword },
        serviceaccountsecret: compactSecret,
        paths: ["C:\\private\\instruction.txt"]
      }
    }
  });
  const serialized = JSON.stringify(projected);
  assert.match(serialized, /ordinary exhibition angle/);
  assert.match(serialized, /ordinary claim sourced/);
  assert.match(serialized, /museum/);
  assert.doesNotMatch(serialized, /LEAKED-|LONGER-TOKEN|Bearer abcdef|private|instruction\.txt/i);
  assert.ok(projected.instructions.note.length <= 2000);
  assert.ok(projected.instructions.constraints.length <= 20);
  assert.ok(projected.instructions.constraints.every((item) => item.length <= 500));
});

test("workflow instruction projection removes sensitive primitive representations without erasing short ordinary numbers", () => {
  const projected = sanitizeStoryboardJobInput("video.script.generate", {
    instructions: {
      note: "Plan for 2026 in 60 seconds; keep 0, 1, 12, modes 1/0, spinning 314159 and pinning 271828; hide 123456789, 987654321, 24682468, true, 6.02214076e+23, 6.02214076e23, 602214076000000000000000, 654321, 765432, 321, 123 and 00123456",
      constraints: ["Never expose 123456789", "Never expose 987654321", "Keep the year 2026"],
      keywords: ["2026", "314159", "271828", "123456789", "00123456"],
      pin: "00123456",
      otp: 24682468,
      accountSecret: 6.02214076e23,
      smsOtp: 654321,
      "login-otp": 765432,
      transaction_pin: 321,
      loginPin: 123,
      spinning: 314159,
      pinning: 271828,
      featureSecret: true,
      credentials: {
        tokens: [123456789, 987654321n],
        shortCodes: [1, 0]
      }
    }
  });

  const serialized = JSON.stringify(projected);
  assert.match(serialized, /2026/);
  assert.match(serialized, /60 seconds/);
  assert.match(serialized, /keep 0, 1, 12/i);
  assert.match(serialized, /modes 1\/0/);
  assert.match(serialized, /spinning 314159/);
  assert.match(serialized, /pinning 271828/);
  assert.doesNotMatch(
    serialized,
    /123456789|987654321|24682468|\btrue\b|6\.02214076e\+?23|602214076000000000000000|\b654321\b|\b765432\b|\b321\b|\b123\b|00123456/
  );

  const ordinary = sanitizeStoryboardJobInput("video.script.generate", {
    instructions: { note: "Keep ordinary note values 123, 0, 1, 12, 60 and 2026" }
  });
  assert.match(ordinary.instructions.note, /123, 0, 1, 12, 60 and 2026/);
});

test("workflow instruction projection recognizes bounded compact pin and otp keys without classifying innocent words", () => {
  const projected = sanitizeStoryboardJobInput("video.script.generate", {
    instructions: {
      note: "Hide 654321, 765432, 321, 2468, 141421, 173205, 1357, 8642, 112358 and 223606; preserve Chinese tokenization, passwordless guidance, credentialing examples, pathology diagnosis, spinning 314159 and pinning 271828.",
      smsotp: 654321,
      loginotp: 765432,
      transactionpin: 321,
      loginpincode: 2468,
      totp: 141421,
      hotp: 173205,
      mpin: 1357,
      walletpin: 8642,
      venuepin: 112358,
      campaignotp: 223606,
      tokenization: "Chinese",
      passwordless: "guidance",
      credentialing: "examples",
      pathology: "diagnosis",
      spinning: 314159,
      pinning: 271828
    }
  });

  assert.equal(
    projected.instructions.note,
    "Hide [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted] and [redacted]; preserve Chinese tokenization, passwordless guidance, credentialing examples, pathology diagnosis, spinning 314159 and pinning 271828."
  );
});

test("workflow instruction projection redacts only complete equivalent numeric tokens without Number precision collisions", () => {
  const projected = sanitizeStoryboardJobInput("video.script.generate", {
    instructions: {
      note: "Hide PIN 123 and 9007199254740992; preserve 1234, 5123, 123.45, A123B and 9007199254740993.",
      loginPin: 123,
      accountSecret: 9007199254740992
    }
  });

  assert.equal(
    projected.instructions.note,
    "Hide PIN [redacted] and [redacted]; preserve 1234, 5123, 123.45, A123B and 9007199254740993."
  );
});

test("raw sensitive numeric lexical context is bounded and rejects oversized inputs", () => {
  const tooMany = `{"instructions":{"otp":[${Array.from({ length: 101 }, (_, index) => 1000 + index).join(",")}]}}`;
  assert.throws(
    () => collectRawSensitiveNumericLexemes(tooMany),
    /too many sensitive numeric/i
  );
  assert.throws(
    () => collectRawSensitiveNumericLexemes(`{"instructions":{"largeSecret":${"9".repeat(129)}}}`),
    /sensitive numeric.*too long/i
  );
});

test("legacy and scheduler deliveries preserve their queue-time execution intent", () => {
  const legacyDb = fixtureDb();
  delete legacyDb.workflows[0].m3;
  const legacy = buildWorkflowRunDelivery(legacyDb, legacyDb.workflows[0], {
    userId: actor.id,
    reviewerName: "Operator"
  }, actor);
  assert.equal(legacy.type, "workflow.run");
  assert.equal(legacy.payload.executionMode, "legacy");
  assert.equal(Object.hasOwn(legacy.payload, "m3SnapshotId"), false);

  const scheduledDb = fixtureDb();
  scheduledDb.workflows[0].trigger = "* * * * *";
  scheduledDb.workflows[0].ownerId = actor.id;
  const scheduled = checkSchedules(new Date("2026-08-11T08:30:00.000Z"), {
    readDatabase: () => scheduledDb,
    transaction: (mutator) => mutator(scheduledDb),
    createJob: (job) => job,
    logFailure: () => { throw new Error("M3 schedule must not fail"); }
  });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].type, M3_WORKFLOW_RUN_JOB_TYPE);
  assert.equal(scheduled[0].payload.executionMode, "m3");
  assert.match(scheduled[0].payload.m3SnapshotId, /^[a-f0-9]{64}$/);
});

test("generic workflow job DTO is closed and recursively hides payloads, prompts, paths, instructions, and raw errors", () => {
  const dto = workflowJobDto({
    id: "job-safe",
    type: "m3.workflow.run",
    projectId: "project-a",
    payload: {
      workflowId: "workflow-a",
      instructions: { note: "private", nested: { token: "LEAKED-TOKEN" } },
      prompt: "private prompt",
      sourcePath: "C:\\secret\\input.txt"
    },
    status: "FAILED",
    progress: { done: 1, total: 2, prompt: "private" },
    error: "raw provider failure at C:\\secret\\input.txt",
    result: {
      workflowRunId: "run-safe",
      videoProjectIds: ["video-safe"],
      prompt: "private result prompt",
      nested: { token: "LEAKED-TOKEN" }
    },
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:01.000Z"
  });
  assert.deepEqual(dto, {
    id: "job-safe",
    type: "m3.workflow.run",
    projectId: "project-a",
    status: "FAILED",
    progress: { done: 1, total: 2 },
    result: { workflowRunId: "run-safe", videoProjectIds: ["video-safe"] },
    error: "Workflow job failed safely.",
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:01.000Z"
  });
  assert.doesNotMatch(JSON.stringify(dto), /LEAKED|prompt|instructions|secret|input\.txt|raw provider/i);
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
  seed.db.aiModels.push({
    id: "mock-m3-model", provider: " Mock ", modelName: "mock-m3-model",
    capabilities: ["text_generation"], status: "enabled"
  });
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
  const mockNodeAiConfig = structuredClone(nodeAiConfig);
  mockNodeAiConfig.video_script.primaryModelId = "mock-m3-model";
  const mockSelection = await request(baseUrl, "POST", "/api/projects/project-a/workflows", seed.token, {
    name: "Rejected Mock storyboard workflow",
    topicIds: ["topic-a"],
    platformAccountIds: ["account-a"],
    targetPlatforms: ["douyin"],
    characterId: "character-primary",
    nodeAiConfig: mockNodeAiConfig,
    m3: {
      enabled: true,
      platformAccountId: "account-a",
      primaryCharacterId: "character-primary",
      targetDurationSeconds: 45,
      reviewPolicyOverride: "manual"
    }
  });
  assert.equal(mockSelection.status, 400);
  const disabledMockSelection = await request(baseUrl, "POST", "/api/projects/project-a/workflows", seed.token, {
    name: "Rejected disabled Mock storyboard workflow",
    topicIds: ["topic-a"],
    platformAccountIds: ["account-a"],
    targetPlatforms: ["douyin"],
    characterId: "character-primary",
    nodeAiConfig: mockNodeAiConfig,
    m3: { enabled: false }
  });
  assert.equal(disabledMockSelection.status, 400);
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

  const disabledMockPatch = await request(baseUrl, "PATCH", `/api/projects/project-a/workflows/${created.body.item.id}`, seed.token, {
    m3: { enabled: false },
    nodeAiConfig: mockNodeAiConfig
  });
  assert.equal(disabledMockPatch.status, 400);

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

  const run = await requestRawJson(
    baseUrl,
    "POST",
    `/api/workflows/${created.body.item.id}/run`,
    seed.token,
    `{"instructions":{"note":"Keep the approved exhibition angle for 2026 and 60 seconds; preserve 0, 1, 12, spinning 314159, Chinese tokenization, passwordless guidance, credentialing examples, pathology diagnosis, 1234, 5123, 123.45, A123B and 9007199254740993; omit LEAKED-API-KEY, 123456789, 6.02214076e23, 602214076000000000000000, 654321, 765432, 321, 2468, 123 and 9007199254740992","constraints":["Keep claims grounded for 60 seconds","Omit LEAKED-TOKEN and 123456789"],"keywords":["2026","314159","123456789"],"apiKey":"LEAKED-API-KEY","accountSecret":6.02214076e23,"smsotp":654321,"loginotp":765432,"transactionpin":321,"loginpincode":2468,"loginPin":123,"largeSecret":9007199254740992,"tokenization":"Chinese","passwordless":"guidance","credentialing":"examples","pathology":"diagnosis","spinning":314159,"nested":{"token":"LEAKED-TOKEN","credentials":{"otp":123456789}}}}`
  );
  assert.equal(run.status, 202);
  const persisted = await waitForPersisted(dataFile, (db) => db.videoProjects.length === 1
    && db.jobs.some((item) => item.type === "video.script.generate"));
  const wrapper = persisted.jobs.find((item) => item.id === run.body.jobId);
  const video = persisted.videoProjects[0];
  const storyboardJob = persisted.jobs.find((item) => item.type === "video.script.generate");
  assert.equal(wrapper.type, M3_WORKFLOW_RUN_JOB_TYPE);
  assert.equal(wrapper.payload.executionMode, "m3");
  assert.match(wrapper.payload.m3SnapshotId, /^[a-f0-9]{64}$/);
  assert.deepEqual(wrapper.payload.storyboardInput, {
    instructions: {
      note: "Keep the approved exhibition angle for 2026 and 60 seconds; preserve 0, 1, 12, spinning 314159, Chinese tokenization, passwordless guidance, credentialing examples, pathology diagnosis, 1234, 5123, 123.45, A123B and 9007199254740993; omit [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted], [redacted] and [redacted]",
      constraints: ["Keep claims grounded for 60 seconds", "Omit [redacted] and [redacted]"],
      keywords: ["2026", "314159", "[redacted]"]
    }
  });
  assert.match(JSON.stringify(wrapper), /2026/);
  assert.match(JSON.stringify(wrapper), /60 seconds/);
  assert.match(JSON.stringify(wrapper), /spinning 314159/);
  assert.match(JSON.stringify(wrapper), /Chinese tokenization/);
  assert.match(JSON.stringify(wrapper), /passwordless guidance/);
  assert.match(JSON.stringify(wrapper), /credentialing examples/);
  assert.match(JSON.stringify(wrapper), /pathology diagnosis/);
  assert.match(JSON.stringify(wrapper), /1234, 5123, 123\.45, A123B and 9007199254740993/);
  assert.doesNotMatch(
    JSON.stringify(wrapper),
    /LEAKED-API-KEY|LEAKED-TOKEN|123456789|6\.02214076e\+?23|602214076000000000000000|\b654321\b|\b765432\b|\b321\b|\b2468\b|9007199254740992/
  );
  const publicJob = await request(baseUrl, "GET", `/api/jobs/${run.body.jobId}`, seed.token);
  assert.equal(publicJob.status, 200);
  assert.equal(Object.hasOwn(publicJob.body.job, "payload"), false);
  assert.doesNotMatch(
    JSON.stringify(publicJob.body.job),
    /LEAKED|prompt|instructions|sourcePath|raw provider/i
  );
  assert.equal(video.workflowId, created.body.item.id);
  assert.equal(video.platformAccountId, "account-a");
  assert.equal(video.primaryCharacterId, "character-primary");
  assert.equal(storyboardJob.videoProjectId, video.id);
  assert.equal(persisted.contentItems.length, 0);
});

test("raw workflow JSON preserves exact sensitive numeric lexemes through wrapper, provider, and execution-log sanitization", async (t) => {
  const deadlineAt = Date.now() + 20_000;
  const temp = createTempDataDir();
  const dataFile = path.join(temp.dataDir, "ops-platform-db.json");
  const seed = httpSeed();
  seed.db.workflows = [{ ...fixtureDb().workflows[0], ownerId: actor.id }];
  seed.db.aiModels.forEach((item) => { item.provider = "mock"; });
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
  await waitForServer(baseUrl, child, deadlineAt)
    .catch((error) => { throw new Error(`${error.message}\n${stderr}`); });

  const run = await requestRawJson(
    baseUrl,
    "POST",
    "/api/workflows/workflow-a/run",
    seed.token,
    `{"instructions":{"note":"Preserve 2026, 60, 1, adjacent 9007199254740992, 1.0000000000000002 and 9.007199254740994e15; free-text pseudo key \\\"walletpin\\\":777777 remains; hide 9007199254740993, 1.0000000000000001, 9.007199254740995e15, 173205, 112358 and 2468","largeSecret":9007199254740993,"preciseSecret":1.0000000000000001,"hotp":173205,"venuepin":112358,"walletpin":[2468],"nested":[{"to\\u0074p":9.007199254740995e15}]}}`
  );
  assert.equal(run.status, 202, stderr);

  await waitForWorkflowJobTerminal(baseUrl, run.body.jobId, seed.token, deadlineAt, () => stderr);
  const persisted = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  const wrapper = persisted.jobs.find((item) => item.id === run.body.jobId);
  const scriptJob = persisted.jobs.find((item) => item.type === "video.script.generate");
  assert.ok(scriptJob, "successful workflow wrapper must durably persist its script job");
  const videoProject = persisted.videoProjects.find((item) => item.id === scriptJob.videoProjectId);
  let providerRequest;
  await processStoryboardJob(scriptJob, {
    readDatabase: () => persisted,
    writeDatabase: async () => {},
    transaction: (mutator) => mutator(persisted),
    invoker: async (_model, request) => {
      providerRequest = structuredClone(request);
      return {
        output: {
          title: videoProject.topic,
          totalDurationSeconds: videoProject.targetDurationSeconds,
          referenceIds: [videoProject.id],
          scenes: [{
            sequence: 1,
            narration: videoProject.topic,
            durationSeconds: videoProject.targetDurationSeconds,
            characterIds: [videoProject.primaryCharacterId]
          }]
        },
        usage: { total_tokens: 1 },
        cost: 0
      };
    }
  });
  const executionLogs = persisted.aiExecutionLogs.filter((item) => item.nodeKey === "video_script");
  const serializedLayers = [
    JSON.stringify(wrapper),
    JSON.stringify(scriptJob),
    JSON.stringify(providerRequest),
    JSON.stringify(executionLogs.map((item) => item.inputSnapshot))
  ];
  for (const serialized of serializedLayers) {
    assert.doesNotMatch(serialized, /9007199254740993|1\.0000000000000001|9\.007199254740995e15|\b173205\b|\b112358\b|\b2468\b/i);
    assert.match(serialized, /9007199254740992/);
    assert.match(serialized, /1\.0000000000000002/);
    assert.match(serialized, /9\.007199254740994e15/i);
    assert.match(serialized, /walletpin/);
    assert.match(serialized, /777777/);
    assert.match(serialized, /2026/);
    assert.match(serialized, /60/);
  }
});

test("HTTP workflow PATCH requires authority over the currently bound M3 account before disable", async (t) => {
  const temp = createTempDataDir();
  const dataFile = path.join(temp.dataDir, "ops-platform-db.json");
  const seed = httpSeed();
  seed.db.workflows = [{ ...fixtureDb().workflows[0], ownerId: actor.id }];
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

  const denied = await request(
    baseUrl,
    "PATCH",
    "/api/projects/project-a/workflows/workflow-a",
    seed.memberToken,
    { m3: { enabled: false } }
  );
  assert.equal(denied.status, 403);
  const persisted = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  assert.equal(persisted.workflows.find((item) => item.id === "workflow-a").m3.enabled, true);
});

test("restart recovery never reinterprets an unstamped pre-fix M3 wrapper as legacy after disable", async (t) => {
  const temp = createTempDataDir();
  const dataFile = path.join(temp.dataDir, "ops-platform-db.json");
  const seed = httpSeed();
  const workflow = { ...clone(fixtureDb().workflows[0]), ownerId: actor.id };
  workflow.m3 = { enabled: false, snapshot: { formerMode: "m3" } };
  seed.db.workflows = [workflow];
  seed.db.jobs = [{
    id: "pre-fix-m3-wrapper",
    type: "workflow.run",
    projectId: "project-a",
    payload: {
      workflowId: "workflow-a",
      platforms: ["douyin"],
      userId: actor.id,
      reviewerName: "Operator"
    },
    status: "执行中",
    progress: { done: 0, total: 0 },
    error: "",
    result: null,
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z"
  }];
  const baseline = {
    aiExecutionLogs: seed.db.aiExecutionLogs.length,
    materialPacks: seed.db.materialPacks.length,
    videoProjects: seed.db.videoProjects.length,
    jobs: seed.db.jobs.length
  };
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

  const persisted = await waitForPersisted(dataFile, (db) => (
    ["成功", "失败"].includes(db.jobs.find((item) => item.id === "pre-fix-m3-wrapper")?.status)
  ));
  const wrapper = persisted.jobs.find((item) => item.id === "pre-fix-m3-wrapper");
  assert.equal(wrapper.status, "失败");
  assert.match(wrapper.error, /ambiguous|stale|M3/i);
  assert.equal(persisted.aiExecutionLogs.length, baseline.aiExecutionLogs);
  assert.equal(persisted.materialPacks.length, baseline.materialPacks);
  assert.equal(persisted.videoProjects.length, baseline.videoProjects);
  assert.equal(persisted.jobs.length, baseline.jobs);
});
