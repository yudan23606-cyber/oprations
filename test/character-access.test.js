const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createCharacter,
  updateCharacter,
  createPromptVersion,
  rollbackPromptVersion
} = require("../server/characters");
const {
  createCharacterGrant,
  updateCharacterGrant,
  listCharacterGrants,
  listAvailableCharacters,
  resolveCharacterAccess
} = require("../server/characterAccess");

const owner = { id: "owner-user" };
const projectAdmin = { id: "project-admin" };
const ordinaryMember = { id: "ordinary-member" };
const readOnlyMember = { id: "read-only-member" };
const consumer = { id: "consumer-user" };

function database() {
  return {
    projects: [
      { id: "owner-project", ownerId: owner.id },
      { id: "consumer-project", ownerId: consumer.id },
      { id: "third-project", ownerId: "third-owner" }
    ],
    projectMembers: [
      { projectId: "owner-project", userId: owner.id, role: "operator", permissions: [] },
      { projectId: "owner-project", userId: projectAdmin.id, role: "operator", permissions: ["project:admin"] },
      { projectId: "owner-project", userId: ordinaryMember.id, role: "operator", permissions: [] },
      { projectId: "owner-project", userId: readOnlyMember.id, role: "viewer", permissions: ["character:read"] },
      { projectId: "consumer-project", userId: consumer.id, role: "operator", permissions: [] }
    ],
    platformAccounts: [
      { id: "owner-account", projectId: "owner-project", status: "active", accountName: "Owner" },
      { id: "owner-account-2", projectId: "owner-project", status: "active", accountName: "Owner 2" },
      { id: "consumer-account", projectId: "consumer-project", status: "active", accountName: "Consumer" },
      { id: "consumer-account-2", projectId: "consumer-project", status: "active", accountName: "Consumer 2" },
      { id: "consumer-inactive", projectId: "consumer-project", status: "inactive", accountName: "Inactive" },
      { id: "third-account", projectId: "third-project", status: "active", accountName: "Third" }
    ],
    characters: [],
    characterPromptVersions: [],
    characterGrants: []
  };
}

function create(db, patch = {}) {
  return createCharacter(db, {
    projectId: "owner-project",
    ownerAccountId: "owner-account",
    name: "Character A",
    type: "creator",
    prompt: "Stay helpful.",
    ...patch
  }, owner);
}

function context(character, patch = {}) {
  return {
    characterId: character.id,
    consumerProjectId: "consumer-project",
    consumerAccountId: "consumer-account",
    ...patch
  };
}

function expectsInvalidUse(run) {
  assert.throws(run, (error) => error.statusCode === 400);
}

function expectsNotFound(run) {
  assert.throws(run, (error) => error.statusCode === 404 && /not found/i.test(error.message));
}

test("creates owner-authorized grants only for existing target-project accounts and deduplicates restrictions", () => {
  const db = database();
  const character = create(db);

  assert.throws(() => createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "missing-project"
  }, owner), /target project/i);
  assert.throws(() => createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    allowedAccountIds: ["third-account"]
  }, owner), /allowed account/i);
  assert.throws(() => createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project"
  }, consumer), /owner/i);

  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    allowedAccountIds: ["consumer-account", "consumer-account", "consumer-account-2"]
  }, owner);

  assert.deepEqual(grant.allowedAccountIds, ["consumer-account", "consumer-account-2"]);
  assert.equal(grant.status, "active");
  assert.deepEqual(listCharacterGrants(db, "owner-project", character.id), [grant]);
});

test("rejects grant windows whose expiry is not later than their start", () => {
  const db = database();
  const character = create(db);
  for (const expiresAt of ["2030-01-01T11:59:59.000Z", "2030-01-01T12:00:00.000Z"]) {
    assert.throws(() => createCharacterGrant(db, "owner-project", character.id, {
      targetProjectId: "consumer-project",
      startsAt: "2030-01-01T12:00:00.000Z",
      expiresAt
    }, owner), (error) => error.statusCode === 400 && /later than startsAt/.test(error.message));
  }
  assert.equal(db.characterGrants.length, 0);
});

test("updates and revokes grants only through the owning project authority", () => {
  const db = database();
  const character = create(db);
  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project"
  }, owner);

  assert.throws(() => updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    allowedAccountIds: ["consumer-account"]
  }, consumer), /owner/i);

  const revoked = updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    status: "revoked"
  }, owner);
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.revokedBy, owner.id);
  assert.ok(revoked.revokedAt);
});

