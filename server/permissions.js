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

// Returns null when the user can see every project (super admin), otherwise
// a Set of project ids the user is a member of.
function accessibleProjectIds(user, db) {
  if (user.role === ROLES.SUPER_ADMIN) return null;
  return new Set(db.projectMembers.filter((pm) => pm.userId === user.id).map((pm) => pm.projectId));
}

module.exports = { ROLES, requireRole, canAccessProject, accessibleProjectIds };
