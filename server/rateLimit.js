const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;

const attempts = new Map();

function isRateLimited(key) {
  const entry = attempts.get(key);
  if (!entry || Date.now() - entry.firstAt > WINDOW_MS) return false;
  return entry.count >= MAX_FAILURES;
}

function recordFailure(key) {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || now - entry.firstAt > WINDOW_MS) {
    attempts.set(key, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}

function recordSuccess(key) {
  attempts.delete(key);
}

module.exports = { isRateLimited, recordFailure, recordSuccess };
