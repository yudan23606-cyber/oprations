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

test("workflow character lists deduplicate by account, retry failures, and ignore an old session", async () => {
  const store = await importBrowserModule("src/store.js");
  const calls = [];
  let releaseOldSession;
  const oldSessionGate = new Promise((resolve) => { releaseOldSession = resolve; });
  const get = async (requestPath) => {
    calls.push(requestPath);
    if (requestPath.includes("account-old-session")) await oldSessionGate;
    if (requestPath.includes("account-retry")
      && calls.filter((item) => item === requestPath).length === 1) {
      throw new Error("temporary selector failure");
    }
    return {
      items: [{
        character: { id: `character-${calls.length}`, name: "Named character" },
        ownerAccount: { id: "owner-account", accountName: "Named owner" }
      }]
    };
  };

  const first = store.loadWorkflowCharacters("project-selector", "account-a", { get });
  const duplicate = store.loadWorkflowCharacters("project-selector", "account-a", { get });
  assert.equal(first, duplicate);
  assert.deepEqual(await first, [{
    character: { id: "character-1", name: "Named character" },
    ownerAccount: { id: "owner-account", accountName: "Named owner" }
  }]);

  await store.loadWorkflowCharacters("project-selector", "account-b", { get });
  assert.equal(calls.filter((item) => item.includes("available-characters")).length, 2);

  await assert.rejects(
    store.loadWorkflowCharacters("project-selector", "account-retry", { get }),
    /temporary selector failure/
  );
  await store.loadWorkflowCharacters("project-selector", "account-retry", { get });
  assert.equal(calls.filter((item) => item.includes("account-retry")).length, 2);

  const pending = store.loadWorkflowCharacters("project-old-session", "account-old-session", { get });
  await Promise.resolve();
  await store.logout();
  releaseOldSession();
  await pending;
  assert.equal(
    Object.keys(store.state.workflowCharactersBySelection).some((key) => key.includes("old-session")),
    false
  );
});

test("workflow character selector loads only after one account and rejects stale account results", async () => {
  const { createWorkflowCharacterSelector } = await importBrowserModule("src/views/workflows.js");
  const accountA = { value: "account-a", checked: false };
  const accountB = { value: "account-b", checked: false };
  const select = { disabled: false, value: "", innerHTML: "" };
  const status = { textContent: "" };
  const releases = {};
  const calls = [];
  const loadOptions = [];
  const controller = createWorkflowCharacterSelector({
    projectId: "project-a",
    accountInputs: [accountA, accountB],
    select,
    status,
    loadCharacters: (_projectId, accountId, options) => {
      calls.push(accountId);
      loadOptions.push(options);
      return new Promise((resolve) => { releases[accountId] = resolve; });
    }
  });

  await controller.refresh();
  assert.equal(select.disabled, true);
  assert.equal(select.value, "");
  assert.deepEqual(calls, []);

  accountA.checked = true;
  const slowA = controller.refresh();
  assert.equal(select.disabled, true);
  accountA.checked = false;
  accountB.checked = true;
  const fastB = controller.refresh();
  releases["account-b"]([{ character: { id: "character-b", name: "Beta" }, ownerAccount: { accountName: "Beta owner" } }]);
  await fastB;
  assert.equal(select.disabled, false);
  assert.match(select.innerHTML, /Beta \/ Beta owner/);
  assert.doesNotMatch(select.innerHTML, /character-b[^>]*>character-b/);
  assert.deepEqual(loadOptions, [{ force: true }, { force: true }]);

  releases["account-a"]([{ character: { id: "character-a", name: "Alpha" }, ownerAccount: { accountName: "Alpha owner" } }]);
  await slowA;
  assert.match(select.innerHTML, /Beta \/ Beta owner/);
  assert.doesNotMatch(select.innerHTML, /Alpha/);

  accountA.checked = true;
  await controller.refresh();
  assert.equal(select.disabled, true);
  assert.equal(select.value, "");
  assert.deepEqual(calls, ["account-a", "account-b"]);
});

