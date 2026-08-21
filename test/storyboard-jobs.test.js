const test = require("node:test");
const assert = require("node:assert/strict");

const {
  STORYBOARD_JOB_TYPES,
  ALLOWED_STATUS_TRANSITIONS,
  transitionVideoProjectStatus,
  queueStoryboardJob,
  processStoryboardJob,
  registerStoryboardJobHandlers,
  storyboardJobDto
} = require("../server/storyboardJobs");
const { checkSchedules, checkStoryboardJobs } = require("../server/scheduler");
const { ROLES } = require("../server/permissions");

const actor = { id: "operator-a" };

function database(patch = {}) {
  return {
    users: [{ id: actor.id, role: ROLES.OPERATOR, status: "active" }],
    projects: [{ id: "project-a", ownerId: actor.id, status: "active" }],
    projectMembers: [{ projectId: "project-a", userId: actor.id, role: "operator", permissions: [] }],
    platformAccounts: [{
      id: "account-a", projectId: "project-a", platform: "douyin", status: "active", accountName: "A"
    }],
    workflows: [{
      id: "workflow-a", projectId: "project-a", status: "active",
      platformAccountIds: ["account-a"], targetPlatforms: ["douyin"]
    }],
    characters: [{
      id: "character-primary", projectId: "project-a", ownerAccountId: "account-a",
      status: "active", name: "Primary", type: "creator", currentPromptVersionId: "prompt-primary-v1"
    }, {
      id: "character-supporting", projectId: "project-a", ownerAccountId: "account-a",
      status: "active", name: "Supporting", type: "creator", currentPromptVersionId: "prompt-supporting-v1"
    }],
    characterPromptVersions: [{
      id: "prompt-primary-v1", characterId: "character-primary", version: 1, prompt: "primary"
    }, {
      id: "prompt-supporting-v1", characterId: "character-supporting", version: 1, prompt: "supporting"
    }],
    characterGrants: [],
    videoProjects: [{
      id: "video-a", projectId: "project-a", platformAccountId: "account-a", platform: "douyin",
      workflowId: "workflow-a", title: "Launch", topic: "A safe launch", aspectRatio: "9:16",
      targetDurationSeconds: 30, primaryCharacterId: "character-primary", status: "DRAFT",
      currentScriptVersionId: null, storyboardId: null, reviewPolicySnapshot: "manual",
      createdBy: actor.id, createdAt: "2026-07-29T00:00:00.000Z", updatedAt: "2026-07-29T00:00:00.000Z"
    }],
    scriptVersions: [],
    storyboards: [],
    shots: [],
    shotVersions: [],
    assetCandidates: [],
    assetConfirmations: [],
    storyboardReviews: [],
    storyboardReviewPolicies: [],
    aiExecutionLogs: [],
    aiCostLogs: [],
    characterUsageLogs: [],
    jobs: [],
    ...patch
  };
}

function context(patch = {}) {
  return { projectId: "project-a", videoProjectId: "video-a", ...patch };
}

function storyboardDatabase({ policy = "manual", status = "STORYBOARD_REVIEW" } = {}) {
  const db = database();
  Object.assign(db.videoProjects[0], {
    status,
    currentScriptVersionId: "script-v1",
    storyboardId: "storyboard-a",
    reviewPolicySnapshot: policy
  });
  db.scriptVersions.push({
    id: "script-v1", videoProjectId: "video-a", version: 1,
    title: "Launch", totalDurationSeconds: 30, narration: "Launch safely"
  });
  db.storyboards.push({
    id: "storyboard-a", videoProjectId: "video-a", scriptVersionId: "script-v1", revision: 1,
    createdBy: actor.id, createdAt: "2026-07-29T00:00:00.000Z", updatedAt: "2026-07-29T00:00:00.000Z"
  });
  db.shots.push({
    id: "shot-a", storyboardId: "storyboard-a", videoProjectId: "video-a", sequence: 1,
    status: "ACTIVE", origin: "GENERATED", currentVersionId: "shot-a-v1"
  }, {
    id: "shot-b", storyboardId: "storyboard-a", videoProjectId: "video-a", sequence: 2,
    status: "ACTIVE", origin: "GENERATED", currentVersionId: "shot-b-v1"
  });
  db.shotVersions.push({
    id: "shot-a-v1", shotId: "shot-a", version: 1, visualType: "ai_video", durationSeconds: 15,
    transition: "cut", description: "Opening", characterBindings: [{ role: "primary", characterId: "character-primary" }]
  }, {
    id: "shot-b-v1", shotId: "shot-b", version: 1, visualType: "ai_video", durationSeconds: 15,
    transition: "cut", description: "Closing", characterBindings: [{ role: "primary", characterId: "character-primary" }]
  });
  if (policy !== "manual") db.storyboardReviewPolicies.push({
    id: "review-policy-a", projectId: "project-a", platformAccountId: "account-a", policy
  });
  return db;
}

function dependenciesFor(db, executeStoryboardNode) {
  return {
    readDatabase: () => db,
    writeDatabase: async () => {},
    transaction: (mutator) => mutator(db),
    executeStoryboardNode
  };
}

function configureRecoveryModel(db, nodeTypes) {
  db.aiModels = [];
  db.workflows[0].nodeAiConfig = {};
  for (const nodeType of nodeTypes) {
    const modelId = `${nodeType}-recovery-model`;
    db.aiModels.push({
      id: modelId,
      provider: "test",
      modelName: modelId,
      status: "active",
      capabilities: nodeType === "storyboard_review" ? ["review"] : ["text_generation"]
    });
    db.workflows[0].nodeAiConfig[nodeType] = { primaryModelId: modelId, retryCount: 0 };
  }
}

function failFirstSucceededJobCommit(db, executeStoryboardNode) {
  const dependencies = dependenciesFor(db, executeStoryboardNode);
  let failed = false;
  dependencies.transaction = (mutator) => {
    const draft = structuredClone(db);
    const result = mutator(draft);
    const newlySucceeded = draft.jobs.some((job) => job.status === "SUCCEEDED"
      && db.jobs.find((stored) => stored.id === job.id)?.status !== "SUCCEEDED");
    if (!failed && newlySucceeded) {
      failed = true;
      throw new Error("final job persistence unavailable");
    }
    for (const key of Object.keys(db)) delete db[key];
    Object.assign(db, draft);
    return result;
  };
  return dependencies;
}

function recoverableExecutor(counter, outputFor) {
  return async (executionDb, executionContext, nodeType) => {
    counter.count += 1;
    const invocationId = `${nodeType}-${executionContext.currentShotId || "project"}-${counter.count}`;
    const output = outputFor(nodeType, executionContext);
    await executionContext.onValidatedProviderResult?.({
      db: executionDb,
      nodeType,
      invocationId,
      output,
      producer: {
        modelId: `${nodeType}-recovery-model`,
        configSource: "node",
        routeSlot: "primary"
      }
    });
    executionDb.aiExecutionLogs.push({ id: `execution-${invocationId}`, invocationId, status: "success" });
    executionDb.aiCostLogs.push({ id: `cost-${invocationId}`, invocationId, cost: 0.03 });
    return { invocationId, output };
  };
}

async function failedTwoShotAssetPlanForIdentityRecovery() {
  const db = storyboardDatabase({ status: "STORYBOARD_APPROVED" });
  db.assets = [{
    id: "asset-stable", projectId: "project-a", title: "Underlying V1", status: "active",
    version: 1, contentHash: "hash-v1"
  }, {
    id: "asset-closing", projectId: "project-a", title: "Closing V1", status: "active",
    version: 1, contentHash: "closing-hash-v1"
  }];
  db.assetCandidates.push({
    id: "candidate-a", videoProjectId: "video-a", storyboardId: "storyboard-a",
    shotId: "shot-a", status: "active", title: "Opening", assetSource: "project_asset",
    assetId: "asset-stable", assetVersion: 1, assetType: "video",
    authorizationSnapshot: {
      consumerProjectId: "project-a", consumerAccountId: "account-a",
      authorizationId: "asset-authorization-a", authorizationVersion: 1,
      credentials: { token: "must-not-enter-fingerprint-input" }
    }
  }, {
    id: "candidate-b", videoProjectId: "video-a", storyboardId: "storyboard-a",
    shotId: "shot-b", status: "active", title: "Closing", assetSource: "project_asset",
    assetId: "asset-closing", assetVersion: 1, assetType: "video",
    authorizationSnapshot: {
      consumerProjectId: "project-a", consumerAccountId: "account-a",
      authorizationId: "asset-authorization-b", authorizationVersion: 1
    }
  });
  configureRecoveryModel(db, ["shot_route", "asset_rank"]);
  queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  const providerCalls = [];
  const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
    const shotId = executionContext.currentShotId;
    providerCalls.push(`${nodeType}:${shotId}`);
    if (nodeType === "shot_route" && shotId === "shot-b") {
      throw new Error("shot-b unavailable");
    }
    const invocationId = `${nodeType}-${shotId}`;
    const output = nodeType === "shot_route"
      ? { shotId, visualType: "ai_video", durationSeconds: 15, transition: "cut" }
      : {
          shotId,
          rankings: [{ candidateId: "candidate-a", rank: 1, score: 0.91, reason: "Strong match" }]
        };
    await executionContext.onValidatedProviderResult?.({
      db: executionDb,
      nodeType,
      invocationId,
      output,
      producer: {
        modelId: `${nodeType}-recovery-model`, configSource: "node", routeSlot: "primary"
      }
    });
    executionDb.aiExecutionLogs.push({ id: `execution-${invocationId}`, invocationId });
    executionDb.aiCostLogs.push({ id: `cost-${invocationId}`, invocationId, cost: 0.03 });
    return { invocationId, output };
  });

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.deepEqual(providerCalls, ["shot_route:shot-a", "asset_rank:shot-a", "shot_route:shot-b"]);
  assert.equal(db.jobs[0].status, "FAILED");
  return { db, providerCalls };
}

