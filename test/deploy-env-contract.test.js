const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("deployment env example keeps required M1 variables active on separate lines", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "deploy", "operation.env.example"), "utf8");
  const lines = source.split(/\r?\n/);
  for (const name of [
    "PORT", "DATA_DIR", "AI_PROVIDER", "OPENAI_API_KEY", "OPENAI_MODEL",
    "DEEPSEEK_MODEL", "DOUBAO_MODEL", "AI_API_KEY", "AUDIT_ENABLED", "CORS_ORIGIN"
  ]) {
    const active = lines.filter((line) => new RegExp(`^${name}=`).test(line));
    assert.equal(active.length, 1, `${name} must be an active standalone assignment`);
  }
  assert.equal(lines.some((line) => /^#.*[A-Z][A-Z0-9_]+=/.test(line)), false, "comments must not swallow assignments");
});
