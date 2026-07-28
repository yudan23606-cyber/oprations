const ACTIVE_STATUSES = new Set(["active", "enabled", "启用"]);
const INACTIVE_STATUSES = new Set(["inactive", "disabled", "stopped", "停用", "已停用"]);
const USABLE_PROJECT_STATUSES = new Set(["active", "enabled", "启用", "运营中", "筹备中"]);

function statusKey(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function isEnabledStatus(value, { missingIsEnabled = false } = {}) {
  const key = statusKey(value);
  return key ? ACTIVE_STATUSES.has(key) : missingIsEnabled;
}

function isInactiveStatus(value) {
  return INACTIVE_STATUSES.has(statusKey(value));
}

function normalizeCharacterStatus(value, { defaultStatus = "active" } = {}) {
  const key = statusKey(value == null || value === "" ? defaultStatus : value);
  if (ACTIVE_STATUSES.has(key)) return "active";
  if (INACTIVE_STATUSES.has(key)) return "inactive";
  const error = new Error("Character status is invalid");
  error.statusCode = 400;
  throw error;
}

function isUsableProject(project) {
  if (!project || typeof project !== "object") return false;
  const key = statusKey(project.status);
  return !key || USABLE_PROJECT_STATUSES.has(key);
}

module.exports = {
  ACTIVE_STATUSES,
  INACTIVE_STATUSES,
  isEnabledStatus,
  isInactiveStatus,
  isUsableProject,
  normalizeCharacterStatus,
  statusKey
};
