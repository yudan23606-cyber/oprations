const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createVideoProject,
  getVideoProject,
  listVideoProjects,
  updateVideoProject,
  createScriptVersion,
  confirmScriptVersion
} = require("../server/videoProjects");
const {
  getStoryboardReviewPolicy,
  updateStoryboardReviewPolicy
} = require("../server/storyboardPolicy");

const admin = { id: "admin-user" };
const member = { id: "member-user" };
const otherAdmin = { id: "other-admin" };

function database() {
  return {
    projects: [
      { id: "project-a", ownerId: admin.id, status: "active" },
      { id: "project-b", ownerId: otherAdmin.id, status: "active" }
    ],
    projectMembers: [
      { projectId: "project-a", userId: admin.id, role: "operator", permissions: ["project:admin"] },
      { projectId: "project-a", userId: member.id, role: "operator", permissions: [] },
      { projectId: "project-b", userId: otherAdmin.id, role: "operator", permissions: ["project:admin"] }
    ],
    platformAccounts: [
      { id: "account-a", projectId: "project-a", platform: "douyin", status: "active", accountName: "A" },
      { id: "account-a-inactive", projectId: "project-a", platform: "xiaohongshu", status: "inactive", accountName: "A inactive" },
      { id: "account-b", projectId: "project-b", platform: "douyin", status: "active", accountName: "B" }
    ],
    workflows: [
      {
        id: "workflow-a",
        projectId: "project-a",
        platformAccountIds: ["account-a"],
        targetPlatforms: ["douyin"],
        platformAccounts: [{ accountId: "account-a", platform: "douyin" }]
      },
      {
        id: "workflow-stable-mismatch",
        projectId: "project-a",
        platformAccountIds: ["account-a-inactive"],
        platformAccounts: []
      },
      {
        id: "workflow-target-mismatch",
        projectId: "project-a",
        platformAccountIds: ["account-a"],
        targetPlatforms: ["xiaohongshu"],
        platformAccounts: [{ accountId: "account-a", platform: "douyin" }]
      },
      {
        id: "workflow-legacy-platform-mismatch",
        projectId: "project-a",
        platformAccounts: [{ accountId: "account-a", platform: "xiaohongshu" }]
      },
      {
        id: "workflow-multiple-targets",
        projectId: "project-a",
        platformAccountIds: ["account-a"],
        targetPlatforms: ["douyin", "xiaohongshu"],
        platformAccounts: [{ accountId: "account-a", platform: "douyin" }]
      },
      { id: "workflow-b", projectId: "project-b", platformAccounts: [{ accountId: "account-b", platform: "douyin" }] }
    ],
    characters: [
      {
        id: "character-owned",
        projectId: "project-a",
        ownerAccountId: "account-a",
        status: "active",
        name: "Owned",
        type: "creator",
        currentPromptVersionId: "prompt-owned-v1"
      },
      {
        id: "character-granted",
        projectId: "project-b",
        ownerAccountId: "account-b",
        status: "active",
        name: "Granted",
        type: "creator",
        currentPromptVersionId: "prompt-granted-v1"
      },
      {
        id: "character-ungranted",
        projectId: "project-b",
        ownerAccountId: "account-b",
        status: "active",
        name: "Ungranted",
        type: "creator",
        currentPromptVersionId: "prompt-ungranted-v1"
      }
    ],
    characterPromptVersions: [
      { id: "prompt-owned-v1", characterId: "character-owned", version: 1, prompt: "Owned prompt" },
      { id: "prompt-granted-v1", characterId: "character-granted", version: 1, prompt: "Granted prompt" },
      { id: "prompt-ungranted-v1", characterId: "character-ungranted", version: 1, prompt: "Ungranted prompt" }
    ],
    characterGrants: [{
      id: "grant-a",
      characterId: "character-granted",
      ownerProjectId: "project-b",
      targetProjectId: "project-a",
      allowedAccountIds: ["account-a"],
      status: "active",
      startsAt: null,
      expiresAt: null,
      revokedAt: null
    }],
    videoProjects: [],
    scriptVersions: [],
    storyboards: [],
    shots: [],
    shotVersions: [],
    assetCandidates: [],
    storyboardReviews: [],
    storyboardReviewPolicies: []
  };
}

