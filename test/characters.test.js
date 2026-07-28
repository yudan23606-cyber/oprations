const test = require("node:test");
const assert = require("node:assert/strict");

const {
  listOwnedCharacters,
  getOwnedCharacter,
  createCharacter,
  updateCharacter,
  createPromptVersion,
  rollbackPromptVersion
} = require("../server/characters");

function database() {
  return {
    projects: [{ id: "p1", ownerId: "u1" }, { id: "p2", ownerId: "u9" }],
    projectMembers: [{ projectId: "p1", userId: "u1", role: "项目负责人", permissions: ["project:admin"] }],
    platformAccounts: [
      { id: "a1", projectId: "p1", status: "active" },
      { id: "a2", projectId: "p1", status: "active" },
      { id: "b1", projectId: "p2", status: "active" },
      { id: "inactive", projectId: "p1", status: "inactive" }
    ],
    characters: [],
    characterPromptVersions: []
  };
}

function create(db, overrides = {}) {
  return createCharacter(db, {
    projectId: "p1",
    ownerAccountId: "a1",
    name: "阿杰",
    type: "真人IP",
    prompt: "V1",
    ...overrides
  }, { id: "u1" });
}

test("creates an account-owned character with Prompt V1", () => {
  const db = {
    projects: [{ id: "p1", ownerId: "u1" }],
    projectMembers: [{ projectId: "p1", userId: "u1", role: "项目负责人", permissions: ["project:admin"] }],
    platformAccounts: [{ id: "a1", projectId: "p1", status: "active" }],
    characters: [],
    characterPromptVersions: []
  };

  const character = createCharacter(db, {
    projectId: "p1",
    ownerAccountId: "a1",
    name: "阿杰",
    type: "真人IP",
    prompt: "你是阿杰。",
    visualIdentity: { appearance: "年轻白领" },
    voiceConfig: { style: "自然" },
    prohibitedExpressions: ["保证"],
    knowledgeRules: ["不得虚构"]
  }, { id: "u1" });

  assert.equal(character.ownerAccountId, "a1");
  assert.equal(character.currentPromptVersionId, db.characterPromptVersions[0].id);
  assert.equal(db.characterPromptVersions[0].version, 1);
  assert.equal(db.characterPromptVersions[0].prompt, "你是阿杰。");
  assert.deepEqual(character.visualIdentity, { appearance: "年轻白领" });
  assert.deepEqual(character.voiceConfig, { style: "自然" });
  assert.deepEqual(character.prohibitedExpressions, ["保证"]);
  assert.deepEqual(character.knowledgeRules, ["不得虚构"]);
});

test("requires an active owner account in the character project", () => {
  const db = database();

  assert.throws(() => create(db, { ownerAccountId: "inactive" }), /owner account/i);
  assert.throws(() => create(db, { ownerAccountId: "b1" }), /owner account/i);
  assert.throws(() => create(db, { ownerAccountId: "missing" }), /owner account/i);
  assert.equal(db.characters.length, 0);
  assert.equal(db.characterPromptVersions.length, 0);
});

test("rejects an invalid initial prompt without leaving an orphaned character", () => {
  const db = database();

  assert.throws(() => create(db, { prompt: "  " }), /prompt/i);

  assert.equal(db.characters.length, 0);
  assert.equal(db.characterPromptVersions.length, 0);
});

test("allows one account to own multiple characters and filters owned listings", () => {
  const db = database();
  const first = create(db, { name: "阿杰" });
  const second = create(db, { name: "小林" });
  const other = create(db, { ownerAccountId: "a2", name: "小周" });

  assert.deepEqual(listOwnedCharacters(db, "p1", "a1"), [first, second]);
  assert.deepEqual(listOwnedCharacters(db, "p1"), [first, second, other]);
  assert.strictEqual(getOwnedCharacter(db, "p1", second.id), second);
});

test("rejects cross-project character updates and deactivates without deleting", () => {
  const db = database();
  const character = create(db);

  assert.throws(() => updateCharacter(db, "p2", character.id, { name: "越权" }, { id: "u1" }), /not found/i);
  const updated = updateCharacter(db, "p1", character.id, { status: "inactive" }, { id: "u1" });

  assert.equal(updated.status, "inactive");
  assert.equal(db.characters.length, 1);
  assert.strictEqual(db.characters[0], character);
});