test("exports exactly the five M3 storyboard job types", () => {
  assert.deepEqual(STORYBOARD_JOB_TYPES, [
    "video.script.generate",
    "video.storyboard.generate",
    "video.storyboard.review",
    "video.assets.plan",
    "video.shot.regenerate"
  ]);
});

test("uses an explicit transition matrix and rejects unknown or illegal transitions without mutation", () => {
  const expectedStates = [
    "DRAFT", "SCRIPT_GENERATING", "SCRIPT_READY", "STORYBOARD_GENERATING",
    "STORYBOARD_REVIEW", "STORYBOARD_APPROVED", "ASSET_PLANNING", "ASSET_REVIEW",
    "READY_FOR_VIDEO", "FAILED", "CANCELLED", "AUTHORIZATION_REQUIRED"
  ];
  assert.deepEqual(Object.keys(ALLOWED_STATUS_TRANSITIONS).sort(), expectedStates.sort());
  for (const exits of Object.values(ALLOWED_STATUS_TRANSITIONS)) {
    assert.equal(exits instanceof Set, true);
  }

  const project = { status: "DRAFT", updatedAt: "2026-07-29T00:00:00.000Z" };
  assert.throws(
    () => transitionVideoProjectStatus(project, "READY_FOR_VIDEO", actor),
    (error) => error.statusCode === 409
  );
  assert.deepEqual(project, { status: "DRAFT", updatedAt: "2026-07-29T00:00:00.000Z" });
  assert.throws(
    () => transitionVideoProjectStatus(project, "invented", actor),
    (error) => error.statusCode === 409
  );
  assert.equal(project.status, "DRAFT");

  transitionVideoProjectStatus(project, "SCRIPT_GENERATING", actor);
  assert.equal(project.status, "SCRIPT_GENERATING");
  assert.equal(project.updatedBy, actor.id);
});

test("queues one sanitized job per stable node/version idempotency key", () => {
  const db = database();
  const first = queueStoryboardJob(db, context(), "video.script.generate", {
    instructions: { tone: "warm" },
    prompt: "must never be exposed",
    credentials: { token: "secret" },
    localPath: "C:/private/source.mov",
    bytes: Buffer.from([1, 2, 3])
  }, actor);
  const repeated = queueStoryboardJob(db, context(), "video.script.generate", {
    instructions: { tone: "warm" }
  }, actor);

  assert.equal(first.id, repeated.id);
  assert.equal(db.jobs.length, 1);
  assert.match(first.idempotencyKey, /^[a-f0-9]{64}$/);
  assert.equal(db.videoProjects[0].status, "SCRIPT_GENERATING");
  const serialized = JSON.stringify(first);
  for (const secret of ["must never be exposed", "secret", "C:/private", "AQID"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(Object.hasOwn(first, "payload"), false);
});

test("rejects unsupported queue types and invalid starting status atomically", () => {
  const db = database();
  const before = structuredClone(db);
  assert.throws(
    () => queueStoryboardJob(db, context(), "video.publish", {}, actor),
    (error) => error.statusCode === 400
  );
  assert.deepEqual(db, before);

  db.videoProjects[0].status = "READY_FOR_VIDEO";
  const invalidBefore = structuredClone(db);
  assert.throws(
    () => queueStoryboardJob(db, context(), "video.script.generate", {}, actor),
    (error) => error.statusCode === 409
  );
  assert.deepEqual(db, invalidBefore);

  const sparse = database();
  sparse.videoProjects[0].status = "READY_FOR_VIDEO";
  for (const key of ["jobs", "storyboards", "shots", "shotVersions", "assetCandidates"]) delete sparse[key];
  const sparseBefore = structuredClone(sparse);
  assert.throws(
    () => queueStoryboardJob(sparse, context(), "video.script.generate", {}, actor),
    (error) => error.statusCode === 409
  );
  assert.deepEqual(sparse, sparseBefore);
});

test("processes a script job once and redelivery cannot duplicate versions or logs", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  let invocations = 0;
  const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
    invocations += 1;
    assert.equal(nodeType, "video_script");
    assert.equal(typeof executionContext.loadDatabase, "function");
    executionDb.aiExecutionLogs.push({ id: "execution-once", invocationId: "invocation-once" });
    executionDb.aiCostLogs.push({ id: "cost-once", invocationId: "invocation-once", cost: 0.02 });
    executionDb.characterUsageLogs.push({ id: "usage-once", invocationId: "invocation-once" });
    return {
      invocationId: "invocation-once",
      output: {
        title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
        scenes: [{ sequence: 1, narration: "Launch safely", durationSeconds: 30, characterIds: ["character-primary"] }]
      }
    };
  });

  const first = await processStoryboardJob(db.jobs[0], dependencies);
  const repeated = await processStoryboardJob(structuredClone(db.jobs[0]), dependencies);

  assert.equal(first.status, "SUCCEEDED");
  assert.deepEqual(repeated, first);
  assert.equal(invocations, 1);
  assert.equal(db.scriptVersions.length, 1);
  assert.equal(db.videoProjects[0].currentScriptVersionId, db.scriptVersions[0].id);
  assert.equal(db.videoProjects[0].status, "SCRIPT_READY");
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.equal(db.characterUsageLogs.length, 1);
});

test("manual storyboard generation stops in review while ai_auto queues the validated review node", async () => {
  for (const policy of ["manual", "ai_auto"]) {
    const db = database();
    Object.assign(db.videoProjects[0], {
      status: "SCRIPT_READY", currentScriptVersionId: "script-v1", reviewPolicySnapshot: policy
    });
    db.scriptVersions.push({
      id: "script-v1", videoProjectId: "video-a", version: 1,
      title: "Launch", totalDurationSeconds: 30, narration: "Launch safely"
    });
    if (policy === "ai_auto") db.storyboardReviewPolicies.push({
      id: "policy-a", projectId: "project-a", platformAccountId: "account-a", policy: "ai_auto"
    });
    queueStoryboardJob(db, context(), "video.storyboard.generate", {}, actor);
    const dependencies = dependenciesFor(db, async (_executionDb, _executionContext, nodeType) => {
      assert.equal(nodeType, "storyboard_generate");
      return {
        invocationId: `invocation-${policy}`,
        output: {
          totalDurationSeconds: 30,
          referenceIds: ["script-v1"],
          shots: [{
            visualType: "ai_video", durationSeconds: 30, transition: "cut", description: "Launch",
            characterBindings: [{ role: "primary", characterId: "character-primary" }]
          }]
        }
      };
    });

    await processStoryboardJob(db.jobs[0], dependencies);

    assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
    const reviewJobs = db.jobs.filter((job) => job.type === "video.storyboard.review");
    assert.equal(reviewJobs.length, policy === "ai_auto" ? 1 : 0);
  }
});

