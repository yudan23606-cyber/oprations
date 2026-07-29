const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const previousDataDir = process.env.DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-project-delete-"));
process.env.DATA_DIR = dataDir;
delete require.cache[require.resolve("../server/config")];
const {
  cascadeProjectData,
  compensateProjectAssetCleanup,
  finalizeProjectAssetCleanup,
  finalizeProjectAssetCleanupDurably,
  MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
  projectAssetRoot,
  retryPendingProjectAssetCleanups,
  stageProjectAssetCleanup
} = require("../server/projectDeletion");

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
});

function fixture() {
  const ownedCharacterIds = ["owner-character"];
  return {
    projects: [{ id: "owner" }, { id: "consumer" }],
    projectMembers: [{ projectId: "owner" }, { projectId: "consumer" }],
    platformAccounts: [{ id: "owner-account", projectId: "owner" }, { id: "consumer-account", projectId: "consumer" }],
    projectAiConfigs: [{ id: "project-ai", projectId: "owner" }],
    accountAiConfigs: [{ id: "account-ai", projectId: "owner", accountId: "owner-account" }],
    characters: [{ id: ownedCharacterIds[0], projectId: "owner" }],
    characterPromptVersions: [{ id: "prompt", characterId: ownedCharacterIds[0] }],
    characterReferences: [{ id: "reference", characterId: ownedCharacterIds[0] }],
    characterGrants: [
      { id: "owned-grant", ownerProjectId: "owner", targetProjectId: "consumer", characterId: ownedCharacterIds[0] },
      { id: "target-grant", ownerProjectId: "consumer", targetProjectId: "owner", characterId: "consumer-character" }
    ],
    workflows: [{ id: "owner-workflow", projectId: "owner" }, { id: "consumer-workflow", projectId: "consumer", characterId: ownedCharacterIds[0] }],
    knowledgeBase: [{ id: "knowledge", projectId: "owner" }],
    topics: [], contentItems: [], leads: [], assets: [], sourceDocuments: [], pendingKnowledgeItems: [],
    materialPacks: [], reviewRecords: [], exceptionTasks: [], agents: [], jobs: [], ingestKeys: [],
    metricSnapshots: [], publishRecords: [], retroReports: [],
    characterUsageLogs: [{ id: "usage-audit", ownerProjectId: "owner", consumerProjectId: "consumer" }],
    aiExecutionLogs: [{ id: "execution-audit", projectId: "owner" }],
    aiCostLogs: [{ id: "cost-audit", projectId: "owner" }],
    auditLogs: [{ id: "audit", projectId: "owner" }]
  };
}

test("project cascade removes M1/M2 executable state and retains immutable audit history", () => {
  const db = fixture();
  assert.equal(cascadeProjectData(db, "owner"), true);
  assert.deepEqual(db.projects.map((item) => item.id), ["consumer"]);
  assert.equal(db.projectMembers.some((item) => item.projectId === "owner"), false);
  assert.equal(db.platformAccounts.some((item) => item.projectId === "owner"), false);
  for (const key of ["projectAiConfigs", "accountAiConfigs", "characters", "characterPromptVersions", "characterReferences", "characterGrants", "knowledgeBase"]) assert.deepEqual(db[key], [], key);
  assert.deepEqual(db.workflows.map((item) => item.id), ["consumer-workflow"]);
  assert.deepEqual(db.characterUsageLogs.map((item) => item.id), ["usage-audit"]);
  assert.deepEqual(db.aiExecutionLogs.map((item) => item.id), ["execution-audit"]);
  assert.deepEqual(db.aiCostLogs.map((item) => item.id), ["cost-audit"]);
  assert.deepEqual(db.auditLogs.map((item) => item.id), ["audit"]);
  assert.equal(cascadeProjectData(db, "owner"), false);
});

test("project asset cleanup is bounded, staged, compensatable, and purgeable", () => {
  const root = projectAssetRoot("owner");
  fs.mkdirSync(path.join(root, "characters", "character-a"), { recursive: true });
  fs.writeFileSync(path.join(root, "characters", "character-a", "asset.png"), "asset");

  const plan = stageProjectAssetCleanup("owner");
  assert.equal(fs.existsSync(root), false);
  assert.equal(fs.existsSync(plan.stagedPath), true);
  compensateProjectAssetCleanup(plan);
  assert.equal(fs.existsSync(root), true);

  const second = stageProjectAssetCleanup("owner");
  finalizeProjectAssetCleanup(second);
  assert.equal(fs.existsSync(second.stagedPath), false);
  assert.throws(() => projectAssetRoot("../outside"), /invalid/i);
});

test("pending project asset compensation retries only controlled staging names", () => {
  const root = projectAssetRoot("retry-owner");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "asset.bin"), "asset");
  const staged = stageProjectAssetCleanup("retry-owner");
  const results = retryPendingProjectAssetCleanups([
    { id: "cleanup-valid", stagedName: staged.stagedName, status: "pending" },
    { id: "cleanup-invalid", stagedName: "../outside", status: "pending" }
  ]);
  assert.deepEqual(results.map((item) => [item.id, item.ok]), [
    ["cleanup-valid", true], ["cleanup-invalid", false]
  ]);
  assert.equal(fs.existsSync(staged.stagedPath), false);
});

test("failed project cleanup persists a bounded safe retry record and persistence failure is fatal", () => {
  const root = projectAssetRoot("durable-owner");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "asset.bin"), "asset");
  const staged = stageProjectAssetCleanup("durable-owner");
  let retryRecord;

  const result = finalizeProjectAssetCleanupDurably(staged, {
    remove: () => { throw new Error("C:\\private\\asset.bin sk-live-do-not-store"); },
    persistRetry: (record) => { retryRecord = record; }
  });

  assert.equal(result.pending, true);
  assert.equal(retryRecord.projectId, "durable-owner");
  assert.equal(retryRecord.stagedName, staged.stagedName);
  assert.equal(retryRecord.attempts, 0);
  assert.equal(retryRecord.maxAttempts, MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS);
  assert.equal(path.isAbsolute(retryRecord.stagedName), false);
  assert.equal(JSON.stringify(retryRecord).includes(dataDir), false);
  assert.equal(JSON.stringify(retryRecord).includes("sk-live"), false);
  assert.equal(JSON.stringify(retryRecord).includes("asset.bin"), false);

  const secondRoot = projectAssetRoot("untracked-owner");
  fs.mkdirSync(secondRoot, { recursive: true });
  const second = stageProjectAssetCleanup("untracked-owner");
  assert.throws(() => finalizeProjectAssetCleanupDurably(second, {
    remove: () => { throw new Error("cleanup failed"); },
    persistRetry: () => { throw new Error("database failed"); }
  }), /retry record could not be persisted/i);
});