test("workflow character selector clears unavailable choices and can retry a failed load", async () => {
  const { createWorkflowCharacterSelector } = await importBrowserModule("src/views/workflows.js");
  const account = { value: "account-retry", checked: true };
  const select = { disabled: false, value: "character-old", innerHTML: "" };
  const status = { textContent: "" };
  const retry = {
    hidden: true,
    addEventListener(eventName, handler) {
      assert.equal(eventName, "click");
      this.click = handler;
    }
  };
  let attempts = 0;
  const controller = createWorkflowCharacterSelector({
    projectId: "project-retry",
    accountInputs: [account],
    select,
    status,
    retry,
    loadCharacters: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("network unavailable");
      return [{ character: { id: "character-new", name: "New" }, ownerAccount: { accountName: "Owner" } }];
    }
  });

  await assert.rejects(controller.refresh(), /network unavailable/);
  assert.equal(select.disabled, true);
  assert.match(status.textContent, /network unavailable/);
  assert.equal(retry.hidden, false);
  await retry.click();
  assert.equal(attempts, 2);
  assert.equal(select.disabled, false);
  assert.equal(retry.hidden, true);
  assert.equal(select.value, "");
  assert.match(select.innerHTML, /New \/ Owner/);
});

test("workflow form serialization sends only the stable character id", async () => {
  const { workflowPayloadFromFormData } = await importBrowserModule("src/views/workflows.js");
  const formData = new URLSearchParams([
    ["name", "Character workflow"],
    ["platformAccountIds", "account-one"],
    ["characterId", "character-stable"],
    ["characterSnapshot", "attacker snapshot"],
    ["promptSnapshot", "attacker prompt"]
  ]);
  const payload = workflowPayloadFromFormData(formData);
  assert.equal(payload.characterId, "character-stable");
  assert.deepEqual(payload.platformAccountIds, ["account-one"]);
  assert.equal(Object.hasOwn(payload, "characterSnapshot"), false);
  assert.equal(Object.hasOwn(payload, "promptSnapshot"), false);
});

test("workflow edit preloads stable ids, preserves valid roles, clears revoked roles, and locks the account platform", async () => {
  const {
    createWorkflowCharacterSelector,
    syncCharacterWorkflowPlatforms,
    workflowCharacterPatchPayload,
    workflowEditDefaults,
    workflowPayloadFromFormData
  } = await importBrowserModule("src/views/workflows.js");
  const account = { value: "account-one", checked: true };
  const other = { value: "account-two", checked: false };
  const wechat = { value: "wechat", checked: false, disabled: false };
  const web = { value: "web", checked: true, disabled: false };
  const accounts = [
    { id: "account-one", platform: "wechat" },
    { id: "account-two", platform: "web" }
  ];
  assert.equal(syncCharacterWorkflowPlatforms([account, other], [wechat, web], accounts), "wechat");
  assert.deepEqual([wechat.checked, web.checked, wechat.disabled, web.disabled], [true, false, true, true]);

  const defaults = workflowEditDefaults({
    id: "workflow-one", name: "Existing", platformAccountIds: ["account-one"],
    targetPlatforms: ["wechat"], characterId: "character-current"
  });
  assert.deepEqual(defaults, {
    workflowId: "workflow-one", name: "Existing", platformAccountIds: ["account-one"],
    targetPlatforms: ["wechat"], characterId: "character-current"
  });

  const select = { disabled: false, value: "", innerHTML: "" };
  const status = { textContent: "" };
  let available = [{ character: { id: "character-current", name: "Current" }, ownerAccount: { accountName: "Owner" } }];
  const selector = createWorkflowCharacterSelector({
    projectId: "project-one", accountInputs: [account, other], select, status,
    initialCharacterId: defaults.characterId,
    loadCharacters: async () => available
  });
  await selector.refresh();
  assert.equal(select.value, "character-current");

  available = [];
  await selector.refresh();
  assert.equal(select.value, "");
  assert.match(status.textContent, /不可用|移除/);

  selector.clearSelection();
  const cleared = workflowPayloadFromFormData(new URLSearchParams([
    ["name", "Existing"], ["platformAccountIds", "account-one"], ["targetPlatforms", "wechat"], ["characterId", ""]
  ]));
  assert.equal(cleared.characterId, "");
  assert.deepEqual(workflowCharacterPatchPayload({
    ...cleared, name: "must not patch", nodeAiConfig: { attacker: true }
  }), {
    platformAccountIds: ["account-one"], targetPlatforms: ["wechat"], characterId: ""
  });

  account.checked = false;
  other.checked = true;
  assert.equal(syncCharacterWorkflowPlatforms([account, other], [wechat, web], accounts), "web");
  assert.deepEqual([wechat.checked, web.checked], [false, true]);
});

