const test = require("node:test");
const assert = require("node:assert/strict");
const { defaultDatabase, normalizeDatabase } = require("../server/db");

test("default database includes M1 account and AI collections", () => {
  const db = defaultDatabase();

  for (const key of ["platformAccounts", "projectAiConfigs", "accountAiConfigs", "aiExecutionLogs"]) {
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
