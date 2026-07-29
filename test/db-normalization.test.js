const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { defaultDatabase, normalizeDatabase } = require("../server/db");
const { migrateDatabase } = require("../server/migrate");
const { createTempDataDir } = require("./helpers/temp-db");

const M2_COLLECTIONS = [
  "characters", "characterPromptVersions", "characterReferences", "characterGrants", "characterUsageLogs",
  "characterReferenceCleanupTasks"
];

const M3_COLLECTIONS = [
  "videoProjects", "scriptVersions", "storyboards", "shots", "shotVersions", "assetCandidates",
  "storyboardReviews", "storyboardReviewPolicies"
];

test("default database includes M1 account, AI, and M2 character collections", () => {
  const db = defaultDatabase();

  for (const key of [
    "platformAccounts", "projectAiConfigs", "accountAiConfigs", "aiExecutionLogs",
    "characters", "characterPromptVersions", "characterReferences", "characterGrants", "characterUsageLogs",
    "characterReferenceCleanupTasks"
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
  const characterReferenceCleanupTasks = [{ id: "cleanup_1" }];
  const db = {
    settings: {},
    projects: [],
    characters,
    characterPromptVersions,
    characterReferences,
    characterGrants,
    characterUsageLogs,
    characterReferenceCleanupTasks
  };

  assert.strictEqual(normalizeDatabase(db), db);
  assert.strictEqual(db.characters, characters);
  assert.strictEqual(db.characterPromptVersions, characterPromptVersions);
  assert.strictEqual(db.characterReferences, characterReferences);
  assert.strictEqual(db.characterGrants, characterGrants);
  assert.strictEqual(db.characterUsageLogs, characterUsageLogs);
  assert.strictEqual(db.characterReferenceCleanupTasks, characterReferenceCleanupTasks);

  const legacy = { settings: {}, projects: [] };
  normalizeDatabase(legacy);
  for (const key of [
    "characters", "characterPromptVersions", "characterReferences", "characterGrants", "characterUsageLogs",
    "characterReferenceCleanupTasks"
  ]) {
    assert.deepEqual(legacy[key], []);
  }
});

test("normalization adds M3 storyboard collections without replacing existing arrays", () => {
  const existing = Object.fromEntries(M3_COLLECTIONS.map((key) => [key, [{ id: `${key}_1` }]]));
  const db = { settings: {}, projects: [], ...existing };

  assert.strictEqual(normalizeDatabase(db), db);
  for (const key of M3_COLLECTIONS) assert.strictEqual(db[key], existing[key]);

  const legacy = { settings: {}, projects: [] };
  normalizeDatabase(legacy);
  for (const key of M3_COLLECTIONS) assert.deepEqual(legacy[key], []);
});

test("reference cleanup counter normalization and migration are idempotent", () => {
  const cases = [
    { id: "string", status: "pending", attempts: "not-a-number", maxAttempts: "bad" },
    { id: "nan", status: "pending", attempts: Number.NaN, maxAttempts: Number.NaN },
    { id: "negative", status: "pending", attempts: -1, maxAttempts: -2 },
    { id: "fraction", status: "pending", attempts: 1.5, maxAttempts: 1.5 },
    { id: "huge", status: "pending", attempts: Number.MAX_SAFE_INTEGER, maxAttempts: Number.MAX_SAFE_INTEGER }
  ];
  const expected = [
    { id: "string", status: "pending", attempts: 0, maxAttempts: 5 },
    { id: "nan", status: "pending", attempts: 0, maxAttempts: 5 },
    { id: "negative", status: "pending", attempts: 0, maxAttempts: 5 },
    { id: "fraction", status: "pending", attempts: 0, maxAttempts: 5 },
    { id: "huge", status: "failed", attempts: 5, maxAttempts: 5 }
  ];

  const normalizedDb = defaultDatabase();
  const originalArray = structuredClone(cases);
  normalizedDb.characterReferenceCleanupTasks = originalArray;
  normalizeDatabase(normalizedDb);
  assert.strictEqual(normalizedDb.characterReferenceCleanupTasks, originalArray);
  assert.deepEqual(normalizedDb.characterReferenceCleanupTasks, expected);
  const normalizedOnce = structuredClone(normalizedDb.characterReferenceCleanupTasks);
  normalizeDatabase(normalizedDb);
  assert.deepEqual(normalizedDb.characterReferenceCleanupTasks, normalizedOnce);

  const migratedDb = defaultDatabase();
  migratedDb.characterReferenceCleanupTasks = structuredClone(cases);
  migrateDatabase(migratedDb);
  assert.deepEqual(migratedDb.characterReferenceCleanupTasks, expected);
  const migratedOnce = structuredClone(migratedDb.characterReferenceCleanupTasks);
  migrateDatabase(migratedDb);
  assert.deepEqual(migratedDb.characterReferenceCleanupTasks, migratedOnce);
});

test("M2 migration adds its collections once while preserving a realistic M1 database", () => {
  const db = defaultDatabase();
  normalizeDatabase(db);
  db.workflows.push({
    id: "legacy_workflow",
    projectId: db.projects[0].id,
    name: "Legacy workflow without character fields",
    version: 1,
    purpose: "日常内容运营",
    runMode: "半自动",
    platformAccounts: [],
    topicConfig: {},
    materialConfig: {},
    contentConfig: {},
    reviewConfig: {},
    publishConfig: {},
    exceptionConfig: {},
    nodeAiConfig: {}
  });
  for (const key of M2_COLLECTIONS) delete db[key];
  const originalM1 = structuredClone(db);
  const originalWorkflow = structuredClone(db.workflows[0]);

  const first = migrateDatabase(db);
  const second = migrateDatabase(db);

  assert.deepEqual(first, {
    createdAccounts: 0,
    backfilledReferences: 0,
    createdCharacterCollections: 6,
    normalizedCharacters: 0,
    repairedPromptPointers: 0
  });
  assert.deepEqual(second, {
    createdAccounts: 0,
    backfilledReferences: 0,
    createdCharacterCollections: 0,
    normalizedCharacters: 0,
    repairedPromptPointers: 0
  });
  assert.deepEqual(
    Object.fromEntries(Object.entries(db).filter(([key]) => !M2_COLLECTIONS.includes(key))),
    originalM1
  );
  assert.deepEqual(db.workflows[0], originalWorkflow);
  for (const key of M2_COLLECTIONS) assert.deepEqual(db[key], []);
});

test("M2 migration normalizes character structures and repairs only invalid prompt pointers", () => {
  const db = defaultDatabase();
  normalizeDatabase(db);
  db.characters = [{
    id: "character_repair",
    projectId: db.projects[0].id,
    ownerAccountId: "account_owner",
    name: "Repair me",
    type: "human",
    currentPromptVersionId: "missing_version"
  }, {
    id: "character_valid",
    projectId: db.projects[0].id,
    ownerAccountId: "account_owner",
    name: "Keep me",
    type: "human",
    status: "inactive",
    currentPromptVersionId: "valid_v1",
    visualIdentity: { hair: "black" },
    voiceConfig: { style: "calm" },
    prohibitedExpressions: ["promise"],
    knowledgeRules: ["cite sources"]
  }];
  db.characterPromptVersions = [{
    id: "repair_v1", characterId: "character_repair", version: 1, prompt: "V1"
  }, {
    id: "repair_v2", characterId: "character_repair", version: 2, prompt: "V2"
  }, {
    id: "valid_v1", characterId: "character_valid", version: 1, prompt: "Valid"
  }];
  const validBefore = structuredClone(db.characters[1]);

  assert.deepEqual(migrateDatabase(db), {
    createdAccounts: 0,
    backfilledReferences: 0,
    createdCharacterCollections: 0,
    normalizedCharacters: 1,
    repairedPromptPointers: 1
  });
  assert.equal(db.characters[0].status, "active");
  assert.deepEqual(db.characters[0].visualIdentity, {});
  assert.deepEqual(db.characters[0].voiceConfig, {});
  assert.deepEqual(db.characters[0].prohibitedExpressions, []);
  assert.deepEqual(db.characters[0].knowledgeRules, []);
  assert.equal(db.characters[0].currentPromptVersionId, "repair_v2");
  assert.deepEqual(db.characters[1], validBefore);
  assert.deepEqual(migrateDatabase(db), {
    createdAccounts: 0,
    backfilledReferences: 0,
    createdCharacterCollections: 0,
    normalizedCharacters: 0,
    repairedPromptPointers: 0
  });
});

test("M2 migration preserves M1 account creation and workflow-reference counters", () => {
  const db = defaultDatabase();
  normalizeDatabase(db);
  db.workflows.push({
    id: "legacy_account_workflow",
    projectId: db.projects[0].id,
    platformAccounts: [{ platform: "douyin", accountName: "Legacy account", contentType: "short_video" }]
  });

  assert.deepEqual(migrateDatabase(db), {
    createdAccounts: 1,
    backfilledReferences: 1,
    createdCharacterCollections: 0,
    normalizedCharacters: 0,
    repairedPromptPointers: 0
  });
  assert.ok(db.workflows[0].platformAccounts[0].accountId);
  assert.deepEqual(migrateDatabase(db), {
    createdAccounts: 0,
    backfilledReferences: 0,
    createdCharacterCollections: 0,
    normalizedCharacters: 0,
    repairedPromptPointers: 0
  });
});

test("M2 migration canonicalizes supported localized character lifecycle states idempotently", () => {
  const db = defaultDatabase();
  normalizeDatabase(db);
  db.characters = [
    { id: "enabled-zh", status: "启用", visualIdentity: {}, voiceConfig: {}, prohibitedExpressions: [], knowledgeRules: [] },
    { id: "disabled-zh", status: "停用", visualIdentity: {}, voiceConfig: {}, prohibitedExpressions: [], knowledgeRules: [] },
    { id: "stopped-zh", status: "已停用", visualIdentity: {}, voiceConfig: {}, prohibitedExpressions: [], knowledgeRules: [] },
    { id: "stopped-en", status: "stopped", visualIdentity: {}, voiceConfig: {}, prohibitedExpressions: [], knowledgeRules: [] }
  ];
  const first = migrateDatabase(db);
  assert.equal(first.normalizedCharacters, 4);
  assert.deepEqual(db.characters.map((item) => item.status), ["active", "inactive", "inactive", "inactive"]);
  assert.equal(migrateDatabase(db).normalizedCharacters, 0);
});

test("migration backs up the original M1 file before writing and reports a zero-mutation rerun", () => {
  const temp = createTempDataDir();
  try {
    const db = defaultDatabase();
    normalizeDatabase(db);
    for (const key of M2_COLLECTIONS) delete db[key];
    const databasePath = path.join(temp.dataDir, "ops-platform-db.json");
    fs.writeFileSync(databasePath, JSON.stringify(db, null, 2));

    const run = () => JSON.parse(execFileSync(process.execPath, ["server/migrate.js"], {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, DATA_DIR: temp.dataDir },
      encoding: "utf8"
    }));
    const first = run();
    assert.deepEqual({ ...first, backupPath: "<backup>" }, {
      ok: true,
      createdAccounts: 0,
      backfilledReferences: 0,
      createdCharacterCollections: 6,
      normalizedCharacters: 0,
      repairedPromptPointers: 0,
      backupPath: "<backup>"
    });
    assert.ok(first.backupPath.startsWith(path.join(temp.dataDir, "backups")));
    assert.deepEqual(JSON.parse(fs.readFileSync(first.backupPath, "utf8")), db);

    const second = run();
    assert.deepEqual({ ...second, backupPath: "<backup>" }, {
      ok: true,
      createdAccounts: 0,
      backfilledReferences: 0,
      createdCharacterCollections: 0,
      normalizedCharacters: 0,
      repairedPromptPointers: 0,
      backupPath: "<backup>"
    });
    assert.ok(fs.existsSync(second.backupPath));
  } finally {
    temp.cleanup();
  }
});
