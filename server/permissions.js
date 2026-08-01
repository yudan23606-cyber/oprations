const { isEnabledStatus } = require("./lifecycle");

const ROLES = {
  SUPER_ADMIN: "超级管理员",
  REVIEWER: "审核人员",
  OPERATOR: "运营人员"
};

function requireRole(user, roles) {
  if (!user) return false;
  const allowed = Array.isArray(roles) ? roles : [roles];
  return allowed.includes(user.role);
}

function canAccessProject(user, projectId, db) {
  if (!user) return false;
  if (user.role === ROLES.SUPER_ADMIN) return true;
  return db.projectMembers.some((pm) => pm.projectId === projectId && pm.userId === user.id);
}

function canAdministerProject(user, projectId, db) {
  if (!user || !db || !Array.isArray(db.projects) || !Array.isArray(db.projectMembers)) return false;
  const project = db.projects.find((item) => item.id === projectId);
  if (!project) return false;
  if (user.role === ROLES.SUPER_ADMIN) return true;
  const membership = db.projectMembers.find((item) => item.projectId === projectId && item.userId === user.id);
  if (!membership) return false;
  return project.ownerId === user.id
    || membership.role === "项目负责人"
    || (Array.isArray(membership.permissions) && membership.permissions.includes("project:admin"));
}

function canOperatePlatformAccount(user, projectId, accountId, db) {
  if (!user || !db || !Array.isArray(db.platformAccounts)) return false;
  if (!canAccessProject(user, projectId, db)) return false;
  const account = db.platformAccounts.find((item) => item.id === accountId
    && item.projectId === projectId);
  if (!account || !isEnabledStatus(account.status)) return false;
  if (canAdministerProject(user, projectId, db)) return true;
  const explicitOperators = [account.operatorUserIds, account.allowedOperatorIds, account.memberUserIds]
    .find((value) => Array.isArray(value));
  return !explicitOperators || explicitOperators.includes(user.id);
}

// Returns null when the user can see every project (super admin), otherwise
// a Set of project ids the user is a member of.
function accessibleProjectIds(user, db) {
  if (user.role === ROLES.SUPER_ADMIN) return null;
  return new Set(db.projectMembers.filter((pm) => pm.userId === user.id).map((pm) => pm.projectId));
}

module.exports = {
  ROLES,
  requireRole,
  canAccessProject,
  canAdministerProject,
  canOperatePlatformAccount,
  accessibleProjectIds
};
