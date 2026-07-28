function isSensitiveKey(key) {
  const normalized = String(key).replace(/[^a-z0-9]/gi, "").toLowerCase();
  return normalized.includes("authorization")
    || normalized.includes("password")
    || normalized.includes("token")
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
