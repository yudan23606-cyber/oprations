const test = require("node:test");
const assert = require("node:assert/strict");

const { validateShotRoute, VISUAL_TYPES } = require("../server/shotRouter");
const {
  createStoryboard,
  replaceGeneratedShots,
  createShot,
  createShotVersion,
  rollbackShotVersion,
  reorderShots,
  deactivateShot
} = require("../server/storyboards");

function expectStatus(run, statusCode) {
  assert.throws(run, (error) => error.statusCode === statusCode);
}

test("accepts each of the eight supported visual routes", () => {
  const routes = [
    "ai_video", "project_asset", "screen_recording", "image",
    "ui_demo", "text_animation", "chart", "avatar"
  ];

  assert.deepEqual([...VISUAL_TYPES], routes);
  for (const visualType of routes) {
    const input = {
      visualType,
      durationSeconds: 3,
      transition: "cut"
    };
    if (visualType === "ai_video") input.camera = { shotSize: "medium", movement: "static" };
    if (visualType === "chart") input.consumerFactSourceId = "consumer-fact-1";
    assert.equal(validateShotRoute(input, { consumerFactSourceIds: ["consumer-fact-1"] }).visualType, visualType);
  }
});

test("rejects unknown routes, invalid camera enums, non-positive duration, and invalid transitions", () => {
  const valid = { visualType: "ai_video", durationSeconds: 2, transition: "cut" };
  for (const patch of [
    { visualType: "cinematic_guess" },
    { durationSeconds: 0 },
    { durationSeconds: -1 },
    { transition: "teleport" },
    { camera: { shotSize: "impossible" } },
    { camera: { movement: "orbit_forever" } }
  ]) expectStatus(() => validateShotRoute({ ...valid, ...patch }, {}), 400);
});

test("rejects explicit empty, null, and unknown transition values", () => {
  const valid = { visualType: "image", durationSeconds: 2 };
  for (const transition of ["", null, "teleport"]) {
    expectStatus(() => validateShotRoute({ ...valid, transition }, {}), 400);
  }
});

test("rejects explicit empty, null, and unknown camera shot sizes", () => {
  const valid = { visualType: "ai_video", durationSeconds: 2 };
  for (const shotSize of ["", null, "impossible"]) {
    expectStatus(() => validateShotRoute({ ...valid, camera: { shotSize } }, {}), 400);
  }
});

test("rejects explicit empty, null, and unknown camera angles", () => {
  const valid = { visualType: "ai_video", durationSeconds: 2 };
  for (const angle of ["", null, "upside_down"]) {
    expectStatus(() => validateShotRoute({ ...valid, camera: { angle } }, {}), 400);
  }
});

test("rejects explicit empty, null, and unknown camera movements", () => {
  const valid = { visualType: "ai_video", durationSeconds: 2 };
  for (const movement of ["", null, "orbit_forever"]) {
    expectStatus(() => validateShotRoute({ ...valid, camera: { movement } }, {}), 400);
  }
});

test("uses explicit server defaults only for omitted optional enums", () => {
  const routed = validateShotRoute({
    visualType: "ai_video", durationSeconds: 2, camera: {}
  }, {});
  assert.equal(routed.transition, "cut");
  assert.deepEqual(routed.camera, {
    shotSize: "medium",
    angle: "eye_level",
    movement: "static"
  });
  const withoutCamera = validateShotRoute({ visualType: "image", durationSeconds: 2 }, {});
  assert.equal(Object.hasOwn(withoutCamera, "camera"), false);
});

test("rejects unsuitable generated routes for product UI and exact text", () => {
  expectStatus(() => validateShotRoute({
    visualType: "ai_video", durationSeconds: 2, transition: "cut", contentKind: "product_ui"
  }, {}), 400);
  expectStatus(() => validateShotRoute({
    visualType: "avatar", durationSeconds: 2, transition: "cut", exactText: "Keep every glyph exact"
  }, {}), 400);

  assert.equal(validateShotRoute({
    visualType: "ui_demo", durationSeconds: 2, transition: "cut", contentKind: "product_ui"
  }, {}).visualType, "ui_demo");
  assert.equal(validateShotRoute({
    visualType: "text_animation", durationSeconds: 2, transition: "cut", exactText: "Exact"
  }, {}).visualType, "text_animation");
});

