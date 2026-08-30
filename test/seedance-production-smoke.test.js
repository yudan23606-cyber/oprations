const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { runIsolatedSeedanceCosSmoke } = require("../server/smoke-test");

test("Mock-free workflow persists one Seedance shot to private COS", async () => {
  const result = await runIsolatedSeedanceCosSmoke();
  assert.deepEqual(result, {
    productionMockModels: 0,
    seedanceCreates: 1,
    cosObjects: 1,
    currentShotAssets: 1,
    unauthorizedPlaybackStatus: 403,
    temporaryFiles: 0,
    leakedChildren: 0
  });
});

test("production smoke consumes the HTTP-created job through the registered worker boundary", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../server/smoke-test.js"), "utf8");
  assert.match(source, /registerVideoGenerationJobHandler/);
  assert.doesNotMatch(source, /processVideoGenerationTask/);
});
