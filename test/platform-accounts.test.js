const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  listPlatformAccounts,
  createPlatformAccount,
  updatePlatformAccount,
  migrateLegacyPlatformAccounts
} = require("../server/platformAccounts");
const { normalizeDatabase } = require("../server/db");

test("creates project-owned accounts with safe publishing defaults", () => {
  const db = { platformAccounts: [] };

  const account = createPlatformAccount(db, {
    projectId: "project_a",
    platform: "抖音",
    accountName: "银行求职号"
  });

  assert.equal(account.projectId, "project_a");
  assert.equal(account.platform, "抖音");
  assert.equal(account.accountName, "银行求职号");
  assert.deepEqual(account.contentTypes, []);
  assert.equal(account.authStatus, "未授权");
  assert.equal(account.publishMode, "人工发布");
  assert.equal(account.status, "启用");
  assert.deepEqual(db.platformAccounts, [account]);
});

test("lists and updates accounts only inside the requested project", () => {
  const db = {
    platformAccounts: [
      { id: "a1", projectId: "project_a", accountName: "账号A", status: "启用" },
      { id: "b1", projectId: "project_b", accountName: "账号B", status: "启用" }
    ]
  };

  assert.deepEqual(listPlatformAccounts(db, "project_a"), [db.platformAccounts[0]]);
  assert.throws(
    () => updatePlatformAccount(db, "project_b", "a1", { accountName: "越权修改" }),
    /not found/i
  );
  assert.equal(db.platformAccounts[0].accountName, "账号A");
});

test("deactivates an account without removing its record", () => {
  const db = {
    platformAccounts: [{ id: "a1", projectId: "project_a", accountName: "账号A", status: "启用" }]
  };

  const account = updatePlatformAccount(db, "project_a", "a1", { status: "停用" });

  assert.equal(account.status, "停用");
  assert.equal(db.platformAccounts.length, 1);
  assert.strictEqual(db.platformAccounts[0], account);
});

test("rejects accounts without required ownership and identity fields", () => {
  const requiredFields = ["projectId", "platform", "accountName"];

  for (const field of requiredFields) {
    const input = { projectId: "project_a", platform: "抖音", accountName: "账号A" };
    input[field] = "  ";
    assert.throws(() => createPlatformAccount({ platformAccounts: [] }, input), new RegExp(field, "i"));
  }
});

test("migrates embedded workflow accounts once and preserves legacy fields", () => {
  const embedded = {
    platform: "抖音",
    accountName: " 账号A ",
    contentType: "短视频",
    authStatus: "已授权",
    publishMode: "自动发布",
    legacyNote: "保留此字段"
  };
  const db = {
    platformAccounts: [],
    workflows: [{ id: "w1", projectId: "project_a", platformAccounts: [embedded] }]
  };

  migrateLegacyPlatformAccounts(db);
  migrateLegacyPlatformAccounts(db);

  assert.equal(db.platformAccounts.length, 1);
  assert.equal(db.platformAccounts[0].projectId, "project_a");
  assert.equal(db.platformAccounts[0].accountName, "账号A");
  assert.equal(db.platformAccounts[0].contentType, "短视频");
  assert.equal(db.platformAccounts[0].legacyNote, "保留此字段");
  assert.equal(embedded.accountId, db.platformAccounts[0].id);
  assert.equal(embedded.accountName, " 账号A ");
});

test("normalization deduplicates legacy accounts and backfills every workflow reference", () => {
  const existing = {
    id: "account_existing",
    projectId: "project_a",
    platform: "抖音",
    accountName: "账号A",
    status: "启用"
  };
  const db = {
    projects: [],
    platformAccounts: [existing],
    workflows: [
      { id: "w1", projectId: "project_a", platformAccounts: [{ platform: "抖音", accountName: "账号A" }] },
      { id: "w2", projectId: "project_a", platformAccounts: [{ platform: "抖音", accountName: " 账号A " }] }
    ]
  };

  normalizeDatabase(db);
  normalizeDatabase(db);

  assert.equal(db.platformAccounts.length, 1);
  assert.strictEqual(db.platformAccounts[0], existing);
  assert.equal(db.workflows[0].platformAccounts[0].accountId, "account_existing");
  assert.equal(db.workflows[1].platformAccounts[0].accountId, "account_existing");
});

test("platform account service creates accounts without loading the database module", () => {
  const servicePath = path.join(__dirname, "..", "server", "platformAccounts.js");
  const script = `
    const Module = require("node:module");
    const originalLoad = Module._load;
    Module._load = function(request, parent, isMain) {
      if (request === "./db" && parent && parent.filename === ${JSON.stringify(servicePath)}) {
        throw new Error("platformAccounts loaded db");
      }
      return originalLoad.apply(this, arguments);
    };
    const { createPlatformAccount } = require(${JSON.stringify(servicePath)});
    const account = createPlatformAccount({ platformAccounts: [] }, {
      projectId: "project_a",
      platform: "抖音",
      accountName: "账号A"
    });
    if (!account.id.startsWith("account_")) process.exit(2);
  `;

  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

  assert.equal(result.status, 0, result.stderr || result.stdout);
});
