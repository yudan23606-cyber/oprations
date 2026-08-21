const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawn } = require("node:child_process");

const { createTempDataDir } = require("./helpers/temp-db");
const { cleanupIsolatedSmoke, runIsolatedSmoke, stopServer } = require("../server/smoke-test");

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

test("spawn error without exit is terminal and still removes the temporary DATA_DIR", async () => {
  const temp = createTempDataDir();
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {
    throw new Error("a spawn-failed child must not be killed");
  };

  try {
    await assert.rejects(() => runIsolatedSmoke({
      createDataDir: () => temp.dataDir,
      reservePort: async () => 18787,
      startServer: () => {
        setImmediate(() => child.emit("error", new Error("forced spawn failure without exit")));
        return child;
      }
    }), /forced spawn failure without exit/);
    assert.equal(fs.existsSync(temp.dataDir), false);
  } finally {
    temp.cleanup();
  }
});

test("cleanup retains bounded durable process evidence until a live child can be stopped", async () => {
  const temp = createTempDataDir();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const realKill = child.kill.bind(child);
  child.kill = () => {
    throw new Error("forced stop failure");
  };
  const primaryError = new Error("forced primary failure");

  try {
    await assert.rejects(
      () => cleanupIsolatedSmoke({ child, dataDir: temp.dataDir, primaryError }),
      (error) => error instanceof AggregateError
        && error.errors.some((item) => /forced primary failure/.test(item.message))
        && error.errors.some((item) => /forced stop failure/.test(item.message))
    );
    assert.equal(fs.existsSync(temp.dataDir), true);
    const retry = JSON.parse(fs.readFileSync(path.join(temp.dataDir, "smoke-cleanup-retry.json"), "utf8"));
    assert.deepEqual({
      status: retry.status,
      attempts: retry.attempts,
      maxAttempts: retry.maxAttempts,
      stage: retry.stage,
      processId: retry.processId
    }, {
      status: "pending",
      attempts: 1,
      maxAttempts: 5,
      stage: "stop-server",
      processId: child.pid
    });
    assert.equal(JSON.stringify(retry).includes(temp.dataDir), false);

    child.kill = realKill;
    await cleanupIsolatedSmoke({ child, dataDir: temp.dataDir });
    assert.equal(fs.existsSync(temp.dataDir), false);
  } finally {
    child.kill = realKill;
    if (child.exitCode == null && child.signalCode == null) realKill("SIGKILL");
    temp.cleanup();
  }
});
