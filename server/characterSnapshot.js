const { isSensitiveKey } = require("./sanitize");

const VISUAL_IDENTITY_FIELDS = [
  "gender", "age", "appearance", "face", "hair", "clothing", "height", "bodyType",
  "personalityStyle", "visualStyle", "defaultSceneStyle"
];
const VOICE_CONFIG_FIELDS = ["provider", "voiceId", "style", "speed", "pitch", "emotion"];
const MIN_SENSITIVE_PRIMITIVE_LENGTH = 4;
const MIN_PIN_OTP_LENGTH = 3;
const SENSITIVE_TOKEN_FAMILIES = new Set([
  "authorization", "credential", "password", "secret", "token", "pin", "otp", "path", "bytes"
]);
const SENSITIVE_COMPACT_KEYS = new Set([
  "apikey", "accesstoken", "refreshtoken", "bearertoken", "idtoken", "privatekey", "clientsecret"
]);
const PIN_OTP_COMPACT_KEYS = new Set(["pin", "pincode", "otp", "otpcode"]);
const PIN_OTP_COMPACT_SUFFIXES = ["pincode", "otpcode", "pin", "otp"];
const NUMERIC_LITERAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const NUMERIC_TOKEN_PATTERN = /(^|[^a-z0-9_.])([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(?![a-z0-9_.])/gi;
const RAW_SENSITIVE_NUMERIC_LEXEMES = Symbol("rawSensitiveNumericLexemes");
const MAX_RAW_SENSITIVE_NUMERIC_LEXEMES = 100;
const MAX_RAW_SENSITIVE_NUMERIC_LEXEME_LENGTH = 128;
const MAX_RAW_JSON_DEPTH = 100;

function normalizedKey(key) {
  return String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function keyTokens(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function singularToken(token) {
  return ({
    credentials: "credential",
    passwords: "password",
    secrets: "secret",
    tokens: "token",
    pins: "pin",
    otps: "otp",
    keys: "key",
    paths: "path"
  })[token] || token;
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

function compactPinOtpKey(normalized) {
  if (PIN_OTP_COMPACT_KEYS.has(normalized)) return true;
  return PIN_OTP_COMPACT_SUFFIXES.some((suffix) => normalized.length > suffix.length
    && normalized.endsWith(suffix));
}

function sensitiveFieldPolicy(key) {
  const normalized = normalizedKey(key);
  const tokens = keyTokens(key).map(singularToken);
  if (tokens.includes("pin") || tokens.includes("otp") || compactPinOtpKey(normalized)) {
    return "pinOtp";
  }
  if (isSensitiveKey(key)
    || tokens.some((token) => SENSITIVE_TOKEN_FAMILIES.has(token))
    || normalized === "data"
    || SENSITIVE_COMPACT_KEYS.has(normalized)
    || tokens.some((token, index) => token === "api" && tokens[index + 1] === "key")
    || tokens.some((token, index) => token === "private" && tokens[index + 1] === "key")
    || tokens.some((token, index) => token === "client" && tokens[index + 1] === "secret")) {
    return "generic";
  }
  return null;
}

function numericSensitiveValues(collected) {
  if (!(collected.numericValues instanceof Set)) {
    Object.defineProperty(collected, "numericValues", {
      configurable: false,
      enumerable: false,
      value: new Set(),
      writable: false
    });
  }
  return collected.numericValues;
}

function rawJsonContextError(message = "Invalid JSON body") {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function normalizedNumericToken(value) {
  const match = String(value).match(/^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i);
  if (!match) return null;
  const fraction = match[3] === undefined ? (match[4] || "") : match[3];
  let digits = `${match[2] || ""}${fraction}`.replace(/^0+/, "");
  if (!digits) return "0e0";
  let exponent = BigInt(match[5] || "0") - BigInt(fraction.length);
  const trailingZeros = digits.match(/0+$/)?.[0].length || 0;
  if (trailingZeros) {
    digits = digits.slice(0, -trailingZeros);
    exponent += BigInt(trailingZeros);
  }
  const sign = match[1] === "-" ? "-" : "";
  return `${sign}${digits}e${exponent}`;
}

function collectRawSensitiveNumericLexemes(rawJson) {
  if (typeof rawJson !== "string") throw rawJsonContextError();
  const captured = new Set();
  let index = 0;

  const fail = () => { throw rawJsonContextError(); };
  const skipWhitespace = () => {
    while (/[\t\n\r ]/.test(rawJson[index] || "")) index += 1;
  };
  const scanString = () => {
    if (rawJson[index] !== "\"") fail();
    const start = index;
    index += 1;
    while (index < rawJson.length) {
      const char = rawJson[index];
      if (char === "\"") {
        index += 1;
        return rawJson.slice(start, index);
      }
      if (char === "\\") {
        index += 1;
        const escaped = rawJson[index];
        if (!escaped) fail();
        if (escaped === "u") {
          if (!/^[0-9a-f]{4}$/i.test(rawJson.slice(index + 1, index + 5))) fail();
          index += 5;
          continue;
        }
        if (!"\"\\/bfnrt".includes(escaped)) fail();
        index += 1;
        continue;
      }
      if (char.charCodeAt(0) <= 0x1f) fail();
      index += 1;
    }
    fail();
  };
  const scanNumber = () => {
    const start = index;
    if (rawJson[index] === "-") index += 1;
    if (rawJson[index] === "0") {
      index += 1;
      if (/\d/.test(rawJson[index] || "")) fail();
    } else if (/[1-9]/.test(rawJson[index] || "")) {
      while (/\d/.test(rawJson[index] || "")) index += 1;
    } else {
      fail();
    }
    if (rawJson[index] === ".") {
      index += 1;
      if (!/\d/.test(rawJson[index] || "")) fail();
      while (/\d/.test(rawJson[index] || "")) index += 1;
    }
    if (rawJson[index] === "e" || rawJson[index] === "E") {
      index += 1;
      if (rawJson[index] === "+" || rawJson[index] === "-") index += 1;
      if (!/\d/.test(rawJson[index] || "")) fail();
      while (/\d/.test(rawJson[index] || "")) index += 1;
    }
    return rawJson.slice(start, index);
  };
  const captureNumber = (lexeme, policy) => {
    if (!policy) return;
    const minimumLength = policy === "pinOtp" ? MIN_PIN_OTP_LENGTH : MIN_SENSITIVE_PRIMITIVE_LENGTH;
    if (lexeme.length < minimumLength) return;
    if (lexeme.length > MAX_RAW_SENSITIVE_NUMERIC_LEXEME_LENGTH) {
      throw rawJsonContextError("Sensitive numeric JSON value is too long");
    }
    if (!captured.has(lexeme) && captured.size >= MAX_RAW_SENSITIVE_NUMERIC_LEXEMES) {
      throw rawJsonContextError("Too many sensitive numeric JSON values");
    }
    captured.add(lexeme);
  };
  const parseValue = (policy, depth) => {
    if (depth > MAX_RAW_JSON_DEPTH) throw rawJsonContextError("JSON body is too deeply nested");
    skipWhitespace();
    const char = rawJson[index];
    if (char === "\"") {
      scanString();
      return;
    }
    if (char === "{") {
      index += 1;
      skipWhitespace();
      if (rawJson[index] === "}") {
        index += 1;
        return;
      }
      while (index < rawJson.length) {
        const keyLiteral = scanString();
        let key;
        try {
          key = JSON.parse(keyLiteral);
        } catch {
          fail();
        }
        skipWhitespace();
        if (rawJson[index] !== ":") fail();
        index += 1;
        parseValue(sensitiveFieldPolicy(key) || policy, depth + 1);
        skipWhitespace();
        if (rawJson[index] === "}") {
          index += 1;
          return;
        }
        if (rawJson[index] !== ",") fail();
        index += 1;
        skipWhitespace();
      }
      fail();
    }
    if (char === "[") {
      index += 1;
      skipWhitespace();
      if (rawJson[index] === "]") {
        index += 1;
        return;
      }
      while (index < rawJson.length) {
        parseValue(policy, depth + 1);
        skipWhitespace();
        if (rawJson[index] === "]") {
          index += 1;
          return;
        }
        if (rawJson[index] !== ",") fail();
        index += 1;
      }
      fail();
    }
    if (char === "-" || /\d/.test(char || "")) {
      captureNumber(scanNumber(), policy);
      return;
    }
    for (const literal of ["true", "false", "null"]) {
      if (rawJson.startsWith(literal, index)) {
        index += literal.length;
        return;
      }
    }
    fail();
  };

  parseValue(null, 0);
  skipWhitespace();
  if (index !== rawJson.length) fail();
  return Object.freeze([...captured]);
}

function attachRawSensitiveNumericLexemes(value, lexemes) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const bounded = [];
  for (const lexeme of Array.isArray(lexemes) ? lexemes : []) {
    if (typeof lexeme !== "string" || !NUMERIC_LITERAL_PATTERN.test(lexeme)) continue;
    if (lexeme.length > MAX_RAW_SENSITIVE_NUMERIC_LEXEME_LENGTH) {
      throw rawJsonContextError("Sensitive numeric JSON value is too long");
    }
    if (!bounded.includes(lexeme)) bounded.push(lexeme);
    if (bounded.length > MAX_RAW_SENSITIVE_NUMERIC_LEXEMES) {
      throw rawJsonContextError("Too many sensitive numeric JSON values");
    }
  }
  Object.defineProperty(value, RAW_SENSITIVE_NUMERIC_LEXEMES, {
    configurable: true,
    enumerable: false,
    value: Object.freeze(bounded),
    writable: false
  });
  return value;
}

function mergeRawSensitiveNumericLexemes(value, collected) {
  const lexemes = value && typeof value === "object" ? value[RAW_SENSITIVE_NUMERIC_LEXEMES] : null;
  if (!Array.isArray(lexemes)) return;
  if (!Object.hasOwn(collected, "rawNumericContextComplete")) {
    Object.defineProperty(collected, "rawNumericContextComplete", {
      configurable: false,
      enumerable: false,
      value: true,
      writable: false
    });
  }
  for (const lexeme of lexemes) {
    const normalized = normalizedNumericToken(lexeme);
    if (normalized) numericSensitiveValues(collected).add(normalized);
  }
}

function collectSensitivePrimitive(value, collected, policy) {
  let text;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" && collected.rawNumericContextComplete) return true;
  else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
  else if (typeof value === "bigint" || typeof value === "boolean") text = String(value);
  else return false;
  const trimmed = text.trim();
  const minimumLength = policy === "pinOtp" ? MIN_PIN_OTP_LENGTH : MIN_SENSITIVE_PRIMITIVE_LENGTH;
  if (trimmed.length < minimumLength) return true;
  if (NUMERIC_LITERAL_PATTERN.test(trimmed)) {
    numericSensitiveValues(collected).add(normalizedNumericToken(trimmed));
    return true;
  }
  collected.add(trimmed);
  if (text !== trimmed) collected.add(text);
  return true;
}

function collectSensitiveStrings(value, key = "", collected = new Set(), underSensitivePolicy = null) {
  mergeRawSensitiveNumericLexemes(value, collected);
  const policy = sensitiveFieldPolicy(key) || underSensitivePolicy;
  if (["string", "number", "bigint", "boolean"].includes(typeof value)) {
    if (policy) collectSensitivePrimitive(value, collected, policy);
    return collected;
  }
  if (!value || typeof value !== "object" || Buffer.isBuffer(value)
    || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return collected;
  if (Array.isArray(value)) {
    for (const item of value) collectSensitiveStrings(item, key, collected, policy);
    return collected;
  }
  for (const [nestedKey, nested] of Object.entries(value)) {
    collectSensitiveStrings(nested, nestedKey, collected, policy);
  }
  return collected;
}

function redactEquivalentNumericTokens(text, sensitiveStrings) {
  const numericValues = sensitiveStrings?.numericValues;
  if (!(numericValues instanceof Set) || !numericValues.size) return text;
  return text.replace(NUMERIC_TOKEN_PATTERN, (match, prefix, token) => {
    const numeric = normalizedNumericToken(token);
    return numeric && numericValues.has(numeric)
      ? `${prefix}[redacted]`
      : match;
  });
}

function sanitizeSnapshotString(value, sensitiveStrings) {
  let text = String(value);
  if (unsafeString(text)) return undefined;
  for (const sensitive of [...sensitiveStrings].sort((left, right) => right.length - left.length)) {
    if (sensitive) text = text.split(sensitive).join("[redacted]");
  }
  text = redactEquivalentNumericTokens(text, sensitiveStrings);
  text = text
    .replace(/\b(?:sk|pk|rk)-[a-z0-9_-]{8,}\b/gi, "[redacted]")
    .replace(/\bbearer\s+\S+/gi, "[redacted]")
    .replace(/\b[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/gi, "[redacted]")
    .replace(/\b[a-z]:[\\/][^\s"'<>]+/gi, "[redacted]")
    .replace(/(^|[^a-z0-9])[/\\]{1,2}[^\s"'<>]+/gi, "$1[redacted]")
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
    if (sensitiveFieldPolicy(key)) continue;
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
  attachRawSensitiveNumericLexemes,
  collectRawSensitiveNumericLexemes,
  collectSensitiveStrings,
  executionCharacterSnapshot,
  safeCharacterExecutionSnapshot,
  sanitizeSnapshotValue
};
