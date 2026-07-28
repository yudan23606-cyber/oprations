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

function sanitizeSnapshotValue(value) {
  if (Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
  if (typeof value === "string") return unsafeString(value) ? undefined : value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(sanitizeSnapshotValue).filter((item) => item !== undefined);
  if (!value || typeof value !== "object") return value;
  const entries = [];
  for (const [key, nested] of Object.entries(value)) {
    const normalized = normalizedKey(key);
    if (isSensitiveKey(key) || normalized.includes("credential") || normalized.includes("token")
      || normalized.includes("path") || normalized.includes("bytes") || normalized === "data") continue;
    const safe = sanitizeSnapshotValue(nested);
    if (safe !== undefined) entries.push([key, safe]);
  }
  return Object.fromEntries(entries);
}

function allowlistedObject(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(fields.flatMap((field) => {
    if (!Object.hasOwn(value, field)) return [];
    const safe = sanitizeSnapshotValue(value[field]);
    return safe === undefined ? [] : [[field, safe]];
  }));
}

function executionCharacterSnapshot(access) {
  return {
    schemaVersion: 1,
    characterId: access.character.id,
    promptVersionId: access.promptVersion.id,
    ownerAccountId: access.ownerAccount.id,
    characterName: String(access.character.name || ""),
    prompt: String(access.promptVersion.prompt || ""),
    visualIdentity: allowlistedObject(access.character.visualIdentity, VISUAL_IDENTITY_FIELDS),
    voiceConfig: allowlistedObject(access.character.voiceConfig, VOICE_CONFIG_FIELDS),
    prohibitedExpressions: sanitizeSnapshotValue(Array.isArray(access.character.prohibitedExpressions)
      ? access.character.prohibitedExpressions.map((item) => String(item))
      : []) || []
  };
}

module.exports = {
  VISUAL_IDENTITY_FIELDS,
  VOICE_CONFIG_FIELDS,
  executionCharacterSnapshot,
  sanitizeSnapshotValue
};