function validInput(patch = {}) {
  return {
    projectId: "project-a",
    platformAccountId: "account-a",
    platform: "douyin",
    workflowId: "workflow-a",
    title: "A calm walk at dawn",
    topic: "How changing light alters a familiar street",
    aspectRatio: "9:16",
    targetDurationSeconds: 60,
    primaryCharacterId: "character-owned",
    ...patch
  };
}

function context(videoProject) {
  return { projectId: videoProject.projectId, videoProjectId: videoProject.id };
}

function expectStatus(run, statusCode) {
  assert.throws(run, (error) => error.statusCode === statusCode);
}

test("accepts duration boundaries and stores free title and topic without example defaults", () => {
  for (const targetDurationSeconds of [15, 180]) {
    const db = database();
    const input = validInput({ targetDurationSeconds });

    const item = createVideoProject(db, input, admin);

    assert.equal(item.title, input.title);
    assert.equal(item.topic, input.topic);
    assert.equal(item.aspectRatio, "9:16");
    assert.equal(item.targetDurationSeconds, targetDurationSeconds);
    assert.equal(item.platformAccountId, "account-a");
    assert.equal(item.platform, "douyin");
    assert.equal(item.primaryCharacterId, "character-owned");
    assert.equal(item.status, "DRAFT");
    assert.equal(item.reviewPolicySnapshot, "manual");
    assert.equal(item.currentScriptVersionId, null);
    assert.deepEqual(db.videoProjects, [item]);
  }
});

test("derives one canonical platform and rejects missing or contradictory account and workflow platform metadata", () => {
  const derivedDb = database();
  const derived = createVideoProject(derivedDb, validInput({ platform: undefined }), admin);
  assert.equal(derived.platform, "douyin");
  assert.equal(derivedDb.videoProjects[0].platform, "douyin");

  for (const workflowId of [
    "workflow-target-mismatch",
    "workflow-legacy-platform-mismatch",
    "workflow-multiple-targets"
  ]) {
    const db = database();
    expectStatus(() => createVideoProject(db, validInput({ workflowId }), admin), 400);
    assert.equal(db.videoProjects.length, 0);
  }

  const missingPlatformDb = database();
  missingPlatformDb.platformAccounts.find((account) => account.id === "account-a").platform = "";
  expectStatus(() => createVideoProject(
    missingPlatformDb,
    validInput({ platform: undefined }),
    admin
  ), 400);
  assert.equal(missingPlatformDb.videoProjects.length, 0);
});

test("fails every read, write, and script operation after live account platform drift", () => {
  const db = database();
  const item = createVideoProject(db, validInput(), admin);
  db.platformAccounts.find((account) => account.id === "account-a").platform = "xiaohongshu";
  const before = structuredClone({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions });

  for (const run of [
    () => getVideoProject(db, "project-a", item.id),
    () => listVideoProjects(db, "project-a"),
    () => updateVideoProject(db, "project-a", item.id, { title: "Blocked" }, item.updatedAt, admin),
    () => createScriptVersion(db, context(item), { expectedCurrentVersionId: null, narration: "Blocked" }, admin)
  ]) expectStatus(run, 400);

  assert.deepEqual({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions }, before);
});

test("fails every read, write, and script operation after workflow target-platform drift", () => {
  const db = database();
  const item = createVideoProject(db, validInput(), admin);
  const version = createScriptVersion(db, context(item), {
    expectedCurrentVersionId: null,
    narration: "Before drift"
  }, admin);
  db.workflows.find((workflow) => workflow.id === "workflow-a").targetPlatforms = ["xiaohongshu"];
  const before = structuredClone({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions });

  for (const run of [
    () => getVideoProject(db, "project-a", item.id),
    () => listVideoProjects(db, "project-a"),
    () => updateVideoProject(db, "project-a", item.id, { title: "Blocked" }, item.updatedAt, admin),
    () => createScriptVersion(db, context(item), { expectedCurrentVersionId: null, narration: "Blocked" }, admin),
    () => confirmScriptVersion(db, context(item), version.id, null, admin)
  ]) expectStatus(run, 400);

  assert.deepEqual({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions }, before);
});