test("requires a live consumer fact source for charts", () => {
  const input = {
    visualType: "chart", durationSeconds: 2, transition: "cut", consumerFactSourceId: "fact-a"
  };
  expectStatus(() => validateShotRoute(input, { consumerFactSourceIds: [] }), 400);
  expectStatus(() => validateShotRoute(input, { consumerFactSourceIds: ["fact-b"] }), 400);
  assert.equal(validateShotRoute(input, { consumerFactSourceIds: ["fact-a"] }).consumerFactSourceId, "fact-a");
});

test("returns a deep clone instead of exposing caller-owned route data", () => {
  const input = {
    visualType: "image",
    durationSeconds: 2,
    transition: "fade",
    composition: { subject: "A paper crane" }
  };
  const output = validateShotRoute(input, {});
  output.composition.subject = "mutated";
  assert.equal(input.composition.subject, "A paper crane");
});

const actor = { id: "operator-a" };

function database() {
  return {
    projects: [
      { id: "project-a", ownerId: actor.id, status: "active" },
      { id: "project-b", ownerId: "owner-b", status: "active" }
    ],
    projectMembers: [
      { projectId: "project-a", userId: actor.id, role: "operator", permissions: ["project:admin"] }
    ],
    platformAccounts: [
      { id: "account-a", projectId: "project-a", platform: "douyin", status: "active", accountName: "A" },
      { id: "account-a-peer", projectId: "project-a", platform: "douyin", status: "active", accountName: "A peer" },
      { id: "account-b", projectId: "project-b", platform: "douyin", status: "active", accountName: "B" }
    ],
    workflows: [{
      id: "workflow-a",
      projectId: "project-a",
      platformAccountIds: ["account-a"],
      targetPlatforms: ["douyin"]
    }],
    characters: [
      { id: "primary-a", projectId: "project-a", ownerAccountId: "account-a", status: "active", name: "Primary", type: "creator", currentPromptVersionId: "prompt-primary" },
      { id: "peer-a", projectId: "project-a", ownerAccountId: "account-a-peer", status: "active", name: "Peer", type: "guest", currentPromptVersionId: "prompt-peer" },
      { id: "cross-b", projectId: "project-b", ownerAccountId: "account-b", status: "active", name: "Cross", type: "guest", currentPromptVersionId: "prompt-cross" },
      { id: "blocked-b", projectId: "project-b", ownerAccountId: "account-b", status: "active", name: "Blocked", type: "guest", currentPromptVersionId: "prompt-blocked" },
      { id: "future-b", projectId: "project-b", ownerAccountId: "account-b", status: "active", name: "Future", type: "guest", currentPromptVersionId: "prompt-future" },
      { id: "expired-b", projectId: "project-b", ownerAccountId: "account-b", status: "active", name: "Expired", type: "guest", currentPromptVersionId: "prompt-expired" },
      { id: "revoked-b", projectId: "project-b", ownerAccountId: "account-b", status: "active", name: "Revoked", type: "guest", currentPromptVersionId: "prompt-revoked" }
    ],
    characterPromptVersions: [
      { id: "prompt-primary", characterId: "primary-a", version: 1, prompt: "Primary" },
      { id: "prompt-peer", characterId: "peer-a", version: 1, prompt: "Peer" },
      { id: "prompt-cross", characterId: "cross-b", version: 1, prompt: "Cross" },
      { id: "prompt-blocked", characterId: "blocked-b", version: 1, prompt: "Blocked" },
      { id: "prompt-future", characterId: "future-b", version: 1, prompt: "Future" },
      { id: "prompt-expired", characterId: "expired-b", version: 1, prompt: "Expired" },
      { id: "prompt-revoked", characterId: "revoked-b", version: 1, prompt: "Revoked" }
    ],
    characterGrants: [
      { id: "grant-peer", characterId: "peer-a", ownerProjectId: "project-a", targetProjectId: "project-a", allowedAccountIds: ["account-a"], status: "active", startsAt: null, expiresAt: null, revokedAt: null },
      { id: "grant-cross", characterId: "cross-b", ownerProjectId: "project-b", targetProjectId: "project-a", allowedAccountIds: ["account-a"], status: "active", startsAt: null, expiresAt: null, revokedAt: null },
      { id: "grant-future", characterId: "future-b", ownerProjectId: "project-b", targetProjectId: "project-a", allowedAccountIds: ["account-a"], status: "active", startsAt: "2999-01-01T00:00:00.000Z", expiresAt: null, revokedAt: null },
      { id: "grant-expired", characterId: "expired-b", ownerProjectId: "project-b", targetProjectId: "project-a", allowedAccountIds: ["account-a"], status: "active", startsAt: null, expiresAt: "2000-01-01T00:00:00.000Z", revokedAt: null },
      { id: "grant-revoked", characterId: "revoked-b", ownerProjectId: "project-b", targetProjectId: "project-a", allowedAccountIds: ["account-a"], status: "revoked", startsAt: null, expiresAt: null, revokedAt: "2026-01-01T00:00:00.000Z" }
    ],
    videoProjects: [{
      id: "video-a",
      projectId: "project-a",
      platformAccountId: "account-a",
      platform: "douyin",
      workflowId: "workflow-a",
      title: "Ceramic studio",
      topic: "How a glaze changes in the kiln",
      primaryCharacterId: "primary-a",
      currentScriptVersionId: "script-a-v1",
      storyboardId: null,
      status: "SCRIPT_READY",
      updatedAt: "2026-07-29T00:00:00.000Z"
    }],
    scriptVersions: [{
      id: "script-a-v1", videoProjectId: "video-a", version: 1,
      narration: "The glaze begins matte and leaves the kiln bright."
    }],
    storyboards: [],
    shots: [],
    shotVersions: [],
    assetCandidates: [],
    assetConfirmations: [],
    consumerFactSources: [{ id: "fact-a", projectId: "project-a", status: "active" }]
  };
}

