const test = require("node:test");
const assert = require("node:assert/strict");

const { queueStoryboardJob, processStoryboardJob } = require("../server/storyboardJobs");

let assetService = {};
try {
  assetService = require("../server/storyboardAssets");
} catch {
  // The first RED run intentionally proves that the Task 5 service is absent.
}

const {
  discoverAssetCandidates,
  rankAssetCandidates,
  confirmAssetCandidate,
  createAssetRequirement
} = assetService;

const NOW = "2026-07-29T12:00:00.000Z";
const actor = { id: "operator-a", role: "运营人员" };

function aiModel(id = "rank-model") {
  return {
    id,
    provider: "test",
    modelName: `${id}-name`,
    capabilities: ["text_generation"],
    status: "enabled",
    unitCost: 0.25
  };
}

function baseDb() {
  return {
    projects: [
      { id: "consumer-project", ownerId: actor.id, status: "active", name: "Museum" },
      { id: "owner-project", ownerId: "owner-user", status: "active", name: "Performer" },
      { id: "other-project", ownerId: "other-user", status: "active", name: "Other" }
    ],
    projectMembers: [{
      id: "member-a", projectId: "consumer-project", userId: actor.id,
      role: "运营人员", permissions: ["content:edit"]
    }],
    platformAccounts: [
      {
        id: "consumer-account", projectId: "consumer-project", platform: "douyin",
        accountName: "Museum account", status: "active"
      },
      {
        id: "other-consumer-account", projectId: "consumer-project", platform: "douyin",
        accountName: "Other consumer account", status: "active"
      },
      {
        id: "owner-account", projectId: "owner-project", platform: "douyin",
        accountName: "Performer account", status: "active"
      }
    ],
    workflows: [{
      id: "workflow-a",
      projectId: "consumer-project",
      platformAccountIds: ["consumer-account"],
      targetPlatforms: ["douyin"],
      nodeAiConfig: { asset_rank: { primaryModelId: "rank-model", retryCount: 0 } }
    }],
    characters: [
      {
        id: "host", projectId: "consumer-project", ownerAccountId: "consumer-account",
        name: "Curator", type: "host", status: "active", currentPromptVersionId: "host-prompt"
      },
      {
        id: "performer", projectId: "owner-project", ownerAccountId: "owner-account",
        name: "Performer", type: "guest", status: "active", currentPromptVersionId: "performer-prompt"
      }
    ],
    characterPromptVersions: [
      { id: "host-prompt", characterId: "host", version: 1, prompt: "Explain the exhibit." },
      { id: "performer-prompt", characterId: "performer", version: 1, prompt: "Perform silently." }
    ],
    characterGrants: [{
      id: "performer-grant", characterId: "performer", ownerProjectId: "owner-project",
      targetProjectId: "consumer-project", allowedAccountIds: ["consumer-account"],
      status: "active", startsAt: null, expiresAt: "2099-08-29T12:00:00.000Z",
      revokedAt: null, updatedAt: "2026-07-20T00:00:00.000Z"
    }],
    characterReferences: [
      {
        id: "host-reference", characterId: "host", filename: "host.png", mimeType: "image/png",
        referenceType: "identity", status: "active", sha256: "a".repeat(64),
        relativePath: "assets/private/host.png", width: 720, height: 1280, aspectRatio: "9:16",
        capabilities: ["avatar", "ai_video"], updatedAt: "2026-07-20T00:00:00.000Z"
      },
      {
        id: "performer-reference", characterId: "performer", filename: "performer.png",
        mimeType: "image/png", referenceType: "identity", status: "active",
        sha256: "b".repeat(64), relativePath: "assets/private/performer.png",
        width: 720, height: 1280, aspectRatio: "9:16", capabilities: ["avatar", "ai_video"],
        updatedAt: "2026-07-20T00:00:00.000Z", apiKey: "sk-never-return"
      },
      {
        id: "inactive-reference", characterId: "performer", filename: "old.png",
        mimeType: "image/png", referenceType: "identity", status: "inactive",
        sha256: "c".repeat(64), relativePath: "assets/private/old.png",
        width: 720, height: 1280, aspectRatio: "9:16", capabilities: ["avatar"],
        updatedAt: "2026-07-01T00:00:00.000Z"
      }
    ],
    videoProjects: [{
      id: "video-a", projectId: "consumer-project", platformAccountId: "consumer-account",
      platform: "douyin", workflowId: "workflow-a", title: "Summer exhibit",
      topic: "How the summer ocean-light exhibit changes after sunset", aspectRatio: "9:16",
      targetDurationSeconds: 30, primaryCharacterId: "host", status: "ASSET_PLANNING",
      currentScriptVersionId: "script-v1", storyboardId: "storyboard-a"
    }],
    scriptVersions: [{
      id: "script-v1", videoProjectId: "video-a", version: 1,
      narration: "The curator follows blue light from the entrance to the final gallery."
    }],
    storyboards: [{
      id: "storyboard-a", videoProjectId: "video-a", scriptVersionId: "script-v1", revision: 1
    }],
    shots: [{
      id: "shot-a", videoProjectId: "video-a", storyboardId: "storyboard-a", sequence: 1,
      status: "ACTIVE", currentVersionId: "shot-v1", assetConfirmationStatus: "unconfirmed"
    }],
    shotVersions: [{
      id: "shot-v1", shotId: "shot-a", version: 1, visualType: "project_asset",
      durationSeconds: 6, transition: "cut", description: "Blue light moves across the ocean installation",
      scene: "The entrance gallery after sunset", action: "Visitors follow the moving blue light",
      characterBindings: [
        { role: "primary", characterId: "host", accessSource: "owned", grantId: null },
        { role: "supporting_1", characterId: "performer", accessSource: "granted", grantId: "performer-grant" }
      ]
    }],
    assets: [
      {
        id: "asset-good", projectId: "consumer-project", title: "Ocean installation vertical clip",
        status: "active", assetSource: "project_asset", assetType: "video", version: 3,
        aspectRatio: "9:16", width: 1080, height: 1920, durationSeconds: 8,
        capabilities: ["project_asset"], usageRight: "internal", updatedAt: "2026-07-21T00:00:00.000Z",
        relativePath: "assets/private/ocean.mp4", contentBase64: "do-not-return",
        credentials: { token: "sk-do-not-return" }
      },
      {
        id: "asset-owner", projectId: "owner-project", title: "Owner private clip", status: "active",
        assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "9:16",
        width: 1080, height: 1920, durationSeconds: 8, capabilities: ["project_asset"]
      },
      {
        id: "asset-other", projectId: "other-project", title: "Other project clip", status: "active",
        assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "9:16",
        width: 1080, height: 1920, durationSeconds: 8, capabilities: ["project_asset"]
      },
      {
        id: "asset-inactive", projectId: "consumer-project", title: "Inactive", status: "inactive",
        assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "9:16",
        width: 1080, height: 1920, durationSeconds: 8, capabilities: ["project_asset"]
      },
      {
        id: "asset-restricted", projectId: "consumer-project", title: "Wrong account", status: "active",
        assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "9:16",
        width: 1080, height: 1920, durationSeconds: 8, capabilities: ["project_asset"],
        allowedAccountIds: ["other-consumer-account"]
      },
      {
        id: "asset-wrong-type", projectId: "consumer-project", title: "Wrong type", status: "active",
        assetSource: "project_asset", assetType: "audio", version: 1, aspectRatio: "9:16",
        width: 1080, height: 1920, durationSeconds: 8, capabilities: ["audio"]
      },
      {
        id: "asset-landscape", projectId: "consumer-project", title: "Landscape", status: "active",
        assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "16:9",
        width: 1920, height: 1080, durationSeconds: 8, capabilities: ["project_asset"]
      },
      {
        id: "asset-short", projectId: "consumer-project", title: "Too short", status: "active",
        assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "9:16",
        width: 1080, height: 1920, durationSeconds: 2, capabilities: ["project_asset"]
      },
      {
        id: "asset-low-resolution", projectId: "consumer-project", title: "Tiny", status: "active",
        assetSource: "project_asset", assetType: "video", version: 1, aspectRatio: "9:16",
        width: 180, height: 320, durationSeconds: 8, capabilities: ["project_asset"]
      }
    ],
    assetCandidates: [],
    assetConfirmations: [],
    assetRequirements: [],
    consumerFactSources: [],
    knowledgeBase: [],
    storyboardReviews: [],
    storyboardReviewPolicies: [],
    aiModels: [aiModel()],
    accountAiConfigs: [],
    projectAiConfigs: [],
    modelRoutes: [],
    aiExecutionLogs: [],
    aiCostLogs: [],
    characterUsageLogs: []
  };
}