test("ai_auto advances only a validated pass and holds reject or uncertain output in visible review", async () => {
  for (const [decision, expectedStatus, reason] of [
    ["pass", "ASSET_PLANNING", "passed"],
    ["approve", "STORYBOARD_REVIEW", "uncertain"],
    ["reject", "STORYBOARD_REVIEW", "rejected"],
    ["uncertain", "STORYBOARD_REVIEW", "uncertain"]
  ]) {
    const db = storyboardDatabase({ policy: "ai_auto" });
    queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
    const dependencies = dependenciesFor(db, async () => ({
      invocationId: `review-${decision}`,
      output: { decision, summary: `review ${decision}`, referenceIds: ["script-v1"], issues: [] }
    }));

    await processStoryboardJob(db.jobs[0], dependencies);

    assert.equal(db.videoProjects[0].status, expectedStatus, decision);
    assert.match(db.videoProjects[0].storyboardReviewReason, new RegExp(reason, "i"), decision);
    assert.equal(db.storyboardReviews.length, 1, decision);
    assert.equal(db.storyboardReviews[0].storyboardRevision, 1, decision);
    assert.equal(db.storyboardReviews[0].scriptVersionId, "script-v1", decision);
    assert.equal(db.storyboardReviews[0].reviewType, "ai_auto", decision);
    assert.equal(db.storyboardReviews[0].jobId, db.jobs[0].id, decision);
    assert.equal(
      db.jobs.filter((job) => job.type === "video.assets.plan").length,
      decision === "pass" ? 1 : 0,
      decision
    );
  }

  const malformed = storyboardDatabase({ policy: "ai_auto" });
  queueStoryboardJob(malformed, context(), "video.storyboard.review", {}, actor);
  await processStoryboardJob(malformed.jobs[0], dependenciesFor(malformed, async () => ({
    invocationId: "malformed-pass",
    output: { decision: "pass" }
  })));
  assert.equal(malformed.videoProjects[0].status, "STORYBOARD_REVIEW");
  assert.match(malformed.videoProjects[0].storyboardReviewReason, /uncertain|manual/i);
});

test("manual or newly stricter current policy blocks AI review without silently weakening the saved snapshot", async () => {
  for (const setup of [
    { snapshot: "manual", current: "manual" },
    { snapshot: "ai_auto", current: "manual" },
    { snapshot: "manual", current: "ai_auto" }
  ]) {
    const db = storyboardDatabase({ policy: setup.snapshot });
    db.storyboardReviewPolicies = [{
      id: "policy-a", projectId: "project-a", platformAccountId: "account-a", policy: setup.current
    }];
    queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
    let invoked = false;

    await processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
      invoked = true;
      return { output: { decision: "approve", summary: "pass", referenceIds: [], issues: [] } };
    }));

    assert.equal(invoked, false);
    assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
    assert.match(db.videoProjects[0].storyboardReviewReason, /manual/i);
  }
});

test("re-resolves live review policy immediately before provider invocation", async () => {
  const db = storyboardDatabase({ policy: "ai_auto" });
  queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
  let providerInvocations = 0;

  const result = await processStoryboardJob(db.jobs[0], dependenciesFor(db,
    async (_executionDb, executionContext) => {
      db.storyboardReviewPolicies[0].policy = "manual";
      executionContext.beforeProviderInvocation({ db });
      providerInvocations += 1;
      return {
        invocationId: "must-not-run",
        output: { decision: "pass", summary: "pass", referenceIds: ["script-v1"], issues: [] }
      };
    }));

  assert.equal(result.status, "SUCCEEDED");
  assert.equal(result.result.outcome, "manual");
  assert.equal(providerInvocations, 0);
  assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
  assert.match(db.videoProjects[0].storyboardReviewReason, /manual|policy/i);
  assert.equal(db.storyboardReviews.length, 0);
  assert.equal(db.jobs.filter((job) => job.type === "video.assets.plan").length, 0);
});

test("review timeout, fallback exhaustion, or malformed output fails closed with a sanitized visible reason", async () => {
  for (const rawMessage of [
    "timeout at C:/private/model.json token=secret",
    "All model attempts failed: bearer abc123",
    "malformed provider output contained private prompt"
  ]) {
    const db = storyboardDatabase({ policy: "ai_auto" });
    queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
    let invocations = 0;

    await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
      invocations += 1;
      throw new Error(rawMessage);
    })));

    assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
    assert.equal(db.videoProjects[0].storyboardReviewReason, "AI review could not be completed safely.");
    assert.equal(db.jobs[0].status, "FAILED");
    assert.equal(db.jobs[0].error, "Storyboard job failed safely.");
    assert.equal(JSON.stringify(db.jobs[0]).includes(rawMessage), false);
    const redelivered = await processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
      invocations += 1;
      throw new Error("must not run");
    }));
    assert.equal(redelivered.status, "FAILED");
    assert.equal(invocations, 1);
  }
});

test("handler-time account revocation and retry-time revalidation block provider work and domain writes", async () => {
  const revoked = database();
  queueStoryboardJob(revoked, context(), "video.script.generate", {}, actor);
  revoked.platformAccounts[0].status = "inactive";
  let revokedCalls = 0;
  await assert.rejects(processStoryboardJob(revoked.jobs[0], dependenciesFor(revoked, async () => {
    revokedCalls += 1;
  })));
  assert.equal(revokedCalls, 0);
  assert.equal(revoked.scriptVersions.length, 0);
  assert.equal(revoked.videoProjects[0].status, "AUTHORIZATION_REQUIRED");

  const retry = database();
  queueStoryboardJob(retry, context(), "video.script.generate", {}, actor);
  let attempts = 0;
  await assert.rejects(processStoryboardJob(retry.jobs[0], dependenciesFor(retry,
    async (_db, executionContext) => {
      attempts += 1;
      executionContext.loadDatabase();
      retry.characterPromptVersions.length = 0;
      executionContext.loadDatabase();
      const error = new Error("Current prompt version is not available");
      error.statusCode = 400;
      throw error;
    })));
  assert.equal(attempts, 1);
  assert.equal(retry.scriptVersions.length, 0);
});

test("live phase guards block cancelled jobs at claim, provider, recovery, and domain commit", async () => {
  {
    const db = database();
    queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
    db.videoProjects[0].status = "CANCELLED";
    let calls = 0;
    await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
      calls += 1;
    })), /failed safely/i);
    assert.equal(calls, 0);
    assert.equal(db.scriptVersions.length, 0);
    assert.equal(db.videoProjects[0].status, "CANCELLED");
  }

  {
    const db = database();
    queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
    let calls = 0;
    await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(
      db,
      async (executionDb, executionContext) => {
        executionDb.videoProjects[0].status = "CANCELLED";
        await executionContext.beforeProviderInvocation({ db: executionDb });
        calls += 1;
      }
    )), /failed safely/i);
    assert.equal(calls, 0);
    assert.equal(db.scriptVersions.length, 0);
    assert.equal(db.videoProjects[0].status, "CANCELLED");
  }

  {
    const db = database();
    configureRecoveryModel(db, ["video_script"]);
    queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
    let calls = 0;
    let failDomain = true;
    const dependencies = dependenciesFor(db, recoverableExecutor({
      get count() { return calls; },
      set count(value) { calls = value; }
    }, () => ({
      title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
      scenes: [{
        sequence: 1, narration: "Launch safely", durationSeconds: 30,
        characterIds: ["character-primary"]
      }]
    })));
    dependencies.transaction = (mutator) => {
      const draft = structuredClone(db);
      const result = mutator(draft);
      if (failDomain && draft.scriptVersions.length > db.scriptVersions.length) {
        failDomain = false;
        throw new Error("domain unavailable");
      }
      for (const key of Object.keys(db)) delete db[key];
      Object.assign(db, draft);
      return result;
    };
    await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
    queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
    db.videoProjects[0].status = "CANCELLED";
    await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
    assert.equal(calls, 1);
    assert.equal(db.scriptVersions.length, 0);
  }

  {
    const db = database();
    queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
    let calls = 0;
    await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
      calls += 1;
      db.videoProjects[0].status = "AUTHORIZATION_REQUIRED";
      return {
        invocationId: "phase-domain-race",
        output: {
          title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
          scenes: [{
            sequence: 1, narration: "Launch safely", durationSeconds: 30,
            characterIds: ["character-primary"]
          }]
        }
      };
    })), /failed safely/i);
    assert.equal(calls, 1);
    assert.equal(db.scriptVersions.length, 0);
    assert.equal(db.videoProjects[0].status, "AUTHORIZATION_REQUIRED");
  }
});

test("an incompatible external phase fails only the stale job and preserves the authoritative project status", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  db.videoProjects[0].status = "STORYBOARD_GENERATING";
  let providerInvocations = 0;

  await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
    providerInvocations += 1;
  })), (error) => error.statusCode === 409);

  assert.equal(providerInvocations, 0);
  assert.equal(db.scriptVersions.length, 0);
  assert.equal(db.jobs[0].status, "FAILED");
  assert.equal(db.jobs[0].error, "Storyboard job failed safely.");
  assert.equal(db.videoProjects[0].status, "STORYBOARD_GENERATING");
});