test("validates the effective merged grant window on partial updates and permits clearing expiry", () => {
  const db = database();
  const character = create(db);
  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    startsAt: "2030-01-01T12:00:00.000Z",
    expiresAt: "2030-01-02T12:00:00.000Z"
  }, owner);

  assert.throws(() => updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    startsAt: "2030-01-02T12:00:00.000Z"
  }, owner), (error) => error.statusCode === 400 && /later than startsAt/.test(error.message));
  assert.throws(() => updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    expiresAt: "2030-01-01T12:00:00.000Z"
  }, owner), (error) => error.statusCode === 400 && /later than startsAt/.test(error.message));
  assert.equal(grant.startsAt, "2030-01-01T12:00:00.000Z");
  assert.equal(grant.expiresAt, "2030-01-02T12:00:00.000Z");

  const cleared = updateCharacterGrant(db, "owner-project", character.id, grant.id, { expiresAt: null }, owner);
  assert.equal(cleared.expiresAt, null);
  assert.equal(cleared.startsAt, "2030-01-01T12:00:00.000Z");
  const openWindow = updateCharacterGrant(db, "owner-project", character.id, grant.id, { startsAt: null }, owner);
  assert.equal(openWindow.startsAt, null);
  assert.equal(openWindow.expiresAt, null);
});

test("fails closed when owner project membership data is unavailable", () => {
  const db = database();
  delete db.projectMembers;

  assert.throws(() => create(db), /authority/i);
  assert.equal(db.characters.length, 0);
});

test("allows only the project owner or project admin to mutate characters and grants", () => {
  const db = database();
  const character = create(db);
  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project"
  }, owner);
  const firstVersion = db.characterPromptVersions[0];

  assert.doesNotThrow(() => updateCharacter(db, "owner-project", character.id, { name: "Owner changed" }, owner));
  assert.doesNotThrow(() => updateCharacter(db, "owner-project", character.id, { name: "Admin changed" }, projectAdmin));
  assert.doesNotThrow(() => createPromptVersion(db, "owner-project", character.id, {
    prompt: "Admin version",
    expectedCurrentVersionId: firstVersion.id
  }, projectAdmin));
  assert.doesNotThrow(() => updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    allowedAccountIds: ["consumer-account"]
  }, projectAdmin));

  for (const actor of [ordinaryMember, readOnlyMember, consumer]) {
    assert.throws(() => updateCharacter(db, "owner-project", character.id, { name: "Denied" }, actor), /authority/i);
    assert.throws(() => updateCharacterGrant(db, "owner-project", character.id, grant.id, {
      status: "revoked"
    }, actor), /authority/i);
  }
});

test("keeps target-account restrictions safe when a grant changes projects", () => {
  const db = database();
  const character = create(db);
  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    allowedAccountIds: ["consumer-account"]
  }, owner);

  assert.throws(() => updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    targetProjectId: "third-project"
  }, owner), /allowed account/i);
  assert.equal(grant.targetProjectId, "consumer-project");
  assert.deepEqual(grant.allowedAccountIds, ["consumer-account"]);

  const moved = updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    targetProjectId: "third-project",
    allowedAccountIds: ["third-account"]
  }, owner);
  assert.equal(moved.targetProjectId, "third-project");
  assert.deepEqual(moved.allowedAccountIds, ["third-account"]);

  const unrestricted = updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    allowedAccountIds: []
  }, owner);
  assert.deepEqual(unrestricted.allowedAccountIds, []);
});

test("a granted-project member cannot edit, version, roll back, or regrant the owner character", () => {
  const db = database();
  const character = create(db);
  const version = db.characterPromptVersions[0];
  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project"
  }, owner);

  assert.throws(() => updateCharacter(db, "owner-project", character.id, { name: "Changed" }, consumer), /authority/i);
  assert.throws(() => createPromptVersion(db, "owner-project", character.id, {
    prompt: "Changed",
    expectedCurrentVersionId: version.id
  }, consumer), /authority/i);
  assert.throws(() => rollbackPromptVersion(db, "owner-project", character.id, version.id, version.id, consumer), /authority/i);
  assert.throws(() => updateCharacterGrant(db, "owner-project", character.id, grant.id, {
    status: "revoked"
  }, consumer), /authority/i);
});