function context(patch = {}) {
  return {
    projectId: "consumer-project",
    videoProjectId: "video-a",
    persistDatabase: async () => {},
    loadDatabase: null,
    ...patch
  };
}

function setShotRoute(db, visualType, patch = {}) {
  Object.assign(db.shotVersions[0], { visualType, ...patch });
}

test("exports the Task 5 asset interfaces", () => {
  assert.equal(typeof discoverAssetCandidates, "function");
  assert.equal(typeof rankAssetCandidates, "function");
  assert.equal(typeof confirmAssetCandidate, "function");
  assert.equal(typeof createAssetRequirement, "function");
});

test("discovers only live, compatible consumer-project assets for the current account and shot", () => {
  const db = baseDb();
  const items = discoverAssetCandidates(db, context(), "shot-a", NOW);

  assert.equal(items.length, 1);
  assert.equal(items[0].assetId, "asset-good");
  assert.equal(items[0].assetSource, "project_asset");
  assert.equal(items[0].assetVersion, 3);
  assert.deepEqual(items[0].compatibility, {
    aspectRatio: "9:16", durationSeconds: 8, width: 1080, height: 1920
  });
  assert.equal(db.assetCandidates.length, 1);
  assert.equal(db.assetCandidates[0].projectId, "consumer-project");
  assert.equal(db.assetCandidates[0].videoProjectId, "video-a");
  assert.equal(db.assetCandidates[0].storyboardId, "storyboard-a");
  assert.equal(db.assetCandidates[0].shotVersionId, "shot-v1");
});

