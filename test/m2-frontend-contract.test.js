const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

const root = path.join(__dirname, "..");

async function importBrowserModule(file) {
  global.location = { hostname: "localhost" };
  global.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {}
  };
  return import(`${pathToFileURL(path.join(root, file)).href}?test=${Date.now()}-${Math.random()}`);
}

test("character lists deduplicate concurrent project loads, isolate project switches, and retry failures", async () => {
  const store = await importBrowserModule("src/store.js");
  const calls = [];
  let releaseA;
  const waitForA = new Promise((resolve) => { releaseA = resolve; });
  const get = async (requestPath) => {
    calls.push(requestPath);
    if (requestPath === "/api/projects/project-a/characters") await waitForA;
    if (requestPath === "/api/projects/project-fail/characters" && calls.filter((item) => item === requestPath).length === 1) {
      throw new Error("temporary failure");
    }
    return { items: [] };
  };

  const a1 = store.loadProjectCharacters("project-a", { accountIds: [], get });
  const a2 = store.loadProjectCharacters("project-a", { accountIds: [], get });
  await Promise.resolve();
  assert.deepEqual(calls, ["/api/projects/project-a/characters"]);
  releaseA();
  await Promise.all([a1, a2]);

  await store.loadProjectCharacters("project-b", { accountIds: [], get });
  assert.deepEqual(calls, [
    "/api/projects/project-a/characters",
    "/api/projects/project-b/characters"
  ]);

  await assert.rejects(store.loadProjectCharacters("project-fail", { accountIds: [], get }), /temporary failure/);
  await store.loadProjectCharacters("project-fail", { accountIds: [], get });
  assert.equal(calls.filter((item) => item === "/api/projects/project-fail/characters").length, 2);
});

test("interleaved project switches keep each project's in-flight deduplication", async () => {
  const store = await importBrowserModule("src/store.js");
  const calls = [];
  const releases = {};
  const get = (requestPath) => {
    calls.push(requestPath);
    return new Promise((resolve) => { releases[requestPath] = () => resolve({ items: [] }); });
  };
  const pathA = "/api/projects/interleave-a/characters";
  const pathB = "/api/projects/interleave-b/characters";

  const a1 = store.loadProjectCharacters("interleave-a", { accountIds: [], get });
  const b1 = store.loadProjectCharacters("interleave-b", { accountIds: [], get });
  const a2 = store.loadProjectCharacters("interleave-a", { accountIds: [], get });
  assert.deepEqual(calls, [pathA, pathB]);
  releases[pathA]();
  releases[pathB]();
  await Promise.all([a1, a2, b1]);
});

test("character detail loads management data only for owned characters", async () => {
  const store = await importBrowserModule("src/store.js");
  const ownedCalls = [];
  const ownedGet = async (requestPath) => {
    ownedCalls.push(requestPath);
    if (requestPath.endsWith("/characters/owned-character")) {
      return { item: { id: "owned-character", accessSource: "owned" } };
    }
    return { items: [] };
  };
  const owned = await store.loadCharacterDetail("owner-project", "owned-character", {
    includeManagement: true,
    get: ownedGet
  });
  assert.equal(owned.item.accessSource, "owned");
  assert.deepEqual(ownedCalls, [
    "/api/projects/owner-project/characters/owned-character",
    "/api/projects/owner-project/characters/owned-character/references",
    "/api/projects/owner-project/characters/owned-character/prompt-versions",
    "/api/projects/owner-project/characters/owned-character/grants",
    "/api/projects/owner-project/characters/owned-character/usage"
  ]);

  const grantedCalls = [];
  const grantedGet = async (requestPath) => {
    grantedCalls.push(requestPath);
    if (requestPath.includes("/characters/granted-character?")) {
      return { item: { id: "granted-character", accessSource: "granted" } };
    }
    return { items: [] };
  };
  const granted = await store.loadCharacterDetail("consumer-project", "granted-character", {
    accountId: "account / one",
    includeManagement: true,
    get: grantedGet
  });
  assert.equal(granted.item.accessSource, "granted");
  assert.deepEqual(grantedCalls, [
    "/api/projects/consumer-project/characters/granted-character?accountId=account%20%2F%20one",
    "/api/projects/consumer-project/characters/granted-character/references?accountId=account%20%2F%20one"
  ]);
});

test("character cards expose ownership, version, and activity counts", async () => {
  const { characterCardMarkup } = await importBrowserModule("src/views/projectCharacters.js");
  const markup = characterCardMarkup({
    character: { id: "char-1", name: "品牌主理人", type: "persona", status: "active" },
    ownerAccount: { accountName: "主账号" },
    promptVersion: { version: 7 },
    counts: { references: 2, grants: 3, usage: 9 },
    accessSource: "owned"
  });
  assert.match(markup, /品牌主理人/);
  assert.match(markup, /主账号/);
  assert.match(markup, /启用/);
  assert.match(markup, /V7/);
  const visibleText = markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(visibleText, /参考素材 2/);
  assert.match(visibleText, /授权 3/);
  assert.match(visibleText, /使用 9/);
});

