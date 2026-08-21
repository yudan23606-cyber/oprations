const SENSITIVE_KEY_TOKEN_FAMILIES = new Set([
  "authorization", "password", "secret", "token"
]);

function isSensitiveKey(key) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  const tokens = String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((token) => SENSITIVE_KEY_TOKEN_FAMILIES.has(token))
    || normalized === "authorization"
    || normalized.endsWith("authorization")
    || normalized === "password"
    || normalized.endsWith("password")
    || normalized === "token"
    || normalized.endsWith("token")
    || normalized.endsWith("apikey")
    || normalized.endsWith("accesstoken")
    || normalized.endsWith("refreshtoken")
    || normalized.endsWith("bearertoken")
    || normalized.endsWith("idtoken")
    || normalized.endsWith("privatekey")
    || normalized.endsWith("clientsecret")
    || normalized.endsWith("secret")
    || normalized === "secret";
}

function sanitizeSensitive(value) {
  if (Array.isArray(value)) return value.map(sanitizeSensitive);
  if (value instanceof Date) return value.toISOString();
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !isSensitiveKey(key))
    .map(([key, nested]) => [key, sanitizeSensitive(nested)]));
}

module.exports = { isSensitiveKey, sanitizeSensitive };