test("workflow rows expose an edit action that PATCHes instead of recreating the workflow", () => {
  const source = fs.readFileSync(path.join(root, "src", "views", "workflows.js"), "utf8");
  assert.match(source, /data-edit-workflow/);
  assert.match(source, /api\.patch\(`\/api\/projects\/\$\{project\.id\}\/workflows\/\$\{editingWorkflow\.id\}`/);
});

test("character status presentation fails closed for localized inactive and unknown states", async () => {
  const { characterStatusState } = await importBrowserModule("src/views/characterStatus.js");
  for (const status of ["inactive", "disabled", "stopped", "停用", "已停用"]) {
    assert.deepEqual(characterStatusState(status), {
      active: false, known: true, label: "停用", className: "red"
    });
  }
  assert.deepEqual(characterStatusState("unexpected"), {
    active: false, known: false, label: "状态异常", className: "red"
  });
});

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
  store.state.characterGrantDirectoriesByProject.old = { projects: [{ id: "secret-project", name: "Secret" }], accountsByProject: {} };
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
  assert.deepEqual(store.state.characterGrantDirectoriesByProject, {});
});

test("forced character loads bypass completed cache but join the same in-flight request", async () => {
  const store = await importBrowserModule("src/store.js");
  let listCalls = 0;
  let detailCalls = 0;
  let releaseList;
  let releaseDetail;
  const listGate = new Promise((resolve) => { releaseList = resolve; });
  const detailGate = new Promise((resolve) => { releaseDetail = resolve; });
  const get = async (requestPath) => {
    if (requestPath.endsWith("/characters")) {
      listCalls += 1;
      await listGate;
      return { items: [] };
    }
    if (requestPath.endsWith("/characters/character-inflight")) {
      detailCalls += 1;
      await detailGate;
      return { item: { id: "character-inflight", accessSource: "owned" } };
    }
    return { items: [] };
  };

  const list = store.loadProjectCharacters("project-inflight", { accountIds: [], get });
  const forcedList = store.loadProjectCharacters("project-inflight", { accountIds: [], get, force: true });
  await Promise.resolve();
  const observedListCalls = listCalls;
  releaseList();
  await Promise.all([list, forcedList]);
  assert.equal(observedListCalls, 1);

  const detail = store.loadCharacterDetail("project-inflight", "character-inflight", { get });
  const forcedDetail = store.loadCharacterDetail("project-inflight", "character-inflight", { get, force: true });
  await Promise.resolve();
  const observedDetailCalls = detailCalls;
  releaseDetail();
  await Promise.all([detail, forcedDetail]);
  assert.equal(observedDetailCalls, 1);
});

test("a slower read-only detail request cannot overwrite a newer management bundle", async () => {
  const store = await importBrowserModule("src/store.js");
  const basePath = "/api/projects/project-detail-race/characters/character-detail-race";
  let baseCalls = 0;
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  const get = async (requestPath) => {
    if (requestPath === basePath) {
      baseCalls += 1;
      if (baseCalls === 1) await readGate;
      return { item: { id: "character-detail-race", accessSource: "owned" } };
    }
    if (requestPath.endsWith("/grants")) return { items: [{ id: "grant-real" }] };
    if (requestPath.endsWith("/usage")) return { items: [{ id: "usage-real" }] };
    return { items: [] };
  };

  const slowRead = store.loadCharacterDetail("project-detail-race", "character-detail-race", { get });
  await Promise.resolve();
  const management = store.loadCharacterDetail("project-detail-race", "character-detail-race", { get, includeManagement: true });
  await management;
  releaseRead();
  await slowRead;
  const cached = store.state.characterDetails["project-detail-race:character-detail-race:owned"];
  assert.equal(cached.managementLoaded, true);
  assert.deepEqual(cached.grants.map((item) => item.id), ["grant-real"]);
  assert.deepEqual(cached.usage.map((item) => item.id), ["usage-real"]);
});

