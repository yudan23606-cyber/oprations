const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createTempDataDir } = require("./helpers/temp-db");
const { cleanupIsolatedSmoke, runIsolatedSmoke } = require("../server/smoke-test");

const ROUTES = [
  "ai_video", "project_asset", "screen_recording", "image",
  "ui_demo", "text_animation", "chart", "avatar"
];

test("isolated M3 smoke completes a dynamic eight-route multi-role lifecycle without media output", async () => {
  const result = await runIsolatedSmoke();

  assert.equal(result.manifestStatus, "READY_FOR_VIDEO");
  assert.deepEqual(result.visualRoutes, ROUTES);
  assert.equal(result.shotCount, ROUTES.length);
  assert.ok(result.multiRoleShotCount >= 1);
  assert.equal(result.authorizationRevocationBlocked, true);
  assert.equal(result.authorizationRestored, true);
  assert.ok(result.regeneratedShotVersion > result.originalShotVersion);
  assert.ok(result.rollbackShotVersion > result.regeneratedShotVersion);
  assert.equal(result.requirementSheetCount, ROUTES.length);
  assert.equal(result.mediaArtifactsCreated, false);
  assert.equal(result.childProcessLeak, false);
  assert.equal(fs.existsSync(result.dataDir), false);
});

test("isolated smoke cleans DATA_DIR when its migration stage fails", async () => {
  const temp = createTempDataDir();
  try {
    await assert.rejects(() => runIsolatedSmoke({
      createDataDir: () => temp.dataDir,
      migrateDataDir: async () => {
        throw new Error("forced isolated migration failure");
      }
    }), /forced isolated migration failure/);
    assert.equal(fs.existsSync(temp.dataDir), false);
  } finally {
    temp.cleanup();
  }
});

test("isolated smoke terminates its server and cleans DATA_DIR on a model-stage failure", async () => {
  const temp = createTempDataDir();
  let child;
  try {
    await assert.rejects(() => runIsolatedSmoke({
      createDataDir: () => temp.dataDir,
      startServer: (...args) => {
        child = require("node:child_process").spawn(...args);
        return child;
      },
      beforeModelJob: async () => {
        throw new Error("forced storyboard model failure");
      }
    }), /forced storyboard model failure/);
    assert.ok(child);
    assert.notEqual(child.exitCode ?? child.signalCode, null);
    assert.equal(fs.existsSync(temp.dataDir), false);
  } finally {
    if (child?.exitCode == null && child?.signalCode == null) child.kill("SIGKILL");
    temp.cleanup();
  }
});

test("cleanup removal failure leaves a bounded path-free durable retry record", async () => {
  const temp = createTempDataDir();
  try {
    await assert.rejects(() => cleanupIsolatedSmoke({
      child: null,
      dataDir: temp.dataDir,
      removeDataDir: () => {
        throw new Error(`cannot remove ${temp.dataDir}`);
      }
    }), /temporary smoke cleanup failed/i);

    const retryPath = path.join(temp.dataDir, "smoke-cleanup-retry.json");
    const retry = JSON.parse(fs.readFileSync(retryPath, "utf8"));
    assert.deepEqual({
      status: retry.status,
      attempts: retry.attempts,
      maxAttempts: retry.maxAttempts,
      stage: retry.stage
    }, {
      status: "pending",
      attempts: 1,
      maxAttempts: 5,
      stage: "remove-data-dir"
    });
    assert.equal(JSON.stringify(retry).includes(temp.dataDir), false);
  } finally {
    temp.cleanup();
  }
});
