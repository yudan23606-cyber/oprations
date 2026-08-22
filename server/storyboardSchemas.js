const { isSensitiveKey } = require("./sanitize");
const { VISUAL_TYPES, validateShotRoute } = require("./shotRouter");

const NODE_TYPES = Object.freeze([
  "video_script",
  "storyboard_generate",
  "shot_prompt_generate",
  "shot_route",
  "asset_rank",
  "storyboard_review"
]);

const TRANSITIONS = Object.freeze(["none", "cut", "fade", "dissolve", "wipe", "match_cut"]);
const SHOT_SIZES = Object.freeze([
  "extreme_wide", "wide", "full", "medium_wide", "medium",
  "medium_close", "close", "extreme_close", "insert", "overhead"
]);
const CAMERA_ANGLES = Object.freeze(["eye_level", "high", "low", "overhead", "dutch", "pov"]);
const CAMERA_MOVEMENTS = Object.freeze([
  "static", "pan", "tilt", "zoom", "dolly", "truck", "pedestal",
  "tracking", "handheld", "crane", "orbit"
]);
const REVIEW_DECISION_VALUES = Object.freeze([
  "pass", "revise", "changes_required", "reject", "rejected", "uncertain"
]);
const REVIEW_SEVERITY_VALUES = Object.freeze(["info", "warning", "error"]);

const stringSchema = Object.freeze({ type: "string" });
const referenceIdsSchema = Object.freeze({
  type: "array",
  minItems: 1,
  uniqueItems: true,
  items: { type: "string", minLength: 1 }
});
const cameraSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    shotSize: { type: "string", enum: SHOT_SIZES },
    angle: { type: "string", enum: CAMERA_ANGLES },
    movement: { type: "string", enum: CAMERA_MOVEMENTS }
  }
});
const bindingSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["role", "characterId"],
  properties: {
    role: { type: "string", minLength: 1 },
    characterId: { type: "string", minLength: 1 }
  }
});
const routeProperties = Object.freeze({
  visualType: { type: "string", enum: VISUAL_TYPES },
  durationSeconds: { type: "number", exclusiveMinimum: 0 },
  transition: { type: "string", enum: TRANSITIONS },
  camera: cameraSchema,
  description: stringSchema,
  characterBindings: { type: "array", minItems: 1, items: bindingSchema },
  contentKind: stringSchema,
  requiresProductUi: { type: "boolean" },
  productUi: { type: "boolean" },
  exactText: stringSchema,
  consumerFactSourceId: stringSchema,
  factSourceId: stringSchema,
  projectAssetId: stringSchema,
  sourceAssetId: stringSchema,
  assetId: stringSchema,
  title: stringSchema,
  narration: stringSchema,
  dialogue: stringSchema,
  voiceover: stringSchema,
  onScreenText: stringSchema,
  text: stringSchema,
  prompt: stringSchema,
  negativePrompt: stringSchema,
  action: stringSchema,
  setting: stringSchema,
  subject: stringSchema,
  notes: stringSchema,
  caption: stringSchema,
  overlay: stringSchema,
  audio: stringSchema,
  sound: stringSchema,
  music: stringSchema,
  style: stringSchema,
  lighting: stringSchema,
  referenceIds: referenceIdsSchema
});

const scriptSceneSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["sequence", "durationSeconds", "characterIds"],
  anyOf: [
    { required: ["narration"] },
    { required: ["dialogue"] },
    { required: ["text"] }
  ],
  properties: {
    sequence: { type: "integer", minimum: 1 },
    narration: { type: "string", minLength: 1 },
    dialogue: stringSchema,
    text: stringSchema,
    durationSeconds: { type: "number", exclusiveMinimum: 0 },
    characterIds: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "string", minLength: 1 }
    },
    referenceIds: referenceIdsSchema
  }
});
const storyboardShotSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["visualType", "durationSeconds", "transition", "description", "characterBindings"],
  properties: routeProperties
});