function context(patch = {}) {
  return { projectId: "project-a", videoProjectId: "video-a", ...patch };
}

function shot(label, characterIds = ["primary-a"]) {
  return {
    visualType: "ai_video",
    durationSeconds: 4,
    transition: "cut",
    description: `${label}: glaze moving across ceramic`,
    characterBindings: characterIds.map((characterId, index) => ({
      role: index === 0 ? "primary" : `supporting_${index}`,
      characterId
    }))
  };
}

test("creates a storyboard from the current script with stable shots and immutable initial versions", () => {
  const db = database();
  const result = createStoryboard(db, context(), { shots: [
    shot("Opening", ["primary-a", "peer-a"]),
    { ...shot("Reveal", ["primary-a", "cross-b"]), visualType: "image" }
  ] }, actor);

  assert.equal(result.videoProjectId, "video-a");
  assert.equal(result.scriptVersionId, "script-a-v1");
  assert.equal(result.revision, 1);
  assert.equal(result.shots.length, 2);
  assert.deepEqual(result.shots.map((item) => item.sequence), [1, 2]);
  assert.ok(result.shots.every((item) => item.status === "ACTIVE" && item.currentVersion.version === 1));
  assert.deepEqual(result.shots[0].currentVersion.characterBindings.map((item) => item.characterId), ["primary-a", "peer-a"]);
  assert.equal(db.videoProjects[0].storyboardId, result.id);

  result.shots[0].currentVersion.description = "mutated output";
  assert.match(db.shotVersions[0].description, /Opening/);
});