test("rejects durations outside 15 through 180, fractions, non-9:16 projects, and multiple account bindings", () => {
  for (const patch of [
    { targetDurationSeconds: 14 },
    { targetDurationSeconds: 181 },
    { targetDurationSeconds: 15.5 },
    { aspectRatio: "16:9" },
    { platformAccountId: ["account-a", "account-b"] },
    { platformAccountIds: ["account-a", "account-b"] }
  ]) {
    const db = database();
    expectStatus(() => createVideoProject(db, validInput(patch), admin), 400);
    assert.equal(db.videoProjects.length, 0);
  }
});

test("isolates project, workflow, platform account, platform, character access, and actor authority", () => {
  const cases = [
    [validInput({ platformAccountId: "account-b" }), admin],
    [validInput({ platformAccountId: "account-a-inactive", platform: "xiaohongshu" }), admin],
    [validInput({ platform: "xiaohongshu" }), admin],
    [validInput({ workflowId: "workflow-b" }), admin],
    [validInput({ workflowId: "workflow-stable-mismatch" }), admin],
    [validInput({ primaryCharacterId: "character-ungranted" }), admin],
    [validInput(), otherAdmin]
  ];
  for (const [input, actor] of cases) {
    const db = database();
    assert.throws(() => createVideoProject(db, input, actor));
    assert.equal(db.videoProjects.length, 0);
  }
});

test("allows a consumer-project member to manage drafts while rejecting cross-project actors", () => {
  const db = database();
  const item = createVideoProject(db, validInput(), member);
  const initialUpdatedAt = item.updatedAt;

  updateVideoProject(db, "project-a", item.id, { title: "Member edit" }, initialUpdatedAt, member);
  const version = createScriptVersion(db, context(item), {
    expectedCurrentVersionId: null,
    narration: "Member draft"
  }, member);
  const confirmed = confirmScriptVersion(db, context(item), version.id, null, member);
  assert.deepEqual(confirmed, version);
  assert.notStrictEqual(confirmed, version);
  assert.equal(db.videoProjects[0].currentScriptVersionId, version.id);

  assert.throws(() => updateVideoProject(
    db,
    "project-a",
    item.id,
    { title: "Cross-project edit" },
    item.updatedAt,
    otherAdmin
  ), /authority/i);
});

test("defaults account review policy to manual and allows only project admins to change valid policies", () => {
  const db = database();

  assert.deepEqual(getStoryboardReviewPolicy(db, "project-a", "account-a"), {
    projectId: "project-a",
    platformAccountId: "account-a",
    policy: "manual"
  });
  assert.throws(() => updateStoryboardReviewPolicy(db, "project-a", "account-a", {
    policy: "ai_auto"
  }, member), /authority/i);
  assert.equal(db.storyboardReviewPolicies.length, 0);

  const policy = updateStoryboardReviewPolicy(db, "project-a", "account-a", {
    policy: "ai_auto"
  }, admin);
  assert.equal(policy.policy, "ai_auto");
  const readPolicy = getStoryboardReviewPolicy(db, "project-a", "account-a");
  assert.deepEqual(readPolicy, policy);
  assert.notStrictEqual(readPolicy, db.storyboardReviewPolicies[0]);

  const before = structuredClone(db.storyboardReviewPolicies);
  expectStatus(() => updateStoryboardReviewPolicy(db, "project-a", "account-a", {
    policy: "unreviewed"
  }, admin), 400);
  assert.deepEqual(db.storyboardReviewPolicies, before);
  assert.throws(() => getStoryboardReviewPolicy(db, "project-a", "account-b"));
});

test("snapshots effective policy and permits only a stricter manual project override", () => {
  const db = database();
  updateStoryboardReviewPolicy(db, "project-a", "account-a", { policy: "ai_auto" }, admin);

  const inherited = createVideoProject(db, validInput(), admin);
  const stricter = createVideoProject(db, validInput({ reviewPolicy: "manual", title: "Manual review" }), admin);
  assert.equal(inherited.reviewPolicySnapshot, "ai_auto");
  assert.equal(stricter.reviewPolicySnapshot, "manual");

  updateStoryboardReviewPolicy(db, "project-a", "account-a", { policy: "manual" }, admin);
  const before = db.videoProjects.length;
  expectStatus(() => createVideoProject(db, validInput({ reviewPolicy: "ai_auto" }), admin), 400);
  assert.equal(db.videoProjects.length, before);
});

