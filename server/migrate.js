const fs = require("node:fs");
const { backupDatabase, dbPath, defaultDatabase, normalizeDatabase, writeDatabase } = require("./db");
const { normalizeCharacterStatus } = require("./lifecycle");

const CHARACTER_COLLECTIONS = [
  "characters",
  "characterPromptVersions",
  "characterReferences",
  "characterGrants",
  "characterUsageLogs",
  "characterReferenceCleanupTasks"
];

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
  const legacyBefore = countLegacyState(db);
  const createdCharacterCollections = CHARACTER_COLLECTIONS
    .filter((name) => !Array.isArray(db[name])).length;
  for (const name of CHARACTER_COLLECTIONS) {
    if (db[name] != null && !Array.isArray(db[name])) {
      throw new Error(`${name} must be an array`);
    }
  }
  normalizeDatabase(db);
  const legacyAfter = countLegacyState(db);
  const createdAccounts = db.platformAccounts
    .filter((account) => account?.id && !legacyBefore.accountIds.has(account.id)).length;
  const backfilledReferences = Math.max(
    0,
    legacyBefore.missingReferences - legacyAfter.missingReferences
  );

  let normalizedCharacters = 0;
  let repairedPromptPointers = 0;
  for (const character of db.characters) {
    if (!character || typeof character !== "object" || Array.isArray(character)) continue;
    let normalized = false;
    try {
      const status = normalizeCharacterStatus(character.status);
      if (character.status !== status) {
        character.status = status;
        normalized = true;
      }
    } catch {
      // Preserve unknown legacy values; runtime access remains fail-closed until an operator repairs them.
    }
    for (const field of ["visualIdentity", "voiceConfig"]) {
      if (!character[field] || typeof character[field] !== "object" || Array.isArray(character[field])) {
        character[field] = {};
        normalized = true;
      }
    }
    for (const field of ["prohibitedExpressions", "knowledgeRules"]) {
      if (!Array.isArray(character[field])) {
        character[field] = [];
        normalized = true;
      }
    }
    if (normalized) normalizedCharacters += 1;

    const versions = db.characterPromptVersions
      .filter((version) => version && version.characterId === character.id);
    const currentIsValid = versions.some((version) => version.id === character.currentPromptVersionId);
    if (!currentIsValid && versions.length) {
      const latest = versions.reduce((selected, candidate) => {
        if (!selected) return candidate;
        const versionDifference = (Number(candidate.version) || 0) - (Number(selected.version) || 0);
        if (versionDifference !== 0) return versionDifference > 0 ? candidate : selected;
        return String(candidate.id || "").localeCompare(String(selected.id || "")) > 0 ? candidate : selected;
      }, null);
      character.currentPromptVersionId = latest.id;
      repairedPromptPointers += 1;
    }
  }

  return {
    createdAccounts,
    backfilledReferences,
    createdCharacterCollections,
    normalizedCharacters,
    repairedPromptPointers
  };
}

function migrate() {
  const existed = fs.existsSync(dbPath);
  const backupPath = existed ? backupDatabase() : null;
  const db = existed ? JSON.parse(fs.readFileSync(dbPath, "utf8")) : defaultDatabase();
  const counts = migrateDatabase(db);
  writeDatabase(db);
  const result = { ok: true, ...counts, backupPath };
  console.log(JSON.stringify(result, null, 2));
  return result;
}

if (require.main === module) migrate();

module.exports = { countLegacyState, migrate, migrateDatabase };