test("rejects duplicate, missing or guessed roles and inaccessible character grants", () => {
  const invalidShots = [
    shot("Duplicate", ["primary-a", "primary-a"]),
    { ...shot("Missing primary", ["peer-a"]), characterBindings: [{ role: "supporting", characterId: "peer-a" }] },
    { ...shot("Wrong primary", ["peer-a"]), characterBindings: [{ role: "primary", characterId: "peer-a" }] },
    shot("Unknown", ["primary-a", "guessed-character"]),
    shot("No grant", ["primary-a", "blocked-b"]),
    shot("Future", ["primary-a", "future-b"]),
    shot("Expired", ["primary-a", "expired-b"]),
    shot("Revoked", ["primary-a", "revoked-b"])
  ];
  for (const invalidShot of invalidShots) {
    const db = database();
    expectStatus(() => createStoryboard(db, context(), { shots: [invalidShot] }, actor), 400);
    assert.equal(db.storyboards.length, 0);
    assert.equal(db.shots.length, 0);
    assert.equal(db.shotVersions.length, 0);
  }
});

test("replaces only generated shots and preserves manual shots and prior history", () => {
  const db = database();
  const board = createStoryboard(db, context(), { shots: [shot("Generated old")] }, actor);
  const manual = createShot(db, context(), { ...shot("Manual"), expectedRevision: 1 }, actor);

  const replaced = replaceGeneratedShots(db, context(), {
    expectedRevision: 2,
    shots: [{ ...shot("Generated new"), visualType: "screen_recording" }]
  }, actor);

  assert.equal(replaced.revision, 3);
  assert.equal(db.shots.find((item) => item.id === board.shots[0].id).status, "INACTIVE");
  assert.equal(db.shots.find((item) => item.id === manual.id).status, "ACTIVE");
  const activeBySequence = db.shots
    .filter((item) => item.status === "ACTIVE")
    .sort((left, right) => left.sequence - right.sequence);
  assert.deepEqual(activeBySequence.map((item) => item.sequence), [1, 2]);
  assert.deepEqual(activeBySequence.map((item) => item.origin), ["GENERATED", "MANUAL"]);
  assert.equal(db.shotVersions.length, 3);
  expectStatus(() => replaceGeneratedShots(db, context(), { expectedRevision: 2, shots: [shot("Stale")] }, actor), 409);
});

test("creates increasing versions, rolls back by copying history, and reconfirms assets", () => {
  const db = database();
  const board = createStoryboard(db, context(), { shots: [shot("V1")] }, actor);
  const stable = board.shots[0];
  db.assetCandidates.push({ id: "candidate-a", shotId: stable.id, shotVersionId: stable.currentVersionId, confirmationStatus: "confirmed", candidate: "kept" });
  db.assetConfirmations.push({ id: "confirmation-a", shotId: stable.id, shotVersionId: stable.currentVersionId, status: "confirmed" });

  const v2 = createShotVersion(db, context(), stable.id, {
    ...shot("V2"), description: "Second version"
  }, stable.currentVersionId, actor);
  assert.equal(v2.version, 2);
  assert.equal(v2.sourceVersionId, null);
  assert.equal(db.shots[0].id, stable.id);
  assert.equal(db.shots[0].currentVersionId, v2.id);
  assert.equal(db.assetCandidates[0].confirmationStatus, "needs_reconfirmation");
  assert.equal(db.assetConfirmations[0].status, "needs_reconfirmation");
  assert.equal(db.assetCandidates.length, 1);

  const v3 = rollbackShotVersion(db, context(), stable.id, stable.currentVersionId, v2.id, actor);
  assert.equal(v3.version, 3);
  assert.equal(v3.sourceVersionId, stable.currentVersionId);
  assert.match(v3.description, /V1/);
  assert.equal(db.shotVersions.length, 3);
  expectStatus(() => createShotVersion(db, context(), stable.id, shot("stale"), v2.id, actor), 409);
});