test("never exposes paths, bytes, credentials, hashes, or owner-project ordinary assets", () => {
  const db = baseDb();
  const items = discoverAssetCandidates(db, context(), "shot-a", NOW);
  const serialized = JSON.stringify({ items, stored: db.assetCandidates });

  assert.doesNotMatch(serialized, /asset-owner|owner private|assets\/private|contentBase64|do-not-return|credentials|token|sha256|sk-/i);
  assert.doesNotMatch(serialized, /asset-other|other project clip/i);
});

test("obtains active character references through live role grants and filters inactive references", () => {
  const db = baseDb();
  setShotRoute(db, "avatar", { durationSeconds: 4 });

  const items = discoverAssetCandidates(db, context(), "shot-a", NOW);
  assert.deepEqual(items.map((item) => item.assetId).sort(), ["host-reference", "performer-reference"]);
  const granted = items.find((item) => item.assetId === "performer-reference");
  assert.equal(granted.assetSource, "character_reference");
  assert.equal(granted.authorizationSnapshot.grantId, "performer-grant");
  assert.equal(granted.authorizationSnapshot.consumerAccountId, "consumer-account");
  assert.equal(JSON.stringify(items).includes("inactive-reference"), false);
  assert.doesNotMatch(JSON.stringify(items), /relativePath|apiKey|sha256|sk-never-return/i);
});

test("filters references when their grant is expired, revoked, or restricted to another account", () => {
  const arrangements = [
    (db) => { db.characterGrants[0].expiresAt = "2026-07-29T11:59:59.000Z"; },
    (db) => { db.characterGrants[0].status = "revoked"; db.characterGrants[0].revokedAt = NOW; },
    (db) => { db.characterGrants[0].allowedAccountIds = ["other-consumer-account"]; }
  ];

  for (const arrange of arrangements) {
    const db = baseDb();
    setShotRoute(db, "avatar", { durationSeconds: 4 });
    arrange(db);
    assert.throws(
      () => discoverAssetCandidates(db, context(), "shot-a", NOW),
      (error) => error.statusCode === 409 && /authorization/i.test(error.message)
    );
    assert.equal(db.assetCandidates.length, 0);
  }
});

test("honors account, platform, source, type, capability, aspect, duration, and resolution metadata", () => {
  const db = baseDb();
  db.assets.push(
    {
      id: "screen-good", projectId: "consumer-project", status: "active", title: "Vertical product tour",
      assetSource: "account_asset", assetType: "screen_recording", version: 1,
      platformAccountId: "consumer-account", platforms: ["douyin"], capabilities: ["screen_recording"],
      aspectRatio: "9:16", width: 720, height: 1280, durationSeconds: 10
    },
    {
      id: "screen-wrong-platform", projectId: "consumer-project", status: "active", title: "Wrong platform",
      assetSource: "account_asset", assetType: "screen_recording", version: 1,
      platformAccountId: "consumer-account", platforms: ["xiaohongshu"], capabilities: ["screen_recording"],
      aspectRatio: "9:16", width: 720, height: 1280, durationSeconds: 10
    }
  );
  setShotRoute(db, "screen_recording", { durationSeconds: 5 });

  const items = discoverAssetCandidates(db, context(), "shot-a", NOW);
  assert.deepEqual(items.map((item) => item.assetId), ["screen-good"]);
});

test("discovery is idempotent and shot-version changes retire old candidates and require reconfirmation", () => {
  const db = baseDb();
  const first = discoverAssetCandidates(db, context(), "shot-a", NOW);
  const again = discoverAssetCandidates(db, context(), "shot-a", NOW);
  assert.equal(first[0].id, again[0].id);
  assert.equal(db.assetCandidates.length, 1);

  db.assetCandidates[0].confirmationStatus = "confirmed";
  db.shots[0].currentVersionId = "shot-v2";
  db.shotVersions.push({ ...db.shotVersions[0], id: "shot-v2", version: 2, sourceVersionId: "shot-v1" });
  const next = discoverAssetCandidates(db, context(), "shot-a", NOW);

  assert.notEqual(next[0].id, first[0].id);
  assert.equal(db.assetCandidates.find((item) => item.id === first[0].id).confirmationStatus, "needs_reconfirmation");
  assert.equal(db.assetCandidates.find((item) => item.id === first[0].id).status, "superseded");
});

test("ranks only the server-filtered set and persists bounded scores and reasons", async () => {
  const db = baseDb();
  const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
  const calls = [];
  const result = await rankAssetCandidates(db, context({ loadDatabase: () => db }), "shot-a", candidates,
    async (model, request) => {
      calls.push({ model: model.id, prompt: request.userPrompt });
      return {
        output: {
          shotId: "shot-a",
          rankings: [{ candidateId: candidates[0].id, rank: 1, score: 0.91, reason: "Matches the blue-light shot." }]
        },
        usage: { total_tokens: 10 },
        cost: 0.01
      };
    });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "rank-model");
  assert.match(calls[0].prompt, new RegExp(candidates[0].id));
  assert.doesNotMatch(calls[0].prompt,
    /asset-owner|assets\/private|sk-|asset-restricted|Wrong account|asset-landscape|Landscape/i);
  assert.equal(result[0].score, 0.91);
  assert.equal(result[0].reason, "Matches the blue-light shot.");
  assert.equal(db.assetCandidates[0].score, 0.91);
  assert.equal(db.assetCandidates[0].rankReason, "Matches the blue-light shot.");
});