test("fails closed instead of snapshotting an invalid persisted review policy", () => {
  const db = database();
  db.storyboardReviewPolicies.push({
    id: "invalid-policy",
    projectId: "project-a",
    platformAccountId: "account-a",
    policy: "no_review"
  });

  expectStatus(() => getStoryboardReviewPolicy(db, "project-a", "account-a"), 400);
  expectStatus(() => createVideoProject(db, validInput(), admin), 400);
  assert.equal(db.videoProjects.length, 0);
});

test("lists and gets video projects only inside their owning project with useful filters", () => {
  const db = database();
  const first = createVideoProject(db, validInput({ title: "First" }), admin);
  const second = createVideoProject(db, validInput({ title: "Second", status: "FAILED" }), admin);

  assert.deepEqual(getVideoProject(db, "project-a", first.id), first);
  assert.notStrictEqual(getVideoProject(db, "project-a", first.id), db.videoProjects[0]);
  assert.throws(() => getVideoProject(db, "project-b", first.id), /not found/i);
  assert.deepEqual(listVideoProjects(db, "project-a", { status: "FAILED" }), [second]);
  assert.deepEqual(listVideoProjects(db, "project-a", { platformAccountId: "account-a" }), [first, second]);
  assert.deepEqual(listVideoProjects(db, "project-b"), []);
});

test("returns defensive project, list, and policy DTOs that cannot mutate persisted records", () => {
  const db = database();
  const created = createVideoProject(db, validInput(), admin);
  created.title = "Caller changed create result";
  assert.equal(db.videoProjects[0].title, "A calm walk at dawn");

  const read = getVideoProject(db, "project-a", created.id);
  read.topic = "Caller changed read result";
  assert.equal(db.videoProjects[0].topic, "How changing light alters a familiar street");

  const listed = listVideoProjects(db, "project-a");
  listed[0].status = "CANCELLED";
  assert.equal(db.videoProjects[0].status, "DRAFT");

  const updated = updateVideoProject(
    db,
    "project-a",
    created.id,
    { title: "Saved update" },
    db.videoProjects[0].updatedAt,
    admin
  );
  updated.title = "Caller changed update result";
  assert.equal(db.videoProjects[0].title, "Saved update");

  const policy = updateStoryboardReviewPolicy(db, "project-a", "account-a", { policy: "ai_auto" }, admin);
  policy.policy = "manual";
  assert.equal(db.storyboardReviewPolicies[0].policy, "ai_auto");
  const readPolicy = getStoryboardReviewPolicy(db, "project-a", "account-a");
  readPolicy.policy = "manual";
  assert.equal(db.storyboardReviewPolicies[0].policy, "ai_auto");
});

test("fails closed when listing or reading video projects for a deleted consumer project", () => {
  const db = database();
  const item = createVideoProject(db, validInput(), admin);
  db.projects = db.projects.filter((project) => project.id !== "project-a");

  expectStatus(() => getVideoProject(db, "project-a", item.id), 400);
  expectStatus(() => listVideoProjects(db, "project-a"), 400);
});