test("reorders every active shot exactly once and deactivates without deleting history", () => {
  const db = database();
  const board = createStoryboard(db, context(), { shots: [shot("One"), shot("Two"), shot("Three")] }, actor);
  const ids = board.shots.map((item) => item.id);
  const before = db.shots.map((item) => ({ id: item.id, currentVersionId: item.currentVersionId, status: item.status }));

  const reordered = reorderShots(db, context(), [ids[2], ids[0], ids[1]], 1, actor);
  assert.equal(reordered.revision, 2);
  assert.deepEqual(db.shots.filter((item) => item.status === "ACTIVE").sort((a, b) => a.sequence - b.sequence).map((item) => item.id), [ids[2], ids[0], ids[1]]);
  assert.deepEqual(db.shots.map((item) => ({ id: item.id, currentVersionId: item.currentVersionId, status: item.status })), before);
  expectStatus(() => reorderShots(db, context(), [ids[0], ids[0], ids[2]], 2, actor), 400);
  expectStatus(() => reorderShots(db, context(), ids, 1, actor), 409);

  const deactivated = deactivateShot(db, context(), ids[1], actor);
  assert.equal(deactivated.status, "INACTIVE");
  assert.equal(db.shotVersions.filter((item) => item.shotId === ids[1]).length, 1);
  expectStatus(() => reorderShots(db, context(), ids, 3, actor), 400);
  reorderShots(db, context(), [ids[2], ids[0]], 3, actor);
});

test("rejects project, consumer-account, platform, workflow, script, and primary drift before mutation", () => {
  const corruptions = [
    (db) => { db.projects[0].status = "inactive"; },
    (db) => { db.platformAccounts[0].status = "inactive"; },
    (db) => { db.platformAccounts[0].platform = "xiaohongshu"; },
    (db) => { db.workflows[0].platformAccountIds = ["account-a-peer"]; },
    (db) => { db.scriptVersions.length = 0; },
    (db) => { db.characters.find((item) => item.id === "primary-a").status = "inactive"; }
  ];
  for (const corrupt of corruptions) {
    const db = database();
    const board = createStoryboard(db, context(), { shots: [shot("Bound", ["primary-a", "cross-b"])] }, actor);
    corrupt(db);
    assert.throws(() => createShotVersion(db, context(), board.shots[0].id, shot("Blocked"), board.shots[0].currentVersionId, actor));
    assert.equal(db.shotVersions.length, 1);
  }
});

test("marks only shots related to a newly invalid supporting character as authorization required", () => {
  const db = database();
  const board = createStoryboard(db, context(), { shots: [
    shot("Related", ["primary-a", "cross-b"]),
    shot("Unrelated", ["primary-a", "peer-a"])
  ] }, actor);
  db.characterGrants.find((item) => item.id === "grant-cross").status = "revoked";
  db.characterGrants.find((item) => item.id === "grant-cross").revokedAt = new Date().toISOString();

  const manual = createShot(db, context(), { ...shot("Still allowed", ["primary-a"]), expectedRevision: 1 }, actor);

  assert.equal(db.shots.find((item) => item.id === board.shots[0].id).status, "AUTHORIZATION_REQUIRED");
  assert.equal(db.shots.find((item) => item.id === board.shots[1].id).status, "ACTIVE");
  assert.equal(db.shots.find((item) => item.id === manual.id).status, "ACTIVE");
  assert.equal(db.shotVersions.length, 3);
});

function statusAfterStoredBindingPollution(characterBindings) {
  const db = database();
  const board = createStoryboard(db, context(), { shots: [shot("Stored")] }, actor);
  db.shotVersions[0].characterBindings = characterBindings;
  createShot(db, context(), { ...shot("Unrelated valid mutation"), expectedRevision: 1 }, actor);
  return db.shots.find((item) => item.id === board.shots[0].id).status;
}

test("live sync marks an existing shot with no bindings as authorization required", () => {
  assert.equal(statusAfterStoredBindingPollution([]), "AUTHORIZATION_REQUIRED");
});

test("live sync marks an existing shot with a renamed primary role as authorization required", () => {
  assert.equal(statusAfterStoredBindingPollution([
    { role: "speaker", characterId: "primary-a" }
  ]), "AUTHORIZATION_REQUIRED");
});

