const { id } = require("./id");
const { assertProjectAuthority } = require("./characters");
const { isEnabledStatus, isUsableProject } = require("./lifecycle");

const REVIEW_POLICIES = new Set(["manual", "ai_auto"]);

function invalidUse(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function requiredText(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw invalidUse(`${field} is required`);
  return normalized;
}

function ensureCollection(db, name) {
  if (!db || typeof db !== "object") throw invalidUse("database is required");
  db[name] ||= [];
  if (!Array.isArray(db[name])) throw invalidUse(`${name} must be an array`);
  return db[name];
}

function dto(value) {
  return structuredClone(value);
}

function activeProjectAccount(db, projectId, accountId) {
  const ownerId = requiredText(projectId, "projectId");
  const targetAccountId = requiredText(accountId, "accountId");
  const project = ensureCollection(db, "projects").find((item) => item.id === ownerId);
  if (!isUsableProject(project)) throw invalidUse("Project was not found or is inactive");
  const account = ensureCollection(db, "platformAccounts")
    .find((item) => item.id === targetAccountId && item.projectId === ownerId);
  if (!account || !isEnabledStatus(account.status)) {
    throw invalidUse("Platform account is not active in this project");
  }
  return { project, account };
}

function normalizePolicy(value) {
  const policy = requiredText(value, "policy");
  if (!REVIEW_POLICIES.has(policy)) throw invalidUse("Review policy is invalid");
  return policy;
}

function getStoryboardReviewPolicy(db, projectId, accountId) {
  const { project, account } = activeProjectAccount(db, projectId, accountId);
  const existing = ensureCollection(db, "storyboardReviewPolicies")
    .find((item) => item.projectId === project.id && item.platformAccountId === account.id);
  if (existing) {
    normalizePolicy(existing.policy);
    return dto(existing);
  }
  return {
    projectId: project.id,
    platformAccountId: account.id,
    policy: "manual"
  };
}

function updateStoryboardReviewPolicy(db, projectId, accountId, input = {}, actor = {}) {
  const ownerId = requiredText(projectId, "projectId");
  const policy = normalizePolicy(input.policy);
  assertProjectAuthority(db, ownerId, actor);
  const { account } = activeProjectAccount(db, ownerId, accountId);
  const policies = ensureCollection(db, "storyboardReviewPolicies");
  const now = new Date().toISOString();
  const existing = policies
    .find((item) => item.projectId === ownerId && item.platformAccountId === account.id);
  if (existing) {
    Object.assign(existing, { policy, updatedBy: actor.id, updatedAt: now });
    return dto(existing);
  }
  const created = {
    id: id("storyboard_review_policy"),
    projectId: ownerId,
    platformAccountId: account.id,
    policy,
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now
  };
  policies.push(created);
  return dto(created);
}

module.exports = {
  REVIEW_POLICIES,
  getStoryboardReviewPolicy,
  updateStoryboardReviewPolicy
};