test("patch validates status and optimistic concurrency while protecting identity, bindings, pointers, and history", () => {
  const db = database();
  const item = createVideoProject(db, validInput(), admin);
  const firstUpdatedAt = item.updatedAt;

  const updated = updateVideoProject(db, "project-a", item.id, {
    title: "Updated title",
    topic: "Updated topic",
    targetDurationSeconds: 180,
    status: "SCRIPT_GENERATING",
    id: "changed",
    projectId: "project-b",
    platformAccountId: "account-b",
    primaryCharacterId: "character-ungranted",
    currentScriptVersionId: "fake-version",
    storyboardId: "fake-storyboard",
    reviewPolicySnapshot: "ai_auto",
    scriptVersions: [{ id: "injected" }]
  }, firstUpdatedAt, admin);

  assert.equal(updated.title, "Updated title");
  assert.equal(updated.topic, "Updated topic");
  assert.equal(updated.targetDurationSeconds, 180);
  assert.equal(updated.status, "SCRIPT_GENERATING");
  assert.equal(updated.id, item.id);
  assert.equal(updated.projectId, "project-a");
  assert.equal(updated.platformAccountId, "account-a");
  assert.equal(updated.primaryCharacterId, "character-owned");
  assert.equal(updated.currentScriptVersionId, null);
  assert.equal(updated.storyboardId, null);
  assert.equal(updated.reviewPolicySnapshot, "manual");
  assert.equal(updated.scriptVersions, undefined);
  assert.notEqual(updated.updatedAt, firstUpdatedAt);

  const beforeConflict = structuredClone(db.videoProjects[0]);
  expectStatus(() => updateVideoProject(db, "project-a", item.id, { title: "Stale" }, firstUpdatedAt, admin), 409);
  assert.deepEqual(db.videoProjects[0], beforeConflict);
  expectStatus(() => updateVideoProject(db, "project-a", item.id, { status: "UNKNOWN" }, updated.updatedAt, admin), 400);
  assert.deepEqual(db.videoProjects[0], beforeConflict);
});

test("script versions stay immutable and rollback of V1 after V2 creates increasing V3", () => {
  const db = database();
  const videoProject = createVideoProject(db, validInput(), admin);
  const ctx = context(videoProject);

  const v1 = createScriptVersion(db, ctx, {
    expectedCurrentVersionId: null,
    paragraphs: [{ text: "Opening" }],
    narration: "First narration",
    expectedDurationSeconds: 60,
    id: "caller-id",
    version: 99,
    videoProjectId: "caller-project"
  }, admin);
  const v1Snapshot = structuredClone(v1);
  assert.equal(v1.version, 1);
  assert.equal(v1.videoProjectId, videoProject.id);
  assert.equal(v1.sourceVersionId, null);
  assert.equal(videoProject.currentScriptVersionId, null);

  const confirmedV1 = confirmScriptVersion(db, ctx, v1.id, null, admin);
  assert.deepEqual(confirmedV1, v1);
  assert.notStrictEqual(confirmedV1, v1);
  assert.equal(db.videoProjects[0].currentScriptVersionId, v1.id);
  assert.equal(db.videoProjects[0].status, "SCRIPT_READY");

  const v2 = createScriptVersion(db, ctx, {
    expectedCurrentVersionId: v1.id,
    paragraphs: [{ text: "Revised opening" }],
    narration: "Second narration",
    expectedDurationSeconds: 58
  }, admin);
  assert.equal(v2.version, 2);
  assert.deepEqual(v1, v1Snapshot);
  const confirmedV2 = confirmScriptVersion(db, ctx, v2.id, v1.id, admin);
  assert.deepEqual(confirmedV2, v2);
  assert.notStrictEqual(confirmedV2, v2);
  const v2Snapshot = structuredClone(v2);

  const v3 = confirmScriptVersion(db, ctx, v1.id, v2.id, admin);
  assert.equal(v3.version, 3);
  assert.equal(v3.sourceVersionId, v1.id);
  assert.deepEqual(v3.paragraphs, v1.paragraphs);
  assert.equal(v3.narration, v1.narration);
  assert.equal(db.videoProjects[0].currentScriptVersionId, v3.id);
  assert.deepEqual(v1, v1Snapshot);
  assert.deepEqual(v2, v2Snapshot);
  assert.deepEqual(db.scriptVersions.map((item) => item.version), [1, 2, 3]);
});

test("returns defensive script-version DTOs whose nested edits cannot rewrite immutable history", () => {
  const db = database();
  const videoProject = createVideoProject(db, validInput(), admin);
  const ctx = context(videoProject);
  const v1 = createScriptVersion(db, ctx, {
    expectedCurrentVersionId: null,
    narration: "Persisted V1",
    paragraphs: [{ text: "Persisted paragraph" }]
  }, admin);

  assert.notStrictEqual(v1, db.scriptVersions[0]);
  v1.narration = "Caller rewrite";
  v1.paragraphs[0].text = "Caller nested rewrite";
  assert.equal(db.scriptVersions[0].narration, "Persisted V1");
  assert.equal(db.scriptVersions[0].paragraphs[0].text, "Persisted paragraph");

  const confirmed = confirmScriptVersion(db, ctx, v1.id, null, admin);
  assert.notStrictEqual(confirmed, db.scriptVersions[0]);
  confirmed.paragraphs[0].text = "Caller confirmed rewrite";
  assert.equal(db.scriptVersions[0].paragraphs[0].text, "Persisted paragraph");
});