const JSON_SCHEMAS = Object.freeze({
  video_script: {
    type: "object",
    additionalProperties: false,
    required: ["title", "totalDurationSeconds", "referenceIds", "scenes"],
    properties: {
      title: { type: "string", minLength: 1 },
      totalDurationSeconds: { type: "number", exclusiveMinimum: 0 },
      referenceIds: referenceIdsSchema,
      scenes: { type: "array", minItems: 1, items: scriptSceneSchema }
    }
  },
  storyboard_generate: {
    type: "object",
    additionalProperties: false,
    required: ["totalDurationSeconds", "referenceIds", "shots"],
    properties: {
      totalDurationSeconds: { type: "number", exclusiveMinimum: 0 },
      referenceIds: referenceIdsSchema,
      shots: { type: "array", minItems: 1, items: storyboardShotSchema }
    }
  },
  shot_prompt_generate: {
    type: "object",
    additionalProperties: false,
    required: ["shotId", "prompt", "referenceIds"],
    properties: {
      shotId: { type: "string", minLength: 1 },
      prompt: { type: "string", minLength: 1 },
      negativePrompt: stringSchema,
      referenceIds: referenceIdsSchema
    }
  },
  shot_route: {
    type: "object",
    additionalProperties: false,
    required: ["shotId", "visualType", "durationSeconds", "transition"],
    properties: { shotId: { type: "string", minLength: 1 }, ...routeProperties }
  },
  asset_rank: {
    type: "object",
    additionalProperties: false,
    required: ["shotId", "rankings"],
    properties: {
      shotId: { type: "string", minLength: 1 },
      rankings: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["candidateId", "rank", "score", "reason"],
          properties: {
            candidateId: { type: "string", minLength: 1 },
            rank: { type: "integer", minimum: 1 },
            score: { type: "number", minimum: 0, maximum: 1 },
            reason: { type: "string", minLength: 1, maxLength: 500 }
          }
        }
      }
    }
  },
  storyboard_review: {
    type: "object",
    additionalProperties: false,
    required: ["decision", "summary", "referenceIds", "issues"],
    properties: {
      decision: { type: "string", enum: REVIEW_DECISION_VALUES },
      summary: { type: "string", minLength: 1 },
      referenceIds: referenceIdsSchema,
      issues: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["severity", "message"],
          properties: {
            severity: { type: "string", enum: REVIEW_SEVERITY_VALUES },
            shotId: stringSchema,
            message: { type: "string", minLength: 1 }
          }
        }
      }
    }
  }
});

const REVIEW_DECISIONS = new Set(REVIEW_DECISION_VALUES);
const REVIEW_SEVERITIES = new Set(REVIEW_SEVERITY_VALUES);
const TEXT_GROUNDING_NODES = new Set([
  "video_script", "storyboard_generate", "shot_prompt_generate", "storyboard_review"
]);
const SCRIPT_ROOT_FIELDS = new Set(Object.keys(JSON_SCHEMAS.video_script.properties));
const SCRIPT_SCENE_FIELDS = new Set(Object.keys(scriptSceneSchema.properties));
const STORYBOARD_ROOT_FIELDS = new Set(Object.keys(JSON_SCHEMAS.storyboard_generate.properties));
const STORYBOARD_SHOT_FIELDS = new Set(Object.keys(storyboardShotSchema.properties));
const PROMPT_FIELDS = new Set(Object.keys(JSON_SCHEMAS.shot_prompt_generate.properties));
const ROUTE_FIELDS = new Set(Object.keys(JSON_SCHEMAS.shot_route.properties));
const RANK_FIELDS = new Set(Object.keys(JSON_SCHEMAS.asset_rank.properties));
const RANKING_FIELDS = new Set(Object.keys(JSON_SCHEMAS.asset_rank.properties.rankings.items.properties));
const REVIEW_FIELDS = new Set(Object.keys(JSON_SCHEMAS.storyboard_review.properties));
const ISSUE_FIELDS = new Set(Object.keys(JSON_SCHEMAS.storyboard_review.properties.issues.items.properties));
const CAMERA_FIELDS = new Set(Object.keys(cameraSchema.properties));
const BINDING_FIELDS = new Set(Object.keys(bindingSchema.properties));
const SUSPICIOUS_PROVENANCE_TERMS = /\b(?:bank|banking|interview|resume)\b|银行|面试|简历/giu;
const HIGH_RISK_CLAIM_PATTERNS = Object.freeze([
  /[$¥€£]\s*\d[\d,.]*/giu,
  /\b\d[\d,.]*\s*(?:%|percent|usd|rmb|dollars?|yuan)\b|\d[\d,.]*\s*(?:元|美元|人民币|百分比)/giu,
  /\b(?:guarantee(?:d|s|ing)?|cure(?:d|s|ing)?|refund(?:ed|s|ing)?|risk[- ]?free)\b|保证|治愈|退款|无风险|百分之百/giu
]);

function invalidOutput(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function plainObject(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype) {
    throw invalidOutput(`${field} must be a JSON object`);
  }
  return value;
}

