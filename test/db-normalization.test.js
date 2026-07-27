const test = require("node:test");
const assert = require("node:assert/strict");
const { defaultDatabase, normalizeDatabase } = require("../server/db");
const { migrateDatabase } = require("../server/migrate");

test("default database includes M1 account, AI, and M2 character collections", () => {
  const db = defaultDatabase();

  for (const key of [
    "platformAccounts", "projectAiConfigs", "accountAiConfigs", "aiExecutionLogs",
    "characters", "characterPromptVersions", "characterReferences", "characterGrants", "characterUsageLogs"
  ]) {
    assert.deepEqual(db[key], []);
  }
});

test("normalization adds missing M1 account and AI collections", () => {
  const db = { settings: {}, projects: [] };

  assert.strictEqual(normalizeDatabase(db), db);
  for (const key of ["platformAccounts", "projectAiConfigs", "accountAiConfigs", "aiExecutionLogs"]) {
    assert.deepEqual(db[key], []);
  }
});

test("normalization adds M1 collections without replacing existing arrays", () => {
  const platformAccounts = [{ id: "account_1" }];
  const projectAiConfigs = [{ id: "project_ai_1" }];
  const accountAiConfigs = [{ id: "account_ai_1" }];
  const aiExecutionLogs = [{ id: "log_1" }];
  const db = {
    settings: {},
    projects: [],
    platformAccounts,
    projectAiConfigs,
    accountAiConfigs,
    aiExecutionLogs
  };

  assert.strictEqual(normalizeDatabase(db), db);
  assert.strictEqual(db.platformAccounts, platformAccounts);
  assert.strictEqual(db.projectAiConfigs, projectAiConfigs);
  assert.strictEqual(db.accountAiConfigs, accountAiConfigs);
  assert.strictEqual(db.aiExecutionLogs, aiExecutionLogs);
});

test("normalization adds M2 character collections without replacing existing arrays", () => {
  const characters = [{ id: "character_1" }];
  const characterPromptVersions = [{ id: "version_1" }];
  const characterReferences = [{ id: "reference_1" }];
  const characterGrants = [{ id: "grant_1" }];
  const characterUsageLogs = [{ id: "usage_1" }];
  const db = {
    settings: {},
    projects: [],
    characters,
    characterPromptVersions,
    characterReferences,
    characterGrants,
    characterUsageLogs
  };

  assert.strictEqual(normalizeDatabase(db), db);
  assert.strictEqual(db.characters, characters);
  assert.strictEqual(db.characterPromptVersions, characterPromptVersions);
  assert.strictEqual(db.characterReferences, characterReferences);
  assert.strictEqual(db.characterGrants, characterGrants);
  assert.strictEqual(db.characterUsageLogs, characterUsageLogs);

  const legacy = { settings: {}, projects: [] };
  normalizeDatabase(legacy);
  for (const key of ["characters", "characterPromptVersions", "characterReferences", "characterGrants", "characterUsageLogs"]) {
    assert.deepEqual(legacy[key], []);
  }
});

test("M1 migration is idempotent, backfills legacy accounts, and preserves unrelated data", () => {
  const untouched = {
    contentItems: [{ id: "content_1", title: "existing", nested: { value: 7 } }],
    modelRoutes: [{ id: "route_1", taskType: "copy", modelName: "legacy-model", status: "enabled" }],
    auditLogs: [{ id: "audit_1", detail: { existing: true } }]
  };
  const db = {
    meta: { version: 1 }, settings: {}, projects: [{ id: "project_1" }],
    ...structuredClone(untouched),
    platformAccounts: [], projectAiConfigs: [], accountAiConfigs: [], aiExecutionLogs: [],
    workflows: [{
      id: "workflow_1", projectId: "project_1",
      platformAccounts: [{ platform: "douyin", accountName: "Account A", contentType: "short-video" }]
    }]
  };

  const first = migrateDatabase(db);
  const second = migrateDatabase(db);

  assert.deepEqual(first, { createdAccounts: 1, backfilledReferences: 1 });
  assert.deepEqual(second, { createdAccounts: 0, backfilledReferences: 0 });
  assert.equal(db.platformAccounts.length, 1);
  assert.equal(db.workflows[0].platformAccounts[0].accountId, db.platformAccounts[0].id);
  assert.deepEqual(
    { contentItems: db.contentItems, modelRoutes: db.modelRoutes, auditLogs: db.auditLogs },
    untouched
  );
});
