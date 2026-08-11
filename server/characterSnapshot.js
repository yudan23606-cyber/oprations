const { isSensitiveKey } = require("./sanitize");

const VISUAL_IDENTITY_FIELDS = [
  "gender", "age", "appearance", "face", "hair", "clothing", "height", "bodyType",
  "personalityStyle", "visualStyle", "defaultSceneStyle"
];
const VOICE_CONFIG_FIELDS = ["provider", "voiceId", "style", "speed", "pitch", "emotion"];

function normalizedKey(key) {
  return String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function unsafeString(value) {
  const text = String(value).trim();
  return /^[a-z]:[\\/]/i.test(text)
    || /^[/\\]{1,2}[^/\\]/.test(text)
    || /(?:^|[\s"'])(?:\.\.\/|\.\.\\)/.test(text)
    || /^[^\s]+[\\/][^\s]+\.[a-z0-9]{1,8}$/i.test(text)
    || /^(?:sk|pk|rk)-[a-z0-9_-]{8,}$/i.test(text)
    || /^bearer\s+\S+$/i.test(text)
    || /^[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}$/i.test(text);
}

function sensitiveField(key) {
  const normalized = normalizedKey(key);
  return isSensitiveKey(key) || normalized.includes("credential") || normalized.includes("token")
    || normalized.includes("path") || normalized.includes("bytes") || normalized === "data";
}

function collectSensitiveStrings(value, key = "", collected = new Set(), underSensitiveKey = false) {
  const sensitive = underSensitiveKey || sensitiveField(key);
  if (typeof value === "string") {
    if (sensitive && value) collected.add(value);
    return collected;
  }
  if (!value || typeof value !== "object" || Buffer.isBuffer(value)
    || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return collected;
  if (Array.isArray(value)) {
    for (const item of value) collectSensitiveStrings(item, key, collected, sensitive);
    return collected;
  }
  for (const [nestedKey, nested] of Object.entries(value)) {
    collectSensitiveStrings(nested, nestedKey, collected, sensitive);
  }
  return collected;
}

function sanitizeSnapshotString(value, sensitiveStrings) {
  let text = String(value);
  if (unsafeString(text)) return undefined;
  for (const sensitive of [...sensitiveStrings].sort((left, right) => right.length - left.length)) {
    if (sensitive) text = text.split(sensitive).join("[redacted]");
  }
  text = text
    .replace(/\b(?:sk|pk|rk)-[a-z0-9_-]{8,}\b/gi, "[redacted]")
    .replace(/\bbearer\s+\S+/gi, "[redacted]")
    .replace(/\b[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/gi, "[redacted]")
    .replace(/(?:[a-z]:[\\/]|[/\\]{1,2})[^\s"'<>]+/gi, "[redacted]")
    .replace(/\b[^\s"'<>:]+[\\/][^\s"'<>]+\.[a-z0-9]{1,8}\b/gi, "[redacted]");
  return unsafeString(text) ? undefined : text;
}

function sanitizeSnapshotValue(value, sensitiveStrings = new Set()) {
  if (Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  if (typeof value === "string") return sanitizeSnapshotString(value, sensitiveStrings);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSnapshotValue(item, sensitiveStrings)).filter((item) => item !== undefined);
  }
  if (!value || typeof value !== "object") return value;
  const entries = [];
  for (const [key, nested] of Object.entries(value)) {
    if (sensitiveField(key)) continue;
    const safe = sanitizeSnapshotValue(nested, sensitiveStrings);
    if (safe !== undefined) entries.push([key, safe]);
  }
  return Object.fromEntries(entries);
}

function allowlistedObject(value, fields, sensitiveStrings) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(fields.flatMap((field) => {
    if (!Object.hasOwn(value, field)) return [];
    const safe = sanitizeSnapshotValue(value[field], sensitiveStrings);
    return safe === undefined ? [] : [[field, safe]];
  }));
}

function safeSnapshotIdentifier(value, sensitiveStrings) {
  const text = typeof value === "string" ? value.trim() : "";
  const normalized = normalizedKey(text);
  const safe = sanitizeSnapshotValue(text, sensitiveStrings);
  if (!text || safe !== text || normalized.includes("credential") || normalized.includes("password")
    || normalized.includes("secret") || normalized.includes("apikey")) {
    throw new Error("Unsafe snapshot identifier");
  }
  return text;
}

function safeCharacterExecutionSnapshot(access) {
  const sensitiveStrings = collectSensitiveStrings(access);
  return {
    schemaVersion: 1,
    characterId: safeSnapshotIdentifier(access.character.id, sensitiveStrings),
    promptVersionId: safeSnapshotIdentifier(access.promptVersion.id, sensitiveStrings),
    ownerAccountId: safeSnapshotIdentifier(access.ownerAccount.id, sensitiveStrings),
    characterName: sanitizeSnapshotValue(String(access.character.name || ""), sensitiveStrings) || "",
    prompt: sanitizeSnapshotValue(String(access.promptVersion.prompt || ""), sensitiveStrings) || "",
    visualIdentity: allowlistedObject(access.character.visualIdentity, VISUAL_IDENTITY_FIELDS, sensitiveStrings),
    voiceConfig: allowlistedObject(access.character.voiceConfig, VOICE_CONFIG_FIELDS, sensitiveStrings),
    prohibitedExpressions: sanitizeSnapshotValue(Array.isArray(access.character.prohibitedExpressions)
      ? access.character.prohibitedExpressions.map((item) => String(item))
      : [], sensitiveStrings) || []
  };
}

const executionCharacterSnapshot = safeCharacterExecutionSnapshot;

module.exports = {
  VISUAL_IDENTITY_FIELDS,
  VOICE_CONFIG_FIELDS,
  collectSensitiveStrings,
  executionCharacterSnapshot,
  safeCharacterExecutionSnapshot,
  sanitizeSnapshotValue
};