test("rejects ranking candidate injection, duplication, invalid scores, and unbounded reasons without persistence", async () => {
  const outputs = [
    [{ candidateId: "introduced", rank: 1, score: 0.8, reason: "Injected" }],
    [
      { candidateId: "USE_CURRENT", rank: 1, score: 0.8, reason: "First" },
      { candidateId: "USE_CURRENT", rank: 2, score: 0.7, reason: "Duplicate" }
    ],
    [{ candidateId: "USE_CURRENT", rank: 1, score: 2, reason: "Bad score" }],
    [{ candidateId: "USE_CURRENT", rank: 1, score: 0.8, reason: "x".repeat(1001) }]
  ];
  for (const rankings of outputs) {
    const db = baseDb();
    const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
    const providerRankings = rankings.map((item) => ({
      ...item,
      candidateId: item.candidateId === "USE_CURRENT" ? candidates[0].id : item.candidateId
    }));
    await assert.rejects(
      rankAssetCandidates(db, context({ loadDatabase: () => db }), "shot-a", candidates,
        async () => ({ output: { shotId: "shot-a", rankings: providerRankings }, cost: 0 })),
      /ranking response|schema validation|candidate|rank|score|reason/i
    );
    assert.equal(db.assetCandidates[0].score, undefined);
    assert.equal(db.assetCandidates[0].rankReason, undefined);
  }
});

test("rejects candidate, route, and authorization drift before a ranking provider call", async () => {
  const arrangements = [
    (db) => { db.assetCandidates[0].assetVersion = 99; },
    (db) => { db.assets[0].status = "inactive"; },
    (db) => { db.shotVersions[0].visualType = "image"; }
  ];
  for (const arrange of arrangements) {
    const db = baseDb();
    const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
    arrange(db);
    let invoked = false;
    await assert.rejects(
      rankAssetCandidates(db, context({ loadDatabase: () => db }), "shot-a", candidates, async () => {
        invoked = true;
        return { output: { shotId: "shot-a", rankings: [] }, cost: 0 };
      }),
      /changed|current|offered|identity|route|authorization|candidate/i
    );
    assert.equal(invoked, false);
    assert.equal(db.assetCandidates[0].score, undefined);
  }
});

test("fails closed for an explicit account asset without an authoritative current-account binding", () => {
  const db = baseDb();
  db.assets.push({
    id: "unbound-account-asset", projectId: "consumer-project", status: "active",
    title: "Unbound screen recording", assetSource: "account_asset",
    assetType: "screen_recording", version: 1, capabilities: ["screen_recording"],
    aspectRatio: "9:16", width: 720, height: 1280, durationSeconds: 10
  });
  setShotRoute(db, "screen_recording", { durationSeconds: 5 });

  const items = discoverAssetCandidates(db, context(), "shot-a", NOW);
  assert.equal(items.some((item) => item.assetId === "unbound-account-asset"), false);
});

test("keeps production-shape M2 references as needs-validation candidates without inventing 9:16 metadata", () => {
  const db = baseDb();
  for (const reference of db.characterReferences) {
    delete reference.width;
    delete reference.height;
    delete reference.aspectRatio;
    delete reference.capabilities;
  }
  setShotRoute(db, "avatar", { durationSeconds: 4 });

  const items = discoverAssetCandidates(db, context(), "shot-a", NOW);
  assert.deepEqual(items.map((item) => item.assetId).sort(), ["host-reference", "performer-reference"]);
  for (const item of items) {
    assert.deepEqual(item.compatibility, {
      aspectRatio: "unknown",
      resolution: "unknown",
      validationStatus: "needs_validation"
    });
  }
  assert.doesNotMatch(JSON.stringify(items), /relativePath|sha256|contentBase64|buffer/i);
});

test("normalizes portrait aspect ratios and rejects landscape, square, or contradictory known dimensions", () => {
  const cases = [
    { name: "normalized portrait", aspectRatio: " 90 : 160 ", width: 721, height: 1280 },
    { name: "landscape", aspectRatio: "16:9", width: 2276, height: 1280 },
    { name: "square", aspectRatio: "1:1", width: 1280, height: 1280 },
    { name: "contradictory", aspectRatio: "9:16", width: 1280, height: 1280 }
  ];

  const outcomes = cases.map((item) => {
    const db = baseDb();
    db.characterReferences = [{
      ...structuredClone(db.characterReferences[0]),
      aspectRatio: item.aspectRatio,
      width: item.width,
      height: item.height
    }];
    setShotRoute(db, "avatar", { durationSeconds: 4 });
    const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
    return { name: item.name, offered: candidates.some((candidate) => candidate.assetId === "host-reference") };
  });

  assert.deepEqual(outcomes, [
    { name: "normalized portrait", offered: true },
    { name: "landscape", offered: false },
    { name: "square", offered: false },
    { name: "contradictory", offered: false }
  ]);
});