test("granted character detail is read-only while managed owned detail exposes lifecycle controls", async () => {
  const { characterDetailMarkup } = await importBrowserModule("src/views/characterDetail.js");
  const baseBundle = {
    item: {
      id: "char-1",
      name: "品牌主理人",
      type: "persona",
      summary: "统一品牌表达",
      status: "active",
      ownerAccount: { accountName: "主账号" },
      currentPromptVersion: { id: "version-2", version: 2, prompt: "保持专业语气" },
      visualIdentity: { appearance: "简洁利落" },
      voiceConfig: { style: "沉稳" }
    },
    promptVersions: [
      { id: "version-1", version: 1, prompt: "初版" },
      { id: "version-2", version: 2, prompt: "保持专业语气" }
    ],
    references: [{ id: "ref-1", filename: "front.png", status: "active" }],
    grants: [{ id: "grant-1", targetProjectId: "project-b", status: "active" }],
    usage: [{ id: "usage-1", consumerProjectId: "project-b" }]
  };

  const owned = characterDetailMarkup(baseBundle, { accessSource: "owned", canManage: true });
  for (const control of [
    "characterEditForm",
    "data-deactivate-character",
    "promptVersionForm",
    "data-rollback-version",
    "referenceUploadForm",
    "data-deactivate-reference",
    "characterGrantForm",
    "data-update-grant"
  ]) assert.match(owned, new RegExp(control), control);
  assert.match(owned, /data-grant-status="revoked"/);
  assert.match(owned, /撤销授权/);
  assert.doesNotMatch(owned, /账号 ID/);
  assert.match(owned, /目标项目全部账号/);

  const granted = characterDetailMarkup(baseBundle, { accessSource: "granted", canManage: true });
  assert.match(granted, /只读使用/);
  for (const control of [
    "characterEditForm",
    "data-deactivate-character",
    "promptVersionForm",
    "data-rollback-version",
    "referenceUploadForm",
    "data-deactivate-reference",
    "characterGrantForm",
    "data-update-grant"
  ]) assert.doesNotMatch(granted, new RegExp(control), control);

  for (const field of [
    "visualGender",
    "visualAge",
    "visualAppearance",
    "visualFace",
    "visualHair",
    "visualClothing",
    "visualHeight",
    "visualBodyType",
    "visualPersonalityStyle",
    "visualStyle",
    "defaultSceneStyle"
  ]) assert.match(owned, new RegExp(`name="${field}"`), field);
});

test("reference uploads read a data URL and return only its base64 payload", async () => {
  let readFile;
  global.FileReader = class {
    readAsDataURL(file) {
      readFile = file;
      this.result = "data:image/png;base64,QUJD";
      queueMicrotask(() => this.onload());
    }
  };
  const { readFileAsBase64 } = await importBrowserModule("src/views/characterDetail.js");
  const file = { name: "front.png", type: "image/png" };
  assert.equal(await readFileAsBase64(file), "QUJD");
  assert.equal(readFile, file);
});

test("project space preserves every existing tab and adds the character center", () => {
  const source = fs.readFileSync(path.join(root, "src/views/projectSpace.js"), "utf8");
  for (const tab of ["overview", "knowledge", "topics", "leads", "assets", "accounts", "ai-config", "ingest", "characters"]) {
    assert.match(source, new RegExp(`\\["${tab}"`), tab);
  }
});

test("project character loader deduplicates, switches projects, and retries a failed project", async () => {
  const { ensureProjectCharacterData } = await importBrowserModule("src/views/projectSpace.js");
  const calls = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const loader = async (projectId) => {
    calls.push(projectId);
    if (projectId === "project-a") await pending;
    if (projectId === "project-fail" && calls.filter((item) => item === projectId).length === 1) {
      throw new Error("load failed");
    }
    return { owned: [], available: [] };
  };

  const a1 = ensureProjectCharacterData("project-a", loader);
  const a2 = ensureProjectCharacterData("project-a", loader);
  await Promise.resolve();
  assert.deepEqual(calls, ["project-a"]);
  release();
  await Promise.all([a1, a2]);
  await ensureProjectCharacterData("project-b", loader);
  await assert.rejects(ensureProjectCharacterData("project-fail", loader), /load failed/);
  await ensureProjectCharacterData("project-fail", loader);
  assert.deepEqual(calls, ["project-a", "project-b", "project-fail", "project-fail"]);
});