test("responses from a logged-out session cannot repopulate character caches", async () => {
  const store = await importBrowserModule("src/store.js");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const pending = store.loadProjectCharacters("project-old-session", {
    accountIds: [],
    get: async (requestPath) => {
      if (requestPath.endsWith("/characters")) await gate;
      return { items: [{ id: "secret-character" }] };
    }
  });

  await Promise.resolve();
  await store.logout();
  release();
  await pending;
  assert.equal(store.state.charactersByProject["project-old-session"], undefined);
  assert.equal(store.state.availableCharactersByProject["project-old-session"], undefined);
});

test("project-space loading registry never reuses a promise from an earlier session", async () => {
  const { ensureProjectCharacterData } = await importBrowserModule("src/views/projectSpace.js");
  const store = await import(pathToFileURL(path.join(root, "src/store.js")).href);
  let releaseOld;
  let newCalls = 0;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  const oldLoad = ensureProjectCharacterData("project-session-registry", async () => {
    await oldGate;
    return { owned: [], available: [] };
  });

  await Promise.resolve();
  await store.logout();
  const newLoad = ensureProjectCharacterData("project-session-registry", async () => {
    newCalls += 1;
    return { owned: [], available: [] };
  });
  await Promise.resolve();
  const observedNewCalls = newCalls;
  releaseOld();
  await Promise.all([oldLoad, newLoad]);
  assert.equal(observedNewCalls, 1);
});

test("grant effective status respects scheduling, expiry, revocation, and inactivity", async () => {
  const { grantEffectiveState } = await importBrowserModule("src/views/characterDetail.js");
  const now = new Date("2026-07-28T12:00:00.000Z");
  assert.equal(grantEffectiveState({ status: "active", startsAt: "2026-07-29T00:00:00.000Z" }, now).key, "scheduled");
  assert.equal(grantEffectiveState({ status: "active", expiresAt: "2026-07-28T11:59:59.000Z" }, now).key, "expired");
  assert.equal(grantEffectiveState({ status: "active", revokedAt: "2026-07-27T00:00:00.000Z" }, now).key, "revoked");
  assert.equal(grantEffectiveState({ status: "inactive" }, now).key, "inactive");
  assert.equal(grantEffectiveState({ status: "active", startsAt: "2026-07-27T00:00:00.000Z", expiresAt: "2026-07-29T00:00:00.000Z" }, now).key, "active");
});