test("classifies every supplied reference aspect, orientation, and partial-dimension evidence", () => {
  const unknown = {
    aspectRatio: "unknown", resolution: "unknown", validationStatus: "needs_validation"
  };
  const cases = [
    { name: "no evidence", evidence: {}, want: unknown },
    { name: "numeric portrait", evidence: { aspectRatio: 9 / 16 }, want: {
      aspectRatio: "9:16", resolution: "unknown", validationStatus: "needs_validation"
    } },
    { name: "string portrait", evidence: { aspectRatio: "90:160" }, want: {
      aspectRatio: "9:16", resolution: "unknown", validationStatus: "needs_validation"
    } },
    { name: "portrait orientation only", evidence: { orientation: " PORTRAIT " }, want: {
      aspectRatio: "unknown", orientation: "portrait", resolution: "unknown",
      validationStatus: "needs_validation"
    } },
    { name: "width only", evidence: { width: 720 }, want: {
      aspectRatio: "unknown", width: 720, resolution: "unknown", validationStatus: "needs_validation"
    } },
    { name: "height only", evidence: { height: 1280 }, want: {
      aspectRatio: "unknown", height: 1280, resolution: "unknown", validationStatus: "needs_validation"
    } },
    { name: "portrait dimensions", evidence: { width: 721, height: 1280 }, want: {
      aspectRatio: "9:16", width: 721, height: 1280, validationStatus: "validated"
    } },
    { name: "numeric square", evidence: { aspectRatio: 1 }, want: null },
    { name: "numeric landscape", evidence: { aspectRatio: 16 / 9 }, want: null },
    { name: "landscape orientation only", evidence: { orientation: "landscape" }, want: null },
    { name: "square orientation only", evidence: { orientation: "square" }, want: null },
    { name: "invalid orientation only", evidence: { orientation: "diagonal" }, want: null },
    { name: "landscape dimensions", evidence: { width: 2276, height: 1280 }, want: null },
    { name: "square dimensions", evidence: { width: 1280, height: 1280 }, want: null },
    { name: "numeric contradiction", evidence: { aspectRatio: 9 / 16, width: 1280, height: 1280 }, want: null },
    { name: "orientation contradiction", evidence: { aspectRatio: "9:16", orientation: "landscape" }, want: null },
    { name: "known narrow partial width", evidence: { width: 719 }, want: null },
    { name: "known short partial height", evidence: { height: 1279 }, want: null },
    { name: "invalid partial width", evidence: { width: 0 }, want: null },
    { name: "invalid partial height", evidence: { height: "1280" }, want: null }
  ];

  const outcomes = cases.map((item) => {
    const db = baseDb();
    const reference = structuredClone(db.characterReferences[0]);
    for (const field of ["aspectRatio", "orientation", "width", "height", "resolution"]) {
      delete reference[field];
    }
    Object.assign(reference, item.evidence);
    db.characterReferences = [reference];
    setShotRoute(db, "avatar", { durationSeconds: 4 });
    const candidate = discoverAssetCandidates(db, context(), "shot-a", NOW)
      .find((entry) => entry.assetId === "host-reference");
    return { name: item.name, compatibility: candidate?.compatibility || null };
  });

  assert.deepEqual(outcomes, cases.map((item) => ({ name: item.name, compatibility: item.want })));
});

test("reference fingerprints normalize equivalent evidence and replace candidates on material evidence drift", () => {
  const rediscover = (initialEvidence, nextEvidence) => {
    const db = baseDb();
    const reference = db.characterReferences[0];
    db.characterReferences = [reference];
    for (const field of ["aspectRatio", "orientation", "width", "height", "resolution"]) {
      delete reference[field];
    }
    Object.assign(reference, initialEvidence);
    setShotRoute(db, "avatar", { durationSeconds: 4 });
    const first = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
    Object.assign(reference, nextEvidence);
    const second = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
    const storedFirst = db.assetCandidates.find((item) => item.id === first.id);
    const storedSecond = db.assetCandidates.find((item) => item.id === second.id);
    return {
      sameCandidate: first.id === second.id,
      sameFingerprint: storedFirst.sourceFingerprint === storedSecond.sourceFingerprint
    };
  };

  assert.deepEqual([
    rediscover({ aspectRatio: 9 / 16 }, { aspectRatio: "9:16" }),
    rediscover({ orientation: "portrait" }, { orientation: " PORTRAIT " }),
    rediscover({ aspectRatio: 9 / 16 }, { aspectRatio: 0.56 }),
    rediscover({ width: 720 }, { width: 721 }),
    rediscover({ height: 1280 }, { height: 1281 })
  ], [
    { sameCandidate: true, sameFingerprint: true },
    { sameCandidate: true, sameFingerprint: true },
    { sameCandidate: false, sameFingerprint: false },
    { sameCandidate: false, sameFingerprint: false },
    { sameCandidate: false, sameFingerprint: false }
  ]);
});