test("failure cleanup cannot overwrite a successor worker lease or its live project phase", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);

  await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
    db.jobs[0].leaseToken = "successor-worker-lease";
    throw new Error("original worker lost ownership");
  })), /failed safely/i);

  assert.equal(db.jobs[0].status, "RUNNING");
  assert.equal(db.jobs[0].leaseToken, "successor-worker-lease");
  assert.equal(db.videoProjects[0].status, "SCRIPT_GENERATING");
});

test("shot regeneration has an explicit live phase contract and cannot revive terminal projects", async () => {
  const cancelled = storyboardDatabase({ status: "CANCELLED" });
  assert.throws(
    () => queueStoryboardJob(
      cancelled, context(), "video.shot.regenerate", { shotId: "shot-b" }, actor
    ),
    (error) => error.statusCode === 409
  );
  assert.equal(cancelled.jobs.length, 0);

  const drifted = storyboardDatabase({ status: "READY_FOR_VIDEO" });
  queueStoryboardJob(
    drifted, context(), "video.shot.regenerate", { shotId: "shot-b" }, actor
  );
  drifted.videoProjects[0].status = "AUTHORIZATION_REQUIRED";
  let calls = 0;
  await assert.rejects(processStoryboardJob(drifted.jobs[0], dependenciesFor(drifted, async () => {
    calls += 1;
  })), /failed safely/i);
  assert.equal(calls, 0);
  assert.equal(drifted.shotVersions.filter((item) => item.shotId === "shot-b").length, 1);
  assert.equal(drifted.videoProjects[0].status, "AUTHORIZATION_REQUIRED");
});

test("handler rehydrates the current enabled actor and preserves live super-admin authority", async () => {
  const disabled = database();
  queueStoryboardJob(disabled, context(), "video.script.generate", {}, actor);
  disabled.users[0].status = "disabled";
  let disabledCalls = 0;
  await assert.rejects(processStoryboardJob(disabled.jobs[0], dependenciesFor(disabled, async () => {
    disabledCalls += 1;
  })), /failed safely/i);
  assert.equal(disabledCalls, 0);
  assert.equal(disabled.scriptVersions.length, 0);

  const admin = database();
  admin.users = [{ id: "admin-a", role: ROLES.SUPER_ADMIN, status: "active" }];
  admin.projectMembers = [];
  const adminActor = { id: "admin-a", role: ROLES.SUPER_ADMIN };
  queueStoryboardJob(admin, context(), "video.script.generate", {}, adminActor);
  let adminCalls = 0;
  const completed = await processStoryboardJob(admin.jobs[0], dependenciesFor(admin, async () => {
    adminCalls += 1;
    return {
      invocationId: "admin-script",
      output: {
        title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
        scenes: [{
          sequence: 1, narration: "Launch safely", durationSeconds: 30,
          characterIds: ["character-primary"]
        }]
      }
    };
  }));
  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(adminCalls, 1);

  const downgraded = database();
  downgraded.users = [{ id: "admin-b", role: ROLES.SUPER_ADMIN, status: "active" }];
  downgraded.projectMembers = [];
  queueStoryboardJob(
    downgraded,
    context(),
    "video.script.generate",
    {},
    { id: "admin-b", role: ROLES.SUPER_ADMIN }
  );
  downgraded.users[0].role = ROLES.OPERATOR;
  let downgradedCalls = 0;
  await assert.rejects(processStoryboardJob(
    downgraded.jobs[0],
    dependenciesFor(downgraded, async () => { downgradedCalls += 1; })
  ), /failed safely/i);
  assert.equal(downgradedCalls, 0);
});

test("failed shot regeneration mutates neither the target nor successful sibling shots", async () => {
  const db = storyboardDatabase();
  queueStoryboardJob(db, context(), "video.shot.regenerate", { shotId: "shot-b" }, actor);
  const before = structuredClone({ shots: db.shots, shotVersions: db.shotVersions, board: db.storyboards[0] });

  await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
    throw new Error("provider returned corrupt bytes from C:/private/shot-b.mov");
  })));

  assert.deepEqual(db.shots, before.shots);
  assert.deepEqual(db.shotVersions, before.shotVersions);
  assert.deepEqual(db.storyboards[0], before.board);
  assert.equal(db.jobs[0].status, "FAILED");
  assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
});

test("successful shot regeneration invalidates downstream readiness and old asset confirmations", async () => {
  const db = storyboardDatabase({ status: "READY_FOR_VIDEO" });
  db.assetCandidates.push({
    id: "candidate-shot-b", projectId: "project-a", videoProjectId: "video-a",
    storyboardId: "storyboard-a", shotId: "shot-b", shotVersionId: "shot-b-v1",
    status: "active", confirmationStatus: "confirmed"
  });
  db.assetConfirmations.push({
    id: "confirmation-shot-b", shotId: "shot-b", shotVersionId: "shot-b-v1", status: "confirmed"
  });
  queueStoryboardJob(db, context(), "video.shot.regenerate", { shotId: "shot-b" }, actor);
  const siblingBefore = structuredClone(db.shots[0]);

  await processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => ({
    invocationId: "shot-b-regeneration",
    output: {
      shotId: "shot-b",
      prompt: "A safer regenerated closing shot",
      negativePrompt: "unsafe claims",
      referenceIds: ["script-v1"]
    }
  })));

  assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
  assert.equal(db.storyboards[0].revision, 2);
  assert.notEqual(db.shots[1].currentVersionId, "shot-b-v1");
  assert.deepEqual(db.shots[0], siblingBefore);
  assert.equal(db.assetCandidates[0].confirmationStatus, "needs_reconfirmation");
  assert.equal(db.assetConfirmations[0].status, "needs_reconfirmation");
});

test("explicitly retries a FAILED node/version once while passive redelivery stays idempotent", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  const originalId = db.jobs[0].id;
  const originalKey = db.jobs[0].idempotencyKey;
  let providerInvocations = 0;

  await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async (executionDb) => {
    providerInvocations += 1;
    executionDb.aiExecutionLogs.push({ id: "failed-delivery", status: "failed" });
    throw new Error("temporary provider failure");
  })));
  assert.equal(db.jobs[0].status, "FAILED");
  assert.equal(db.videoProjects[0].status, "FAILED");

  const passive = await processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
    providerInvocations += 1;
  }));
  assert.equal(passive.status, "FAILED");
  assert.equal(providerInvocations, 1);

  const retry = queueStoryboardJob(
    db, context(), "video.script.generate", { instructions: { tone: "safer retry" } }, actor
  );
  assert.equal(retry.id, originalId);
  assert.equal(retry.idempotencyKey, originalKey);
  assert.equal(retry.status, "QUEUED");
  assert.equal(db.jobs[0].retryCount, 1);
  assert.equal(db.videoProjects[0].status, "SCRIPT_GENERATING");

  const duplicateRetry = queueStoryboardJob(
    db, context(), "video.script.generate", { instructions: { tone: "safer retry" } }, actor
  );
  assert.equal(duplicateRetry.id, originalId);
  assert.equal(db.jobs[0].retryCount, 1);

  const completed = await processStoryboardJob(db.jobs[0], dependenciesFor(db, async (executionDb) => {
    providerInvocations += 1;
    executionDb.aiExecutionLogs.push({ id: "successful-retry", status: "success" });
    return {
      invocationId: "successful-retry",
      output: {
        title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
        scenes: [{
          sequence: 1, narration: "Launch safely", durationSeconds: 30,
          characterIds: ["character-primary"]
        }]
      }
    };
  }));
  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(providerInvocations, 2);
  assert.equal(db.aiExecutionLogs.length, 2);
  assert.equal(db.scriptVersions.length, 1);
  assert.equal(db.videoProjects[0].status, "SCRIPT_READY");
});

