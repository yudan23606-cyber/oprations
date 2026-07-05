const path = require("node:path");
const { loadEnvFile } = require("./env");

const rootDir = path.resolve(__dirname, "..");
loadEnvFile(rootDir);

const config = {
  port: Number(process.env.PORT || 8787),
  dataDir: process.env.DATA_DIR || path.join(rootDir, "server", "data"),
  jwtSecret: process.env.JWT_SECRET || "dev-secret-change-me",
  aiProvider: process.env.AI_PROVIDER || "mock",
  aiApiKey: process.env.AI_API_KEY || "",
  openaiApiKey: process.env.OPENAI_API_KEY || process.env.AI_API_KEY || "",
  deepseekApiKey: process.env.DEEPSEEK_API_KEY || "",
  doubaoApiKey: process.env.DOUBAO_API_KEY || "",
  openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
  deepseekModel: process.env.DEEPSEEK_MODEL || "deepseek-chat",
  doubaoModel: process.env.DOUBAO_MODEL || "doubao-seed-1-6",
  auditEnabled: process.env.AUDIT_ENABLED !== "false",
  corsOrigin: process.env.CORS_ORIGIN || "*"
};

module.exports = { config };
