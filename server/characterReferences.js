const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { config } = require("./config");
const { id } = require("./id");
const { assertProjectAuthority } = require("./characters");
const { resolveCharacterAccess } = require("./characterAccess");
const {
  MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS,
  normalizeCharacterReferenceCleanupAttempts,
  normalizeCharacterReferenceCleanupTask
} = require("./characterReferenceCleanupPolicy");

const FILE_TYPES = new Map([
  ["image/png", { extension: "png", extensions: new Set([".png"]), maxBytes: () => config.characterReferenceImageMaxBytes }],
  ["image/jpeg", { extension: "jpg", extensions: new Set([".jpg", ".jpeg"]), maxBytes: () => config.characterReferenceImageMaxBytes }],
  ["image/webp", { extension: "webp", extensions: new Set([".webp"]), maxBytes: () => config.characterReferenceImageMaxBytes }],
  ["video/mp4", { extension: "mp4", extensions: new Set([".mp4"]), maxBytes: () => config.characterReferenceVideoMaxBytes }],
  ["video/webm", { extension: "webm", extensions: new Set([".webm"]), maxBytes: () => config.characterReferenceVideoMaxBytes }]
]);
function invalidUse(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function forbidden() {
  const error = new Error("Owner project authority is required");
  error.statusCode = 403;
  return error;
}

function notFound() {
  const error = new Error("Character reference not found");
  error.statusCode = 404;
  return error;
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw invalidUse(`${field} is required`);
  return normalized;
}

function safePathPart(value, field) {
  const part = requiredText(value, field);
  if (part === "." || part === ".." || /[\\\\/:]/.test(part) || path.basename(part) !== part || path.win32.basename(part) !== part) {
    throw invalidUse(`${field} is invalid`);
  }
  return part;
}

function characterReferenceRoot(projectId, characterId) {
  return path.join(
    config.dataDir,
    "assets",
    "projects",
    safePathPart(projectId, "projectId"),
    "characters",
    safePathPart(characterId, "characterId")
  );
}

function ensureCollection(db) {
  if (!db || typeof db !== "object") throw invalidUse("database is required");
  db.characterReferences ||= [];
  if (!Array.isArray(db.characterReferences)) throw invalidUse("characterReferences must be an array");
  return db.characterReferences;
}

function decodeBase64(value) {
  if (typeof value !== "string" || !value || value.length % 4 !== 0) {
    throw invalidUse("contentBase64 must be valid base64");
  }
  const paddingStart = value.indexOf("=");
  const paddingLength = paddingStart === -1 ? 0 : value.length - paddingStart;
  if (paddingLength > 2 || (paddingLength && value.slice(paddingStart) !== "=".repeat(paddingLength))) {
    throw invalidUse("contentBase64 must be valid base64");
  }
  const contentLength = value.length - paddingLength;
  if (!contentLength || (paddingLength === 1 && contentLength % 4 !== 3)
    || (paddingLength === 2 && contentLength % 4 !== 2) || (paddingLength === 0 && contentLength % 4 !== 0)) {
    throw invalidUse("contentBase64 must be valid base64");
  }
  for (let index = 0; index < contentLength; index += 1) {
    const code = value.charCodeAt(index);
    const isAlphabet = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57) || code === 43 || code === 47;
    if (!isAlphabet) throw invalidUse("contentBase64 must be valid base64");
  }
  const buffer = Buffer.from(value, "base64");
  if (!buffer.length || buffer.toString("base64") !== value) throw invalidUse("contentBase64 must be valid base64");
  return buffer;
}

function validateInput(input = {}) {
  const mimeType = requiredText(input.mimeType, "mimeType").toLowerCase();
  const fileType = FILE_TYPES.get(mimeType);
  if (!fileType) throw invalidUse("mimeType is not allowed");
  const filename = requiredText(input.filename, "filename");
  if (filename !== path.basename(filename) || filename !== path.win32.basename(filename)
    || /[\\\\/:]/.test(filename)) throw invalidUse("filename is invalid");
  if (!fileType.extensions.has(path.extname(filename).toLowerCase())) {
    throw invalidUse("filename extension does not match mimeType");
  }
  const buffer = decodeBase64(input.contentBase64);
  if (buffer.length > fileType.maxBytes()) throw invalidUse("reference file exceeds allowed size");
  return { filename, mimeType, referenceType: requiredText(input.referenceType, "referenceType"), buffer, fileType };
}