function requiredText(value, field) {
  if (typeof value !== "string" || !value.trim()) throw invalidOutput(`${field} is required`);
  return value;
}

function positiveNumber(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw invalidOutput(`${field} must be a positive number`);
  }
  return value;
}

function normalizedKey(key) {
  return String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function forbiddenOutputKey(key) {
  const normalized = normalizedKey(key);
  return isSensitiveKey(key)
    || normalized.includes("credential")
    || normalized.includes("path")
    || normalized.includes("bytes")
    || normalized.includes("buffer")
    || normalized === "binary"
    || normalized === "payload";
}

function unsafeOutputString(value) {
  const text = String(value);
  return /\b(?:sk|pk|rk)-[a-z0-9_-]{8,}\b/i.test(text)
    || /\bbearer\s+\S+/i.test(text)
    || /\b[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/i.test(text)
    || /\bgh[pousr]_[a-z0-9_]{20,}\b/i.test(text)
    || /\bxox[baprs]-[a-z0-9-]{10,}\b/i.test(text)
    || /\bAKIA[0-9A-Z]{16}\b/.test(text)
    || /(?:^|[\s"'])(?:[a-z]:[\\/]|[/\\]{1,2}|\.\.[\\/])[^\s"'<>]*/i.test(text);
}

function assertJsonSafe(value, key = "output") {
  if (Buffer.isBuffer(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    throw invalidOutput(`${key} contains binary output`);
  }
  if (typeof value === "string") {
    if (unsafeOutputString(value)) throw invalidOutput(`${key} contains a sensitive token or path`);
    return;
  }
  if (value === undefined) return;
  if (!value || typeof value !== "object") return;
  if (value instanceof Date || Object.getPrototypeOf(value) !== Object.prototype && !Array.isArray(value)) {
    throw invalidOutput(`${key} is not JSON-safe`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonSafe(item, `${key}[${index}]`));
    return;
  }
  for (const [nestedKey, nested] of Object.entries(value)) {
    if (forbiddenOutputKey(nestedKey)) throw invalidOutput(`${nestedKey} is a sensitive output field`);
    assertJsonSafe(nested, nestedKey);
  }
}

function assertOnlyFields(value, allowedFields, field) {
  plainObject(value, field);
  for (const key of Object.keys(value)) {
    if (!allowedFields.has(key)) throw invalidOutput(`${field}.${key} is not an allowed schema field`);
  }
}

function validateSchemaValue(schema, value, field) {
  if (schema.type === "object") plainObject(value, field);
  if (schema.type === "array" && !Array.isArray(value)) throw invalidOutput(`${field} must be an array`);
  if (schema.type === "string" && typeof value !== "string") throw invalidOutput(`${field} must be a string`);
  if (schema.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
    throw invalidOutput(`${field} must be a number`);
  }
  if (schema.type === "integer" && !Number.isInteger(value)) throw invalidOutput(`${field} must be an integer`);
  if (schema.type === "boolean" && typeof value !== "boolean") throw invalidOutput(`${field} must be a boolean`);
  if (schema.enum && !schema.enum.includes(value)) throw invalidOutput(`${field} is outside its schema enum`);
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    throw invalidOutput(`${field} is shorter than its schema minimum`);
  }
  if (schema.minimum !== undefined && value < schema.minimum) throw invalidOutput(`${field} is below its schema minimum`);
  if (schema.maximum !== undefined && value > schema.maximum) throw invalidOutput(`${field} exceeds its schema maximum`);
  if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
    throw invalidOutput(`${field} must exceed its schema minimum`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw invalidOutput(`${field} has too few schema items`);
    }
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      throw invalidOutput(`${field} must contain unique schema items`);
    }
    if (schema.items) value.forEach((item, index) => validateSchemaValue(schema.items, item, `${field}[${index}]`));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const required of schema.required || []) {
      if (!Object.hasOwn(value, required)) throw invalidOutput(`${field}.${required} is required by the schema`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties || {}, key)) {
          throw invalidOutput(`${field}.${key} is an additional schema field`);
        }
      }
    }
    for (const [key, nestedSchema] of Object.entries(schema.properties || {})) {
      if (Object.hasOwn(value, key)) validateSchemaValue(nestedSchema, value[key], `${field}.${key}`);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const valid = schema.anyOf.some((candidate) => {
      try {
        validateSchemaValue(candidate, value, field);
        return true;
      } catch {
        return false;
      }
    });
    if (!valid) throw invalidOutput(`${field} does not match any allowed schema shape`);
  }
}