test("script creation and confirmation reject stale pointers without partial mutation", () => {
  const db = database();
  const videoProject = createVideoProject(db, validInput(), admin);
  const ctx = context(videoProject);
  const v1 = createScriptVersion(db, ctx, { expectedCurrentVersionId: null, narration: "V1" }, admin);
  confirmScriptVersion(db, ctx, v1.id, null, admin);

  const versionsBefore = structuredClone(db.scriptVersions);
  const projectBefore = structuredClone(db.videoProjects[0]);
  expectStatus(() => createScriptVersion(db, ctx, {
    expectedCurrentVersionId: null,
    narration: "Stale draft"
  }, admin), 409);
  expectStatus(() => confirmScriptVersion(db, ctx, v1.id, null, admin), 409);
  assert.deepEqual(db.scriptVersions, versionsBefore);
  assert.deepEqual(db.videoProjects[0], projectBefore);
});

test("every project and script mutation revalidates live account, grant, character, and project state", () => {
  {
    const db = database();
    const item = createVideoProject(db, validInput(), admin);
    db.platformAccounts.find((account) => account.id === "account-a").status = "inactive";
    const before = structuredClone({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions });
    assert.throws(() => updateVideoProject(db, "project-a", item.id, { title: "Blocked" }, item.updatedAt, admin));
    assert.deepEqual({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions }, before);
  }

  {
    const db = database();
    const item = createVideoProject(db, validInput({ primaryCharacterId: "character-granted" }), admin);
    db.characterGrants[0].status = "revoked";
    const before = structuredClone({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions });
    assert.throws(() => createScriptVersion(db, context(item), {
      expectedCurrentVersionId: null,
      narration: "Blocked"
    }, admin));
    assert.deepEqual({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions }, before);
  }

  {
    const db = database();
    const item = createVideoProject(db, validInput(), admin);
    const version = createScriptVersion(db, context(item), { expectedCurrentVersionId: null, narration: "V1" }, admin);
    db.characters.find((character) => character.id === "character-owned").status = "inactive";
    const before = structuredClone({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions });
    assert.throws(() => confirmScriptVersion(db, context(item), version.id, null, admin));
    assert.deepEqual({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions }, before);
  }

  {
    const db = database();
    const item = createVideoProject(db, validInput(), admin);
    db.projects = db.projects.filter((project) => project.id !== "project-a");
    const before = structuredClone({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions });
    assert.throws(() => updateVideoProject(db, "project-a", item.id, { title: "Blocked" }, item.updatedAt, admin));
    assert.deepEqual({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions }, before);
  }
});

test("expired granted-character access blocks every M3 read and mutation without partial writes", () => {
  const db = database();
  const item = createVideoProject(db, validInput({ primaryCharacterId: "character-granted" }), admin);
  const version = createScriptVersion(db, context(item), {
    expectedCurrentVersionId: null,
    narration: "Before expiry"
  }, admin);
  db.characterGrants[0].expiresAt = "2000-01-01T00:00:00.000Z";
  const before = structuredClone({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions });

  for (const run of [
    () => getVideoProject(db, "project-a", item.id),
    () => listVideoProjects(db, "project-a"),
    () => updateVideoProject(db, "project-a", item.id, { title: "Blocked" }, item.updatedAt, admin),
    () => createScriptVersion(db, context(item), { expectedCurrentVersionId: null, narration: "Blocked" }, admin),
    () => confirmScriptVersion(db, context(item), version.id, null, admin)
  ]) expectStatus(run, 400);

  assert.deepEqual({ videoProjects: db.videoProjects, scriptVersions: db.scriptVersions }, before);
});