test("reuses a durably completed provider result when only the domain transaction failed", async () => {
  const db = database();
  db.aiModels = [{
    id: "producer-model", provider: "test", modelName: "producer-model-name",
    status: "active", capabilities: ["text_generation"]
  }];
  db.workflows[0].nodeAiConfig = {
    video_script: { primaryModelId: "producer-model", retryCount: 0 }
  };
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  const originalId = db.jobs[0].id;
  const originalKey = db.jobs[0].idempotencyKey;
  let providerInvocations = 0;
  let failDomainCommit = true;
  const output = {
    title: "Launch",
    totalDurationSeconds: 30,
    referenceIds: ["video-a"],
    scenes: [{
      sequence: 1,
      narration: "A safe launch",
      durationSeconds: 30,
      characterIds: ["character-primary"]
    }]
  };
  const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
    providerInvocations += 1;
    const invocationId = `billed-provider-${providerInvocations}`;
    executionContext.onValidatedProviderResult?.({
      db: executionDb,
      nodeType,
      invocationId,
      output,
      producer: { modelId: "producer-model", configSource: "node", routeSlot: "primary" }
    });
    executionDb.aiExecutionLogs.push({ id: `execution-${providerInvocations}`, invocationId, status: "success" });
    executionDb.aiCostLogs.push({ id: `cost-${providerInvocations}`, invocationId, cost: 0.04 });
    return { invocationId, output };
  });
  dependencies.transaction = (mutator) => {
    const draft = structuredClone(db);
    const result = mutator(draft);
    if (failDomainCommit && draft.scriptVersions.length > db.scriptVersions.length) {
      failDomainCommit = false;
      throw new Error("domain persistence unavailable");
    }
    for (const key of Object.keys(db)) delete db[key];
    Object.assign(db, draft);
    return result;
  };

  await assert.rejects(
    processStoryboardJob(db.jobs[0], dependencies),
    /failed safely/i
  );
  assert.equal(providerInvocations, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.equal(db.scriptVersions.length, 0);
  assert.equal(db.jobs[0].status, "FAILED");
  assert.doesNotMatch(
    JSON.stringify(storyboardJobDto(db.jobs[0])),
    /providerResult|checkpoint|producer-model|A safe launch/i
  );

  const retry = queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  assert.equal(retry.id, originalId);
  assert.equal(retry.idempotencyKey, originalKey);

  db.aiModels[0].status = "disabled";
  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.equal(providerInvocations, 1);
  assert.equal(db.scriptVersions.length, 0);
  db.aiModels[0].status = "active";
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);

  db.aiModels.push({
    id: "substitute-model", provider: "test", modelName: "substitute-model-name",
    status: "active", capabilities: ["text_generation"]
  });
  db.workflows[0].nodeAiConfig.video_script.primaryModelId = "substitute-model";
  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.equal(providerInvocations, 1);
  assert.equal(db.scriptVersions.length, 0);
  db.workflows[0].nodeAiConfig.video_script.primaryModelId = "producer-model";
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);

  const validatedCheckpointOutput = structuredClone(db.jobs[0].providerResultCheckpoints[0].output);
  db.jobs[0].providerResultCheckpoints[0].output.title = "";
  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.equal(providerInvocations, 1);
  assert.equal(db.scriptVersions.length, 0);
  db.jobs[0].providerResultCheckpoints[0].output = validatedCheckpointOutput;
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);

  db.videoProjects[0].currentScriptVersionId = "external-script-v1";
  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.equal(providerInvocations, 1);
  assert.equal(db.scriptVersions.length, 0);
  db.videoProjects[0].currentScriptVersionId = null;
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);

  db.characters[0].status = "inactive";
  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.equal(providerInvocations, 1);
  assert.equal(db.scriptVersions.length, 0);
  db.characters[0].status = "active";
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);

  const completed = await processStoryboardJob(db.jobs[0], dependencies);

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(providerInvocations, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.equal(db.scriptVersions.length, 1);
  assert.equal(db.videoProjects[0].status, "SCRIPT_READY");
  assert.doesNotMatch(JSON.stringify(completed), /providerResult|checkpoint|A safe launch/i);
});

test("script completion rolls back its version when the atomic SUCCEEDED commit fails", async () => {
  const db = database();
  configureRecoveryModel(db, ["video_script"]);
  const queued = queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  const counter = { count: 0 };
  const dependencies = failFirstSucceededJobCommit(db, recoverableExecutor(counter, () => ({
    title: "Launch",
    totalDurationSeconds: 30,
    referenceIds: ["video-a"],
    scenes: [{
      sequence: 1,
      narration: "A safe launch",
      durationSeconds: 30,
      characterIds: ["character-primary"]
    }]
  })));

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);

  assert.equal(db.jobs[0].status, "FAILED");
  assert.equal(db.scriptVersions.length, 0);
  assert.equal(db.videoProjects[0].currentScriptVersionId, null);
  assert.equal(counter.count, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);

  const retry = queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  assert.equal(retry.id, queued.id);
  assert.equal(retry.idempotencyKey, queued.idempotencyKey);
  const completed = await processStoryboardJob(db.jobs[0], dependencies);

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(counter.count, 1);
  assert.equal(db.scriptVersions.length, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
});

test("storyboard completion rolls back generated shots when the atomic SUCCEEDED commit fails", async () => {
  const db = database();
  Object.assign(db.videoProjects[0], {
    status: "SCRIPT_READY",
    currentScriptVersionId: "script-v1",
    reviewPolicySnapshot: "manual"
  });
  db.scriptVersions.push({
    id: "script-v1",
    videoProjectId: "video-a",
    version: 1,
    title: "Launch",
    totalDurationSeconds: 30,
    narration: "Launch safely"
  });
  configureRecoveryModel(db, ["storyboard_generate"]);
  const queued = queueStoryboardJob(db, context(), "video.storyboard.generate", {}, actor);
  const counter = { count: 0 };
  const dependencies = failFirstSucceededJobCommit(db, recoverableExecutor(counter, () => ({
    totalDurationSeconds: 30,
    referenceIds: ["script-v1"],
    shots: [{
      visualType: "ai_video",
      durationSeconds: 30,
      transition: "cut",
      description: "Launch",
      characterBindings: [{ role: "primary", characterId: "character-primary" }]
    }]
  })));

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);

  assert.equal(db.videoProjects[0].storyboardId, null);
  assert.equal(db.storyboards.length, 0);
  assert.equal(db.shots.length, 0);
  assert.equal(db.shotVersions.length, 0);
  assert.equal(counter.count, 1);

  const retry = queueStoryboardJob(db, context(), "video.storyboard.generate", {}, actor);
  assert.equal(retry.id, queued.id);
  assert.equal(retry.idempotencyKey, queued.idempotencyKey);
  const completed = await processStoryboardJob(db.jobs[0], dependencies);

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(counter.count, 1);
  assert.equal(db.storyboards.length, 1);
  assert.equal(db.shotVersions.length, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
});

test("shot regeneration completion rolls back its version when the atomic SUCCEEDED commit fails", async () => {
  const db = storyboardDatabase({ status: "READY_FOR_VIDEO" });
  configureRecoveryModel(db, ["shot_prompt_generate"]);
  const queued = queueStoryboardJob(
    db, context(), "video.shot.regenerate", { shotId: "shot-b" }, actor
  );
  const counter = { count: 0 };
  const dependencies = failFirstSucceededJobCommit(db, recoverableExecutor(counter, () => ({
    shotId: "shot-b",
    prompt: "A safer regenerated closing shot",
    negativePrompt: "unsafe claims",
    referenceIds: ["script-v1"]
  })));

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);

  assert.equal(db.shots[1].currentVersionId, "shot-b-v1");
  assert.equal(db.shotVersions.filter((item) => item.shotId === "shot-b").length, 1);
  assert.equal(db.storyboards[0].revision, 1);
  assert.equal(counter.count, 1);

  const retry = queueStoryboardJob(
    db, context(), "video.shot.regenerate", { shotId: "shot-b" }, actor
  );
  assert.equal(retry.id, queued.id);
  assert.equal(retry.idempotencyKey, queued.idempotencyKey);
  const completed = await processStoryboardJob(db.jobs[0], dependencies);

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(counter.count, 1);
  assert.equal(db.shotVersions.filter((item) => item.shotId === "shot-b").length, 2);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
});

test("review completion rolls back its decision and queued asset job when the atomic commit fails", async () => {
  const db = storyboardDatabase({ policy: "ai_auto" });
  configureRecoveryModel(db, ["storyboard_review"]);
  const queued = queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
  const counter = { count: 0 };
  const dependencies = failFirstSucceededJobCommit(db, recoverableExecutor(counter, () => ({
    decision: "pass",
    summary: "The storyboard passes review.",
    referenceIds: ["script-v1"],
    issues: []
  })));

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);

  assert.equal(db.storyboardReviews.length, 0);
  assert.equal(db.jobs.filter((item) => item.type === "video.assets.plan").length, 0);
  assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
  assert.equal(counter.count, 1);

  const retry = queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
  assert.equal(retry.id, queued.id);
  assert.equal(retry.idempotencyKey, queued.idempotencyKey);
  const completed = await processStoryboardJob(db.jobs[0], dependencies);

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(counter.count, 1);
  assert.equal(db.storyboardReviews.length, 1);
  assert.equal(db.jobs.filter((item) => item.type === "video.assets.plan").length, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
});

