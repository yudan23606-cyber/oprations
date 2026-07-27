const path = require("node:path");
const { loadEnvFile } = require("./env");

const rootDir = path.resolve(__dirname, "..");
loadEnvFile(rootDir);

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const config = {
  port: Number(process.env.PORT || 8787),
  dataDir: process.env.DATA_DIR || path.join(rootDir, "server", "data"),
  characterReferenceMaxActive: positiveInteger(process.env.CHARACTER_REFERENCE_MAX_ACTIVE, 20),
  characterReferenceImageMaxBytes: positiveInteger(process.env.CHARACTER_REFERENCE_IMAGE_MAX_BYTES, 10 * 1024 * 1024),
  characterReferenceVideoMaxBytes: positiveInteger(process.env.CHARACTER_REFERENCE_VIDEO_MAX_BYTES, 100 * 1024 * 1024),
  aiProvider: process.env.AI_PROVIDER || "mock",
  aiApiKey: process.env.AI_API_KEY || "",
  openaiApiKey: process.env.OPENAI_API_KEY || process.env.AI_API_KEY || "",
  deepseekApiKey: process.env.DEEPSEEK_API_KEY || "",
  doubaoApiKey: process.env.DOUBAO_API_KEY || "",
  openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
  deepseekModel: process.env.DEEPSEEK_MODEL || "deepseek-chat",
  doubaoModel: process.env.DOUBAO_MODEL || "doubao-seed-1-6",
  auditEnabled: process.env.AUDIT_ENABLED !== "false",
  corsOrigin: process.env.CORS_ORIGIN || "http://127.0.0.1:5174"
};

module.exports = { config };
