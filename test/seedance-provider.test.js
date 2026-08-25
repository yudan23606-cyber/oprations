const test = require("node:test");
const assert = require("node:assert/strict");

const { createSeedanceProvider } = require("../server/seedanceProvider");

const API_KEY = "test-key-must-not-leak";
const MODEL_ID = "ep-seedance-private-endpoint";
const BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
const SUBMITTED_AT = "2026-08-25T00:00:00.000Z";

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function validInput(overrides = {}) {
  return {
    shotId: "shot-1",
    shotVersionId: "shot-version-1",
    prompt: "A slow dolly through a sunlit library.",
    referenceImageUrls: ["https://assets.example.test/reference.png"],
    referenceVideoUrls: [],
    referenceAudioUrls: [],
    aspectRatio: "16:9",
    durationSeconds: 5,
    resolution: "720p",
    watermark: false,
    controlledUserId: "user-1",
    ...overrides
  };
}

function providerReturning(body, status = 200) {
  return createSeedanceProvider({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelId: MODEL_ID,
    now: () => SUBMITTED_AT,
    fetchImpl: async () => jsonResponse(status, body)
  });
}

test("Seedance submits a closed Ark video task and normalizes its id", async () => {
  const requests = [];
  const provider = createSeedanceProvider({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelId: MODEL_ID,
    now: () => SUBMITTED_AT,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(200, { id: "task-1", request_id: "supplier-only-id" });
    }
  });

  assert.deepEqual(await provider.createTask(validInput({ unexpected: "must-not-cross-boundary" })), {
    providerTaskId: "task-1",
    status: "GENERATING",
    submittedAt: SUBMITTED_AT
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${BASE_URL}/contents/generations/tasks`);
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers.Authorization, `Bearer ${API_KEY}`);
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model, MODEL_ID);
  assert.deepEqual(body.content, [
    { type: "text", text: "A slow dolly through a sunlit library." },
    { type: "image_url", image_url: { url: "https://assets.example.test/reference.png" } }
  ]);
  assert.equal(body.ratio, "16:9");
  assert.equal(body.duration, 5);
  assert.equal(body.watermark, false);
  assert.equal(Object.hasOwn(body, "unexpected"), false);
  assert.equal(JSON.stringify(body).includes(API_KEY), false);
  assert.equal(JSON.stringify(body).includes("shot-version-1"), false);
});

test("Seedance coalesces concurrent internal idempotency metadata without sending unsupported Ark fields", async () => {
  let releases;
  let requests = 0;
  const provider = createSeedanceProvider({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelId: MODEL_ID,
    now: () => SUBMITTED_AT,
    fetchImpl: async (url, init) => {
      requests += 1;
      assert.equal(Object.hasOwn(init.headers, "Idempotency-Key"), false);
      assert.equal(Object.hasOwn(JSON.parse(init.body), "idempotencyKey"), false);
      await new Promise((resolve) => { releases = resolve; });
      return jsonResponse(200, { id: "task-coalesced" });
    }
  });
  const request = validInput({ idempotencyKey: "a".repeat(64) });
  const first = provider.createTask(request);
  const second = provider.createTask(request);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  releases();
  assert.deepEqual(await first, await second);
});

test("Seedance maps supplier success without exposing the raw response", async () => {
  const provider = providerReturning({
    id: "task-1",
    status: "succeeded",
    content: {
      video_url: "https://allowed.example/video.mp4?temporary-secret=not-returned",
      supplier_trace: "must-not-leak"
    },
    request_id: "must-not-leak"
  });

  assert.deepEqual(await provider.getTask("task-1"), {
    status: "SUCCEEDED",
    temporaryVideoUrl: "https://allowed.example/video.mp4?temporary-secret=not-returned"
  });
});

test("Seedance maps in-progress, failure, and cancellation supplier states to the closed contract", async () => {
  assert.deepEqual(await providerReturning({ status: "running" }).getTask("task-1"), {
    status: "GENERATING"
  });
  assert.deepEqual(await providerReturning({ status: "failed", error: { message: "supplier internals" } }).getTask("task-1"), {
    status: "FAILED",
    safeErrorCode: "PROVIDER_REJECTED",
    safeErrorMessage: "Video generation request was rejected."
  });
  assert.deepEqual(await providerReturning({ status: "cancelled" }).getTask("task-1"), {
    status: "CANCELLED"
  });
});

test("Seedance maps an expired supplier task to a safe timeout failure", async () => {
  assert.deepEqual(await providerReturning({ status: "expired", message: API_KEY }).getTask("task-1"), {
    status: "FAILED",
    safeErrorCode: "PROVIDER_TIMEOUT",
    safeErrorMessage: "Video generation provider is temporarily unavailable."
  });
});

test("Seedance cancels incomplete tasks and preserves terminal success", async () => {
  const requests = [];
  const provider = createSeedanceProvider({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelId: MODEL_ID,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(200, { status: "cancelled", request_id: "supplier-only-id" });
    }
  });

  assert.deepEqual(await provider.cancelTask("task-1"), { status: "CANCELLED" });
  assert.equal(requests[0].url, `${BASE_URL}/contents/generations/tasks/task-1`);
  assert.equal(requests[0].init.method, "DELETE");
  assert.equal(requests[0].init.headers.Authorization, `Bearer ${API_KEY}`);
  assert.deepEqual(await providerReturning({ status: "succeeded" }).cancelTask("task-1"), {
    status: "SUCCEEDED"
  });
});

test("Seedance returns safe retry classifications for transient supplier HTTP responses", async () => {
  for (const [httpStatus, safeErrorCode] of [
    [408, "PROVIDER_TIMEOUT"],
    [429, "PROVIDER_RATE_LIMITED"],
    [503, "PROVIDER_UNAVAILABLE"]
  ]) {
    const result = await providerReturning({ message: `raw failure ${API_KEY}` }, httpStatus).getTask("task-1");
    assert.deepEqual(result, {
      status: "FAILED",
      safeErrorCode,
      safeErrorMessage: "Video generation provider is temporarily unavailable."
    });
    assert.equal(JSON.stringify(result).includes(API_KEY), false);
  }
});

test("Seedance classifies transient HTTP status before parsing absent or non-JSON error bodies", async () => {
  for (const [httpStatus, response, safeErrorCode] of [
    [408, { status: 408, json: async () => { throw new SyntaxError("not JSON"); } }, "PROVIDER_TIMEOUT"],
    [429, { status: 429, json: async () => undefined }, "PROVIDER_RATE_LIMITED"],
    [503, { status: 503, json: async () => { throw new SyntaxError("empty body"); } }, "PROVIDER_UNAVAILABLE"]
  ]) {
    const provider = createSeedanceProvider({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      modelId: MODEL_ID,
      fetchImpl: async () => response
    });
    assert.deepEqual(await provider.getTask("task-1"), {
      status: "FAILED",
      safeErrorCode,
      safeErrorMessage: "Video generation provider is temporarily unavailable."
    }, `HTTP ${httpStatus} must not depend on an error-body parser`);
  }
});

test("Seedance aborts a hanging supplier request at the configured timeout", async () => {
  let signal;
  const provider = createSeedanceProvider({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelId: MODEL_ID,
    timeoutMs: 20,
    fetchImpl: async (_url, init) => {
      signal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const error = new Error("request aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
    }
  });

  assert.deepEqual(await provider.getTask("task-1"), {
    status: "FAILED",
    safeErrorCode: "PROVIDER_TIMEOUT",
    safeErrorMessage: "Video generation provider is temporarily unavailable."
  });
  assert.equal(signal.aborted, true);
});

test("Seedance returns safe non-retry classifications for policy and access rejection", async () => {
  const policy = await providerReturning({ code: "InputTextSensitiveContentDetected", message: API_KEY }, 400).getTask("task-1");
  assert.deepEqual(policy, {
    status: "FAILED",
    safeErrorCode: "CONTENT_POLICY_REJECTED",
    safeErrorMessage: "Video generation was rejected by content policy."
  });
  const access = await providerReturning({ message: API_KEY }, 403).getTask("task-1");
  assert.deepEqual(access, {
    status: "FAILED",
    safeErrorCode: "PROVIDER_AUTHORIZATION_FAILED",
    safeErrorMessage: "Video generation provider authorization failed."
  });
});

test("Seedance marks creation failures retryable without retaining supplier error details", async () => {
  await assert.rejects(
    providerReturning({ message: `raw failure ${API_KEY}` }, 503).createTask(validInput()),
    (error) => error.code === "PROVIDER_UNAVAILABLE"
      && error.retryable === true
      && error.safeMessage === "Video generation provider is temporarily unavailable."
      && !error.message.includes(API_KEY)
  );
  await assert.rejects(
    providerReturning({ message: `raw failure ${API_KEY}` }, 400).createTask(validInput()),
    (error) => error.code === "PROVIDER_REJECTED"
      && error.retryable === false
      && error.safeMessage === "Video generation request was rejected."
      && !error.message.includes(API_KEY)
  );
});

test("Seedance rejects malformed responses and unsafe task IDs without contacting the supplier", async () => {
  const provider = providerReturning({ status: "succeeded", content: { video_url: "not-a-url" } });
  assert.deepEqual(await provider.getTask("task-1"), {
    status: "FAILED",
    safeErrorCode: "PROVIDER_MALFORMED_RESPONSE",
    safeErrorMessage: "Video generation provider returned an invalid response."
  });

  let calls = 0;
  const validatingProvider = createSeedanceProvider({
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    modelId: MODEL_ID,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse(200, {});
    }
  });
  await assert.rejects(validatingProvider.getTask("task id with spaces"), /provider task id is invalid/);
  assert.equal(calls, 0);
});

test("Seedance rejects malformed creation responses with a safe error", async () => {
  await assert.rejects(
    providerReturning({ id: "unsafe task id", message: API_KEY }).createTask(validInput()),
    (error) => error.code === "PROVIDER_MALFORMED_RESPONSE"
      && error.safeMessage === "Video generation provider returned an invalid response."
      && !error.message.includes(API_KEY)
  );
});
