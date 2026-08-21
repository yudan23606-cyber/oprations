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

const STORYBOARD_COLLECTIONS = [
  "videoProjects",
  "scriptVersions",
  "storyboards",
  "shots",
  "shotVersions",
  "assetCandidates",
  "assetConfirmations",
  "assetRequirements",
  "storyboardReviews",
  "storyboardReviewPolicies"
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
  const createdStoryboardCollections = STORYBOARD_COLLECTIONS
    .filter((name) => !Array.isArray(db[name])).length;
  for (const name of [...CHARACTER_COLLECTIONS, ...STORYBOARD_COLLECTIONS]) {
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

  let normalizedVideoProjects = 0;
  let repairedStoryboardPointers = 0;
  for (const videoProject of db.videoProjects) {
    if (!videoProject || typeof videoProject !== "object" || Array.isArray(videoProject)) continue;
    let normalized = false;
    for (const [field, safeDefault] of [
      ["aspectRatio", "9:16"],
      ["status", "DRAFT"],
      ["reviewPolicySnapshot", "manual"]
    ]) {
      if (videoProject[field] == null) {
        videoProject[field] = safeDefault;
        normalized = true;
      }
    }

    const scriptPointer = videoProject.currentScriptVersionId;
    const scriptIsValid = scriptPointer === null || (typeof scriptPointer === "string" && scriptPointer
      && db.scriptVersions.some((item) => item?.id === scriptPointer
        && item.videoProjectId === videoProject.id));
    if (!scriptIsValid) {
      videoProject.currentScriptVersionId = null;
      repairedStoryboardPointers += 1;
    }

    const storyboardPointer = videoProject.storyboardId;
    const board = typeof storyboardPointer === "string" && storyboardPointer
      ? db.storyboards.find((item) => item?.id === storyboardPointer
        && item.videoProjectId === videoProject.id)
      : null;
    const boardIsValid = storyboardPointer === null || Boolean(board
      && (board.scriptVersionId == null || board.scriptVersionId === videoProject.currentScriptVersionId));
    if (!boardIsValid) {
      videoProject.storyboardId = null;
      repairedStoryboardPointers += 1;
    }
    if (normalized) normalizedVideoProjects += 1;
  }

  for (const shot of db.shots) {
    if (!shot || typeof shot !== "object" || Array.isArray(shot)) continue;
    const pointer = shot.currentVersionId;
    const pointerIsValid = pointer === null || (typeof pointer === "string" && pointer
      && db.shotVersions.some((item) => item?.id === pointer && item.shotId === shot.id));
    if (!pointerIsValid) {
      shot.currentVersionId = null;
      repairedStoryboardPointers += 1;
    }
  }

  return {
    createdAccounts,
    backfilledReferences,
    createdCharacterCollections,
    normalizedCharacters,
    repairedPromptPointers,
    createdStoryboardCollections,
    normalizedVideoProjects,
    repairedStoryboardPointers
  };
}

function migrate(dependencies = {}) {
  const targetPath = dependencies.dbPath || dbPath;
  const exists = dependencies.existsSync || fs.existsSync;
  const read = dependencies.readFileSync || fs.readFileSync;
  const backup = dependencies.backupDatabase || backupDatabase;
  const write = dependencies.writeDatabase || writeDatabase;
  const log = dependencies.log || console.log;
  const existed = exists(targetPath);
  const backupPath = existed ? backup() : null;
  const db = existed ? JSON.parse(read(targetPath, "utf8")) : defaultDatabase();
  const counts = migrateDatabase(db);
  write(db);
  const result = { ok: true, ...counts, backupPath };
  log(JSON.stringify(result, null, 2));
  return result;
}

if (require.main === module) migrate();

module.exports = { CHARACTER_COLLECTIONS, STORYBOARD_COLLECTIONS, countLegacyState, migrate, migrateDatabase };