test("live sync marks an existing shot with duplicate role names as authorization required", () => {
  assert.equal(statusAfterStoredBindingPollution([
    { role: "primary", characterId: "primary-a" },
    { role: "primary", characterId: "peer-a" }
  ]), "AUTHORIZATION_REQUIRED");
});

test("live sync marks an existing shot with a character bound twice as authorization required", () => {
  assert.equal(statusAfterStoredBindingPollution([
    { role: "primary", characterId: "primary-a" },
    { role: "supporting", characterId: "primary-a" }
  ]), "AUTHORIZATION_REQUIRED");
});

test("a live primary-character failure marks its project and every related shot", () => {
  const db = database();
  createStoryboard(db, context(), { shots: [shot("One"), shot("Two")] }, actor);
  db.characters.find((item) => item.id === "primary-a").status = "inactive";

  expectStatus(() => createShot(db, context(), shot("Blocked"), actor), 400);

  assert.equal(db.videoProjects[0].status, "AUTHORIZATION_REQUIRED");
  assert.deepEqual(db.shots.map((item) => item.status), [
    "AUTHORIZATION_REQUIRED", "AUTHORIZATION_REQUIRED"
  ]);
  assert.equal(db.shotVersions.length, 2);
});

test("a valid new version repairs an authorization-required shot without changing its identity", () => {
  const db = database();
  const board = createStoryboard(db, context(), {
    shots: [shot("With guest", ["primary-a", "cross-b"])]
  }, actor);
  const stable = board.shots[0];
  const grant = db.characterGrants.find((item) => item.id === "grant-cross");
  grant.status = "revoked";
  grant.revokedAt = new Date().toISOString();

  const repaired = createShotVersion(
    db, context(), stable.id, shot("Primary only"), stable.currentVersionId, actor
  );

  assert.equal(repaired.version, 2);
  assert.equal(db.shots[0].id, stable.id);
  assert.equal(db.shots[0].status, "ACTIVE");
  assert.equal(db.shots[0].currentVersionId, repaired.id);
  assert.equal(db.shotVersions.length, 2);
});

test("rejects account-restricted grants and mutations against a superseded current script", () => {
  const restrictedDb = database();
  restrictedDb.characterGrants.find((item) => item.id === "grant-cross").allowedAccountIds = ["account-a-peer"];
  expectStatus(() => createStoryboard(restrictedDb, context(), {
    shots: [shot("Restricted", ["primary-a", "cross-b"])]
  }, actor), 400);

  const db = database();
  const board = createStoryboard(db, context(), { shots: [shot("Original script")] }, actor);
  db.scriptVersions.push({ id: "script-a-v2", videoProjectId: "video-a", version: 2, narration: "New current script" });
  db.videoProjects[0].currentScriptVersionId = "script-a-v2";
  expectStatus(() => createShotVersion(
    db, context(), board.shots[0].id, shot("Must regenerate"), board.shots[0].currentVersionId, actor
  ), 409);
  assert.equal(db.shotVersions.length, 1);
});

test("revalidates every role copied from a rollback source version", () => {
  const db = database();
  const board = createStoryboard(db, context(), {
    shots: [shot("With guest", ["primary-a", "cross-b"])]
  }, actor);
  const stable = board.shots[0];
  const v2 = createShotVersion(db, context(), stable.id, shot("Solo"), stable.currentVersionId, actor);
  db.characterGrants.find((item) => item.id === "grant-cross").status = "revoked";
  db.characterGrants.find((item) => item.id === "grant-cross").revokedAt = new Date().toISOString();

  expectStatus(() => rollbackShotVersion(
    db, context(), stable.id, stable.currentVersionId, v2.id, actor
  ), 400);
  assert.equal(db.shotVersions.length, 2);
  assert.equal(db.shots[0].currentVersionId, v2.id);
});