function allowedSet(context, key) {
  return new Set(Array.isArray(context?.[key]) ? context[key] : []);
}

function assertAllowedId(value, allowed, field) {
  const identifier = requiredText(value, field);
  if (!allowed.has(identifier)) throw invalidOutput(`${field} is not a current allowed or offered ID`);
}

function assertAllowedReferences(value, context) {
  if (Array.isArray(value)) {
    value.forEach((item) => assertAllowedReferences(item, context));
    return;
  }
  if (!value || typeof value !== "object") return;
  const characters = allowedSet(context, "allowedCharacterIds");
  const candidates = allowedSet(context, "allowedCandidateIds");
  const assets = allowedSet(context, "allowedAssetIds");
  const facts = allowedSet(context, "allowedFactSourceIds");
  const shots = allowedSet(context, "allowedShotIds");
  const sources = allowedSet(context, "allowedSourceIds");
  for (const [nestedKey, nested] of Object.entries(value)) {
    const normalized = normalizedKey(nestedKey);
    if (["characterid", "primarycharacterid"].includes(normalized)) {
      assertAllowedId(nested, characters, nestedKey);
    } else if (["characterids", "supportingcharacterids"].includes(normalized) && Array.isArray(nested)) {
      nested.forEach((item) => assertAllowedId(item, characters, nestedKey));
    } else if (normalized === "candidateid") {
      assertAllowedId(nested, candidates, nestedKey);
    } else if (normalized === "candidateids" && Array.isArray(nested)) {
      nested.forEach((item) => assertAllowedId(item, candidates, nestedKey));
    } else if (["assetid", "projectassetid", "sourceassetid"].includes(normalized)) {
      if (nested !== undefined && nested !== null && nested !== "") assertAllowedId(nested, assets, nestedKey);
    } else if (["consumerfactsourceid", "factsourceid"].includes(normalized)) {
      assertAllowedId(nested, facts, nestedKey);
    } else if (normalized === "shotid") {
      assertAllowedId(nested, shots, nestedKey);
    } else if (["referenceids", "sourceids"].includes(normalized) && Array.isArray(nested)) {
      nested.forEach((item) => assertAllowedId(item, sources, nestedKey));
    }
    assertAllowedReferences(nested, context);
  }
}

function referencedProvenance(output, context) {
  const sources = context?.sourceTextById;
  if (sources && typeof sources === "object" && !Array.isArray(sources)) {
    return (Array.isArray(output.referenceIds) ? output.referenceIds : [])
      .map((sourceId) => String(sources[sourceId] || ""))
      .join("\n");
  }
  return String(context?.provenanceText || "");
}

function outputStrings(value, strings = []) {
  if (typeof value === "string") strings.push(value);
  else if (Array.isArray(value)) value.forEach((item) => outputStrings(item, strings));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => outputStrings(item, strings));
  return strings;
}

function assertDynamicProvenance(nodeType, output, context) {
  if (TEXT_GROUNDING_NODES.has(nodeType)) {
    if (!Array.isArray(output.referenceIds) || !output.referenceIds.length) {
      throw invalidOutput(`${nodeType}.referenceIds requires at least one current source for provenance`);
    }
    if (new Set(output.referenceIds).size !== output.referenceIds.length) {
      throw invalidOutput(`${nodeType}.referenceIds must be unique`);
    }
  }
  const provenance = referencedProvenance(output, context).toLocaleLowerCase();
  const serialized = JSON.stringify(output);
  const terms = serialized.match(SUSPICIOUS_PROVENANCE_TERMS) || [];
  for (const term of terms) {
    if (!provenance.includes(term.toLocaleLowerCase())) {
      throw invalidOutput(`Dynamic content provenance does not allow "${term}"`);
    }
  }
  for (const text of outputStrings(output)) {
    for (const pattern of HIGH_RISK_CLAIM_PATTERNS) {
      pattern.lastIndex = 0;
      for (const claim of text.match(pattern) || []) {
        if (!provenance.includes(claim.toLocaleLowerCase())) {
          throw invalidOutput(`Dynamic claim "${claim}" is not grounded in the referenced source`);
        }
      }
    }
  }
}

function assertCurrentShot(output, context) {
  const currentShotId = String(context?.currentShotId || "").trim();
  if (currentShotId && output.shotId !== currentShotId) {
    throw invalidOutput("Output shotId must match the current shot");
  }
}

