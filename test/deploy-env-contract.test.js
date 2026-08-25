const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("deployment env example keeps required M1, M2, and M3 variables active on separate lines", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "deploy", "operation.env.example"), "utf8");
  const lines = source.split(/\r?\n/);
  for (const name of [
    "PORT", "DATA_DIR", "AI_PROVIDER", "OPENAI_API_KEY", "OPENAI_MODEL",
    "DEEPSEEK_MODEL", "DOUBAO_MODEL", "AI_API_KEY", "AUDIT_ENABLED", "CORS_ORIGIN",
    "CHARACTER_REFERENCE_MAX_ACTIVE", "CHARACTER_REFERENCE_IMAGE_MAX_BYTES",
    "CHARACTER_REFERENCE_VIDEO_MAX_BYTES", "STORYBOARD_JOB_CHECK_INTERVAL_MS"
  ]) {
    const active = lines.filter((line) => new RegExp(`^${name}=`).test(line));
    assert.equal(active.length, 1, `${name} must be an active standalone assignment`);
  }
  assert.equal(lines.some((line) => /^#.*[A-Z][A-Z0-9_]+=/.test(line)), false, "comments must not swallow assignments");
  assert.equal(lines.some((line) => /^(?:SEEDANCE|VIDEO|IMAGE|AUDIO|FFMPEG)_[A-Z0-9_]+=/i.test(line)), false,
    "M3 planning must not introduce media-generation runtime credentials");
});

test("systemd deployment loads the protected application environment file", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "deploy", "deploy.sh"), "utf8");
  assert.match(source, /^EnvironmentFile=-\$APP_DIR\/\.env$/m);
});

test("Seedance runtime config keeps provider credentials and endpoint IDs server-only", () => {
  const names = ["SEEDANCE_API_KEY", "DOUBAO_API_KEY", "SEEDANCE_MODEL_ID", "SEEDANCE_BASE_URL"];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const configPath = require.resolve("../server/config");
  try {
    process.env.SEEDANCE_API_KEY = "seedance-key";
    process.env.DOUBAO_API_KEY = "doubao-key";
    process.env.SEEDANCE_MODEL_ID = "ep-private-seedance-endpoint";
    process.env.SEEDANCE_BASE_URL = "https://ark.example.test/api/v3";
    delete require.cache[configPath];
    const { config } = require("../server/config");
    assert.deepEqual({
      seedanceApiKey: config.seedanceApiKey,
      seedanceModelId: config.seedanceModelId,
      seedanceBaseUrl: config.seedanceBaseUrl
    }, {
      seedanceApiKey: "seedance-key",
      seedanceModelId: "ep-private-seedance-endpoint",
      seedanceBaseUrl: "https://ark.example.test/api/v3"
    });
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
    delete require.cache[configPath];
  }
});
