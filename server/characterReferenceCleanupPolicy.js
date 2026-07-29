const MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS = 5;

function normalizeCharacterReferenceCleanupAttempts(value) {
  const attempts = Number(value);
  if (!Number.isFinite(attempts) || !Number.isInteger(attempts) || attempts < 0) return 0;
  return Math.min(attempts, MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS);
}

function normalizeCharacterReferenceCleanupTask(task) {
  const attempts = normalizeCharacterReferenceCleanupAttempts(task?.attempts);
  return {
    ...task,
    status: attempts >= MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS ? "failed" : task?.status,
    attempts,
    maxAttempts: MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS
  };
}

module.exports = {
  MAX_CHARACTER_REFERENCE_CLEANUP_ATTEMPTS,
  normalizeCharacterReferenceCleanupAttempts,
  normalizeCharacterReferenceCleanupTask
};
