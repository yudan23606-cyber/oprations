const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { EventEmitter } = require("node:events");

const { createTempDataDir } = require("./helpers/temp-db");
const { runIsolatedSmoke, stopServer } = require("../server/smoke-test");

test("isolated smoke removes its DATA_DIR when port initialization fails", async () => {
  const temp = createTempDataDir();
  try {
    await assert.rejects(() => runIsolatedSmoke({
      createDataDir: () => temp.dataDir,
      reservePort: async () => {
        throw new Error("forced port initialization failure");
      }
    }), /forced port initialization failure/);
    assert.equal(fs.existsSync(temp.dataDir), false);
  } finally {
    temp.cleanup();
  }
});

test("server cleanup escalates termination and waits for confirmed exit", async () => {
  class StubbornChild extends EventEmitter {
    constructor() {
      super();
      this.exitCode = null;
      this.signals = [];
    }

    kill(signal) {
      this.signals.push(signal);
      if (signal === "SIGKILL") {
        setImmediate(() => {
          this.exitCode = 137;
          this.emit("exit", 137, signal);
        });
      }
      return true;
    }
  }

  const child = new StubbornChild();
  await stopServer(child, { gracefulTimeoutMs: 5, forceTimeoutMs: 100 });

  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(child.exitCode, 137);
});
