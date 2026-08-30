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
    "CHARACTER_REFERENCE_VIDEO_MAX_BYTES", "STORYBOARD_JOB_CHECK_INTERVAL_MS",
    "VIDEO_REFERENCE_PUBLIC_BASE_URL", "VIDEO_REFERENCE_URL_EXPIRES_SECONDS"
  ]) {
    const active = lines.filter((line) => new RegExp(`^${name}=`).test(line));
    assert.equal(active.length, 1, `${name} must be an active standalone assignment`);
  }
  assert.equal(lines.some((line) => /^#.*[A-Z][A-Z0-9_]+=/.test(line)), false, "comments must not swallow assignments");
  assert.equal(lines.some((line) => /^(?:SEEDANCE|VIDEO|IMAGE|AUDIO|FFMPEG)_(?:API_KEY|SECRET|TOKEN)=/i.test(line)), false,
    "deployment example must not contain literal media-generation credentials");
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

test("COS runtime config is bounded and parses the explicit supplier allowlist", () => {
  const names = ["TENCENT_COS_SECRET_ID", "TENCENT_COS_SECRET_KEY", "TENCENT_COS_BUCKET",
    "TENCENT_COS_REGION", "VIDEO_SUPPLIER_HOST_ALLOWLIST", "VIDEO_TRANSFER_MAX_BYTES",
    "VIDEO_SIGNED_URL_EXPIRES_SECONDS"];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const configPath = require.resolve("../server/config");
  try {
    process.env.TENCENT_COS_SECRET_ID = "private-id";
    process.env.TENCENT_COS_SECRET_KEY = "private-key";
    process.env.TENCENT_COS_BUCKET = "videos-1250000000";
    process.env.TENCENT_COS_REGION = "ap-guangzhou";
    process.env.VIDEO_SUPPLIER_HOST_ALLOWLIST = " supplier.example,cdn.example, supplier.example ";
    process.env.VIDEO_TRANSFER_MAX_BYTES = "999999999999";
    process.env.VIDEO_SIGNED_URL_EXPIRES_SECONDS = "99999";
    delete require.cache[configPath];
    const { config } = require("../server/config");
    assert.equal(config.cosSecretId, "private-id");
    assert.equal(config.cosSecretKey, "private-key");
    assert.equal(config.cosReady, true);
    assert.deepEqual(config.videoSupplierHostAllowlist, ["supplier.example", "cdn.example"]);
    assert.equal(config.videoTransferMaxBytes <= 2 * 1024 * 1024 * 1024, true);
    assert.equal(config.videoSignedUrlExpiresSeconds, 3600);
  } finally {
    for (const name of names) original[name] === undefined ? delete process.env[name] : process.env[name] = original[name];
    delete require.cache[configPath];
  }
});

test("video reference delivery uses only an explicit HTTPS public base URL", () => {
  const name = "VIDEO_REFERENCE_PUBLIC_BASE_URL";
  const original = process.env[name];
  const configPath = require.resolve("../server/config");
  try {
    process.env[name] = "https://mypaida.com/operation";
    delete require.cache[configPath];
    assert.equal(require("../server/config").config.videoReferencePublicBaseUrl,
      "https://mypaida.com/operation");
    process.env[name] = "http://internal.example.test/operation";
    delete require.cache[configPath];
    assert.equal(require("../server/config").config.videoReferencePublicBaseUrl, "");
  } finally {
    if (original === undefined) delete process.env[name]; else process.env[name] = original;
    delete require.cache[configPath];
  }
});
