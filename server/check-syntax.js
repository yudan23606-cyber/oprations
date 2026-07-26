const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const directories = ["src", "src/views", "server"];
const files = directories.flatMap((directory) => {
  const absoluteDirectory = path.join(__dirname, "..", directory);
  return fs.readdirSync(absoluteDirectory)
    .filter((name) => name.endsWith(".js"))
    .map((name) => path.join(absoluteDirectory, name));
});

for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status || 1);
}