function storagePath(root, referenceId, extension) {
  const candidate = path.resolve(root, `${referenceId}.${extension}`);
  const relative = path.relative(path.resolve(root), candidate);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw invalidUse("reference path is invalid");
  }
  return candidate;
}

function safeReference(reference) {
  const { relativePath, ...safe } = reference;
  return structuredClone(safe);
}

function ownerCharacter(db, characterId) {
  const character = Array.isArray(db && db.characters)
    ? db.characters.find((item) => item.id === characterId)
    : null;
  if (!character) throw notFound();
  return character;
}

function ownerMutationAccess(db, context, actor) {
  const access = resolveCharacterAccess(db, context);
  if (access.source !== "owned") throw forbidden();
  const projectId = context.consumerProjectId || context.projectId;
  assertProjectAuthority(db, projectId, actor);
  return access;
}

function saveCharacterReference(db, context = {}, input = {}, actor = {}, dependencies = {}) {
  const prepared = prepareCharacterReference(db, context, input, actor);
  try {
    return commitCharacterReference(db, context, prepared, actor, dependencies);
  } catch (error) {
    const failedNames = compensateCharacterReference(prepared, dependencies);
    if (failedNames.length) persistReferenceCleanupRetry(
      referenceCleanupRetryRecord(prepared, failedNames),
      (record) => {
        db.characterReferenceCleanupTasks ||= [];
        db.characterReferenceCleanupTasks.push(record);
      },
      error
    );
    throw error;
  }
}

function prepareCharacterReference(db, context = {}, input = {}, actor = {}) {
  const access = ownerMutationAccess(db, context, actor);
  const { filename, mimeType, referenceType, buffer, fileType } = validateInput(input);
  const references = ensureCollection(db);
  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  const existing = references.find((reference) => reference.characterId === access.character.id && reference.sha256 === hash);
  if (existing) return { created: false, existingId: existing.id, hash, characterId: access.character.id };
  const activeCount = references.filter((reference) => reference.characterId === access.character.id && reference.status === "active").length;
  if (activeCount >= config.characterReferenceMaxActive) throw invalidUse("maximum active character references reached");
  const referenceId = id("character_reference");
  const projectId = ownerCharacter(db, access.character.id).projectId;
  const root = characterReferenceRoot(projectId, access.character.id);
  const targetPath = storagePath(root, referenceId, fileType.extension);
  const stagedPath = storagePath(root, `.staged-${referenceId}-${crypto.randomUUID()}`, "tmp");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(stagedPath, buffer, { flag: "wx" });
  const relativePath = path.relative(config.dataDir, targetPath).split(path.sep).join("/");
  const now = new Date().toISOString();
  const reference = {
    id: referenceId,
    characterId: access.character.id,
    filename,
    mimeType,
    referenceType,
    sizeBytes: buffer.length,
    sha256: hash,
    relativePath,
    status: "active",
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now
  };
  return {
    created: true, reference, hash, projectId, characterId: access.character.id,
    stagedPath, targetPath, createdTarget: false
  };
}

function commitCharacterReference(db, context, prepared, actor, dependencies = {}) {
  const access = ownerMutationAccess(db, context, actor);
  if (access.character.id !== prepared.characterId) throw invalidUse("prepared reference character does not match");
  const references = ensureCollection(db);
  const existing = references.find((reference) => reference.characterId === prepared.characterId
    && (reference.id === prepared.existingId || reference.sha256 === prepared.hash));
  if (existing) {
    if (prepared.created) {
      const failedNames = compensateCharacterReference(prepared, dependencies);
      if (failedNames.length) {
        db.characterReferenceCleanupTasks ||= [];
        db.characterReferenceCleanupTasks.push(referenceCleanupRetryRecord(prepared, failedNames));
      }
    }
    return safeReference(existing);
  }
  if (!prepared.created) throw invalidUse("deduplicated reference is no longer available");
  const activeCount = references.filter((reference) => reference.characterId === prepared.characterId
    && reference.status === "active").length;
  if (activeCount >= config.characterReferenceMaxActive) throw invalidUse("maximum active character references reached");
  fs.copyFileSync(prepared.stagedPath, prepared.targetPath, fs.constants.COPYFILE_EXCL);
  prepared.createdTarget = true;
  fs.unlinkSync(prepared.stagedPath);
  references.push(structuredClone(prepared.reference));
  return safeReference(prepared.reference);
}