test("project character loader does not reuse a loaded promise after its cache is invalidated", async () => {
  const { ensureProjectCharacterData } = await importBrowserModule("src/views/projectSpace.js");
  let calls = 0;
  const loader = async () => {
    calls += 1;
    if (calls === 2) throw new Error("refresh failed");
    return { owned: [], available: [] };
  };

  await ensureProjectCharacterData("stale-loaded-project", loader);
  await assert.rejects(ensureProjectCharacterData("stale-loaded-project", loader), /refresh failed/);
  await ensureProjectCharacterData("stale-loaded-project", loader);
  assert.equal(calls, 3);
});

test("character center layouts collapse to one column on narrow screens", () => {
  const styles = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
  assert.match(styles, /\.character-card-grid\s*\{/);
  assert.match(styles, /\.character-detail-grid\s*\{/);
  assert.match(styles, /@media[\s\S]*\.character-card-grid[\s\S]*grid-template-columns:\s*1fr/);
  assert.match(styles, /@media[\s\S]*\.character-detail-grid[\s\S]*grid-template-columns:\s*1fr/);
});

test("refreshing a character after mutation repopulates both detail and project list caches", async () => {
  const store = await importBrowserModule("src/store.js");
  store.state.charactersByProject["project-refresh"] = [{ id: "stale" }];
  store.state.characterDetails["project-refresh:character-refresh:owned"] = { item: { id: "stale" } };
  const get = async (requestPath) => {
    if (requestPath.endsWith("/characters")) return { items: [{ id: "character-refresh", name: "Fresh" }] };
    if (requestPath.endsWith("/characters/character-refresh")) {
      return { item: { id: "character-refresh", accessSource: "owned", currentPromptVersionId: "v1" } };
    }
    return { items: [] };
  };

  await store.refreshCharacterData("project-refresh", "character-refresh", {
    accountIds: [],
    includeManagement: true,
    get
  });
  assert.deepEqual(store.state.charactersByProject["project-refresh"].map((item) => item.id), ["character-refresh"]);
  assert.equal(store.state.characterDetails["project-refresh:character-refresh:owned"].item.id, "character-refresh");
});

test("background detail hydration rerenders only when at least one detail load succeeds", async () => {
  const { hasLoadedCharacterDetail, shouldRenderHydratedProject } = await importBrowserModule("src/views/projectCharacters.js");
  assert.equal(hasLoadedCharacterDetail([{ status: "rejected", reason: new Error("denied") }]), false);
  const mixedResults = [
    { status: "rejected", reason: new Error("denied") },
    { status: "fulfilled", value: { item: { id: "loaded" } } }
  ];
  assert.equal(hasLoadedCharacterDetail(mixedResults), true);
  assert.equal(shouldRenderHydratedProject("project-a", "project-b", mixedResults), false);
  assert.equal(shouldRenderHydratedProject("project-a", "project-a", mixedResults), true);
});

test("character detail async callbacks require the same active project and a connected root", async () => {
  const {
    beginCharacterRender,
    isCurrentCharacterRender,
    shouldRenderCharacterDetail
  } = await importBrowserModule("src/views/characterDetail.js");
  assert.equal(shouldRenderCharacterDetail("project-a", "project-a", true, "detail-a", "detail-a"), true);
  assert.equal(shouldRenderCharacterDetail("project-a", "project-b", true, "detail-a", "detail-a"), false);
  assert.equal(shouldRenderCharacterDetail("project-a", "project-a", false, "detail-a", "detail-a"), false);
  assert.equal(shouldRenderCharacterDetail("project-a", "project-a", true, "detail-a", "detail-b"), false);

  const rootNode = {};
  const first = beginCharacterRender(rootNode);
  const second = beginCharacterRender(rootNode);
  assert.equal(isCurrentCharacterRender(rootNode, first), false);
  assert.equal(isCurrentCharacterRender(rootNode, second), true);
});

test("bootstrap clears character caches from the previous session", async () => {
  const store = await importBrowserModule("src/store.js");
  store.state.charactersByProject.old = [{ id: "secret-character" }];
  store.state.availableCharactersByProject.old = [{ character: { id: "granted-secret" } }];
  store.state.characterDetails["old:secret-character:owned"] = { item: { id: "secret-character" } };
  global.fetch = async () => ({
    ok: true,
    text: async () => JSON.stringify({
      user: { id: "new-user", role: "运营人员" },
      projects: [],
      platformAccounts: [],
      projectMembers: []
    })
  });

  await store.loadBootstrap();
  assert.deepEqual(store.state.charactersByProject, {});
  assert.deepEqual(store.state.availableCharactersByProject, {});
  assert.deepEqual(store.state.characterDetails, {});
});
