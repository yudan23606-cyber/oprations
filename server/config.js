const path = require("node:path");
const { loadEnvFile } = require("./env");

const rootDir = path.resolve(__dirname, "..");
loadEnvFile(rootDir);

function boundedPositiveInteger(value, fallback, maximum) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, maximum);
}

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
  openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
  deepseekModel: process.env.DEEPSEEK_MODEL || "deepseek-chat",
  doubaoModel: process.env.DOUBAO_MODEL || "doubao-seed-1-6",
  auditEnabled: process.env.AUDIT_ENABLED !== "false",
  corsOrigin: process.env.CORS_ORIGIN || "http://127.0.0.1:5174"
};

module.exports = { config };