test("material reference identity drift retires the confirmed identity and requires reconfirmation", () => {
  const db = baseDb();
  const reference = db.characterReferences[0];
  db.characterReferences = [reference];
  delete reference.width;
  delete reference.height;
  reference.aspectRatio = 9 / 16;
  setShotRoute(db, "avatar", { durationSeconds: 4 });

  const first = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
  confirmAssetCandidate(db, context(), "shot-a", first.id, "shot-v1", actor);
  const firstStored = db.assetCandidates.find((item) => item.id === first.id);
  const stableSourceKey = firstStored.sourceKey;
  const historicalConfirmationId = db.assetConfirmations[0].id;

  reference.aspectRatio = 0.56;
  const replacement = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
  const replacementStored = db.assetCandidates.find((item) => item.id === replacement.id);

  assert.notEqual(replacement.id, first.id);
  assert.equal(replacementStored.sourceKey, stableSourceKey);
  assert.equal(replacementStored.shotVersionId, firstStored.shotVersionId);
  assert.notEqual(replacementStored.identityFingerprint, firstStored.identityFingerprint);
  assert.equal(db.assetCandidates.filter((item) => item.status === "active").length, 1);
  assert.equal(firstStored.status, "superseded");
  assert.equal(firstStored.confirmationStatus, "needs_reconfirmation");
  assert.equal(replacementStored.status, "active");
  assert.equal(replacementStored.confirmationStatus, "unconfirmed");
  assert.equal(db.assetConfirmations.length, 1);
  assert.equal(db.assetConfirmations[0].id, historicalConfirmationId);
  assert.equal(db.assetConfirmations[0].status, "needs_reconfirmation");
  assert.equal(db.shots[0].assetConfirmationStatus, "needs_reconfirmation");
});

test("equivalent reference fingerprint formatting preserves one active confirmed identity", () => {
  const db = baseDb();
  const reference = db.characterReferences[0];
  db.characterReferences = [reference];
  delete reference.width;
  delete reference.height;
  reference.aspectRatio = 9 / 16;
  setShotRoute(db, "avatar", { durationSeconds: 4 });

  const first = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
  const confirmation = confirmAssetCandidate(db, context(), "shot-a", first.id, "shot-v1", actor);
  reference.aspectRatio = " 90 : 160 ";
  const rediscovered = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];

  assert.equal(rediscovered.id, first.id);
  assert.equal(db.assetCandidates.length, 1);
  assert.equal(db.assetCandidates[0].status, "active");
  assert.equal(db.assetCandidates[0].confirmationStatus, "confirmed");
  assert.equal(db.assetConfirmations.length, 1);
  assert.equal(db.assetConfirmations[0].id, confirmation.id);
  assert.equal(db.assetConfirmations[0].status, "confirmed");
  assert.equal(db.shots[0].assetConfirmationStatus, "confirmed");
});

test("rejects model-route drift between ranking resolution and provider invocation", async () => {
  const db = baseDb();
  db.aiModels.push(aiModel("different-model"));
  const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
  let reads = 0;
  let invoked = false;
  await assert.rejects(
    rankAssetCandidates(db, context({
      loadDatabase: () => {
        reads += 1;
        if (reads === 2) db.workflows[0].nodeAiConfig.asset_rank.primaryModelId = "different-model";
        return db;
      }
    }), "shot-a", candidates, async () => {
      invoked = true;
      return { output: { shotId: "shot-a", rankings: [] }, cost: 0 };
    }),
    /model|route|assignment|configuration|ranking response/i
  );
  assert.equal(invoked, false);
  assert.equal(db.assetCandidates[0].score, undefined);
});

test("confirms the current candidate against authoritative project, account, asset, and shot identities", () => {
  const db = baseDb();
  const candidate = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
  const confirmation = confirmAssetCandidate(db, context(), "shot-a", candidate.id, "shot-v1", actor);

  assert.equal(confirmation.projectId, "consumer-project");
  assert.equal(confirmation.platformAccountId, "consumer-account");
  assert.equal(confirmation.shotVersionId, "shot-v1");
  assert.equal(confirmation.assetId, "asset-good");
  assert.equal(confirmation.assetVersion, 3);
  assert.equal(confirmation.status, "confirmed");
  assert.equal(db.assetCandidates[0].confirmationStatus, "confirmed");
  assert.equal(db.shots[0].assetConfirmationStatus, "confirmed");
});

test("confirmation rejects stale shot versions, replacement, inactive accounts, and cross-project tampering without mutation", () => {
  const arrangements = [
    {
      expected: "stale-v0",
      mutate: () => {},
      pattern: /shot version/i
    },
    {
      expected: "shot-v1",
      mutate: (db) => { db.assets[0].version = 4; db.assets[0].updatedAt = "2026-07-29T13:00:00.000Z"; },
      pattern: /replaced|changed|current/i
    },
    {
      expected: "shot-v1",
      mutate: (db) => { db.platformAccounts[0].status = "inactive"; },
      pattern: /account|active/i
    },
    {
      expected: "shot-v1",
      mutate: (db) => { db.assetCandidates[0].projectId = "owner-project"; },
      pattern: /project|candidate/i
    }
  ];
  for (const item of arrangements) {
    const db = baseDb();
    const candidate = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
    item.mutate(db);
    const before = structuredClone({
      candidates: db.assetCandidates,
      confirmations: db.assetConfirmations,
      shot: db.shots[0]
    });
    assert.throws(
      () => confirmAssetCandidate(db, context(), "shot-a", candidate.id, item.expected, actor),
      item.pattern
    );
    assert.deepEqual({
      candidates: db.assetCandidates,
      confirmations: db.assetConfirmations,
      shot: db.shots[0]
    }, before);
  }
});

