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

function shotFormData(visualType, characterIds = ["character-primary"]) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    visualType,
    durationSeconds: "6",
    transition: "cut",
    description: "本镜头说明",
    scene: "本镜头场景",
    action: "本镜头动作",
    dialogue: "本镜头台词",
    voiceover: "本镜头旁白",
    onScreenText: "本镜头屏幕文字",
    shotSize: "medium",
    movement: "static",
    angle: "eye_level"
  })) data.set(key, value);
  for (const characterId of characterIds) data.append("characterIds", characterId);
  return data;
}

test("shot payload requires the primary and gives three characters stable unique roles", async () => {
  const { shotEditorPayload } = await importBrowserModule("src/views/shotEditor.js");
  const options = {
    videoProjectId: "video-one",
    primaryCharacterId: "character-primary",
    expectedRevision: 3,
    expectedCurrentVersionId: "version-one",
    currentVersion: { visualType: "image" }
  };
  const first = shotEditorPayload(
    shotFormData("image", ["character-primary", "character-peer-b", "character-peer-a"]),
    options
  );
  const second = shotEditorPayload(
    shotFormData("image", ["character-peer-a", "character-primary", "character-peer-b"]),
    options
  );
  assert.equal(first.characterBindings.filter((item) => item.role === "primary").length, 1);
  assert.equal(new Set(first.characterBindings.map((item) => item.role)).size, 3);
  assert.deepEqual(
    Object.fromEntries(first.characterBindings.map((item) => [item.characterId, item.role])),
    Object.fromEntries(second.characterBindings.map((item) => [item.characterId, item.role]))
  );
  assert.throws(
    () => shotEditorPayload(shotFormData("image", ["character-peer-a"]), options),
    /主角色/
  );
});

test("shot editor round-trips every visual route and preserves closed structured fields", async () => {
  const { shotEditorPayload, shotEditorMarkup } = await importBrowserModule("src/views/shotEditor.js");
  const structured = {
    setting: "天台",
    subject: "讲解者",
    composition: { layout: "thirds" },
    title: "安全标题",
    narration: "生成旁白",
    text: "确定文字",
    caption: { position: "bottom" },
    overlay: { kind: "label" },
    style: { palette: "warm" },
    lighting: { key: "soft" },
    screenRecording: { flow: ["首页", "详情"] },
    uiDemo: { state: "empty" },
    contentKind: "editorial",
    requiresProductUi: false,
    chartSpec: { type: "bar", series: [3, 8] },
    consumerFactSourceId: "fact-live"
  };
  for (const visualType of [
    "ai_video", "project_asset", "screen_recording", "image",
    "ui_demo", "text_animation", "chart", "avatar"
  ]) {
    const form = shotFormData(visualType);
    if (visualType === "chart") {
      form.set("consumerFactSourceId", "fact-live");
      form.set("chartSpec", JSON.stringify(structured.chartSpec));
    }
    const payload = shotEditorPayload(form, {
      videoProjectId: "video-one",
      primaryCharacterId: "character-primary",
      expectedRevision: 3,
      expectedCurrentVersionId: "version-one",
      currentVersion: { ...structured, visualType }
    });
    assert.equal(payload.visualType, visualType);
    for (const field of Object.keys(structured)) {
      if (visualType !== "chart" && ["chartSpec", "consumerFactSourceId"].includes(field)) continue;
      assert.deepEqual(payload[field], structured[field], `${visualType} preserves ${field}`);
    }
  }

  const chartMarkup = shotEditorMarkup({
    shot: { currentVersionId: "version-one", currentVersion: {
      ...structured,
      id: "version-one",
      version: 1,
      visualType: "chart",
      durationSeconds: 6,
      scene: "数据变化",
      description: "展示事实数据",
      characterIds: ["character-primary"]
    } },
    storyboardRevision: 3,
    primaryCharacterId: "character-primary",
    characters: [{ character: { id: "character-primary", name: "讲解者" } }],
    consumerFactSources: [{ id: "fact-live", title: "本项目事实表" }],
    canEdit: true
  });
  assert.match(chartMarkup, /name="consumerFactSourceId"/);
  assert.match(chartMarkup, /本项目事实表/);
  assert.match(chartMarkup, /name="chartSpec"/);
  assert.doesNotMatch(visibleText(chartMarkup), /fact-live/);
});

