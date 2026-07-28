const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createTempDataDir } = require("./helpers/temp-db");

test("transaction publishes cache only after durable rename and restores disk state after failure", () => {
  const temp = createTempDataDir();
  const previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = temp.dataDir;
  delete require.cache[require.resolve("../server/config")];
  delete require.cache[require.resolve("../server/db")];
  const database = require("../server/db");
  const initial = database.defaultDatabase();
  initial.projects[0].name = "Durable name";
  database.writeDatabase(initial);

  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error("injected rename failure"); };
  try {
    assert.throws(() => database.transaction((draft) => {
      draft.projects[0].name = "Cache illusion";
    }), /injected rename failure/);
  } finally {
    fs.renameSync = originalRename;
  }

  assert.equal(database.readDatabase().projects[0].name, "Durable name");
  assert.equal(JSON.parse(fs.readFileSync(path.join(temp.dataDir, "ops-platform-db.json"), "utf8")).projects[0].name, "Durable name");
  assert.equal(fs.existsSync(path.join(temp.dataDir, "ops-platform-db.json.tmp")), false);
  temp.cleanup();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
});
