const ACTIVE = new Set(["active", "enabled", "启用"]);
const INACTIVE = new Set(["inactive", "disabled", "stopped", "停用", "已停用"]);

export function characterStatusState(value) {
  const status = String(value == null ? "" : value).trim().toLowerCase();
  if (ACTIVE.has(status)) return { active: true, known: true, label: "启用", className: "green" };
  if (INACTIVE.has(status)) return { active: false, known: true, label: "停用", className: "red" };
  return { active: false, known: false, label: "状态异常", className: "red" };
}

export function isCharacterInactive(value) {
  return !characterStatusState(value).active;
}