test("asset-plan completion resumes validated stages without changing reviewed shot versions", async () => {
  const db = storyboardDatabase({ status: "STORYBOARD_APPROVED" });
  configureRecoveryModel(db, ["shot_route"]);
  const queued = queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  const counter = { count: 0 };
  const dependencies = failFirstSucceededJobCommit(db, recoverableExecutor(
    counter,
    (_nodeType, executionContext) => ({
      shotId: executionContext.currentShotId,
      visualType: "ai_video",
      durationSeconds: 15,
      transition: "cut"
    })
  ));

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);

  assert.equal(db.jobs[0].status, "FAILED");
  assert.equal(counter.count, 2);
  assert.equal(db.shotVersions.length, 2);
  assert.equal(db.storyboards[0].revision, 1);
  assert.equal(db.aiExecutionLogs.length, 2);
  assert.equal(db.aiCostLogs.length, 2);

  const retry = queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  assert.equal(retry.id, queued.id);
  assert.equal(retry.idempotencyKey, queued.idempotencyKey);
  const completed = await processStoryboardJob(db.jobs[0], dependencies);

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(counter.count, 2);
  assert.equal(db.shotVersions.length, 2);
  assert.equal(db.storyboards[0].revision, 1);
  assert.equal(db.aiExecutionLogs.length, 2);
  assert.equal(db.aiCostLogs.length, 2);
  assert.equal(db.videoProjects[0].status, "ASSET_REVIEW");
});

test("a manual policy drift blocks a cached AI pass before recovery commit", async () => {
  const db = storyboardDatabase({ policy: "ai_auto" });
  queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
  let providerInvocations = 0;
  let failDomainCommit = true;
  const output = {
    decision: "pass",
    summary: "The storyboard passes review.",
    referenceIds: ["script-v1"],
    issues: []
  };
  const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
    providerInvocations += 1;
    const invocationId = "billed-review-1";
    executionContext.onValidatedProviderResult?.({
      db: executionDb,
      nodeType,
      invocationId,
      output,
      producer: { modelId: "review-model", configSource: "node", routeSlot: "primary" }
    });
    executionDb.aiExecutionLogs.push({ id: "review-execution-1", invocationId, status: "success" });
    executionDb.aiCostLogs.push({ id: "review-cost-1", invocationId, cost: 0.03 });
    return { invocationId, output };
  });
  dependencies.transaction = (mutator) => {
    const draft = structuredClone(db);
    const result = mutator(draft);
    if (failDomainCommit && draft.storyboardReviews.length > db.storyboardReviews.length) {
      failDomainCommit = false;
      throw new Error("review domain persistence unavailable");
    }
    for (const key of Object.keys(db)) delete db[key];
    Object.assign(db, draft);
    return result;
  };

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.equal(providerInvocations, 1);
  assert.equal(db.storyboardReviews.length, 0);
  assert.equal(db.jobs.filter((item) => item.type === "video.assets.plan").length, 0);

  db.storyboardReviewPolicies[0].policy = "manual";
  queueStoryboardJob(db, context(), "video.storyboard.review", {}, actor);
  const completed = await processStoryboardJob(db.jobs[0], dependencies);

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(completed.result.outcome, "manual");
  assert.equal(providerInvocations, 1);
  assert.equal(db.aiExecutionLogs.length, 1);
  assert.equal(db.aiCostLogs.length, 1);
  assert.equal(db.storyboardReviews.length, 0);
  assert.equal(db.jobs.filter((item) => item.type === "video.assets.plan").length, 0);
  assert.equal(db.videoProjects[0].status, "STORYBOARD_REVIEW");
});

test("asset planning revalidates reviewed shot routes and ranks without changing immutable versions", async () => {
  const db = storyboardDatabase({ status: "STORYBOARD_APPROVED" });
  db.assets = [{
    id: "asset-a", projectId: "project-a", title: "Opening source", status: "active", version: 1
  }, {
    id: "asset-b", projectId: "project-a", title: "Closing source", status: "active", version: 1
  }];
  db.assetCandidates.push({
    id: "candidate-a", projectId: "project-a", videoProjectId: "video-a",
    storyboardId: "storyboard-a", shotId: "shot-a", status: "active", title: "Opening asset",
    assetId: "asset-a", assetVersion: 1
  }, {
    id: "candidate-b", projectId: "project-a", videoProjectId: "video-a",
    storyboardId: "storyboard-a", shotId: "shot-b", status: "active", title: "Closing asset",
    assetId: "asset-b", assetVersion: 1
  });
  configureRecoveryModel(db, ["shot_route", "asset_rank"]);
  queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  let invocations = 0;
  const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
    invocations += 1;
    const shotId = executionContext.currentShotId;
    executionDb.aiExecutionLogs.push({ id: `execution-${invocations}`, nodeKey: nodeType });
    const invocationId = `${nodeType === "shot_route" ? "route" : "rank"}-${shotId}`;
    let output;
    if (nodeType === "shot_route") {
      output = { shotId, visualType: "ai_video", durationSeconds: 15, transition: "cut" };
    } else {
      assert.equal(nodeType, "asset_rank");
      output = {
        shotId,
        rankings: [{
          candidateId: shotId === "shot-a" ? "candidate-a" : "candidate-b",
          rank: 1,
          score: 0.9,
          reason: "Matches the shot"
        }]
      };
    }
    executionContext.onValidatedProviderResult?.({
      db: executionDb,
      nodeType,
      invocationId,
      output,
      producer: {
        modelId: `${nodeType}-recovery-model`, configSource: "node", routeSlot: "primary"
      }
    });
    return { invocationId, output };
  });

  const first = await processStoryboardJob(db.jobs[0], dependencies);
  const repeated = await processStoryboardJob(structuredClone(db.jobs[0]), dependencies);

  assert.deepEqual(repeated, first);
  assert.equal(invocations, 4);
  assert.equal(db.shotVersions.length, 2);
  assert.equal(db.storyboards[0].revision, 1);
  assert.equal(db.assetCandidates.length, 2);
  assert.equal(db.assetCandidates.every((candidate) => candidate.rank === 1), true);
  assert.equal(db.videoProjects[0].status, "ASSET_REVIEW");
  assert.equal(db.aiExecutionLogs.length, 4);
});

test("asset planning fails closed when a provider route differs from the reviewed immutable version", async () => {
  const db = storyboardDatabase({ status: "STORYBOARD_APPROVED" });
  configureRecoveryModel(db, ["shot_route"]);
  queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  const before = structuredClone({
    storyboard: db.storyboards[0],
    shots: db.shots,
    shotVersions: db.shotVersions
  });
  const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
    assert.equal(nodeType, "shot_route");
    const shotId = executionContext.currentShotId;
    const invocationId = `mismatched-route-${shotId}`;
    const output = {
      shotId,
      visualType: "ai_video",
      durationSeconds: 14,
      transition: "cut"
    };
    executionContext.onValidatedProviderResult?.({
      db: executionDb,
      nodeType,
      invocationId,
      output,
      producer: {
        modelId: "shot_route-recovery-model", configSource: "node", routeSlot: "primary"
      }
    });
    return { invocationId, output };
  });

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);

  assert.deepEqual({
    storyboard: db.storyboards[0],
    shots: db.shots,
    shotVersions: db.shotVersions
  }, before);
  assert.equal(db.jobs[0].status, "FAILED");
  assert.equal(db.videoProjects[0].status, "FAILED");
});