test("confirmation rejects revoked or drifted character grants and reference replacement without mutation", () => {
  const arrangements = [
    (db) => { db.characterGrants[0].status = "revoked"; db.characterGrants[0].revokedAt = NOW; },
    (db) => { db.characterGrants[0].expiresAt = "2026-09-29T12:00:00.000Z"; },
    (db) => { db.characterReferences.find((item) => item.id === "performer-reference").sha256 = "d".repeat(64); }
  ];
  for (const arrange of arrangements) {
    const db = baseDb();
    setShotRoute(db, "avatar", { durationSeconds: 4 });
    const candidate = discoverAssetCandidates(db, context(), "shot-a", NOW)
      .find((item) => item.assetId === "performer-reference");
    arrange(db);
    const before = structuredClone({ candidates: db.assetCandidates, confirmations: db.assetConfirmations });
    assert.throws(
      () => confirmAssetCandidate(db, context(), "shot-a", candidate.id, "shot-v1", actor),
      /authorization|grant|reference|changed|current/i
    );
    assert.deepEqual({ candidates: db.assetCandidates, confirmations: db.assetConfirmations }, before);
  }
});

test("a new shot version preserves confirmation history and requires reconfirmation", () => {
  const db = baseDb();
  const first = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];
  confirmAssetCandidate(db, context(), "shot-a", first.id, "shot-v1", actor);
  const historical = structuredClone(db.assetConfirmations[0]);

  db.shots[0].currentVersionId = "shot-v2";
  db.shotVersions.push({ ...db.shotVersions[0], id: "shot-v2", version: 2, sourceVersionId: "shot-v1" });
  const next = discoverAssetCandidates(db, context(), "shot-a", NOW)[0];

  assert.equal(db.assetConfirmations.length, 1);
  assert.equal(db.assetConfirmations[0].id, historical.id);
  assert.equal(db.assetConfirmations[0].status, "needs_reconfirmation");
  assert.equal(db.assetConfirmations[0].shotVersionId, "shot-v1");
  assert.notEqual(next.id, first.id);
});

test("confirming a replacement atomically supersedes the prior candidate while preserving history", () => {
  const db = baseDb();
  db.assets.push({
    ...structuredClone(db.assets[0]),
    id: "asset-second",
    title: "Second compatible ocean installation clip",
    version: 1,
    updatedAt: "2026-07-22T00:00:00.000Z"
  });
  const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
  const first = candidates.find((item) => item.assetId === "asset-good");
  const second = candidates.find((item) => item.assetId === "asset-second");

  const firstConfirmation = confirmAssetCandidate(db, context(), "shot-a", first.id, "shot-v1", actor);
  const secondConfirmation = confirmAssetCandidate(db, context(), "shot-a", second.id, "shot-v1", actor);

  assert.equal(db.assetCandidates.filter((item) => item.confirmationStatus === "confirmed").length, 1);
  assert.equal(db.assetCandidates.find((item) => item.id === first.id).confirmationStatus, "superseded");
  assert.equal(db.assetCandidates.find((item) => item.id === second.id).confirmationStatus, "confirmed");
  assert.equal(db.assetConfirmations.length, 2);
  assert.equal(db.assetConfirmations.find((item) => item.id === firstConfirmation.id).status, "superseded");
  assert.equal(db.assetConfirmations.find((item) => item.id === secondConfirmation.id).status, "confirmed");
});

test("reconfirming a superseded candidate clears stale markers and keeps one independent current history record", () => {
  const db = baseDb();
  db.assets.push({
    ...structuredClone(db.assets[0]),
    id: "asset-second",
    title: "Second compatible ocean installation clip",
    version: 1,
    updatedAt: "2026-07-22T00:00:00.000Z"
  });
  const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
  const first = candidates.find((item) => item.assetId === "asset-good");
  const second = candidates.find((item) => item.assetId === "asset-second");

  confirmAssetCandidate(db, context(), "shot-a", first.id, "shot-v1", actor);
  confirmAssetCandidate(db, context(), "shot-a", second.id, "shot-v1", actor);
  const currentConfirmation = confirmAssetCandidate(db, context(), "shot-a", first.id, "shot-v1", actor);

  const currentCandidate = db.assetCandidates.find((item) => item.id === first.id);
  assert.equal(db.assetCandidates.filter((item) => item.confirmationStatus === "confirmed").length, 1);
  assert.equal(currentCandidate.confirmationStatus, "confirmed");
  assert.equal(Object.hasOwn(currentCandidate, "supersededAt"), false);
  assert.equal(Object.hasOwn(currentCandidate, "supersededByCandidateId"), false);
  assert.equal(db.assetConfirmations.length, 3);
  assert.equal(db.assetConfirmations.filter((item) => item.status === "confirmed").length, 1);
  assert.equal(db.assetConfirmations.find((item) => item.id === currentConfirmation.id).status, "confirmed");
});