test("normalizes supported localized character statuses and rejects unknown values", () => {
  const db = database();
  const actor = { id: "u1" };
  const stopped = createCharacter(db, {
    projectId: "p1", ownerAccountId: "a1", name: "Stopped", type: "creator",
    prompt: "Prompt", status: "已停用"
  }, actor);
  assert.equal(stopped.status, "inactive");
  assert.throws(() => createCharacter(db, {
    projectId: "p1", ownerAccountId: "a1", name: "Invalid", type: "creator",
    prompt: "Prompt", status: "mystery"
  }, actor), /status/i);
  assert.throws(() => updateCharacter(db, "p1", stopped.id, { status: "mystery" }, actor), /status/i);
  assert.equal(updateCharacter(db, "p1", stopped.id, { status: "启用" }, actor).status, "active");
});

test("ordinary patches cannot change character ownership or prompt-version pointers", () => {
  const db = database();
  const character = create(db);
  const originalId = character.id;
  const originalVersionId = character.currentPromptVersionId;

  const updated = updateCharacter(db, "p1", character.id, {
    id: "replacement",
    projectId: "p2",
    ownerAccountId: "a2",
    currentPromptVersionId: "other-version",
    sourceVersionId: "other-version",
    prompt: "Changed without version",
    visualIdentity: { hair: "短发" },
    prohibitedExpressions: ["夸张"],
    knowledgeRules: ["不得承诺"]
  }, { id: "u1" });

  assert.equal(updated.id, originalId);
  assert.equal(updated.projectId, "p1");
  assert.equal(updated.ownerAccountId, "a1");
  assert.equal(updated.currentPromptVersionId, originalVersionId);
  assert.equal(db.characterPromptVersions[0].prompt, "V1");
  assert.deepEqual(updated.visualIdentity, { hair: "短发" });
  assert.deepEqual(updated.prohibitedExpressions, ["夸张"]);
  assert.deepEqual(updated.knowledgeRules, ["不得承诺"]);
});

test("deeply clones structured configuration on character creation", () => {
  const db = database();
  const visualIdentity = { appearance: { hair: "black" } };
  const voiceConfig = { style: { energy: "calm" } };
  const prohibitedExpressions = [{ phrase: "exaggerate" }];
  const knowledgeRules = [{ topic: { name: "interviews" } }];

  const character = create(db, { visualIdentity, voiceConfig, prohibitedExpressions, knowledgeRules });
  visualIdentity.appearance.hair = "red";
  voiceConfig.style.energy = "loud";
  prohibitedExpressions[0].phrase = "promise";
  knowledgeRules[0].topic.name = "sales";

  assert.equal(character.visualIdentity.appearance.hair, "black");
  assert.equal(character.voiceConfig.style.energy, "calm");
  assert.equal(character.prohibitedExpressions[0].phrase, "exaggerate");
  assert.equal(character.knowledgeRules[0].topic.name, "interviews");
});

test("deeply clones structured configuration on character update", () => {
  const db = database();
  const character = create(db);
  const visualIdentity = { appearance: { hair: "black" } };
  const knowledgeRules = [{ topic: { name: "interviews" } }];

  updateCharacter(db, "p1", character.id, { visualIdentity, knowledgeRules }, { id: "u1" });
  visualIdentity.appearance.hair = "red";
  knowledgeRules[0].topic.name = "sales";

  assert.equal(character.visualIdentity.appearance.hair, "black");
  assert.equal(character.knowledgeRules[0].topic.name, "interviews");
});

test("creates immutable incrementing prompt versions and rejects stale writes", () => {
  const db = database();
  const character = create(db);
  const v1 = db.characterPromptVersions[0];
  const v2 = createPromptVersion(db, "p1", character.id, {
    prompt: "V2",
    changeSummary: "更新表达",
    expectedCurrentVersionId: v1.id
  }, { id: "u1" });

  assert.equal(v2.version, 2);
  assert.equal(v1.prompt, "V1");
  assert.equal(character.currentPromptVersionId, v2.id);
  assert.throws(() => createPromptVersion(db, "p1", character.id, {
    prompt: "stale",
    expectedCurrentVersionId: v1.id
  }, { id: "u1" }), (error) => error.statusCode === 409);
  assert.equal(db.characterPromptVersions.length, 2);
});

test("rolls Prompt V1 back after V2 by creating V3", () => {
  const db = database();
  const character = create(db);
  const v1 = db.characterPromptVersions[0];
  const v2 = createPromptVersion(db, "p1", character.id, {
    prompt: "V2",
    expectedCurrentVersionId: v1.id
  }, { id: "u1" });

  const v3 = rollbackPromptVersion(db, "p1", character.id, v1.id, v2.id, { id: "u1" });

  assert.equal(v3.version, 3);
  assert.equal(v3.prompt, "V1");
  assert.equal(v3.sourceVersionId, v1.id);
  assert.equal(v1.prompt, "V1");
  assert.equal(v2.prompt, "V2");
  assert.equal(character.currentPromptVersionId, v3.id);
});
