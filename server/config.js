const path = require("node:path");
const { loadEnvFile } = require("./env");

const rootDir = path.resolve(__dirname, "..");
loadEnvFile(rootDir);

function boundedPositiveInteger(value, fallback, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maximum);
}

function commaSeparatedHosts(value) {
  return [...new Set(String(value || "").split(",")
    .map((item) => item.trim().toLowerCase().replace(/\.$/, ""))
    .filter((item) => /^[a-z0-9.-]+$/.test(item) && !item.includes("..")))];
}

function explicitHttpsBaseUrl(value) {
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) return "";
    return parsed.toString().replace(/\/+$/, "");
  } catch { return ""; }
}

const cosSecretId = process.env.TENCENT_COS_SECRET_ID || "";
const cosSecretKey = process.env.TENCENT_COS_SECRET_KEY || "";
const cosBucket = process.env.TENCENT_COS_BUCKET || "";
const cosRegion = process.env.TENCENT_COS_REGION || "";

const config = {
  port: Number(process.env.PORT || 8787),
  dataDir: process.env.DATA_DIR || path.join(rootDir, "server", "data"),
  characterReferenceMaxActive: boundedPositiveInteger(process.env.CHARACTER_REFERENCE_MAX_ACTIVE, 20, 20),
  characterReferenceImageMaxBytes: boundedPositiveInteger(
    process.env.CHARACTER_REFERENCE_IMAGE_MAX_BYTES,
    10 * 1024 * 1024,
    10 * 1024 * 1024
  ),
  characterReferenceVideoMaxBytes: boundedPositiveInteger(
    process.env.CHARACTER_REFERENCE_VIDEO_MAX_BYTES,
    100 * 1024 * 1024,
    100 * 1024 * 1024
  ),
  aiProvider: process.env.AI_PROVIDER || "mock",
  aiApiKey: process.env.AI_API_KEY || "",
  openaiApiKey: process.env.OPENAI_API_KEY || process.env.AI_API_KEY || "",
  deepseekApiKey: process.env.DEEPSEEK_API_KEY || "",
  doubaoApiKey: process.env.DOUBAO_API_KEY || "",
  seedanceApiKey: process.env.SEEDANCE_API_KEY || process.env.DOUBAO_API_KEY || "",
  seedanceModelId: process.env.SEEDANCE_MODEL_ID || "",
  seedanceBaseUrl: process.env.SEEDANCE_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3",
  cosSecretId,
  cosSecretKey,
  cosBucket,
  cosRegion,
  cosReady: Boolean(cosSecretId && cosSecretKey && cosBucket && cosRegion),
  videoSupplierHostAllowlist: commaSeparatedHosts(process.env.VIDEO_SUPPLIER_HOST_ALLOWLIST),
  videoTransferMaxBytes: boundedPositiveInteger(
    process.env.VIDEO_TRANSFER_MAX_BYTES,
    250 * 1024 * 1024,
    2 * 1024 * 1024 * 1024
  ),
  videoTransferConnectionTimeoutMs: boundedPositiveInteger(
    process.env.VIDEO_TRANSFER_CONNECTION_TIMEOUT_MS, 10_000, 60_000
  ),
  videoTransferTotalTimeoutMs: boundedPositiveInteger(
    process.env.VIDEO_TRANSFER_TOTAL_TIMEOUT_MS, 120_000, 30 * 60_000
  ),
  videoSignedUrlExpiresSeconds: boundedPositiveInteger(
    process.env.VIDEO_SIGNED_URL_EXPIRES_SECONDS, 600, 3600
  ),
  videoReferencePublicBaseUrl: explicitHttpsBaseUrl(process.env.VIDEO_REFERENCE_PUBLIC_BASE_URL),
  videoReferenceUrlExpiresSeconds: boundedPositiveInteger(
    process.env.VIDEO_REFERENCE_URL_EXPIRES_SECONDS, 600, 900
  ),
  openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
  deepseekModel: process.env.DEEPSEEK_MODEL || "deepseek-chat",
  doubaoModel: process.env.DOUBAO_MODEL || "doubao-seed-1-6",
  auditEnabled: process.env.AUDIT_ENABLED !== "false",
  corsOrigin: process.env.CORS_ORIGIN || "http://127.0.0.1:5174"
};

module.exports = { config };
