const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { config } = require("./config");

const PROJECT_COLLECTIONS = [
  "projectMembers", "platformAccounts", "projectAiConfigs", "accountAiConfigs",
  "knowledgeBase", "topics", "contentItems", "leads", "assets", "sourceDocuments",
  "pendingKnowledgeItems", "materialPacks", "reviewRecords", "exceptionTasks", "agents",
  "jobs", "ingestKeys", "workflows", "workflowRuns", "metricSnapshots", "publishRecords",
  "characterReferenceCleanupTasks",
  "retroReports"
];
const MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS = 5;

function safeProjectId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id === "." || id === ".." || /[\\/:]/.test(id)
    || path.basename(id) !== id || path.win32.basename(id) !== id) {
    throw new Error("projectId is invalid");
  }
  return id;
}

function projectAssetRoot(projectId) {
  const assetsRoot = path.resolve(config.dataDir, "assets", "projects");
  const target = path.resolve(assetsRoot, safeProjectId(projectId));
  const relative = path.relative(assetsRoot, target);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("project asset path is invalid");
  }
  return target;
}

function stageProjectAssetCleanup(projectId) {
  const originalPath = projectAssetRoot(projectId);
  if (!fs.existsSync(originalPath)) return { projectId, originalPath, stagedPath: "", stagedName: "", existed: false };
  const stagingRoot = path.resolve(config.dataDir, "assets", ".project-deletion-staging");
  fs.mkdirSync(stagingRoot, { recursive: true });
  const stagedName = `${safeProjectId(projectId)}-${crypto.randomUUID()}`;
  const stagedPath = path.resolve(stagingRoot, stagedName);
  const relative = path.relative(stagingRoot, stagedPath);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("staging path is invalid");
  fs.renameSync(originalPath, stagedPath);
  return { projectId, originalPath, stagedPath, stagedName, existed: true };
}

function compensateProjectAssetCleanup(plan) {
  if (!plan?.existed || !plan.stagedPath || !fs.existsSync(plan.stagedPath)) return;
  if (fs.existsSync(plan.originalPath)) throw new Error("project asset compensation target already exists");
  fs.mkdirSync(path.dirname(plan.originalPath), { recursive: true });
  fs.renameSync(plan.stagedPath, plan.originalPath);
}

function finalizeProjectAssetCleanup(plan) {
  if (!plan?.existed || !plan.stagedPath) return;
  fs.rmSync(plan.stagedPath, { recursive: true, force: true });
}

function projectAssetCleanupRetryRecord(plan) {
  return {
    id: `asset_cleanup_${crypto.randomUUID()}`,
    projectId: safeProjectId(plan.projectId),
    stagedName: safeProjectId(plan.stagedName),
    status: "pending",
    attempts: 0,
    maxAttempts: MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
    error: "project asset cleanup failed",
    createdAt: new Date().toISOString()
  };
}

function finalizeProjectAssetCleanupDurably(plan, dependencies = {}) {
  const remove = dependencies.remove || (() => finalizeProjectAssetCleanup(plan));
  try {
    remove(plan.stagedPath, plan);
    return { pending: false, retryRecord: null };
  } catch (cleanupError) {
    const retryRecord = projectAssetCleanupRetryRecord(plan);
    if (typeof dependencies.persistRetry !== "function") {
      throw new AggregateError(
        [cleanupError],
        "Project asset cleanup failed and retry record could not be persisted"
      );
    }
    try {
      dependencies.persistRetry(retryRecord);
    } catch (persistenceError) {
      throw new AggregateError(
        [cleanupError, persistenceError],
        "Project asset cleanup failed and retry record could not be persisted"
      );
    }
    return { pending: true, retryRecord };
  }
}

function retryPendingProjectAssetCleanups(tasks) {
  const stagingRoot = path.resolve(config.dataDir, "assets", ".project-deletion-staging");
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => task?.status === "pending")
    .map((task) => {
      if (Number(task.attempts || 0) >= MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS) {
        return { id: task.id, ok: false, exhausted: true, error: "project asset cleanup retry limit reached" };
      }
      try {
        const stagedName = safeProjectId(task.stagedName);
        const stagedPath = path.resolve(stagingRoot, stagedName);
        const relative = path.relative(stagingRoot, stagedPath);
        if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error("staging path is invalid");
        }
        fs.rmSync(stagedPath, { recursive: true, force: true });
        return { id: task.id, ok: true, error: "" };
      } catch {
        return {
          id: task.id,
          ok: false,
          exhausted: Number(task.attempts || 0) + 1 >= MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
          error: "project asset cleanup retry failed"
        };
      }
    });
}

