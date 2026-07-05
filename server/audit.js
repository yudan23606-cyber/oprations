const { config } = require("./config");
const { id, transaction } = require("./db");

function auditLog({ userId, action, resourceType, resourceId = "", projectId = "", detail = {}, ip = "" }) {
  if (!config.auditEnabled) return;
  transaction((db) => {
    db.auditLogs.unshift({
      id: id("audit"),
      userId,
      projectId,
      action,
      resourceType,
      resourceId,
      detail,
      ip,
      createdAt: new Date().toISOString()
    });
  });
}

module.exports = { auditLog };
