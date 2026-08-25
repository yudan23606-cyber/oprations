const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

async function importBrowserModule(file) {
  global.location = { hostname: "localhost" };
  global.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {}
  };
  return import(`${pathToFileURL(path.join(root, file)).href}?test=${Date.now()}-${Math.random()}`);
}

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
  assert.match(source, /effectiveStages/);
  assert.match(source, /stageSpecs/);
  assert.match(source, /name="stagePrimaryModelId"/);
  assert.match(source, /name="stageFallbackModelId"/);
  assert.match(source, /stages\[stageKey\]/);
  assert.doesNotMatch(source, /apiKey|authorization|password|accessToken|refreshToken|clientSecret/);
});

test("settings view does not offer Mock production controls", () => {
  const source = read("src/views/settings.js");
  assert.doesNotMatch(source, /value="mock"/);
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

test("AI model filtering accepts both array and legacy object capabilities", async () => {
  const { compatibleModels } = await importBrowserModule("src/views/projectAiConfig.js");
  const models = [
    { id: "array", status: "enabled", capabilities: ["reasoning"] },
    { id: "legacy", status: "enabled", capabilities: { reasoning: true, vision: false } },
    { id: "wrong", status: "enabled", capabilities: { vision: true } },
    { id: "stopped", status: "disabled", capabilities: { reasoning: true } }
  ];
  assert.deepEqual(compatibleModels(models, "reasoning").map((item) => item.id), ["array", "legacy"]);
});

test("project AI loader deduplicates one project and reloads after a project switch", async () => {
  const { ensureProjectAiData } = await importBrowserModule("src/views/projectSpace.js");
  const calls = [];
  let release;
  const first = new Promise((resolve) => { release = resolve; });
  const loader = async (projectId) => {
    calls.push(projectId);
    if (projectId === "project-a") await first;
  };

  const pendingA1 = ensureProjectAiData("project-a", loader);
  const pendingA2 = ensureProjectAiData("project-a", loader);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  release();
  await Promise.all([pendingA1, pendingA2]);
  await ensureProjectAiData("project-a", loader);
  assert.equal(calls.length, 1);

  await ensureProjectAiData("project-b", loader);
  assert.deepEqual(calls, ["project-a", "project-b"]);
});

test("accounts tab loads the newly selected project before rendering scoped content", async () => {
  const projectSpace = await importBrowserModule("src/views/projectSpace.js");
  const storeUrl = pathToFileURL(path.join(root, "src/store.js")).href;
  const { state, ui } = await import(storeUrl);
  const tabRoot = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const accountTab = { dataset: { tab: "accounts" }, addEventListener: (_name, callback) => { accountTab.click = callback; } };
  const fakeRoot = {
    innerHTML: "",
    querySelector: (selector) => selector === "#projectTabRoot" ? tabRoot : null,
    querySelectorAll: (selector) => selector === "[data-tab]" ? [accountTab] : []
  };
  const calls = [];
  const loader = async (projectId) => {
    calls.push(projectId);
    state.projectAiConfigs[projectId] = { config: null, effective: {} };
  };

  state.projects = [{ id: "render-a", name: "A", status: "active" }];
  ui.projectId = "render-a";
  projectSpace.renderProjectSpace(fakeRoot, { projectAiLoader: loader });
  accountTab.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["render-a"]);

  state.projects = [{ id: "render-b", name: "B", status: "active" }];
  ui.projectId = "render-b";
  projectSpace.renderProjectSpace(fakeRoot, { projectAiLoader: loader });
  assert.match(tabRoot.innerHTML, /正在加载当前项目/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["render-a", "render-b"]);
});
