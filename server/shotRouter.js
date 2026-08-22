const { isSensitiveKey } = require("./sanitize");

const VISUAL_TYPES = Object.freeze([
  "ai_video", "project_asset", "screen_recording", "image",
  "ui_demo", "text_animation", "chart", "avatar"
]);
const VISUAL_TYPE_SET = new Set(VISUAL_TYPES);
const SHOT_SIZES = new Set([
  "extreme_wide", "wide", "full", "medium_wide", "medium",
  "medium_close", "close", "extreme_close", "insert", "overhead"
]);
const CAMERA_ANGLES = new Set([
  "eye_level", "high", "low", "overhead", "dutch", "pov"
]);
const CAMERA_MOVEMENTS = new Set([
  "static", "pan", "tilt", "zoom", "dolly", "truck", "pedestal",
  "tracking", "handheld", "crane", "orbit"
]);
const TRANSITIONS = new Set([
  "none", "cut", "fade", "dissolve", "wipe", "match_cut"
]);
const UNSUITABLE_EXACT_TEXT_TYPES = new Set(["ai_video", "image", "avatar"]);

function invalidUse(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function safeClone(value) {
  if (Array.isArray(value)) return value.map(safeClone);
  if (Buffer.isBuffer(value)
    || value instanceof ArrayBuffer
    || ArrayBuffer.isView(value)) return undefined;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, nested]) => {
      const normalized = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
      return !isSensitiveKey(key)
        && !Buffer.isBuffer(nested)
        && !(nested instanceof ArrayBuffer)
        && !ArrayBuffer.isView(nested)
        && !normalized.includes("path")
        && !normalized.includes("bytes")
        && !normalized.includes("buffer")
        && !normalized.includes("credential")
        && normalized !== "ownerprojectid"
        && normalized !== "owneraccountid"
        && normalized !== "knowledgerules"
        && normalized !== "ownerassets"
        && normalized !== "ownerprojectassets"
        && normalized !== "ownerknowledge"
        && normalized !== "ownerknowledgebase"
        && normalized !== "ownerprojectknowledge"
        && normalized !== "ownerprojectknowledgebase"
        && normalized !== "error"
        && normalized !== "errors"
        && normalized !== "rawerror"
        && normalized !== "errordetails"
        && normalized !== "stack";
    })
    .map(([key, nested]) => [key, safeClone(nested)]));
}

function enumValue(value, values, field) {
  if (typeof value !== "string" || !values.has(value)) {
    throw invalidUse(`${field} is invalid`);
  }
  return value;
}

function validateCamera(input) {
  const hasCamera = Object.hasOwn(input, "camera");
  const topLevelFields = ["shotSize", "cameraShot", "cameraAngle", "cameraMovement"];
  const hasTopLevelCamera = topLevelFields.some((field) => Object.hasOwn(input, field));
  if (!hasCamera && !hasTopLevelCamera) return undefined;
  const camera = hasCamera ? input.camera : {};
  if (!camera || typeof camera !== "object" || Array.isArray(camera)) {
    throw invalidUse("camera is invalid");
  }
  const valueFor = (nestedField, aliases, fallback, values, label) => {
    const supplied = [];
    if (Object.hasOwn(camera, nestedField)) supplied.push(camera[nestedField]);
    for (const alias of aliases) {
      if (Object.hasOwn(input, alias)) supplied.push(input[alias]);
    }
    for (const value of supplied) enumValue(value, values, label);
    if (new Set(supplied).size > 1) throw invalidUse(`${label} is contradictory`);
    return supplied.length ? supplied[0] : fallback;
  };
  return {
    shotSize: valueFor("shotSize", ["shotSize", "cameraShot"], "medium", SHOT_SIZES, "camera shot size"),
    angle: valueFor("angle", ["cameraAngle"], "eye_level", CAMERA_ANGLES, "camera angle"),
    movement: valueFor("movement", ["cameraMovement"], "static", CAMERA_MOVEMENTS, "camera movement")
  };
}

function factSourceIds(context) {
  if (Array.isArray(context.consumerFactSourceIds)) return context.consumerFactSourceIds;
  if (Array.isArray(context.consumerFactSources)) {
    return context.consumerFactSources.map((item) => typeof item === "string" ? item : item && item.id).filter(Boolean);
  }
  return [];
}

function validateShotRoute(input = {}, context = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw invalidUse("shot input is required");
  }
  if (!VISUAL_TYPE_SET.has(input.visualType)) throw invalidUse("visualType is invalid");
  if (typeof input.durationSeconds !== "number"
    || !Number.isFinite(input.durationSeconds)
    || input.durationSeconds <= 0) {
    throw invalidUse("durationSeconds must be positive");
  }
  const transition = Object.hasOwn(input, "transition")
    ? enumValue(input.transition, TRANSITIONS, "transition")
    : "cut";
  const camera = validateCamera(input);

  const productUi = input.contentKind === "product_ui"
    || input.requiresProductUi === true
    || input.productUi === true;
  if (productUi && input.visualType === "ai_video") {
    throw invalidUse("Product UI cannot be routed to AI video");
  }
  const exactText = typeof input.exactText === "string" && input.exactText.length > 0;
  if (exactText && UNSUITABLE_EXACT_TEXT_TYPES.has(input.visualType)) {
    throw invalidUse("Exact text requires a deterministic visual route");
  }
  if (input.visualType === "chart") {
    const sourceId = typeof input.consumerFactSourceId === "string"
      ? input.consumerFactSourceId.trim()
      : "";
    if (!sourceId || !factSourceIds(context).includes(sourceId)) {
      throw invalidUse("Chart requires a live consumer fact source");
    }
  }
  const routed = safeClone({ ...input, transition });
  for (const field of ["shotSize", "cameraShot", "cameraAngle", "cameraMovement"]) delete routed[field];
  if (camera) routed.camera = camera;
  else delete routed.camera;
  return routed;
}

module.exports = {
  VISUAL_TYPES,
  validateShotRoute
};
