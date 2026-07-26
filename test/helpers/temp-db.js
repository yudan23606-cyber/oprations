const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function createTempDataDir() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-platform-test-"));
  return {
    dataDir,
    cleanup() {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}

module.exports = { createTempDataDir };