test("confirmed and reconfirmation asset candidates have terminal and explicit actions", async () => {
  const { shotEditorMarkup } = await importBrowserModule("src/views/shotEditor.js");
  const base = {
    shot: { currentVersion: { visualType: "image", durationSeconds: 3, characterIds: ["primary"] } },
    primaryCharacterId: "primary",
    characters: [{ character: { id: "primary", name: "主角" } }],
    canEdit: true
  };
  const confirmed = shotEditorMarkup({ ...base, candidates: [{
    id: "confirmed-one", title: "已选素材", confirmationStatus: "confirmed",
    assetSource: "character_reference", assetType: "character_reference",
    compatibility: { validationStatus: "validated" }
  }] });
  assert.match(confirmed, /素材已确认/);
  assert.doesNotMatch(confirmed, /data-confirm-candidate="confirmed-one"/);

  const reconfirm = shotEditorMarkup({ ...base, candidates: [{
    id: "reconfirm-one", title: "待重确认素材", confirmationStatus: "needs_reconfirmation",
    assetSource: "character_reference", assetType: "character_reference",
    compatibility: { validationStatus: "validated" }
  }] });
  assert.match(reconfirm, /需要重新确认/);
  assert.match(reconfirm, /data-confirm-candidate="reconfirm-one"/);
  assert.match(reconfirm, /重新确认素材/);

  for (const confirmationStatus of ["unconfirmed", "confirmed", "needs_reconfirmation"]) {
    const pendingValidation = shotEditorMarkup({ ...base, candidates: [{
      id: `validation-${confirmationStatus}`,
      title: "兼容性待验证素材",
      confirmationStatus,
      compatibility: { validationStatus: "needs_validation" }
    }] });
    assert.match(pendingValidation, /待验证/, confirmationStatus);
    assert.match(
      pendingValidation,
      new RegExp(`data-confirm-candidate="validation-${confirmationStatus}"[^>]*disabled`),
      confirmationStatus
    );
    assert.doesNotMatch(pendingValidation, /素材已确认|重新确认素材/);
  }

  const ordinarySourceMatrix = [
    {
      id: "project-video", assetSource: "project_asset", assetType: "video",
      compatibility: { aspectRatio: "9:16", width: 1080, height: 1920, durationSeconds: 5 }
    },
    {
      id: "account-image", assetSource: "account_asset", assetType: "image",
      compatibility: { aspectRatio: "9:16", width: 1080, height: 1920 }
    }
  ];
  for (const candidate of ordinarySourceMatrix) {
    const normal = shotEditorMarkup({ ...base, candidates: [{ ...candidate, confirmationStatus: "unconfirmed" }] });
    assert.match(normal, new RegExp(`data-confirm-candidate="${candidate.id}"`));
    assert.doesNotMatch(normal, new RegExp(`data-confirm-candidate="${candidate.id}"[^>]*disabled`));
    const terminal = shotEditorMarkup({ ...base, candidates: [{ ...candidate, confirmationStatus: "confirmed" }] });
    assert.match(terminal, /素材已确认/);
    assert.doesNotMatch(terminal, new RegExp(`data-confirm-candidate="${candidate.id}"`));
  }

  const failClosedMatrix = [
    {
      id: "ordinary-explicit-incompatible", assetSource: "project_asset", assetType: "video",
      compatibility: { aspectRatio: "9:16", width: 1080, height: 1920, durationSeconds: 5, validationStatus: "incompatible" }
    },
    {
      id: "reference-without-status", assetSource: "character_reference", assetType: "character_reference",
      compatibility: { aspectRatio: "9:16", width: 720, height: 1280 }
    },
    {
      id: "unknown-source", assetSource: "external_asset", assetType: "video",
      compatibility: {
        aspectRatio: "16:9", width: 1920, height: 1080, durationSeconds: 5,
        validationStatus: "validated"
      }
    },
    {
      id: "ordinary-missing-evidence", assetSource: "account_asset", assetType: "image",
      compatibility: { aspectRatio: "unknown" }
    }
  ];
  for (const candidate of failClosedMatrix) {
    const blocked = shotEditorMarkup({ ...base, candidates: [{ ...candidate, confirmationStatus: "unconfirmed" }] });
    assert.match(blocked, new RegExp(`data-confirm-candidate="${candidate.id}"[^>]*disabled`), candidate.id);
  }
  const unknownSource = shotEditorMarkup({ ...base, candidates: [failClosedMatrix[2]] });
  assert.match(unknownSource, /16:9/);
  assert.doesNotMatch(unknownSource, /9:16/);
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

test("mutation invalidation retires old in-flight scope while ordinary concurrent reads deduplicate", async () => {
  const store = await importBrowserModule("src/store.js");
  store.state.projects = [{ id: "project-epoch" }];
  store.setCurrentProject("project-epoch");
  let releaseOld;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  const old = store.loadVideoProjectDetail("project-epoch", "video-epoch", {
    get: async () => {
      await oldGate;
      return { item: { id: "video-epoch", title: "OLD" } };
    }
  });
  await Promise.resolve();
  store.invalidateVideoPlanningScope({ projectId: "project-epoch", videoProjectId: "video-epoch" });
  let freshCalls = 0;
  const freshGetter = async () => {
    freshCalls += 1;
    return { item: { id: "video-epoch", title: "NEW" } };
  };
  const fresh = store.loadVideoProjectDetail("project-epoch", "video-epoch", { get: freshGetter, force: true });
  const duplicateFresh = store.loadVideoProjectDetail("project-epoch", "video-epoch", { get: freshGetter, force: true });
  assert.notEqual(old, fresh);
  assert.equal(fresh, duplicateFresh);
  assert.equal((await fresh).title, "NEW");
  assert.equal(freshCalls, 1);
  releaseOld();
  assert.equal((await old).title, "OLD");
  assert.equal(store.state.videoProjectDetails[JSON.stringify(["project-epoch", "video-epoch"])].title, "NEW");
});

test("review-policy invalidation retires a stale in-flight policy response", async () => {
  const store = await importBrowserModule("src/store.js");
  store.state.projects = [{ id: "project-policy" }];
  store.setCurrentProject("project-policy");
  let releaseOld;
  const old = store.loadStoryboardReviewPolicy("project-policy", "account-policy", {
    get: () => new Promise((resolve) => { releaseOld = () => resolve({ item: { policy: "manual" } }); })
  });
  await Promise.resolve();
  store.invalidateStoryboardReviewPolicy("project-policy", "account-policy");
  const fresh = store.loadStoryboardReviewPolicy("project-policy", "account-policy", {
    force: true,
    get: async () => ({ item: { policy: "ai_auto" } })
  });
  assert.equal((await fresh).policy, "ai_auto");
  releaseOld();
  await old;
  const key = store.getStoryboardPolicyCacheKey("project-policy", "account-policy");
  assert.equal(store.state.storyboardReviewPoliciesByAccount[key].policy, "ai_auto");
});

test("latest-shot loader prevents slow success and error from replacing the selected shot", async () => {
  const { createLatestShotWorkspaceLoader } = await importBrowserModule("src/views/videoProjectDetail.js");
  const releases = new Map();
  const successes = [];
  const errors = [];
  const open = createLatestShotWorkspaceLoader({
    load: (shotId) => new Promise((resolve, reject) => releases.set(shotId, { resolve, reject })),
    onSuccess: (shotId, workspace) => successes.push([shotId, workspace]),
    onError: (shotId, error) => errors.push([shotId, error.message])
  });
  const slowA = open("shot-a");
  const fastB = open("shot-b");
  releases.get("shot-b").resolve({ title: "B" });
  await fastB;
  releases.get("shot-a").resolve({ title: "A" });
  await slowA;
  assert.deepEqual(successes, [["shot-b", { title: "B" }]]);

  const staleError = open("shot-c");
  const currentError = open("shot-d");
  releases.get("shot-d").reject(new Error("D failed"));
  await currentError;
  releases.get("shot-c").reject(new Error("C failed"));
  await staleError;
  assert.deepEqual(errors, [["shot-d", "D failed"]]);
});

test("every script version exposes escaped full preview and confirms that exact preview", async () => {
  const { scriptPanelMarkup } = await importBrowserModule("src/views/videoProjectDetail.js");
  const markup = scriptPanelMarkup({
    videoProject: { status: "SCRIPT_READY", currentScriptVersionId: null },
    scripts: [
      {
        id: "script-one", version: 1, narration: "第一版完整旁白 <script>alert(1)</script>",
        scenes: [{
          action: "第一版场景中的完整动作",
          beats: [{ voiceover: "嵌套段落旁白", trace: "trace-secret-value" }],
          characterIds: ["character-secret-a"],
          referenceIds: ["reference-secret-a"]
        }],
        referenceIds: ["root-reference-secret"]
      },
      { id: "script-two", version: 2, dialogue: "第二版完整台词" }
    ],
    canEdit: true,
    characterNames: new Map([["character-secret-a", "展览讲解员"]])
  });
  assert.match(markup, /第一版完整旁白/);
  assert.match(markup, /第二版完整台词/);
  assert.match(markup, /第一版场景中的完整动作/);
  assert.match(markup, /嵌套段落旁白/);
  assert.match(markup, /展览讲解员/);
  assert.doesNotMatch(markup, /<script>alert/);
  assert.doesNotMatch(visibleText(markup), /character-secret-a|reference-secret-a|root-reference-secret|trace-secret-value/);
  for (const id of ["script-one", "script-two"]) {
    const cardStart = markup.indexOf(`data-script-version="${id}"`);
    const nextCard = markup.indexOf("data-script-version=", cardStart + 1);
    const card = markup.slice(cardStart, nextCard < 0 ? undefined : nextCard);
    assert.match(card, new RegExp(`data-confirm-script="${id}"`));
  }
});

test("planning actions follow the server phase matrix and never repeat an in-flight action", async () => {
  const { planningActionsForStatus, videoProjectDetailMarkup, createSingleFlightAction } = await importBrowserModule("src/views/videoProjectDetail.js");
  assert.deepEqual(planningActionsForStatus("DRAFT"), ["script"]);
  assert.deepEqual(planningActionsForStatus("SCRIPT_READY"), ["script", "storyboard"]);
  assert.deepEqual(planningActionsForStatus("SCRIPT_READY", { hasCurrentScript: false }), ["script"]);
  assert.deepEqual(planningActionsForStatus("SCRIPT_READY", { storyboardCurrent: false }), ["script", "storyboard"]);
  assert.deepEqual(planningActionsForStatus("STORYBOARD_REVIEW"), ["storyboard", "review"]);
  assert.deepEqual(planningActionsForStatus("STORYBOARD_REVIEW", { storyboardCurrent: false }), ["storyboard"]);
  assert.deepEqual(planningActionsForStatus("STORYBOARD_APPROVED"), ["assets"]);
  for (const status of ["SCRIPT_GENERATING", "STORYBOARD_GENERATING", "ASSET_PLANNING"]) {
    assert.deepEqual(planningActionsForStatus(status), []);
  }
  const draft = videoProjectDetailMarkup({
    project: { name: "项目" },
    videoProject: { status: "DRAFT", targetDurationSeconds: 30 },
    account: {},
    canAdmin: true,
    canEdit: true
  });
  assert.match(draft, /data-generate-script/);
  assert.doesNotMatch(draft, /data-generate-storyboard|data-plan-assets|data-review-decision/);

  const ready = videoProjectDetailMarkup({
    project: { name: "项目" },
    videoProject: {
      status: "SCRIPT_READY", currentScriptVersionId: "script-one",
      targetDurationSeconds: 30, aspectRatio: "9:16"
    },
    account: {},
    scripts: [{ id: "script-one", version: 1, narration: "当前剧本" }],
    storyboard: { id: "board-one", scriptVersionId: "script-one", revision: 1, shots: [], reviews: [] },
    canAdmin: true,
    canEdit: true
  });
  assert.match(ready, /data-generate-script[^>]*>重新生成剧本/);
  assert.match(ready, /data-generate-storyboard[^>]*>重新生成分镜/);

  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const run = createSingleFlightAction(async () => { calls += 1; await gate; });
  const first = run();
  const duplicate = run();
  assert.equal(calls, 1);
  assert.equal(duplicate, undefined);
  release();
  await first;
});

test("a storyboard for an older script stays readable with only script and storyboard regeneration", async () => {
  const { videoProjectDetailMarkup } = await importBrowserModule("src/views/videoProjectDetail.js");
  const markup = videoProjectDetailMarkup({
    project: { name: "文化项目" },
    videoProject: {
      status: "SCRIPT_READY",
      currentScriptVersionId: "script-new",
      targetDurationSeconds: 30,
      aspectRatio: "9:16"
    },
    account: { accountName: "文化号" },
    scripts: [{ id: "script-new", version: 2, narration: "新剧本" }],
    storyboard: {
      id: "board-old",
      scriptVersionId: "script-old",
      revision: 4,
      reviews: [{ storyboardRevision: 4, decision: "pass" }],
      shots: [{
        id: "shot-old",
        status: "ACTIVE",
        currentVersionId: "shot-version-old",
        currentVersion: {
          id: "shot-version-old",
          visualType: "image",
          durationSeconds: 5,
          scene: "旧分镜仍可阅读",
          characterIds: []
        }
      }]
    },
    canAdmin: true,
    canEdit: true
  });
  assert.match(markup, /需重新生成分镜/);
  assert.match(markup, /旧分镜仍可阅读/);
  assert.match(markup, /data-generate-script[^>]*>重新生成剧本/);
  assert.match(markup, /data-generate-storyboard[^>]*>重新生成分镜/);
  assert.doesNotMatch(markup, /data-plan-assets|data-review-decision/);
  assert.doesNotMatch(markup, /data-create-shot|data-edit-shot|data-move-shot|data-deactivate-shot|data-regenerate-shot/);
});

test("creation wizard excludes accounts the current member cannot operate while the list stays readable", async () => {
  const { operableVideoAccounts, videoProjectWizardMarkup, videoProjectListMarkup } = await importBrowserModule("src/views/videoProjects.js");
  const store = await importBrowserModule("src/store.js");
  store.state.user = { id: "reader", role: "运营人员" };
  store.state.projectMembers = [{ projectId: "project-one", userId: "reader", role: "运营人员", permissions: [] }];
  const project = { id: "project-one", ownerId: "owner" };
  const accounts = [{
    id: "account-hidden", projectId: "project-one", status: "active",
    accountName: "只读可见账号", operatorUserIds: ["someone-else"]
  }];
  const access = {
    user: { id: "reader", role: "运营人员" },
    projectMembers: [{ projectId: "project-one", userId: "reader", role: "运营人员", permissions: [] }]
  };
  const usable = operableVideoAccounts(project, accounts, access);
  assert.deepEqual(usable, []);
  assert.equal(operableVideoAccounts(project, [{
    ...accounts[0], id: "account-allowed", operatorUserIds: ["reader"]
  }], access).length, 1);
  const wizard = videoProjectWizardMarkup({ accounts: usable, canCreate: false });
  assert.doesNotMatch(wizard, /只读可见账号/);
  assert.match(wizard, /type="submit" disabled/);
  const list = videoProjectListMarkup({
    accounts,
    items: [{ id: "video-one", platformAccountId: "account-hidden", status: "DRAFT", title: "仍可阅读" }]
  });
  assert.match(list, /只读可见账号/);
  assert.match(list, /仍可阅读/);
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
  assert.match(markup, /生成分镜/);
  assert.doesNotMatch(markup, /data-generate-script|data-plan-assets/);
  assert.doesNotMatch(visibleText(markup), /Seedance|FFmpeg|生成视频|生成图片|生成语音|渲染|成片|发布/);
});

test("workflow editor serializes optional M3 stable IDs, strict review, duration, and all production model routes", async () => {
  const {
    M3_WORKFLOW_NODE_SPECS,
    workflowM3Defaults,
    workflowPayloadFromFormData
  } = await importBrowserModule("src/views/workflows.js");
  assert.deepEqual(Object.keys(M3_WORKFLOW_NODE_SPECS), [
    "video_script", "storyboard_generate", "shot_prompt_generate",
    "shot_route", "asset_rank", "storyboard_review", "video_generate"
  ]);

  const form = new FormData();
  form.set("name", "Exhibition storyboard workflow");
  form.set("m3Enabled", "on");
  form.set("platformAccountIds", "account-stable");
  form.set("characterId", "character-stable");
  form.set("m3TargetDurationSeconds", "75");
  form.set("m3ReviewPolicyOverride", "manual");
  for (const [nodeType] of Object.entries(M3_WORKFLOW_NODE_SPECS)) {
    form.set(`${nodeType}PrimaryModelId`, `${nodeType}-primary`);
    form.set(`${nodeType}FallbackModelId`, `${nodeType}-fallback`);
  }
  const payload = workflowPayloadFromFormData(form);
  assert.deepEqual(payload.m3, {
    enabled: true,
    platformAccountId: "account-stable",
    primaryCharacterId: "character-stable",
    targetDurationSeconds: 75,
    reviewPolicyOverride: "manual"
  });
  for (const nodeType of Object.keys(M3_WORKFLOW_NODE_SPECS)) {
    assert.deepEqual(payload.nodeAiConfig[nodeType], nodeType === "video_generate"
      ? { primaryModelId: "video_generate-primary" }
      : { primaryModelId: `${nodeType}-primary`, fallbackModelId: `${nodeType}-fallback` });
  }
  assert.equal(Object.hasOwn(payload, "characterSnapshot"), false);
  assert.equal(Object.hasOwn(payload, "platformAccounts"), false);

  const defaults = workflowM3Defaults({ m3: payload.m3, nodeAiConfig: payload.nodeAiConfig });
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.targetDurationSeconds, 75);
  assert.equal(defaults.nodeAiConfig.storyboard_review.primaryModelId, "storyboard_review-primary");
});

test("workflow editor omits M3 from untouched legacy forms and marks an existing M3 workflow as disabled explicitly", async () => {
  const { workflowPayloadFromFormData } = await importBrowserModule("src/views/workflows.js");
  const legacy = new FormData();
  legacy.set("name", "Legacy workflow");
  assert.equal(Object.hasOwn(workflowPayloadFromFormData(legacy), "m3"), false);

  const disable = new FormData();
  disable.set("name", "Disable storyboard workflow");
  disable.set("m3Configured", "true");
  assert.deepEqual(workflowPayloadFromFormData(disable).m3, { enabled: false });
});

test("workflow M3 account choices exclude accounts the current member cannot operate", async () => {
  const { selectableWorkflowAccounts } = await importBrowserModule("src/views/workflows.js");
  const project = { id: "project-one", ownerId: "owner" };
  const accounts = [
    { id: "allowed", projectId: "project-one", status: "active", operatorUserIds: ["operator"] },
    { id: "denied", projectId: "project-one", status: "active", operatorUserIds: ["someone-else"] },
    { id: "inactive", projectId: "project-one", status: "inactive", operatorUserIds: ["operator"] }
  ];
  const selected = selectableWorkflowAccounts(project, accounts, {
    user: { id: "operator", role: "operator" },
    projectMembers: [{ projectId: "project-one", userId: "operator", role: "operator", permissions: [] }]
  });

  assert.deepEqual(selected.map((item) => item.id), ["allowed"]);
});

test("workflow M3 selectors accept both array and legacy capability-object models", async () => {
  const { compatibleM3Models } = await importBrowserModule("src/views/workflows.js");
  const models = [
    { id: "array", status: "active", capabilities: ["review"] },
    { id: "legacy", status: "enabled", capabilities: { review: true } },
    { id: "wrong", status: "active", capabilities: { text_generation: true } },
    { id: "disabled", status: "disabled", capabilities: { review: true } }
  ];

  assert.deepEqual(compatibleM3Models(models, "review").map((item) => item.id), ["array", "legacy"]);
});