function assertDuration(total, target, field) {
  if (!Number.isFinite(target) || target <= 0) return;
  const tolerance = Math.max(1, target * 0.1);
  if (Math.abs(total - target) > tolerance) {
    throw invalidOutput(`${field} is outside the target duration tolerance`);
  }
}

function validateReferenceIds(value, field) {
  if (!Array.isArray(value) || !value.length) throw invalidOutput(`${field} must be a non-empty array`);
  value.forEach((item) => requiredText(item, field));
  if (new Set(value).size !== value.length) throw invalidOutput(`${field} must contain unique source IDs`);
}

function validateVideoScript(output, context) {
  assertOnlyFields(output, SCRIPT_ROOT_FIELDS, "video_script");
  requiredText(output.title, "video_script.title");
  validateReferenceIds(output.referenceIds, "video_script.referenceIds");
  if (!Array.isArray(output.scenes) || !output.scenes.length) {
    throw invalidOutput("video_script.scenes must be a non-empty array");
  }
  let total = 0;
  output.scenes.forEach((scene, index) => {
    const field = `video_script.scenes[${index}]`;
    assertOnlyFields(scene, SCRIPT_SCENE_FIELDS, field);
    if (!Number.isInteger(scene.sequence) || scene.sequence <= 0) throw invalidOutput(`${field}.sequence is invalid`);
    requiredText(scene.narration ?? scene.dialogue ?? scene.text, `${field}.narration`);
    if (!Array.isArray(scene.characterIds) || !scene.characterIds.length) {
      throw invalidOutput(`${field}.characterIds must be a non-empty array`);
    }
    total += positiveNumber(scene.durationSeconds, `${field}.durationSeconds`);
  });
  if (Math.abs(positiveNumber(output.totalDurationSeconds, "video_script.totalDurationSeconds") - total) > 0.01) {
    throw invalidOutput("video_script total duration does not match its scenes");
  }
  assertDuration(total, context?.targetDurationSeconds, "video_script duration");
}

function validateBindings(bindings, field, context = {}) {
  if (!Array.isArray(bindings) || !bindings.length) throw invalidOutput(`${field} requires characterBindings`);
  const characterIds = [];
  const roles = bindings.map((binding, index) => {
    assertOnlyFields(binding, BINDING_FIELDS, `${field}.characterBindings[${index}]`);
    characterIds.push(requiredText(binding.characterId, `${field}.characterBindings[${index}].characterId`));
    return requiredText(binding.role, `${field}.characterBindings[${index}].role`);
  });
  if (new Set(characterIds).size !== characterIds.length) {
    throw invalidOutput(`${field} character bindings cannot contain duplicate characters`);
  }
  const allowedCharacterIds = new Set(context.allowedCharacterIds || []);
  if (allowedCharacterIds.size && characterIds.some((characterId) => !allowedCharacterIds.has(characterId))) {
    throw invalidOutput(`${field} character binding is not currently allowed`);
  }
  if (new Set(roles).size !== roles.length || roles.filter((role) => role === "primary").length !== 1) {
    throw invalidOutput(`${field} character roles are invalid`);
  }
  const primaryIndex = roles.indexOf("primary");
  if (context.primaryCharacterId && characterIds[primaryIndex] !== context.primaryCharacterId) {
    throw invalidOutput(`${field} primary character must match the live video project primary`);
  }
}

function validateStoryboard(output, context) {
  assertOnlyFields(output, STORYBOARD_ROOT_FIELDS, "storyboard_generate");
  validateReferenceIds(output.referenceIds, "storyboard_generate.referenceIds");
  if (!Array.isArray(output.shots) || !output.shots.length) {
    throw invalidOutput("storyboard_generate.shots must be a non-empty array");
  }
  let total = 0;
  output.shots.forEach((shot, index) => {
    const field = `storyboard_generate.shots[${index}]`;
    assertOnlyFields(shot, STORYBOARD_SHOT_FIELDS, field);
    if (shot.camera !== undefined) assertOnlyFields(shot.camera, CAMERA_FIELDS, `${field}.camera`);
    validateShotRoute(shot, { consumerFactSourceIds: context?.allowedFactSourceIds || [] });
    total += shot.durationSeconds;
    requiredText(shot.description, `${field}.description`);
    validateBindings(shot.characterBindings, field, context);
  });
  if (Math.abs(positiveNumber(output.totalDurationSeconds, "storyboard_generate.totalDurationSeconds") - total) > 0.01) {
    throw invalidOutput("storyboard_generate total duration does not match its shots");
  }
  assertDuration(total, context?.targetDurationSeconds, "storyboard_generate duration");
}

