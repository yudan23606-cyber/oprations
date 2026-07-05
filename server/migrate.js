const { readDatabase, writeDatabase } = require("./db");

function migrate() {
  const db = readDatabase();
  const revokedSessions = db.sessions.length;
  db.sessions = [];

  const testerUsers = db.users.filter((item) => item.phone.startsWith("tester_"));
  db.users = db.users.filter((item) => !item.phone.startsWith("tester_"));

  writeDatabase(db);

  console.log(JSON.stringify({
    ok: true,
    revokedSessions,
    removedTesterAccounts: testerUsers.map((item) => item.phone)
  }, null, 2));
}

migrate();