test("asset planning retry keeps its reviewed production snapshot without applied revisions", async () => {
  const db = storyboardDatabase({ status: "STORYBOARD_APPROVED" });
  configureRecoveryModel(db, ["shot_route"]);
  const queued = queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  const routeInvocations = [];
  let shotBFailures = 0;
  const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
    assert.equal(nodeType, "shot_route");
    const shotId = executionContext.currentShotId;
    routeInvocations.push(shotId);
    if (shotId === "shot-b" && shotBFailures === 0) {
      shotBFailures += 1;
      throw new Error("shot-b provider unavailable");
    }
    const invocationId = `route-${shotId}`;
    const output = { shotId, visualType: "ai_video", durationSeconds: 15, transition: "cut" };
    executionContext.onValidatedProviderResult?.({
      db: executionDb,
      nodeType,
      invocationId,
      output,
      producer: {
        modelId: "shot_route-recovery-model", configSource: "node", routeSlot: "primary"
      }
    });
    executionDb.aiExecutionLogs.push({ id: `execution-${shotId}`, invocationId, status: "success" });
    executionDb.aiCostLogs.push({ id: `cost-${shotId}`, invocationId, cost: 0.03 });
    return { invocationId, output };
  });

  await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
  assert.equal(db.storyboards[0].revision, 1);
  assert.equal(db.shots[0].currentVersionId, "shot-a-v1");
  assert.equal(db.shots[1].currentVersionId, "shot-b-v1");
  assert.equal(db.jobs[0].status, "FAILED");

  db.shotVersions.push({
    ...structuredClone(db.shotVersions.find((item) => item.id === "shot-b-v1")),
    id: "shot-b-external-v2",
    version: 2
  });
  db.shots[1].currentVersionId = "shot-b-external-v2";
  db.storyboards[0].revision = 3;
  assert.throws(
    () => queueStoryboardJob(db, context(), "video.assets.plan", {}, actor),
    /changed|drift|outside/i
  );
  assert.equal(db.jobs.length, 1);

  db.shotVersions = db.shotVersions.filter((item) => item.id !== "shot-b-external-v2");
  db.shots[1].currentVersionId = "shot-b-v1";
  db.storyboards[0].revision = 1;
  const retry = queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  assert.equal(retry.id, queued.id);
  assert.equal(retry.idempotencyKey, queued.idempotencyKey);

  const completed = await processStoryboardJob(db.jobs[0], dependencies);
  assert.equal(completed.status, "SUCCEEDED");
  assert.deepEqual(routeInvocations, ["shot-a", "shot-b", "shot-b"]);
  assert.equal(db.jobs.filter((item) => item.type === "video.assets.plan").length, 1);
  assert.equal(db.aiExecutionLogs.length, 2);
  assert.equal(db.aiCostLogs.length, 2);
  assert.equal(db.shotVersions.filter((item) => item.shotId === "shot-a").length, 1);
  assert.equal(db.shotVersions.filter((item) => item.shotId === "shot-b").length, 1);
  assert.equal(db.storyboards[0].revision, 1);
  assert.equal(db.videoProjects[0].status, "ASSET_REVIEW");
});

test("asset recovery rejects applied-stage producer and ranked-domain drift", async () => {
  async function partiallyAppliedAssetJob() {
    const db = storyboardDatabase({ status: "STORYBOARD_APPROVED" });
    db.assets = [{
      id: "asset-opening-v1", projectId: "project-a", title: "Opening asset", status: "active",
      version: 1, contentHash: "opening-hash-v1"
    }, {
      id: "asset-closing-v1", projectId: "project-a", title: "Closing asset", status: "active",
      version: 1, contentHash: "closing-hash-v1"
    }];
    db.assetCandidates.push({
      id: "candidate-a", projectId: "project-a", videoProjectId: "video-a",
      storyboardId: "storyboard-a", shotId: "shot-a", status: "active", title: "Opening",
      assetId: "asset-opening-v1", assetVersion: 1
    }, {
      id: "candidate-b", projectId: "project-a", videoProjectId: "video-a",
      storyboardId: "storyboard-a", shotId: "shot-b", status: "active", title: "Closing",
      assetId: "asset-closing-v1", assetVersion: 1
    });
    configureRecoveryModel(db, ["shot_route", "asset_rank"]);
    queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
    let invocation = 0;
    const dependencies = dependenciesFor(db, async (executionDb, executionContext, nodeType) => {
      const shotId = executionContext.currentShotId;
      if (nodeType === "shot_route" && shotId === "shot-b") {
        throw new Error("shot-b unavailable");
      }
      invocation += 1;
      const invocationId = `${nodeType}-${shotId}-${invocation}`;
      const output = nodeType === "shot_route"
        ? { shotId, visualType: "ai_video", durationSeconds: 15, transition: "cut" }
        : {
            shotId,
            rankings: [{
              candidateId: "candidate-a", rank: 1, score: 0.91, reason: "Strong match"
            }]
          };
      await executionContext.onValidatedProviderResult?.({
        db: executionDb,
        nodeType,
        invocationId,
        output,
        producer: {
          modelId: `${nodeType}-recovery-model`, configSource: "node", routeSlot: "primary"
        }
      });
      executionDb.aiExecutionLogs.push({ id: `execution-${invocationId}`, invocationId });
      executionDb.aiCostLogs.push({ id: `cost-${invocationId}`, invocationId, cost: 0.03 });
      return { invocationId, output };
    });
    await assert.rejects(processStoryboardJob(db.jobs[0], dependencies), /failed safely/i);
    assert.equal(db.jobs[0].status, "FAILED");
    assert.equal(db.jobs[0].providerResultCheckpoints.filter((item) => item.state === "APPLIED").length, 2);
    return db;
  }

  for (const drift of [
    (db) => { db.assetCandidates = db.assetCandidates.filter((item) => item.id !== "candidate-a"); },
    (db) => { db.assetCandidates.find((item) => item.id === "candidate-a").score = 0.12; },
    (db) => {
      Object.assign(db.assetCandidates.find((item) => item.id === "candidate-a"), {
        assetId: "asset-opening-replaced",
        assetVersion: 2
      });
    },
    (db) => { db.assetCandidates.find((item) => item.id === "candidate-a").title = "Replaced opening"; },
    (db) => {
      db.aiModels.push({
        id: "substitute-route-model", provider: "test", modelName: "substitute-route-model",
        status: "active", capabilities: ["text_generation"]
      });
      db.workflows[0].nodeAiConfig.shot_route.primaryModelId = "substitute-route-model";
    },
    (db) => {
      db.aiModels.push({
        id: "substitute-rank-model", provider: "test", modelName: "substitute-rank-model",
        status: "active", capabilities: ["text_generation"]
      });
      db.workflows[0].nodeAiConfig.asset_rank.primaryModelId = "substitute-rank-model";
    }
  ]) {
    const db = await partiallyAppliedAssetJob();
    drift(db);
    assert.throws(
      () => queueStoryboardJob(db, context(), "video.assets.plan", {}, actor),
      (error) => error.statusCode === 409
    );
    assert.equal(db.jobs[0].status, "FAILED");
  }
});

test("asset recovery binds a project-implicit candidate to its authoritative project asset", async () => {
  const { db, providerCalls } = await failedTwoShotAssetPlanForIdentityRecovery();
  Object.assign(db.assets.find((item) => item.id === "asset-stable"), {
    title: "Underlying replaced", version: 2, contentHash: "hash-v2"
  });
  const beforeRecovery = structuredClone(db);

  assert.throws(
    () => queueStoryboardJob(db, context(), "video.assets.plan", {}, actor),
    (error) => error.statusCode === 409
  );

  assert.deepEqual(providerCalls, ["shot_route:shot-a", "asset_rank:shot-a", "shot_route:shot-b"]);
  assert.deepEqual(db, beforeRecovery);
});

test("asset recovery binds the stable authorization snapshot without persisting its secrets", async () => {
  const { db, providerCalls } = await failedTwoShotAssetPlanForIdentityRecovery();
  const checkpoint = db.jobs[0].providerResultCheckpoints
    .find((item) => item.nodeType === "asset_rank" && item.currentShotId === "shot-a");
  assert.equal(JSON.stringify(checkpoint).includes("must-not-enter-fingerprint-input"), false);
  Object.assign(db.assetCandidates.find((item) => item.id === "candidate-a").authorizationSnapshot, {
    authorizationId: "asset-authorization-replaced", authorizationVersion: 2
  });
  const beforeRecovery = structuredClone(db);

  assert.throws(
    () => queueStoryboardJob(db, context(), "video.assets.plan", {}, actor),
    (error) => error.statusCode === 409
  );

  assert.deepEqual(providerCalls, ["shot_route:shot-a", "asset_rank:shot-a", "shot_route:shot-b"]);
  assert.deepEqual(db, beforeRecovery);
});

test("asset planning blocks every provider before partial writes when any queued shot version drifted", async () => {
  const db = storyboardDatabase({ status: "STORYBOARD_APPROVED" });
  queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  db.shotVersions.push({
    ...structuredClone(db.shotVersions[1]), id: "shot-b-external-v2", version: 2
  });
  db.shots[1].currentVersionId = "shot-b-external-v2";
  const before = structuredClone({ shots: db.shots, shotVersions: db.shotVersions, board: db.storyboards[0] });
  let invocations = 0;

  await assert.rejects(processStoryboardJob(db.jobs[0], dependenciesFor(db, async () => {
    invocations += 1;
  })));

  assert.equal(invocations, 0);
  assert.deepEqual(db.shots, before.shots);
  assert.deepEqual(db.shotVersions, before.shotVersions);
  assert.deepEqual(db.storyboards[0], before.board);
});

