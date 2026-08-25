const PROVIDER_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const SAFE_ERROR_MESSAGES = Object.freeze({
  PROVIDER_TIMEOUT: "Video generation provider is temporarily unavailable.",
  PROVIDER_RATE_LIMITED: "Video generation provider is temporarily unavailable.",
  PROVIDER_UNAVAILABLE: "Video generation provider is temporarily unavailable.",
  PROVIDER_REJECTED: "Video generation request was rejected.",
  CONTENT_POLICY_REJECTED: "Video generation was rejected by content policy.",
  PROVIDER_AUTHORIZATION_FAILED: "Video generation provider authorization failed.",
  PROVIDER_MALFORMED_RESPONSE: "Video generation provider returned an invalid response."
});
const RETRYABLE_ERROR_CODES = new Set([
  "PROVIDER_TIMEOUT",
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_UNAVAILABLE"
]);

class VideoGenerationProviderError extends Error {
  constructor(code) {
    super(SAFE_ERROR_MESSAGES[code] || SAFE_ERROR_MESSAGES.PROVIDER_MALFORMED_RESPONSE);
    this.name = "VideoGenerationProviderError";
    this.code = code;
    this.safeMessage = this.message;
    this.retryable = RETRYABLE_ERROR_CODES.has(code);
  }
}

function providerError(code) {
  return new VideoGenerationProviderError(code);
}

function assertProviderTaskId(value) {
  if (typeof value !== "string" || !PROVIDER_TASK_ID_PATTERN.test(value)) {
    throw new TypeError("provider task id is invalid");
  }
  return value;
}

function failedTaskResult(error) {
  const code = error instanceof VideoGenerationProviderError
    ? error.code
    : "PROVIDER_UNAVAILABLE";
  return {
    status: "FAILED",
    safeErrorCode: code,
    safeErrorMessage: SAFE_ERROR_MESSAGES[code] || SAFE_ERROR_MESSAGES.PROVIDER_UNAVAILABLE
  };
}

function isContentPolicyError(payload) {
  const code = typeof payload?.code === "string"
    ? payload.code
    : typeof payload?.error?.code === "string"
      ? payload.error.code
      : "";
  return /sensitivecontent|content.?policy/i.test(code);
}

function providerErrorFromHttp(status, payload) {
  if (status === 408) return providerError("PROVIDER_TIMEOUT");
  if (status === 429) return providerError("PROVIDER_RATE_LIMITED");
  if (status >= 500 && status <= 599) return providerError("PROVIDER_UNAVAILABLE");
  if (status === 400 && isContentPolicyError(payload)) return providerError("CONTENT_POLICY_REJECTED");
  if (status === 401 || status === 403) return providerError("PROVIDER_AUTHORIZATION_FAILED");
  return providerError("PROVIDER_REJECTED");
}

module.exports = {
  VideoGenerationProviderError,
  assertProviderTaskId,
  failedTaskResult,
  providerError,
  providerErrorFromHttp,
  isContentPolicyError
};