function compensateCharacterReference(prepared, dependencies = {}) {
  if (!prepared?.created) return [];
  const removeFile = dependencies.removeFile || ((target) => fs.rmSync(target, { force: true }));
  const candidates = [
    ...(prepared.createdTarget && prepared.targetPath ? [["targetName", prepared.targetPath]] : []),
    ...(prepared.stagedPath && fs.existsSync(prepared.stagedPath) ? [["stagedName", prepared.stagedPath]] : [])
  ];
  const failedNames = [];
  for (const [field, target] of candidates) {
    try {
      removeFile(target);
    } catch {
      failedNames.push([field, path.basename(target)]);
    }
  }
  return failedNames;
}

function referenceCleanupRetryRecord(prepared, failedNames) {
  const names = Object.fromEntries(failedNames.map(([field, name]) => [field, safePathPart(name, field)]));
  return {
    id: `reference_cleanup_${crypto.randomUUID()}`,
    projectId: safePathPart(prepared.projectId, "projectId"),
    characterId: safePathPart(prepared.characterId, "characterId"),
    ...names,
    status: "pending",
    attempts: 0,
    maxAttempts: MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS,
    error: "character reference cleanup failed",
    createdAt: new Date().toISOString()
  };
}

function persistReferenceCleanupRetry(record, persistCleanupRetry, primaryError) {
  try {
    persistCleanupRetry(record);
  } catch (persistenceError) {
    throw new AggregateError(
      [primaryError, persistenceError],
      "Character reference cleanup failed and retry record could not be persisted"
    );
  }
}

function controlledReferenceCleanupPath(task, field) {
  const projectId = safePathPart(task.projectId, "projectId");
  const characterId = safePathPart(task.characterId, "characterId");
  const filename = safePathPart(task[field], field);
  const root = path.resolve(characterReferenceRoot(projectId, characterId));
  const target = path.resolve(root, filename);
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw invalidUse("reference cleanup path is invalid");
  }
  return target;
}

function retryPendingCharacterReferenceCleanups(tasks, dependencies = {}) {
  const removeFile = dependencies.removeFile || ((target) => fs.rmSync(target, { force: true }));
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task?.status === "pending")
    .map((task) => {
      const normalizedTask = normalizeCharacterReferenceCleanupTask(task);
      const attempts = normalizedTask.attempts;
      if (attempts >= MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS) {
        return {
          id: task.id,
          ok: false,
          exhausted: true,
          attempts,
          error: "character reference cleanup retry limit reached"
        };
      }
      try {
        const fields = ["targetName", "stagedName"].filter((field) => task[field]);
        if (!fields.length) throw invalidUse("reference cleanup target is required");
        for (const field of fields) removeFile(controlledReferenceCleanupPath(task, field));
        return { id: task.id, ok: true, exhausted: false, attempts, error: "" };
      } catch {
        const nextAttempts = normalizeCharacterReferenceCleanupAttempts(attempts + 1);
        return {
          id: task.id,
          ok: false,
          exhausted: nextAttempts >= MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS,
          attempts: nextAttempts,
          error: "character reference cleanup retry failed"
        };
      }
    });
}

