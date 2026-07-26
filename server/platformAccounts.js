function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw new Error(`${field} is required`);
  return normalized;
}

function ensureAccounts(db) {
  if (!db || typeof db !== "object") throw new Error("database is required");
  db.platformAccounts ||= [];
  if (!Array.isArray(db.platformAccounts)) throw new Error("platformAccounts must be an array");
  return db.platformAccounts;
}

function listPlatformAccounts(db, projectId) {
  const ownerId = requiredText(projectId, "projectId");
  return ensureAccounts(db).filter((account) => account.projectId === ownerId);
}

function createPlatformAccount(db, input = {}) {
  const accounts = ensureAccounts(db);
  const projectId = requiredText(input.projectId, "projectId");
  const platform = requiredText(input.platform, "platform");
  const accountName = requiredText(input.accountName, "accountName");
  const now = new Date().toISOString();
  const { id } = require("./db");
  const account = {
    ...input,
    id: id("account"),
    projectId,
    platform,
    accountName,
    contentTypes: Array.isArray(input.contentTypes) ? [...input.contentTypes] : [],
    authStatus: input.authStatus || "未授权",
    publishMode: input.publishMode || "人工发布",
    status: input.status || "启用",
    createdAt: input.createdAt || now,
    updatedAt: now
  };
  accounts.push(account);
  return account;
}

function updatePlatformAccount(db, projectId, accountId, patch = {}) {
  const ownerId = requiredText(projectId, "projectId");
  const targetId = requiredText(accountId, "accountId");
  const account = ensureAccounts(db).find((item) => item.id === targetId && item.projectId === ownerId);
  if (!account) throw new Error("Platform account not found");

  const changes = { ...patch };
  delete changes.id;
  delete changes.projectId;
  if (Object.hasOwn(changes, "platform")) changes.platform = requiredText(changes.platform, "platform");
  if (Object.hasOwn(changes, "accountName")) changes.accountName = requiredText(changes.accountName, "accountName");
  if (Object.hasOwn(changes, "contentTypes")) {
    changes.contentTypes = Array.isArray(changes.contentTypes) ? [...changes.contentTypes] : [];
  }
  Object.assign(account, changes, { updatedAt: new Date().toISOString() });
  return account;
}

function migrationKey(projectId, platform, accountName) {
  return JSON.stringify([
    requiredText(projectId, "projectId"),
    requiredText(platform, "platform"),
    requiredText(accountName, "accountName")
  ]);
}

function migrateLegacyPlatformAccounts(db) {
  const accounts = ensureAccounts(db);
  const workflows = Array.isArray(db.workflows) ? db.workflows : [];
  const accountsByKey = new Map();

  for (const account of accounts) {
    try {
      accountsByKey.set(migrationKey(account.projectId, account.platform, account.accountName), account);
    } catch {
      // Leave malformed pre-existing records untouched; they cannot match a valid legacy account.
    }
  }

  for (const workflow of workflows) {
    if (!Array.isArray(workflow.platformAccounts)) continue;
    for (const embedded of workflow.platformAccounts) {
      if (!embedded || typeof embedded !== "object") continue;
      let key;
      try {
        key = migrationKey(workflow.projectId, embedded.platform, embedded.accountName);
      } catch {
        continue;
      }

      let account = accountsByKey.get(key);
      if (!account) {
        account = createPlatformAccount(db, {
          ...embedded,
          projectId: workflow.projectId,
          platform: embedded.platform,
          accountName: embedded.accountName
        });
        accountsByKey.set(key, account);
      }
      embedded.accountId = account.id;
    }
  }

  return db;
}

module.exports = {
  listPlatformAccounts,
  createPlatformAccount,
  updatePlatformAccount,
  migrateLegacyPlatformAccounts
};