test("sanitizes storyboard DTOs and stored versions without topic-specific defaults", () => {
  const db = database();
  const result = createStoryboard(db, context(), { shots: [{
    ...shot("Dynamic"),
    credentials: { token: "secret" },
    localPath: "C:/private.mov",
    rawBytes: "deadbeef",
    ownerProjectId: "project-b",
    ownerAssets: [{ id: "private-asset" }],
    ownerProjectKnowledge: [{ id: "private-knowledge" }],
    payload: Buffer.from([222, 173, 190, 239]),
    rawError: { message: "provider stack detail", stack: "sensitive stack" },
    composition: { subject: db.videoProjects[0].topic }
  }] }, actor);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /secret|private\.mov|deadbeef|private-asset|private-knowledge|ownerProjectId|222|provider stack|sensitive stack/);
  assert.match(serialized, /glaze changes in the kiln/);
  assert.doesNotMatch(serialized, /bank|interview|resume/i);
  assert.deepEqual(db.shotVersions, result.shots.map((item) => item.currentVersion));
});

test("storyboard DTO projection drops legacy top-level storyboard pollution", () => {
  const db = database();
  const created = createStoryboard(db, context(), { shots: [shot("Legacy")] }, actor);
  db.storyboards[0].credentials = { token: "board-token" };
  db.storyboards[0].ownerProjectKnowledge = [{ id: "owner-kb" }];

  const output = reorderShots(db, context(), [created.shots[0].id], 1, actor);

  assert.equal(Object.hasOwn(output, "credentials"), false);
  assert.equal(Object.hasOwn(output, "ownerProjectKnowledge"), false);
  assert.equal(output.videoProjectId, "video-a");
});

test("shot DTO projection drops legacy shot identity pollution", () => {
  const db = database();
  const created = createStoryboard(db, context(), { shots: [shot("Legacy")] }, actor);
  db.shots[0].localPath = "C:/owner/private.mov";
  db.shots[0].ownerAssets = [{ id: "owner-asset" }];
  db.shots[0].payload = Buffer.from([10, 20, 30]);

  const output = reorderShots(db, context(), [created.shots[0].id], 1, actor).shots[0];

  assert.equal(Object.hasOwn(output, "localPath"), false);
  assert.equal(Object.hasOwn(output, "ownerAssets"), false);
  assert.equal(Object.hasOwn(output, "payload"), false);
  assert.equal(output.id, created.shots[0].id);
});

test("shot-version DTO projection recursively drops legacy sensitive and binary pollution", () => {
  const db = database();
  const created = createStoryboard(db, context(), { shots: [shot("Safe dynamic text")] }, actor);
  Object.assign(db.shotVersions[0], {
    projectAssetId: "consumer-project-asset",
    credentials: { token: "version-token" },
    ownerProjectKnowledge: [{ id: "owner-knowledge" }],
    localPath: "C:/owner/source.mov",
    payload: Buffer.from([222, 173]),
    waveform: new Uint16Array([4096, 8192]),
    unknownLegacyField: "must-not-cross",
    composition: {
      subject: "Safe nested subject",
      safeId: "consumer-safe-id",
      credentials: { apiKey: "nested-key" },
      sourcePath: "C:/owner/nested.mov",
      ownerAssets: [{ id: "nested-owner-asset" }],
      pixels: new Uint8Array([1, 2, 3])
    }
  });

  const output = reorderShots(db, context(), [created.shots[0].id], 1, actor)
    .shots[0].currentVersion;

  assert.equal(output.description, "Safe dynamic text: glaze moving across ceramic");
  assert.equal(output.projectAssetId, "consumer-project-asset");
  assert.equal(output.composition.subject, "Safe nested subject");
  assert.equal(output.composition.safeId, "consumer-safe-id");
  for (const field of [
    "credentials", "ownerProjectKnowledge", "localPath", "payload", "waveform", "unknownLegacyField"
  ]) assert.equal(Object.hasOwn(output, field), false, field);
  for (const field of ["credentials", "sourcePath", "ownerAssets", "pixels"]) {
    assert.equal(Object.hasOwn(output.composition, field), false, `composition.${field}`);
  }
});
