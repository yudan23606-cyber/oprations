const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("project account view exposes the safe account lifecycle contract", () => {
  const source = read("src/views/projectAccounts.js");
  assert.match(source, /export function renderProjectAccounts/);
  assert.match(source, /\/api\/projects\/\$\{project\.id\}\/platform-accounts/);
  assert.match(source, /data-edit-account/);
  assert.match(source, /data-stop-account/);
  assert.match(source, /authStatus/);
  assert.match(source, /publishMode/);
  assert.match(source, /contentTypes/);
  assert.doesNotMatch(source, /api\.delete|data-delete-account/);
});

test("AI configuration view exposes capability, fallback, and inheritance contracts", () => {
  const source = read("src/views/projectAiConfig.js");
  assert.match(source, /export function renderProjectAiConfig/);
  assert.match(source, /primaryModelId/);
  assert.match(source, /fallbackModelId/);
  assert.match(source, /data-config-scope/);
  assert.match(source, /inherited|继承/);
  assert.match(source, /\/ai-config/);
  assert.doesNotMatch(source, /apiKey|authorization|password|accessToken|refreshToken|clientSecret/);
});

test("project space preserves old tabs and integrates account configuration tabs", () => {
  const source = read("src/views/projectSpace.js");
  for (const tab of ["overview", "knowledge", "topics", "leads", "assets", "ingest", "accounts", "ai-config"]) {
    assert.match(source, new RegExp(`\\["${tab}"`), tab);
  }
  assert.match(source, /loadProjectAiData/);
  assert.match(source, /renderProjectAccounts/);
  assert.match(source, /renderProjectAiConfig/);
});

test("store keeps project-scoped account and AI configuration state", () => {
  const source = read("src/store.js");
  assert.match(source, /projectAiConfigs/);
  assert.match(source, /accountAiConfigs/);
  assert.match(source, /export async function loadProjectAiData/);
  assert.match(source, /platform-accounts/);
  assert.match(source, /ai-config/);
});

test("new project screens include responsive layout hooks", () => {
  const source = read("src/styles.css");
  assert.match(source, /\.account-management-grid/);
  assert.match(source, /\.ai-config-row/);
  assert.match(source, /@media[\s\S]*\.ai-config-row/);
});
