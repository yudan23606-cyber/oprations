const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const root = path.join(__dirname, "..");

test("nginx proxies the operation admin page before the static location", () => {
  const config = fs.readFileSync(path.join(root, "deploy", "nginx-operation.conf"), "utf8");
  const adminLocation = config.indexOf("location = /operation/admin");
  const staticLocation = config.search(/^\s*location \^~ \/operation\/ \{/m);

  assert.ok(adminLocation >= 0, "missing /operation/admin proxy");
  assert.ok(adminLocation < staticLocation, "admin proxy must precede the static location");
  assert.match(config, /proxy_pass\s+http:\/\/127\.0\.0\.1:8787\/admin;/);
});

test("admin page prefixes API requests when served below /operation", () => {
  const source = fs.readFileSync(path.join(root, "server", "index.js"), "utf8");

  assert.match(source, /location\.pathname\.startsWith\("\/operation\/"\)/);
  assert.match(source, /fetch\(apiBase \+ path,/);
});

test("admin page manages the server-side AI model catalog without API keys", () => {
  const source = fs.readFileSync(path.join(root, "server", "index.js"), "utf8");

  assert.match(source, /id="modelCatalogForm"/);
  assert.match(source, /id="modelsBody"/);
  assert.match(source, /api\("\/api\/ai-models"/);
  assert.match(source, /data-act='toggleModel'/);
  const adminPage = source.slice(source.indexOf("function sendAdminPage"), source.indexOf("const server ="));
  assert.doesNotMatch(adminPage, /name="apiKey"|name="token"|name="secret"/);
  const modelForm = source.match(/<form id="modelCatalogForm">[\s\S]*?<\/form>/)?.[0] || "";
  assert.ok(modelForm, "missing model catalog form");
  assert.doesNotMatch(modelForm, /value="mock"/);
  const settingsForm = source.match(/<form id="settingsForm">[\s\S]*?<\/form>/)?.[0] || "";
  assert.ok(settingsForm, "missing settings form");
  assert.doesNotMatch(settingsForm, /value="mock"/);
  assert.doesNotMatch(source, /activeProvider\) \|\| "mock"/);
});