test("grant form covers the grant directory including the current project and uses account names", async () => {
  const detail = await importBrowserModule("src/views/characterDetail.js");
  const store = await import(pathToFileURL(path.join(root, "src/store.js")).href);
  store.state.projects = [
    { id: "project-current", name: "Current Project" },
    { id: "project-target", name: "Target Project" }
  ];
  store.state.platformAccounts = [
    { id: "account-alpha-id", projectId: "project-target", accountName: "Alpha Account", status: "active" },
    { id: "account-beta-id", projectId: "project-target", accountName: "Beta Account", status: "active" }
  ];
  store.state.characterGrantDirectoriesByProject = {
    "project-current": {
      projects: [
        { id: "project-current", name: "Current Project" },
        { id: "project-target", name: "Target Project" }
      ],
      accountsByProject: {
        "project-current": [],
        "project-target": [
          { id: "account-alpha-id", accountName: "Alpha Account" },
          { id: "account-beta-id", accountName: "Beta Account" }
        ]
      }
    }
  };
  const markup = detail.characterDetailMarkup({
    item: { id: "char-grant", projectId: "project-current", name: "Grant Test", status: "active" },
    promptVersions: [],
    references: [],
    grants: [{
      id: "grant-old",
      targetProjectId: "project-target",
      status: "revoked",
      startsAt: "2026-07-27T00:00:00.000Z",
      expiresAt: "2026-07-29T00:00:00.000Z",
      allowedAccountIds: ["account-alpha-id"]
    }],
    usage: [],
    managementLoaded: true
  }, { accessSource: "owned", canManage: true });
  const visibleText = markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(visibleText, /Current Project/);
  assert.match(visibleText, /Target Project/);
  assert.match(visibleText, /Alpha Account/);
  assert.match(visibleText, /Beta Account/);
  assert.doesNotMatch(visibleText, /account-alpha-id|account-beta-id/);
  assert.match(markup, /name="accountScope"/);
  assert.match(markup, /name="allowedAccountIds"/);
  assert.match(markup, /data-grant-starts-at/);
  assert.match(markup, /data-clear-grant-expiry/);
  assert.match(markup, /<option value="project-current"[^>]*>Current Project<\/option>/);
  assert.doesNotMatch(markup, /project-current"[^>]*disabled/);

  assert.deepEqual(detail.buildGrantPayload({
    targetProjectId: "project-target",
    accountScope: "all",
    allowedAccountIds: ["account-alpha-id"],
    startsAt: "",
    expiresAt: ""
  }, store.state.platformAccounts), {
    targetProjectId: "project-target",
    allowedAccountIds: [],
    status: "active",
    startsAt: null,
    expiresAt: null
  });
  assert.deepEqual(detail.buildGrantPayload({
    targetProjectId: "project-target",
    accountScope: "selected",
    allowedAccountIds: ["account-alpha-id", "account-alpha-id", "account-from-other-project"],
    startsAt: "2026-07-28T20:00",
    expiresAt: "2026-07-29T20:00"
  }, store.state.platformAccounts).allowedAccountIds, ["account-alpha-id"]);
  assert.throws(() => detail.buildGrantPayload({
    targetProjectId: "project-target",
    accountScope: "selected",
    allowedAccountIds: [],
    startsAt: "",
    expiresAt: ""
  }, store.state.platformAccounts), /至少选择一个目标账号/);
});

test("character cards distinguish real management counts from unavailable counts", async () => {
  const { characterCountsForBundle, characterCardMarkup } = await importBrowserModule("src/views/projectCharacters.js");
  const partial = { references: [{ id: "ref-1" }], grants: null, usage: null, managementLoaded: false };
  assert.deepEqual(characterCountsForBundle(partial, "owned"), {
    references: 1,
    grants: "不可查看",
    usage: "不可查看"
  });
  assert.deepEqual(characterCountsForBundle({ ...partial, grants: [{ id: "g1" }], usage: [], managementLoaded: true }, "owned"), {
    references: 1,
    grants: 1,
    usage: 0
  });
  assert.deepEqual(characterCountsForBundle(partial, "granted"), {
    references: 1,
    grants: "不可查看",
    usage: "不可查看"
  });

  const visibleText = characterCardMarkup({
    character: { id: "unknown-counts", name: "Shared", ownerAccountId: "private-account-id", status: "active" },
    counts: characterCountsForBundle(partial, "granted"),
    accessSource: "granted"
  }).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(visibleText, /授权 不可查看/);
  assert.match(visibleText, /使用 不可查看/);
  assert.doesNotMatch(visibleText, /private-account-id/);
});

test("non-managers receive a permission note instead of a fabricated granted-out list", async () => {
  const view = await importBrowserModule("src/views/projectCharacters.js");
  const store = await import(pathToFileURL(path.join(root, "src/store.js")).href);
  const project = { id: "project-permission", name: "Permission Project", ownerId: "owner" };
  store.state.user = { id: "viewer", role: "运营人员" };
  store.state.projects = [project];
  store.state.projectMembers = [];
  store.state.charactersByProject[project.id] = [{ id: "owned-private", name: "Owned", status: "active" }];
  store.state.availableCharactersByProject[project.id] = [];
  store.state.characterDetails[`${project.id}:owned-private:owned`] = {
    item: { id: "owned-private", name: "Owned", status: "active", accessSource: "owned" },
    references: [],
    promptVersions: [],
    grants: null,
    usage: null,
    managementLoaded: false
  };
  const fakeRoot = {
    innerHTML: "",
    isConnected: true,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  view.renderProjectCharacters(fakeRoot, project);
  assert.match(fakeRoot.innerHTML, /仅项目负责人可查看对外授权明细/);
  assert.doesNotMatch(fakeRoot.innerHTML, /已授权给其他项目/);
  assert.doesNotMatch(fakeRoot.innerHTML, /0 个[\s\S]*仅项目负责人可查看授权明细/);
});

test("managers see a pending grant summary until management counts are actually loaded", async () => {
  const view = await importBrowserModule("src/views/projectCharacters.js");
  const store = await import(pathToFileURL(path.join(root, "src/store.js")).href);
  const project = { id: "project-grant-pending", name: "Pending Project", ownerId: "manager" };
  store.state.user = { id: "manager", role: "运营人员" };
  store.state.projects = [project];
  store.state.projectMembers = [{ projectId: project.id, userId: "manager", role: "项目负责人" }];
  store.state.charactersByProject[project.id] = [{ id: "owned-pending", name: "Owned Pending", status: "active" }];
  store.state.availableCharactersByProject[project.id] = [];
  store.state.characterDetails[`${project.id}:owned-pending:owned`] = {
    item: { id: "owned-pending", name: "Owned Pending", status: "active", accessSource: "owned" },
    references: [],
    promptVersions: [],
    grants: null,
    usage: null,
    managementLoaded: false
  };
  const fakeRoot = {
    innerHTML: "",
    isConnected: true,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  view.renderProjectCharacters(fakeRoot, project);
  assert.match(fakeRoot.innerHTML, /授权明细正在加载或暂不可用/);
  assert.doesNotMatch(fakeRoot.innerHTML, /已授权给其他项目[\s\S]*0 个/);
});

test("mutation coordinator reports a saved mutation separately from a failed refresh", async () => {
  const { createMutationCoordinator } = await importBrowserModule("src/views/characterDetail.js");
  const events = [];
  let mutationCalls = 0;
  let releaseMutation;
  const mutationGate = new Promise((resolve) => { releaseMutation = resolve; });
  const run = createMutationCoordinator({
    refresh: async () => { throw new Error("GET failed"); },
    setPending: (value) => events.push(`pending:${value}`),
    onMutationSuccess: () => events.push("saved"),
    onMutationError: () => events.push("mutation-error"),
    onRefreshError: () => events.push("refresh-error")
  });
  const first = run(async () => {
    mutationCalls += 1;
    await mutationGate;
  });
  const duplicate = await run(async () => { mutationCalls += 1; });
  assert.deepEqual(duplicate, { skipped: true });
  assert.equal(mutationCalls, 1);
  releaseMutation();
  assert.deepEqual(await first, { mutationSucceeded: true, refreshSucceeded: false });
  assert.deepEqual(events, ["pending:true", "saved", "refresh-error", "pending:false"]);
});

test("mutation coordinator does not attempt refresh when the mutation fails", async () => {
  const { createMutationCoordinator } = await importBrowserModule("src/views/characterDetail.js");
  let refreshCalls = 0;
  let mutationErrors = 0;
  const run = createMutationCoordinator({
    refresh: async () => { refreshCalls += 1; },
    onMutationError: () => { mutationErrors += 1; }
  });
  assert.deepEqual(await run(async () => { throw new Error("POST failed"); }), {
    mutationSucceeded: false,
    refreshSucceeded: false
  });
  assert.equal(refreshCalls, 0);
  assert.equal(mutationErrors, 1);
});

test("granted detail loading falls back across every account that received access", async () => {
  const { loadGrantedCharacterDetailWithFallback } = await importBrowserModule("src/views/characterDetail.js");
  const calls = [];
  const result = await loadGrantedCharacterDetailWithFallback("project-fallback", "character-fallback", ["account-old", "account-live"], {
    loader: async (_projectId, _characterId, { accountId }) => {
      calls.push(accountId);
      if (accountId === "account-old") throw new Error("grant expired");
      return { item: { id: "character-fallback" } };
    }
  });
  assert.deepEqual(calls, ["account-old", "account-live"]);
  assert.equal(result.accountId, "account-live");
  assert.equal(result.bundle.item.id, "character-fallback");
});

test("a successful fallback account becomes the card preference and stops hydration retries", async () => {
  const view = await importBrowserModule("src/views/projectCharacters.js");
  const store = await import(pathToFileURL(path.join(root, "src/store.js")).href);
  const project = { id: "project-fallback-card", name: "Fallback Card", ownerId: "owner" };
  store.state.user = { id: "viewer", role: "运营人员" };
  store.state.projects = [project];
  store.state.projectMembers = [];
  store.state.charactersByProject[project.id] = [];
  store.state.availableCharactersByProject[project.id] = [
    { source: "granted", consumerAccountId: "account-failed", character: { id: "shared-card", name: "Shared Card", status: "active" }, ownerAccount: { accountName: "Owner" }, promptVersion: { version: 1 } },
    { source: "granted", consumerAccountId: "account-working", character: { id: "shared-card", name: "Shared Card", status: "active" }, ownerAccount: { accountName: "Owner" }, promptVersion: { version: 1 } }
  ];
  store.state.characterDetails[`${project.id}:shared-card:account-working`] = {
    item: { id: "shared-card", name: "Shared Card", status: "active", accessSource: "granted" },
    references: [],
    promptVersions: [],
    grants: null,
    usage: null,
    managementLoaded: false
  };
  let fetchCalls = 0;
  global.fetch = async () => { fetchCalls += 1; throw new Error("should not hydrate again"); };
  const fakeRoot = {
    innerHTML: "",
    isConnected: true,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  view.renderProjectCharacters(fakeRoot, project);
  await Promise.resolve();
  assert.match(fakeRoot.innerHTML, /data-account-id="account-working"/);
  assert.equal(fetchCalls, 0);
});

test("detail usage and ownership render names without leaking internal identifiers", async () => {
  const detail = await importBrowserModule("src/views/characterDetail.js");
  const store = await import(pathToFileURL(path.join(root, "src/store.js")).href);
  store.state.projects = [{ id: "project-name-id", name: "Named Project" }];
  store.state.platformAccounts = [{ id: "account-name-id", accountName: "Named Account", projectId: "project-name-id", status: "active" }];
  store.state.workflows = [{ id: "workflow-name-id", name: "Named Workflow" }];
  const markup = detail.characterDetailMarkup({
    item: { id: "character-name-id", name: "Character", ownerAccountId: "missing-owner-id", status: "active" },
    promptVersions: [],
    references: [],
    grants: [],
    usage: [
      { id: "usage-1", consumerProjectId: "project-name-id", consumerAccountId: "account-name-id", workflowId: "workflow-name-id" },
      { id: "usage-2", consumerProjectId: "missing-project-id", consumerAccountId: "missing-account-id", workflowId: "missing-workflow-id" }
    ],
    managementLoaded: true
  }, { accessSource: "owned", canManage: true });
  const visibleText = markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(visibleText, /Named Project/);
  assert.match(visibleText, /Named Account/);
  assert.match(visibleText, /Named Workflow/);
  assert.match(visibleText, /账号已移除/);
  assert.match(visibleText, /工作流已移除/);
  assert.doesNotMatch(visibleText, /missing-owner-id|missing-project-id|missing-account-id|missing-workflow-id/);
});

test("grant directory loads every project and only minimal active account identities", async () => {
  const store = await importBrowserModule("src/store.js");
  const calls = [];
  const get = async (requestPath) => {
    calls.push(requestPath);
    if (requestPath.endsWith("/character-grant-targets")) {
      return { items: [{ id: "project-owner", name: "Owner" }, { id: "project-unrelated", name: "Unrelated" }] };
    }
    if (requestPath.endsWith("/project-owner/accounts")) return { items: [{ id: "account-owner", accountName: "Owner account" }] };
    if (requestPath.endsWith("/project-unrelated/accounts")) return { items: [{ id: "account-unrelated", accountName: "Unrelated account" }] };
    throw new Error(`unexpected path ${requestPath}`);
  };
  const directory = await store.loadCharacterGrantDirectory("project-owner", { get });
  assert.deepEqual(directory.projects.map((item) => item.id), ["project-owner", "project-unrelated"]);
  assert.deepEqual(directory.accountsByProject["project-unrelated"], [{ id: "account-unrelated", accountName: "Unrelated account" }]);
  assert.deepEqual(calls, [
    "/api/projects/project-owner/character-grant-targets",
    "/api/projects/project-owner/character-grant-targets/project-owner/accounts",
    "/api/projects/project-owner/character-grant-targets/project-unrelated/accounts"
  ]);
});

test("one target account-directory failure does not block character management", async () => {
  const store = await importBrowserModule("src/store.js");
  const get = async (requestPath) => {
    if (requestPath.endsWith("/character-grant-targets")) {
      return { items: [{ id: "project-good", name: "Good" }, { id: "project-failed", name: "Failed" }] };
    }
    if (requestPath.endsWith("/project-good/accounts")) return { items: [{ id: "account-good", accountName: "Good account" }] };
    throw new Error("temporary account lookup failure");
  };
  const directory = await store.loadCharacterGrantDirectory("project-owner-partial", { get });
  assert.deepEqual(directory.accountsByProject["project-good"], [{ id: "account-good", accountName: "Good account" }]);
  assert.deepEqual(directory.accountsByProject["project-failed"], []);
  assert.match(directory.accountErrorsByProject["project-failed"], /temporary account lookup failure/);
});

test("datetime-local values serialize to UTC ISO and round-trip for positive and negative offsets", async () => {
  const {
    buildGrantPayload,
    buildGrantUpdatePayload,
    isoToLocalDateTime,
    localDateTimeToIso
  } = await importBrowserModule("src/views/characterDetail.js");
  assert.equal(localDateTimeToIso("2026-07-28T20:30", -480), "2026-07-28T12:30:00.000Z");
  assert.equal(isoToLocalDateTime("2026-07-28T12:30:00.000Z", -480), "2026-07-28T20:30");
  assert.equal(localDateTimeToIso("2026-07-28T08:30", 240), "2026-07-28T12:30:00.000Z");
  assert.equal(isoToLocalDateTime("2026-07-28T12:30:00.000Z", 240), "2026-07-28T08:30");
  const accounts = [{ id: "account-target", projectId: "project-target", accountName: "Target", status: "active" }];
  const created = buildGrantPayload({
    targetProjectId: "project-target",
    accountScope: "all",
    allowedAccountIds: [],
    startsAt: "2026-07-28T20:30",
    expiresAt: "2026-07-29T20:30"
  }, accounts, { timezoneOffsetMinutes: -480 });
  assert.equal(created.startsAt, "2026-07-28T12:30:00.000Z");
  assert.equal(created.expiresAt, "2026-07-29T12:30:00.000Z");
  for (const expiresAt of ["2026-07-28T19:30", "2026-07-28T20:30"]) {
    assert.throws(() => buildGrantPayload({
      targetProjectId: "project-target",
      accountScope: "all",
      allowedAccountIds: [],
      startsAt: "2026-07-28T20:30",
      expiresAt
    }, accounts, { timezoneOffsetMinutes: -480 }), /到期时间必须晚于开始时间/);
  }
  assert.throws(() => buildGrantUpdatePayload({
    status: "active",
    startsAt: "2026-07-28T20:30",
    expiresAt: "2026-07-28T20:30",
    clearExpiry: false
  }, { timezoneOffsetMinutes: -480 }), /到期时间必须晚于开始时间/);
  assert.deepEqual(buildGrantUpdatePayload({
    status: "active",
    startsAt: "2026-07-28T20:30",
    expiresAt: "2026-07-29T20:30",
    clearExpiry: true
  }, { timezoneOffsetMinutes: -480 }), {
    status: "active",
    startsAt: "2026-07-28T12:30:00.000Z",
    expiresAt: null
  });
  assert.equal(buildGrantUpdatePayload({
    status: "active",
    startsAt: "2026-11-01T01:30",
    expiresAt: "",
    clearExpiry: false,
    originalStartsAt: "2026-11-01T06:30:00.000Z",
    originalStartsAtLocal: "2026-11-01T01:30"
  }, { timezoneOffsetMinutes: 240 }).startsAt, "2026-11-01T06:30:00.000Z");
});
