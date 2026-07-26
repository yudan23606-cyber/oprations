const fs = require("node:fs");
const { backupDatabase, dbPath, defaultDatabase, normalizeDatabase, writeDatabase } = require("./db");

function countLegacyState(db) {
  const accountIds = new Set((Array.isArray(db.platformAccounts) ? db.platformAccounts : [])
    .map((account) => account?.id)
    .filter(Boolean));
  let missingReferences = 0;
  for (const workflow of Array.isArray(db.workflows) ? db.workflows : []) {
    for (const embedded of Array.isArray(workflow?.platformAccounts) ? workflow.platformAccounts : []) {
      if (!embedded?.accountId) missingReferences += 1;
    }
  }
  return { accountIds, missingReferences };
}

function migrateDatabase(db) {
  const before = countLegacyState(db);
  normalizeDatabase(db);
  const after = countLegacyState(db);
  const createdAccounts = (Array.isArray(db.platformAccounts) ? db.platformAccounts : [])
    .filter((account) => account?.id && !before.accountIds.has(account.id)).length;
  return {
    createdAccounts,
    backfilledReferences: Math.max(0, before.missingReferences - after.missingReferences)
  };
}

function migrate() {
  const existed = fs.existsSync(dbPath);
  const backupPath = existed ? backupDatabase() : null;
  const db = existed ? JSON.parse(fs.readFileSync(dbPath, "utf8")) : defaultDatabase();
  const counts = migrateDatabase(db);
  writeDatabase(db);
  const result = { ok: true, backupPath, ...counts };
  console.log(JSON.stringify(result, null, 2));
  return result;
}

if (require.main === module) migrate();

module.exports = { countLegacyState, migrate, migrateDatabase };