test("creates an idempotent, path-free requirement sheet from the current topic, script, and routed shot", () => {
  const db = baseDb();
  db.assets = [];
  db.characterReferences = [];
  setShotRoute(db, "ai_video", {
    durationSeconds: 6,
    description: "Blue light travels through the ocean installation",
    scene: "The gallery after sunset",
    action: "Visitors follow the moving light"
  });

  const discovered = discoverAssetCandidates(db, context(), "shot-a", NOW);
  assert.deepEqual(discovered, []);
  assert.equal(db.assetRequirements.length, 1);
  const requirement = db.assetRequirements[0];
  assert.equal(requirement.route, "ai_video");
  assert.equal(requirement.topic, "How the summer ocean-light exhibit changes after sunset");
  assert.equal(requirement.scriptVersionId, "script-v1");
  assert.equal(requirement.shotVersionId, "shot-v1");
  assert.equal(requirement.description, "Blue light travels through the ocean installation");
  assert.equal(requirement.durationSeconds, 6);
  assert.equal(requirement.aspectRatio, "9:16");
  assert.equal(requirement.status, "required");
  assert.doesNotMatch(JSON.stringify(requirement), /bank|interview|resume|path|bytes|buffer|credential|sk-/i);

  const again = createAssetRequirement(db, context(), "shot-a", {
    route: "ai_video", notes: "Use the confirmed evening-light composition."
  });
  assert.equal(again.id, requirement.id);
  assert.equal(db.assetRequirements.length, 1);
});

test("validates explicit requirement routes and rejects client ownership or media payload fields", () => {
  const db = baseDb();
  for (const route of [
    "ai_video", "project_asset", "screen_recording", "image",
    "ui_demo", "text_animation", "chart", "avatar"
  ]) {
    setShotRoute(db, route, route === "chart" ? { consumerFactSourceId: "fact-a" } : {});
    db.consumerFactSources = route === "chart"
      ? [{ id: "fact-a", projectId: "consumer-project", status: "active" }]
      : [];
    const item = createAssetRequirement(db, context(), "shot-a", { route });
    assert.equal(item.route, route);
    db.assetRequirements = [];
  }

  setShotRoute(db, "image");
  assert.throws(
    () => createAssetRequirement(db, context(), "shot-a", { route: "avatar" }),
    /current shot route/i
  );
  assert.throws(
    () => createAssetRequirement(db, context(), "shot-a", {
      route: "image", projectId: "owner-project", bytes: Buffer.from("media")
    }),
    /unsupported|media|field/i
  );
  assert.equal(db.assetRequirements.length, 0);
});

test("Task 4 asset-plan recovery fingerprints authorized character references without treating owner assets as shared", async () => {
  const db = baseDb();
  db.users = [{ id: actor.id, role: actor.role, status: "active" }];
  db.jobs = [];
  db.videoProjects[0].status = "STORYBOARD_APPROVED";
  setShotRoute(db, "avatar", { durationSeconds: 4 });
  const candidates = discoverAssetCandidates(db, context(), "shot-a", NOW);
  db.aiModels = [aiModel("shot-route-model"), aiModel("rank-model")];
  db.workflows[0].nodeAiConfig = {
    shot_route: { primaryModelId: "shot-route-model", retryCount: 0 },
    asset_rank: { primaryModelId: "rank-model", retryCount: 0 }
  };
  const job = queueStoryboardJob(db, context(), "video.assets.plan", {}, actor);
  let invocation = 0;
  const completed = await processStoryboardJob(job, {
    readDatabase: () => db,
    writeDatabase: async () => {},
    transaction: (mutator) => mutator(db),
    executeStoryboardNode: async (executionDb, executionContext, nodeType) => {
      invocation += 1;
      const invocationId = `${nodeType}-${invocation}`;
      const output = nodeType === "shot_route"
        ? { shotId: "shot-a", visualType: "avatar", durationSeconds: 4, transition: "cut" }
        : {
            shotId: "shot-a",
            rankings: candidates.map((candidate, index) => ({
              candidateId: candidate.id,
              rank: index + 1,
              score: Number((0.9 - index * 0.1).toFixed(2)),
              reason: "Authorized character reference for the current shot."
            }))
          };
      await executionContext.onValidatedProviderResult?.({
        db: executionDb,
        nodeType,
        invocationId,
        output,
        producer: {
          modelId: nodeType === "shot_route" ? "shot-route-model" : "rank-model",
          configSource: "node",
          routeSlot: "primary"
        }
      });
      executionDb.aiExecutionLogs.push({ id: `execution-${invocationId}`, invocationId, status: "success" });
      executionDb.aiCostLogs.push({ id: `cost-${invocationId}`, invocationId, cost: 0 });
      return { invocationId, output };
    }
  });

  assert.equal(completed.status, "SUCCEEDED");
  assert.equal(db.videoProjects[0].status, "ASSET_REVIEW");
  assert.equal(db.assetCandidates.every((candidate) => Number.isFinite(candidate.score)), true);
  assert.equal(db.assets.some((asset) => asset.projectId === "owner-project"), true);
  assert.equal(db.assets.some((asset) => asset.id === "performer-reference"), false);
});
