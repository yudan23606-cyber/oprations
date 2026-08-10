const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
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

function visibleText(markup) {
  return String(markup).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

test("project space keeps every existing tab and adds the video planning tab", async () => {
  const { projectTabDefinitions } = await importBrowserModule("src/views/projectSpace.js");
  const ids = projectTabDefinitions({ superAdmin: true }).map(([id]) => id);
  assert.deepEqual(ids, [
    "overview", "knowledge", "topics", "leads", "assets", "characters", "accounts",
    "ai-config", "video-planning", "ingest"
  ]);
});

test("M3 view modules expose renderable browser contracts", async () => {
  const projects = await importBrowserModule("src/views/videoProjects.js");
  const detail = await importBrowserModule("src/views/videoProjectDetail.js");
  const timeline = await importBrowserModule("src/views/storyboardTimeline.js");
  const shot = await importBrowserModule("src/views/shotEditor.js");
  assert.equal(typeof projects.renderVideoProjects, "function");
  assert.equal(typeof detail.renderVideoProjectDetail, "function");
  assert.equal(typeof timeline.renderStoryboardTimeline, "function");
  assert.equal(typeof shot.renderShotEditor, "function");
});

test("video wizard selects one account first, locks its platform, and enforces the short-video bounds", async () => {
  const { videoProjectWizardMarkup } = await importBrowserModule("src/views/videoProjects.js");
  const markup = videoProjectWizardMarkup({
    accounts: [
      { id: "account-private-id", accountName: "春日内容号", platform: "douyin", status: "active" },
      { id: "stopped-private-id", accountName: "已停用账号", platform: "wechat", status: "inactive" },
      { id: "unknown-private-id", accountName: "状态异常账号", platform: "wechat", status: "unexpected" }
    ],
    selectedAccountId: "account-private-id",
    characters: [{ character: { id: "role-private-id", name: "品牌讲解员" }, ownerAccount: { accountName: "角色来源账号" } }]
  });
  assert.match(markup, /name="platformAccountId"[^>]*required/);
  assert.match(markup, /春日内容号/);
  assert.doesNotMatch(markup, /已停用账号/);
  assert.doesNotMatch(markup, /状态异常账号/);
  assert.match(markup, /抖音/);
  assert.match(markup, /品牌讲解员/);
  assert.match(markup, /name="targetDurationSeconds"[^>]*min="15"[^>]*max="180"/);
  assert.match(markup, /9:16/);
  assert.doesNotMatch(visibleText(markup), /account-private-id|role-private-id/);
  assert.doesNotMatch(markup, /value="(?:银行|面试|简历|反复整理)/);
});

test("account-first role selector clears choices and ignores a slower previous account", async () => {
  const { createVideoProjectRoleSelector } = await importBrowserModule("src/views/videoProjects.js");
  const accountSelect = { value: "" };
  const roleSelect = { value: "old", disabled: false, innerHTML: "" };
  const platformOutput = { textContent: "" };
  const status = { textContent: "" };
  const releases = {};
  const calls = [];
  const controller = createVideoProjectRoleSelector({
    projectId: "project-current",
    accountSelect,
    roleSelect,
    platformOutput,
    status,
    accounts: [
      { id: "account-a", platform: "douyin" },
      { id: "account-b", platform: "wechat" }
    ],
    loadCharacters: (_projectId, accountId, options) => {
      calls.push([accountId, options]);
      return new Promise((resolve) => { releases[accountId] = resolve; });
    }
  });

  await controller.refresh();
  assert.equal(roleSelect.disabled, true);
  assert.equal(roleSelect.value, "");
  assert.deepEqual(calls, []);

  accountSelect.value = "account-a";
  const slowA = controller.refresh();
  accountSelect.value = "account-b";
  const fastB = controller.refresh();
  releases["account-b"]([{ character: { id: "role-b", name: "展览向导" }, ownerAccount: { accountName: "文化号" } }]);
  await fastB;
  assert.equal(roleSelect.disabled, false);
  assert.match(roleSelect.innerHTML, /展览向导/);
  assert.equal(platformOutput.textContent, "视频号");

  releases["account-a"]([{ character: { id: "role-a", name: "迟到角色" }, ownerAccount: { accountName: "旧账号" } }]);
  await slowA;
  assert.doesNotMatch(roleSelect.innerHTML, /迟到角色/);
  assert.deepEqual(calls, [
    ["account-a", { force: true }],
    ["account-b", { force: true }]
  ]);
});

test("video project list offers non-technical status filtering", async () => {
  const { videoProjectListMarkup } = await importBrowserModule("src/views/videoProjects.js");
  const markup = videoProjectListMarkup({ items: [], accounts: [] });
  assert.match(markup, /data-video-status-filter/);
  for (const label of ["全部阶段", "准备中", "分镜待审核", "素材待确认", "策划已完成"]) {
    assert.match(markup, new RegExp(label), label);
  }
});

test("timeline renders escaped dynamic content with names and exposes planning actions only", async () => {
  const { storyboardTimelineMarkup } = await importBrowserModule("src/views/storyboardTimeline.js");
  const markup = storyboardTimelineMarkup({
    storyboard: {
      id: "board-internal", revision: 4,
      shots: [{
        id: "shot-private-id", sequence: 1, status: "ACTIVE", assetConfirmationStatus: "needs_reconfirmation",
        currentVersionId: "version-private-id",
        currentVersion: {
          id: "version-private-id", version: 3, durationSeconds: 7, visualType: "image",
          description: "<img src=x onerror=alert(1)>", scene: "当期展览入口", characterIds: ["character-private-id"]
        }
      }],
      reviews: [{ storyboardRevision: 4, reviewType: "ai", decision: "uncertain", summary: "需要人工判断" }]
    },
    characterNames: new Map([["character-private-id", "展览向导"]]),
    canEdit: true
  });
  assert.match(markup, /总时长[^<]*7/);
  assert.match(markup, /图片/);
  assert.match(markup, /展览向导/);
  assert.match(markup, /需要重新确认/);
  assert.match(markup, /不确定/);
  assert.match(markup, /data-move-shot="up"/);
  assert.match(markup, /data-create-shot/);
  assert.match(markup, /data-edit-shot/);
  assert.match(markup, /data-regenerate-shot/);
  assert.match(markup, /data-deactivate-shot/);
  assert.doesNotMatch(markup, /<img src=x/);
  assert.doesNotMatch(visibleText(markup), /shot-private-id|version-private-id|character-private-id|board-internal/);
  assert.doesNotMatch(visibleText(markup), /Seedance|FFmpeg|生成视频|渲染成片|发布/);
});

test("timeline never presents an older storyboard review as current approval", async () => {
  const { storyboardTimelineMarkup } = await importBrowserModule("src/views/storyboardTimeline.js");
  const markup = storyboardTimelineMarkup({
    storyboard: {
      revision: 8,
      shots: [],
      reviews: [{ storyboardRevision: 7, reviewType: "manual", decision: "pass" }]
    }
  });
  assert.match(markup, /待人工处理/);
  assert.doesNotMatch(markup, />通过</);
});

test("shot editor supports authorized multi-role versions, rollback, safe assets, and requirement sheets", async () => {
  const { shotEditorMarkup } = await importBrowserModule("src/views/shotEditor.js");
  const markup = shotEditorMarkup({
    shot: {
      id: "shot-hidden", currentVersionId: "version-current", status: "ACTIVE",
      currentVersion: {
        id: "version-current", version: 3, visualType: "project_asset", durationSeconds: 6,
        description: "餐厅限定菜单特写", scene: "开放式厨房", action: "端出新菜",
        camera: { shotSize: "close_up", movement: "static", angle: "eye_level" },
        characterIds: ["character-primary", "character-peer"]
      }
    },
    storyboardRevision: 5,
    characters: [
      { character: { id: "character-primary", name: "主理人" }, source: "owned" },
      { character: { id: "character-peer", name: "营养顾问" }, source: "granted" }
    ],
    versions: [
      { id: "version-old", version: 2, description: "旧版构图", characterIds: ["character-primary"] },
      { id: "version-current", version: 3, description: "当前构图", characterIds: ["character-primary", "character-peer"] }
    ],
    candidates: [{
      id: "candidate-hidden", title: "厨房实拍片段", score: 0.92, reason: "场景与动作匹配",
      compatibility: { aspectRatio: "9:16", validationStatus: "needs_validation" }, status: "active"
    }],
    requirements: [],
    canEdit: true
  });
  assert.equal((markup.match(/name="characterIds"/g) || []).length, 2);
  assert.match(markup, /主理人/);
  assert.match(markup, /营养顾问/);
  assert.match(markup, /版本 2/);
  assert.match(markup, /data-rollback-shot-version="version-old"/);
  assert.match(markup, /厨房实拍片段/);
  assert.match(markup, /92%/);
  assert.match(markup, /场景与动作匹配/);
  assert.match(markup, /待验证/);
  assert.match(markup, /data-confirm-candidate="candidate-hidden"[^>]*disabled/);
  assert.match(markup, /id="assetRequirementForm"/);
  const requirementForm = markup.slice(markup.indexOf('id="assetRequirementForm"'));
  assert.match(requirementForm, /name="route" value="project_asset"/);
  assert.doesNotMatch(requirementForm, /<select name="route"/);
  for (const cameraValue of ["extreme_wide", "medium_close", "close", "extreme_close", "pov", "zoom", "truck", "crane", "orbit"]) {
    assert.match(markup, new RegExp(`value="${cameraValue}"`), cameraValue);
  }
  assert.doesNotMatch(markup, /value="close_up"|value="extreme_close_up"/);
  assert.doesNotMatch(visibleText(markup), /character-primary|character-peer|candidate-hidden|version-current|shot-hidden/);
  assert.doesNotMatch(markup, /角色授权|修改角色|撤销授权|Prompt版本/);
});

test("review panel distinguishes exact outcomes and only admins receive policy controls", async () => {
  const { reviewPanelMarkup } = await importBrowserModule("src/views/videoProjectDetail.js");
  const { reviewDecisionLabel } = await importBrowserModule("src/views/storyboardTimeline.js");
  assert.deepEqual(reviewDecisionLabel("PASS"), ["待人工处理", "gold"]);
  const base = {
    policy: { policy: "ai_auto" },
    reviews: [
      { reviewType: "manual", decision: "pass", summary: "人工通过" },
      { reviewType: "ai", decision: "reject", summary: "存在问题", issues: [{ severity: "warning", message: "事实信息需要复核" }] },
      { reviewType: "ai", decision: "uncertain", summary: "结论不确定" }
    ]
  };
  const admin = reviewPanelMarkup({ ...base, canAdmin: true, accountName: "品牌视频号" });
  assert.match(admin, /人工审核/);
  assert.match(admin, /AI 审核/);
  assert.match(admin, /通过/);
  assert.match(admin, /拒绝/);
  assert.match(admin, /不确定/);
  assert.match(admin, /事实信息需要复核/);
  assert.match(admin, /name="policy"/);
  assert.match(admin, /人工审核后继续/);
  assert.match(admin, /AI 通过后自动继续/);

  const member = reviewPanelMarkup({ ...base, canAdmin: false, accountName: "品牌视频号" });
  assert.doesNotMatch(member, /name="policy"/);
  assert.match(member, /AI 通过后自动继续/);
});

test("video caches deduplicate in-flight force loads and reject old project or logout writes", async () => {
  const store = await importBrowserModule("src/store.js");
  store.state.projects = [{ id: "project-a" }, { id: "project-b" }];
  store.setCurrentProject("project-a");
  let releaseA;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  let calls = 0;
  const getA = async () => {
    calls += 1;
    await gateA;
    return { items: [{ id: "video-a" }] };
  };
  const first = store.loadVideoProjects("project-a", { get: getA });
  const forced = store.loadVideoProjects("project-a", { get: getA, force: true });
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(first, forced);
  store.setCurrentProject("project-b");
  releaseA();
  await first;
  assert.equal(store.state.videoProjectsByProject["project-a"], undefined);

  store.setCurrentProject("project-a");
  const beforeLogoutGeneration = store.getVideoPlanningGeneration();
  let releaseLogout;
  const logoutGate = new Promise((resolve) => { releaseLogout = resolve; });
  const pending = store.loadVideoProjects("project-a", {
    get: async () => {
      await logoutGate;
      return { items: [{ id: "video-secret" }] };
    }
  });
  await Promise.resolve();
  await store.logout();
  assert.notDeepEqual(store.getVideoPlanningGeneration(), beforeLogoutGeneration);
  releaseLogout();
  await pending;
  assert.equal(store.state.videoProjectsByProject["project-a"], undefined);
});

test("shot workspace uses one in-flight request per shot and scoped invalidation preserves siblings", async () => {
  const store = await importBrowserModule("src/store.js");
  store.state.projects = [{ id: "project-cache" }];
  store.setCurrentProject("project-cache");
  let releases = [];
  const get = (requestPath) => new Promise((resolve) => {
    releases.push(() => resolve({ items: [{ id: requestPath.includes("versions") ? "version-one" : "safe-item" }] }));
  });
  const first = store.loadShotWorkspace("project-cache", "video-one", "shot-one", { get });
  const forced = store.loadShotWorkspace("project-cache", "video-one", "shot-one", { get, force: true });
  await Promise.resolve();
  assert.equal(first, forced);
  assert.equal(releases.length, 3);
  releases.forEach((release) => release());
  await first;

  store.state.shotWorkspaces[JSON.stringify(["project-cache", "video-one", "shot-two"])] = { versions: [] };
  store.state.storyboardsByVideo[JSON.stringify(["project-cache", "video-one"])] = { id: "board-one" };
  store.state.storyboardsByVideo[JSON.stringify(["project-cache", "video-two"])] = { id: "board-two" };
  store.state.scriptsByVideo[JSON.stringify(["project-cache", "video-one"])] = [{ id: "script-still-current" }];
  store.invalidateVideoPlanningScope({ projectId: "project-cache", videoProjectId: "video-one", shotId: "shot-one" });
  assert.equal(store.state.shotWorkspaces[JSON.stringify(["project-cache", "video-one", "shot-one"])], undefined);
  assert.ok(store.state.shotWorkspaces[JSON.stringify(["project-cache", "video-one", "shot-two"])]);
  assert.equal(store.state.storyboardsByVideo[JSON.stringify(["project-cache", "video-one"])], undefined);
  assert.ok(store.state.storyboardsByVideo[JSON.stringify(["project-cache", "video-two"])]);
  assert.deepEqual(store.state.scriptsByVideo[JSON.stringify(["project-cache", "video-one"])], [{ id: "script-still-current" }]);
});

test("a shot mutation reloads video state without refetching unaffected scripts", async () => {
  const store = await importBrowserModule("src/store.js");
  store.state.projects = [{ id: "project-scope" }];
  store.setCurrentProject("project-scope");
  const calls = [];
  const get = async (requestPath) => {
    calls.push(requestPath);
    return requestPath.endsWith("/scripts") ? { items: [{ id: "script-one" }] } : { item: { id: "video-scope" } };
  };
  await Promise.all([
    store.loadVideoProjectDetail("project-scope", "video-scope", { get }),
    store.loadVideoScripts("project-scope", "video-scope", { get })
  ]);
  store.invalidateVideoPlanningScope({ projectId: "project-scope", videoProjectId: "video-scope", shotId: "shot-scope" });
  await Promise.all([
    store.loadVideoProjectDetail("project-scope", "video-scope", { get }),
    store.loadVideoScripts("project-scope", "video-scope", { get })
  ]);
  assert.equal(calls.filter((item) => item.endsWith("/video-scope")).length, 2);
  assert.equal(calls.filter((item) => item.endsWith("/scripts")).length, 1);
});

test("a 409 conflict is presented as a clear reload action", async () => {
  const store = await importBrowserModule("src/store.js");
  const { conflictMarkup } = await importBrowserModule("src/views/shotEditor.js");
  assert.equal(store.isConflictError({ status: 409 }), true);
  const markup = conflictMarkup("镜头已被其他成员更新");
  assert.match(markup, /镜头已被其他成员更新/);
  assert.match(markup, /data-reload-conflict/);
  assert.match(markup, /重新加载/);
});

test("M3 planning views never expose media generation, rendering, or publishing controls", async () => {
  const { videoProjectDetailMarkup } = await importBrowserModule("src/views/videoProjectDetail.js");
  const markup = videoProjectDetailMarkup({
    project: { id: "project-one", name: "文化项目" },
    videoProject: {
      id: "video-one", title: "夏季展览导览", topic: "新展亮点", status: "STORYBOARD_REVIEW",
      platformAccountId: "account-one", primaryCharacterId: "character-one", aspectRatio: "9:16",
      targetDurationSeconds: 45
    },
    account: { accountName: "文化视频号", platform: "wechat" },
    primaryCharacterName: "展览向导",
    scripts: [],
    storyboard: { revision: 1, shots: [], reviews: [] },
    policy: { policy: "manual" },
    canAdmin: false,
    canEdit: true
  });
  assert.match(markup, /生成剧本/);
  assert.match(markup, /生成分镜/);
  assert.match(markup, /规划素材/);
  assert.doesNotMatch(visibleText(markup), /Seedance|FFmpeg|生成视频|生成图片|生成语音|渲染|成片|发布/);
});