test("job DTO projection drops prompts, unrestricted knowledge, credentials, paths, bytes, and raw errors", () => {
  const dto = storyboardJobDto({
    id: "job-a",
    type: "video.script.generate",
    projectId: "project-a",
    videoProjectId: "video-a",
    idempotencyKey: "a".repeat(64),
    status: "FAILED",
    result: {
      scriptVersionId: "script-v1",
      prompt: "private prompt",
      knowledge: [{ content: "owner-only" }],
      credentials: { token: "secret" },
      localPath: "C:/private/source.mov",
      bytes: Buffer.from([1, 2, 3]),
      rawError: "provider stack",
      reason: "C:/private/provider stack token=secret"
    },
    error: "provider stack C:/private/source.mov",
    createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z"
  });

  assert.deepEqual(dto.result, { scriptVersionId: "script-v1" });
  assert.equal(dto.error, "Storyboard job failed safely.");
  const serialized = JSON.stringify(dto);
  for (const secret of ["private prompt", "owner-only", "secret", "C:/private", "provider stack", "AQID"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
});

test("registers one isolated handler for every and only supported storyboard job type", async () => {
  const registrations = new Map();
  const processed = [];
  registerStoryboardJobHandlers({
    registerHandler(type, handler) {
      registrations.set(type, handler);
    }
  }, {
    processStoryboardJob: async (job) => processed.push(job.id)
  });

  assert.deepEqual([...registrations.keys()], STORYBOARD_JOB_TYPES);
  await registrations.get("video.storyboard.review")({ id: "review-job" });
  assert.deepEqual(processed, ["review-job"]);
});

test("scheduler isolates malformed M3 schedules and still queues every later due record", () => {
  const now = new Date("2026-07-29T05:30:00.000Z");
  const db = database({
    storyboardSchedules: [{
      id: "bad/schedule/private.mov",
      type: "video.publish",
      projectId: "project-a",
      videoProjectId: "video-a",
      actorId: actor.id,
      trigger: "* * * * *"
    }, {
      id: "valid-storyboard-schedule",
      type: "video.script.generate",
      projectId: "project-a",
      videoProjectId: "video-a",
      actorId: actor.id,
      trigger: "* * * * *"
    }]
  });
  const failures = [];

  const created = checkSchedules(now, {
    readDatabase: () => db,
    transaction: (mutator) => mutator(db),
    logFailure: (failure) => failures.push(failure),
    queueStoryboardJob
  });

  assert.equal(created.length, 1);
  assert.equal(created[0].type, "video.script.generate");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].scheduleId, "unknown-schedule");
  assert.equal(JSON.stringify(failures).includes("private.mov"), false);
});

test("scheduler isolates every malformed M3 job so later M1/M2/M3 work remains runnable", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  db.jobs.unshift({
    id: "malformed-job",
    type: "video.storyboard.generate",
    projectId: "project-a",
    status: "QUEUED",
    error: "C:/private/raw-provider-error.log"
  });
  db.jobs.push({ id: "m1-job", type: "workflow.run", projectId: "project-a", status: "QUEUED" });
  const processed = [];
  const failures = [];

  const results = await checkStoryboardJobs({
    readDatabase: () => db,
    processStoryboardJob: async (job) => {
      if (job.id === "malformed-job") throw new Error("C:/private/raw-provider-error.log token=secret");
      processed.push(job.id);
      return { id: job.id, status: "SUCCEEDED" };
    },
    logFailure: (failure) => failures.push(failure)
  });

  assert.equal(results.length, 1);
  assert.deepEqual(processed, [db.jobs[1].id]);
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0], { jobId: "malformed-job", error: "storyboard job failed" });
  assert.equal(db.jobs.at(-1).type, "workflow.run");
});

test("scheduler selects stale M3 leases without stealing a fresh running claim", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  const stale = db.jobs[0];
  Object.assign(stale, {
    status: "RUNNING",
    leaseToken: "stale-lease",
    claimedAt: "2026-07-29T04:00:00.000Z",
    leaseExpiresAt: "2026-07-29T04:05:00.000Z"
  });
  db.jobs.push({
    ...structuredClone(stale),
    id: "fresh-running-job",
    idempotencyKey: "b".repeat(64),
    leaseToken: "fresh-lease",
    claimedAt: "2026-07-29T05:29:00.000Z",
    leaseExpiresAt: "2026-07-29T05:34:00.000Z"
  });
  const processed = [];

  await checkStoryboardJobs({
    now: () => new Date("2026-07-29T05:30:00.000Z"),
    readDatabase: () => db,
    processStoryboardJob: async (job) => {
      processed.push(job.id);
      return { id: job.id, status: "SUCCEEDED" };
    }
  });

  assert.deepEqual(processed, [stale.id]);
});

test("scheduler never steals an active local worker even when its persisted lease time passes", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  let releaseProvider;
  let providerStarted;
  const started = new Promise((resolve) => { providerStarted = resolve; });
  const providerGate = new Promise((resolve) => { releaseProvider = resolve; });
  const processing = processStoryboardJob(db.jobs[0], {
    ...dependenciesFor(db, async () => {
      providerStarted();
      await providerGate;
      return {
        invocationId: "active-worker-script",
        output: {
          title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
          scenes: [{
            sequence: 1, narration: "Launch safely", durationSeconds: 30,
            characterIds: ["character-primary"]
          }]
        }
      };
    }),
    now: () => new Date("2026-07-29T05:00:00.000Z"),
    leaseDurationMs: 30_000
  });
  await started;
  const stolen = [];
  await checkStoryboardJobs({
    now: () => new Date("2026-07-29T06:00:00.000Z"),
    readDatabase: () => db,
    processStoryboardJob: async (job) => { stolen.push(job.id); }
  });
  assert.deepEqual(stolen, []);
  releaseProvider();
  const completed = await processing;
  assert.equal(completed.status, "SUCCEEDED");
});

test("an expired M3 claim is safely reclaimed and a lost failure write becomes recoverable", async () => {
  const db = database();
  queueStoryboardJob(db, context(), "video.script.generate", {}, actor);
  Object.assign(db.jobs[0], {
    status: "RUNNING",
    leaseToken: "abandoned-lease",
    claimedAt: "2026-07-29T04:00:00.000Z",
    leaseExpiresAt: "2026-07-29T04:05:00.000Z"
  });
  let calls = 0;
  const recovered = await processStoryboardJob(db.jobs[0], {
    ...dependenciesFor(db, async () => {
      calls += 1;
      return {
        invocationId: "reclaimed-script",
        output: {
          title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
          scenes: [{
            sequence: 1, narration: "Launch safely", durationSeconds: 30,
            characterIds: ["character-primary"]
          }]
        }
      };
    }),
    now: () => new Date("2026-07-29T05:30:00.000Z")
  });
  assert.equal(recovered.status, "SUCCEEDED");
  assert.equal(calls, 1);
  assert.equal(db.scriptVersions.length, 1);

  const lost = database();
  queueStoryboardJob(lost, context(), "video.script.generate", {}, actor);
  let now = new Date("2026-07-29T06:00:00.000Z");
  let loseFailureWrite = true;
  const failing = dependenciesFor(lost, async () => {
    throw new Error("provider unavailable");
  });
  failing.now = () => now;
  failing.transaction = (mutator) => {
    const draft = structuredClone(lost);
    const result = mutator(draft);
    if (loseFailureWrite && draft.jobs[0].status === "FAILED") {
      loseFailureWrite = false;
      throw new Error("failure persistence unavailable");
    }
    for (const key of Object.keys(lost)) delete lost[key];
    Object.assign(lost, draft);
    return result;
  };
  await assert.rejects(processStoryboardJob(lost.jobs[0], failing));
  assert.equal(lost.jobs[0].status, "RUNNING");

  now = new Date("2026-07-29T06:20:00.000Z");
  let retryCalls = 0;
  const completed = await processStoryboardJob(lost.jobs[0], {
    ...failing,
    executeStoryboardNode: async () => {
      retryCalls += 1;
      return {
        invocationId: "recovered-after-lost-failure",
        output: {
          title: "Launch", totalDurationSeconds: 30, referenceIds: ["video-a"],
          scenes: [{
            sequence: 1, narration: "Launch safely", durationSeconds: 30,
            characterIds: ["character-primary"]
          }]
        }
      };
    }
  });
  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(retryCalls, 1);
  assert.equal(lost.scriptVersions.length, 1);
});