test("resolves owned and granted characters while exposing only access-safe records", () => {
  const db = database();
  const character = create(db);
  createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project"
  }, owner);

  const granted = resolveCharacterAccess(db, context(character));
  assert.equal(granted.source, "granted");
  assert.equal(granted.character.id, character.id);
  assert.equal(granted.promptVersion.prompt, "Stay helpful.");
  assert.equal(granted.ownerAccount.id, "owner-account");
  assert.equal(granted.consumerAccount.id, "consumer-account");
  assert.equal(granted.character.projectId, undefined);
  assert.equal(granted.ownerAccount.projectId, undefined);

  const owned = resolveCharacterAccess(db, context(character, {
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account"
  }));
  assert.equal(owned.source, "owned");
  assert.equal(owned.grant, null);

  const available = listAvailableCharacters(db, "consumer-project", "consumer-account");
  assert.equal(available.length, 1);
  assert.equal(available[0].source, "granted");
});

test("same-project peers require grants while the exact owner account is never grant-gated", () => {
  const db = database();
  const character = create(db);
  expectsNotFound(() => resolveCharacterAccess(db, {
    characterId: character.id,
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account-2"
  }));
  assert.equal(resolveCharacterAccess(db, {
    characterId: character.id,
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account"
  }).source, "owned");

  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "owner-project",
    allowedAccountIds: ["owner-account-2"]
  }, owner);
  const peer = resolveCharacterAccess(db, {
    characterId: character.id,
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account-2"
  });
  assert.equal(peer.source, "granted");
  assert.equal(peer.grant.id, grant.id);
  const ownerAccess = resolveCharacterAccess(db, {
    characterId: character.id,
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account"
  });
  assert.equal(ownerAccess.source, "owned");
  assert.equal(ownerAccess.grant, null);

  updateCharacterGrant(db, "owner-project", character.id, grant.id, { status: "revoked" }, owner);
  expectsInvalidUse(() => resolveCharacterAccess(db, {
    characterId: character.id,
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account-2"
  }));
  assert.equal(resolveCharacterAccess(db, {
    characterId: character.id,
    consumerProjectId: "owner-project",
    consumerAccountId: "owner-account"
  }).source, "owned");
});

test("fails closed when either side of character access has no live project", () => {
  const db = database();
  const character = create(db);
  createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    allowedAccountIds: ["consumer-account"]
  }, owner);

  db.projects = db.projects.filter((project) => project.id !== "owner-project");
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character)));

  db.projects.push({ id: "owner-project", ownerId: owner.id });
  db.projects = db.projects.filter((project) => project.id !== "consumer-project");
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character)));
});

test("treats a grant as expired at the exact expiry instant", () => {
  const db = database();
  const character = create(db);
  createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    allowedAccountIds: ["consumer-account"],
    expiresAt: "2030-01-01T12:00:00.000Z"
  }, owner);

  expectsInvalidUse(() => resolveCharacterAccess(db, context(character, {
    now: "2030-01-01T12:00:00.000Z"
  })));
});

test("rejects a current prompt pointer that belongs to another character", () => {
  const db = database();
  const character = create(db);
  const otherCharacter = create(db, { name: "Character B" });
  createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project"
  }, owner);
  character.currentPromptVersionId = otherCharacter.currentPromptVersionId;

  expectsInvalidUse(() => resolveCharacterAccess(db, context(character)));
});

test("enforces account restrictions and uses invalid-use or not-found semantics for the access matrix", () => {
  const db = database();
  const character = create(db);
  const grant = createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    allowedAccountIds: ["consumer-account"]
  }, owner);

  expectsInvalidUse(() => resolveCharacterAccess(db, context(character, { consumerAccountId: "consumer-account-2" })));
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character, { consumerAccountId: "consumer-inactive" })));
  expectsNotFound(() => resolveCharacterAccess(db, context(character, {
    consumerProjectId: "third-project",
    consumerAccountId: "third-account"
  })));

  db.platformAccounts.find((account) => account.id === "owner-account").status = "inactive";
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character)));
  db.platformAccounts.find((account) => account.id === "owner-account").status = "active";

  character.status = "inactive";
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character)));
  character.status = "active";

  grant.startsAt = "2030-01-01T00:00:00.000Z";
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character, { now: "2029-01-01T00:00:00.000Z" })));
  grant.startsAt = null;
  grant.expiresAt = "2020-01-01T00:00:00.000Z";
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character, { now: "2021-01-01T00:00:00.000Z" })));
  grant.expiresAt = null;
  grant.status = "revoked";
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character)));
  grant.status = "active";
  grant.revokedAt = "2025-01-01T00:00:00.000Z";
  expectsInvalidUse(() => resolveCharacterAccess(db, context(character)));
});
