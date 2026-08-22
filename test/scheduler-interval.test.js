const test = require("node:test");
const assert = require("node:assert/strict");

const scheduler = require("../server/scheduler");

test("storyboard polling uses a bounded timer-safe interval for invalid and oversized settings", () => {
  const resolve = scheduler.resolveCheckIntervalMs;
  assert.deepEqual([
    resolve?.(undefined),
    resolve?.("not-a-number"),
    resolve?.("9"),
    resolve?.("10"),
    resolve?.("250"),
    resolve?.("2147483647"),
    resolve?.("2147483648"),
    resolve?.(Number.MAX_SAFE_INTEGER)
  ], [
    60000,
    60000,
    60000,
    10,
    250,
    2147483647,
    2147483647,
    2147483647
  ]);
});