function validatePrompt(output, context) {
  assertOnlyFields(output, PROMPT_FIELDS, "shot_prompt_generate");
  requiredText(output.shotId, "shot_prompt_generate.shotId");
  assertCurrentShot(output, context);
  requiredText(output.prompt, "shot_prompt_generate.prompt");
  validateReferenceIds(output.referenceIds, "shot_prompt_generate.referenceIds");
  if (output.negativePrompt !== undefined && typeof output.negativePrompt !== "string") {
    throw invalidOutput("shot_prompt_generate.negativePrompt must be a string");
  }
}

function validateRoute(output, context) {
  assertOnlyFields(output, ROUTE_FIELDS, "shot_route");
  requiredText(output.shotId, "shot_route.shotId");
  assertCurrentShot(output, context);
  if (output.camera !== undefined) assertOnlyFields(output.camera, CAMERA_FIELDS, "shot_route.camera");
  validateShotRoute(output, { consumerFactSourceIds: context?.allowedFactSourceIds || [] });
  const bindings = output.characterBindings ?? context?.currentCharacterBindings;
  if (bindings !== undefined) validateBindings(bindings, "shot_route", context);
}

function validateRank(output, context) {
  assertOnlyFields(output, RANK_FIELDS, "asset_rank");
  requiredText(output.shotId, "asset_rank.shotId");
  assertCurrentShot(output, context);
  if (!Array.isArray(output.rankings) || !output.rankings.length) {
    throw invalidOutput("asset_rank.rankings must be a non-empty array");
  }
  const ranks = new Set();
  const candidates = new Set();
  output.rankings.forEach((ranking, index) => {
    const field = `asset_rank.rankings[${index}]`;
    assertOnlyFields(ranking, RANKING_FIELDS, field);
    requiredText(ranking.candidateId, `${field}.candidateId`);
    if (!Number.isInteger(ranking.rank) || ranking.rank <= 0 || ranks.has(ranking.rank)) {
      throw invalidOutput("asset_rank ranks must be unique positive integers");
    }
    if (candidates.has(ranking.candidateId)) throw invalidOutput("asset_rank candidates must be unique");
    if (typeof ranking.score !== "number" || !Number.isFinite(ranking.score)
      || ranking.score < 0 || ranking.score > 1) {
      throw invalidOutput("asset_rank score must be from 0 through 1");
    }
    requiredText(ranking.reason, `${field}.reason`);
    if (ranking.reason.length > 500) throw invalidOutput("asset_rank reason exceeds its allowed length");
    ranks.add(ranking.rank);
    candidates.add(ranking.candidateId);
  });
}

function validateReview(output) {
  assertOnlyFields(output, REVIEW_FIELDS, "storyboard_review");
  if (!REVIEW_DECISIONS.has(output.decision)) throw invalidOutput("storyboard_review.decision is invalid");
  requiredText(output.summary, "storyboard_review.summary");
  validateReferenceIds(output.referenceIds, "storyboard_review.referenceIds");
  if (!Array.isArray(output.issues)) throw invalidOutput("storyboard_review.issues must be an array");
  output.issues.forEach((issue, index) => {
    const field = `storyboard_review.issues[${index}]`;
    assertOnlyFields(issue, ISSUE_FIELDS, field);
    if (!REVIEW_SEVERITIES.has(issue.severity)) throw invalidOutput("storyboard_review issue severity is invalid");
    requiredText(issue.message, `${field}.message`);
  });
}

const NODE_VALIDATORS = {
  video_script: validateVideoScript,
  storyboard_generate: validateStoryboard,
  shot_prompt_generate: validatePrompt,
  shot_route: validateRoute,
  asset_rank: validateRank,
  storyboard_review: validateReview
};

function validateStoryboardOutput(nodeType, output, context = {}) {
  const validator = NODE_VALIDATORS[nodeType];
  if (!validator) throw invalidOutput(`Unsupported storyboard node type "${nodeType}"`);
  plainObject(output, `${nodeType} output`);
  assertJsonSafe(output);
  validateSchemaValue(JSON_SCHEMAS[nodeType], output, `${nodeType} output`);
  assertAllowedReferences(output, context);
  validator(output, context);
  assertDynamicProvenance(nodeType, output, context);
  return structuredClone(output);
}

module.exports = {
  JSON_SCHEMAS,
  NODE_TYPES,
  validateStoryboardOutput
};
