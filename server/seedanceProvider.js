const {
  VideoGenerationProviderError,
  assertProviderTaskId,
  failedTaskResult,
  providerError,
  providerErrorFromHttp,
  isContentPolicyError
} = require("./videoGenerationProvider");

const TASKS_PATH = "/contents/generations/tasks";
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ALLOWED_RATIOS = new Set(["16:9", "9:16", "1:1"]);
const ALLOWED_RESOLUTIONS = new Set(["480p", "720p", "1080p"]);
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const MAX_REQUEST_TIMEOUT_MS = 120000;
const MIN_REQUEST_TIMEOUT_MS = 10;
const IDEMPOTENCY_KEY_PATTERN = /^[a-f0-9]{64}$/;

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label} is required`);
  return value.trim();
}

function safeIdentifier(value, label) {
  const normalized = requiredString(value, label);
  if (!SAFE_IDENTIFIER.test(normalized)) throw new TypeError(`${label} is invalid`);
  return normalized;
}

function safeHttpsUrl(value, label) {
  const raw = requiredString(value, label);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`${label} is invalid`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || raw.length > 2048) {
    throw new TypeError(`${label} is invalid`);
  }
  return raw;
}

function requiredArray(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) throw new TypeError(`${label} is invalid`);
  return value;
}

function contentEntries(input) {
  const entries = [{ type: "text", text: requiredString(input.prompt, "prompt") }];
  for (const url of requiredArray(input.referenceImageUrls, "referenceImageUrls")) {
    entries.push({ type: "image_url", image_url: { url: safeHttpsUrl(url, "referenceImageUrls") } });
  }
  for (const url of requiredArray(input.referenceVideoUrls, "referenceVideoUrls")) {
    entries.push({ type: "video_url", video_url: { url: safeHttpsUrl(url, "referenceVideoUrls") } });
  }
  for (const url of requiredArray(input.referenceAudioUrls, "referenceAudioUrls")) {
    entries.push({ type: "audio_url", audio_url: { url: safeHttpsUrl(url, "referenceAudioUrls") } });
  }
  return entries;
}

function closedTaskRequest(input, modelId) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("video task input is required");
  safeIdentifier(input.shotId, "shotId");
  safeIdentifier(input.shotVersionId, "shotVersionId");
  safeIdentifier(input.controlledUserId, "controlledUserId");
  if (!ALLOWED_RATIOS.has(input.aspectRatio)) throw new TypeError("aspectRatio is invalid");
  if (!Number.isInteger(input.durationSeconds) || input.durationSeconds < 1 || input.durationSeconds > 30) {
    throw new TypeError("durationSeconds is invalid");
  }
  if (!ALLOWED_RESOLUTIONS.has(input.resolution)) throw new TypeError("resolution is invalid");
  if (typeof input.watermark !== "boolean") throw new TypeError("watermark is invalid");
  return {
    model: modelId,
    content: contentEntries(input),
    ratio: input.aspectRatio,
    duration: input.durationSeconds,
    resolution: input.resolution,
    watermark: input.watermark
  };
}

function timestamp(now) {
  const value = now();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("now must return a valid timestamp");
  return date.toISOString();
}

function taskStatus(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

function validTemporaryVideoUrl(value) {
  try {
    return typeof value === "string" && new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function requestTimeoutMs(value) {
  if (!Number.isSafeInteger(value) || value < MIN_REQUEST_TIMEOUT_MS) {
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }
  return Math.min(value, MAX_REQUEST_TIMEOUT_MS);
}

function internalIdempotencyKey(input) {
  if (input?.idempotencyKey === undefined) return "";
  if (typeof input.idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)) {
    throw new TypeError("idempotencyKey is invalid");
  }
  return input.idempotencyKey;
}

function isAbortError(error) {
  return error?.name === "AbortError";
}

async function optionalResponseJson(response) {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    return undefined;
  }
}

function normalizeTaskResponse(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw providerError("PROVIDER_MALFORMED_RESPONSE");
  }
  const status = taskStatus(payload.status);
  if (["queued", "pending", "running", "processing", "generating"].includes(status)) {
    return { status: "GENERATING" };
  }
  if (status === "succeeded" || status === "success") {
    const url = payload.content?.video_url;
    if (!validTemporaryVideoUrl(url)) throw providerError("PROVIDER_MALFORMED_RESPONSE");
    return { status: "SUCCEEDED", temporaryVideoUrl: url };
  }
  if (status === "cancelled" || status === "canceled") return { status: "CANCELLED" };
  if (status === "expired") throw providerError("PROVIDER_TIMEOUT");
  if (status === "failed" || status === "error") {
    throw providerError(isContentPolicyError(payload) ? "CONTENT_POLICY_REJECTED" : "PROVIDER_REJECTED");
  }
  throw providerError("PROVIDER_MALFORMED_RESPONSE");
}

function normalizeCancelResponse(payload) {
  const status = taskStatus(payload?.status);
  return { status: status === "succeeded" || status === "success" ? "SUCCEEDED" : "CANCELLED" };
}

function createSeedanceProvider({
  fetchImpl,
  baseUrl,
  apiKey,
  modelId,
  now = () => new Date(),
  timeoutMs
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
  const normalizedBaseUrl = safeHttpsUrl(baseUrl, "baseUrl").replace(/\/+$/, "");
  const normalizedApiKey = requiredString(apiKey, "apiKey");
  const normalizedModelId = safeIdentifier(modelId, "modelId");
  const safeTimeoutMs = requestTimeoutMs(timeoutMs);
  const activeCreates = new Map();
  if (typeof now !== "function") throw new TypeError("now is invalid");

  async function request(path, init) {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), safeTimeoutMs);
    try {
      const response = await fetchImpl(`${normalizedBaseUrl}${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${normalizedApiKey}`
        },
        signal: controller.signal
      });
      if (!response || !Number.isInteger(response.status)) throw providerError("PROVIDER_MALFORMED_RESPONSE");
      if (response.status < 200 || response.status >= 300) {
        const payload = await optionalResponseJson(response);
        throw providerErrorFromHttp(response.status, payload);
      }
      try {
        return await response.json();
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw providerError("PROVIDER_MALFORMED_RESPONSE");
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) throw providerError("PROVIDER_TIMEOUT");
      if (error instanceof VideoGenerationProviderError) throw error;
      throw providerError("PROVIDER_UNAVAILABLE");
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  return {
    async createTask(input) {
      const key = internalIdempotencyKey(input);
      if (key && activeCreates.has(key)) return activeCreates.get(key);
      // Ark's public video-task API currently documents no idempotency header/body field.
      // This key therefore coalesces only concurrent calls in this provider instance and is never sent upstream.
      const operation = (async () => {
        const payload = await request(TASKS_PATH, {
          method: "POST",
          body: JSON.stringify(closedTaskRequest(input, normalizedModelId))
        });
        const providerTaskId = typeof payload?.id === "string" ? payload.id : "";
        try {
          assertProviderTaskId(providerTaskId);
        } catch {
          throw providerError("PROVIDER_MALFORMED_RESPONSE");
        }
        return { providerTaskId, status: "GENERATING", submittedAt: timestamp(now) };
      })();
      if (key) activeCreates.set(key, operation);
      try {
        return await operation;
      } finally {
        if (key && activeCreates.get(key) === operation) activeCreates.delete(key);
      }
    },

    async getTask(providerTaskId) {
      const taskId = assertProviderTaskId(providerTaskId);
      try {
        return normalizeTaskResponse(await request(`${TASKS_PATH}/${encodeURIComponent(taskId)}`, { method: "GET" }));
      } catch (error) {
        return failedTaskResult(error);
      }
    },

    async cancelTask(providerTaskId) {
      const taskId = assertProviderTaskId(providerTaskId);
      return normalizeCancelResponse(await request(`${TASKS_PATH}/${encodeURIComponent(taskId)}`, { method: "DELETE" }));
    }
  };
}

module.exports = { createSeedanceProvider };