function resumePendingCharacterReferenceCleanups(dependencies = {}) {
  const load = dependencies.readDatabase || require("./db").readDatabase;
  const transact = dependencies.transaction || require("./db").transaction;
  const database = load();
  const results = retryPendingCharacterReferenceCleanups(
    database.characterReferenceCleanupTasks,
    dependencies
  );
  if (!results.length) return [];
  const byId = new Map(results.map((result) => [result.id, result]));
  try {
    transact((db) => {
      db.characterReferenceCleanupTasks = (db.characterReferenceCleanupTasks || []).flatMap((task) => {
        const result = byId.get(task.id);
        if (!result) return [task];
        if (result.ok) return [];
        const normalizedTask = normalizeCharacterReferenceCleanupTask(task);
        const attempts = normalizeCharacterReferenceCleanupAttempts(result.attempts);
        return [{
          ...normalizedTask,
          status: result.exhausted ? "failed" : "pending",
          attempts,
          maxAttempts: MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS,
          error: result.error,
          lastAttemptAt: new Date().toISOString()
        }];
      });
    });
  } catch {
    throw new Error("Character reference cleanup status could not be persisted");
  }
  return results;
}

function persistCharacterReference(context, input, actor, dependencies = {}) {
  const database = dependencies.read ? dependencies.read() : require("./db").readDatabase();
  const transact = dependencies.transact || require("./db").transaction;
  const prepared = prepareCharacterReference(database, context, input, actor);
  try {
    return transact((nextDb) => commitCharacterReference(nextDb, context, prepared, actor, dependencies));
  } catch (error) {
    const failedNames = compensateCharacterReference(prepared, dependencies);
    if (failedNames.length) {
      const persistCleanupRetry = dependencies.persistCleanupRetry || ((record) => require("./db").transaction((db) => {
        db.characterReferenceCleanupTasks ||= [];
        db.characterReferenceCleanupTasks.push(record);
      }));
      persistReferenceCleanupRetry(
        referenceCleanupRetryRecord(prepared, failedNames),
        persistCleanupRetry,
        error
      );
    }
    throw error;
  }
}

function listCharacterReferences(db, context = {}) {
  const access = resolveCharacterAccess(db, context);
  const references = ensureCollection(db).filter((reference) => reference.characterId === access.character.id);
  return references
    .filter((reference) => access.source === "owned" || reference.status === "active")
    .map(safeReference);
}

function deactivateCharacterReference(db, context = {}, referenceId, actor = {}) {
  const access = ownerMutationAccess(db, context, actor);
  const reference = ensureCollection(db).find((item) => item.id === requiredText(referenceId, "referenceId")
    && item.characterId === access.character.id);
  if (!reference) throw notFound();
  const now = new Date().toISOString();
  reference.status = "inactive";
  reference.deactivatedAt = now;
  reference.deactivatedBy = actor.id;
  reference.updatedAt = now;
  return safeReference(reference);
}

function resolvedReferencePath(db, characterId, reference) {
  if (typeof reference.relativePath !== "string" || !reference.relativePath
    || reference.relativePath.includes("\\") || path.isAbsolute(reference.relativePath)
    || path.win32.isAbsolute(reference.relativePath)) throw invalidUse("reference path is invalid");
  const character = ownerCharacter(db, characterId);
  const root = path.resolve(characterReferenceRoot(character.projectId, character.id));
  const target = path.resolve(config.dataDir, ...reference.relativePath.split("/"));
  const relative = path.relative(root, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw invalidUse("reference path is invalid");
  }
  return target;
}

function readCharacterReference(db, context = {}, referenceId) {
  const access = resolveCharacterAccess(db, context);
  const reference = ensureCollection(db).find((item) => item.id === requiredText(referenceId, "referenceId")
    && item.characterId === access.character.id);
  if (!reference || (access.source === "granted" && reference.status !== "active")) throw notFound();
  const targetPath = resolvedReferencePath(db, access.character.id, reference);
  if (!fs.existsSync(targetPath)) throw notFound();
  return { reference: safeReference(reference), buffer: fs.readFileSync(targetPath) };
}

module.exports = {
  saveCharacterReference,
  persistCharacterReference,
  listCharacterReferences,
  deactivateCharacterReference,
  readCharacterReference,
  characterReferenceRoot,
  retryPendingCharacterReferenceCleanups,
  resumePendingCharacterReferenceCleanups,
  MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS
};
