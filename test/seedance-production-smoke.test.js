const test = require("node:test");
const assert = require("node:assert/strict");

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