function explicitlyOwnedByOtherProject(item, projectId) {
  return typeof item?.projectId === "string" && item.projectId && item.projectId !== projectId;
}

function removeM3ProjectData(db, projectId, accountIds) {
  const videoProjectIds = new Set((db.videoProjects || [])
    .filter((item) => item?.projectId === projectId)
    .map((item) => item.id));
  const storyboardIds = new Set((db.storyboards || [])
    .filter((item) => !explicitlyOwnedByOtherProject(item, projectId)
      && videoProjectIds.has(item?.videoProjectId))
    .map((item) => item.id));
  const shotIds = new Set((db.shots || [])
    .filter((item) => !explicitlyOwnedByOtherProject(item, projectId)
      && (videoProjectIds.has(item?.videoProjectId) || storyboardIds.has(item?.storyboardId)))
    .map((item) => item.id));
  const shotVersionIds = new Set((db.shotVersions || [])
    .filter((item) => !explicitlyOwnedByOtherProject(item, projectId) && shotIds.has(item?.shotId))
    .map((item) => item.id));

  const ownedM3Item = (item) => {
    if (explicitlyOwnedByOtherProject(item, projectId)) return false;
    return item?.projectId === projectId
      || accountIds.has(item?.platformAccountId)
      || videoProjectIds.has(item?.videoProjectId)
      || storyboardIds.has(item?.storyboardId)
      || shotIds.has(item?.shotId)
      || shotVersionIds.has(item?.shotVersionId);
  };
  const ownedM3Job = (job) => {
    const scopes = [job, job?.snapshot, job?.context, job?.payload?.context]
      .filter((item) => item && typeof item === "object" && !Array.isArray(item));
    if (scopes.some((item) => explicitlyOwnedByOtherProject(item, projectId))) return false;
    return scopes.some((item) => ownedM3Item(item) || item.projectId === projectId
      || videoProjectIds.has(item.videoProjectId)
      || storyboardIds.has(item.storyboardId)
      || shotIds.has(item.shotId)
      || shotVersionIds.has(item.shotVersionId));
  };

  db.videoProjects = (db.videoProjects || []).filter((item) => !videoProjectIds.has(item.id));
  db.scriptVersions = (db.scriptVersions || []).filter((item) => !ownedM3Item(item));
  db.storyboards = (db.storyboards || []).filter((item) => !storyboardIds.has(item.id));
  db.shots = (db.shots || []).filter((item) => !shotIds.has(item.id));
  db.shotVersions = (db.shotVersions || []).filter((item) => !shotVersionIds.has(item.id));
  for (const key of [
    "assetCandidates", "assetConfirmations", "assetRequirements", "storyboardReviews",
    "storyboardReviewPolicies"
  ]) {
    db[key] = (db[key] || []).filter((item) => !ownedM3Item(item));
  }
  db.jobs = (db.jobs || []).filter((job) => !ownedM3Job(job));
}

function cascadeProjectData(db, projectId) {
  const projectIds = new Set((db.projects || []).map((item) => item.id));
  if (!projectIds.has(projectId)) return false;
  const accountIds = new Set((db.platformAccounts || [])
    .filter((item) => item.projectId === projectId).map((item) => item.id));
  const characterIds = new Set((db.characters || [])
    .filter((item) => item.projectId === projectId).map((item) => item.id));

  removeM3ProjectData(db, projectId, accountIds);
  db.projects = (db.projects || []).filter((item) => item.id !== projectId);
  for (const key of PROJECT_COLLECTIONS) {
    db[key] = (db[key] || []).filter((item) => item.projectId !== projectId);
  }
  db.accountAiConfigs = (db.accountAiConfigs || [])
    .filter((item) => item.projectId !== projectId && !accountIds.has(item.accountId));
  db.characters = (db.characters || []).filter((item) => !characterIds.has(item.id));
  db.characterPromptVersions = (db.characterPromptVersions || [])
    .filter((item) => !characterIds.has(item.characterId));
  db.characterReferences = (db.characterReferences || [])
    .filter((item) => !characterIds.has(item.characterId));
  db.characterGrants = (db.characterGrants || []).filter((item) =>
    item.ownerProjectId !== projectId && item.targetProjectId !== projectId && !characterIds.has(item.characterId));
  return true;
}

module.exports = {
  cascadeProjectData,
  compensateProjectAssetCleanup,
  finalizeProjectAssetCleanup,
  finalizeProjectAssetCleanupDurably,
  MAX_PROJECT_ASSET_CLEANUP_ATTEMPTS,
  projectAssetRoot,
  retryPendingProjectAssetCleanups,
  stageProjectAssetCleanup
};
