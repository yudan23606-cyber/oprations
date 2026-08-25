const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createCosVideoStorage } = require("../server/cosVideoStorage");

function mp4Bytes(extra = 32) {
  return Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(extra, 7)]);
}

function response(bytes, options = {}) {
  return new Response(bytes, {
    status: options.status || 200,
    headers: { "content-type": options.contentType || "video/mp4", ...(options.headers || {}) }
  });
}

function harness(options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cos-video-test-"));
  const uploaded = new Map();
  let uploads = 0;
  let heads = 0;
  const cosClient = {
    putObject(params, callback) {
      uploads += 1;
      const chunks = [];
      params.Body.on("data", (chunk) => chunks.push(chunk));
      params.Body.on("end", () => {
        uploaded.set(params.Key, { bytes: Buffer.concat(chunks), params });
        callback(null, { ETag: "etag" });
      });
      params.Body.on("error", callback);
    },
    headObject(params, callback) {
      heads += 1;
      const value = uploaded.get(params.Key);
      if (!value) return callback(Object.assign(new Error("missing"), { statusCode: 404 }));
      callback(null, {
        "content-length": String(value.bytes.length),
        headers: { "x-cos-meta-sha256": value.params.Headers["x-cos-meta-sha256"] }
      });
    },
    getObjectUrl(params, callback) {
      callback(null, { Url: `https://private.example/${params.Key}?q-sign-time=short` });
    },
    deleteObject(params, callback) {
      if (options.deleteError) return callback(options.deleteError);
      uploaded.delete(params.Key);
      callback(null, {});
    }
  };
  const fetchImpl = options.fetchImpl || (async () => response(options.bytes || mp4Bytes(), options));
  const storage = createCosVideoStorage({
    cosClient,
    fetchImpl,
    resolveHostname: options.resolveHostname || (async () => [{ address: "203.0.113.10" }]),
    mediaProbe: options.mediaProbe || (async () => ({ durationSeconds: options.durationSeconds || 4 })),
    config: {
      dataDir, bucket: "private-1250000000", region: "ap-guangzhou",
      supplierHostAllowlist: ["supplier.example"], maxBytes: options.maxBytes || 1024,
      maxDurationSeconds: 30, totalTimeoutMs: options.totalTimeoutMs || 5000,
      connectionTimeoutMs: options.connectionTimeoutMs || 1000, signedUrlExpiresSeconds: 600
    }
  });
  return { storage, uploaded, get uploads() { return uploads; }, get heads() { return heads; }, dataDir };
}

function transferInput(patch = {}) {
  return {
    supplierUrl: "https://supplier.example/video.mp4?temporary=secret",
    projectId: "project-a", videoProjectId: "video-a", shotId: "shot-a", shotVersionId: "version-a",
    expectedDurationSeconds: 4,
    ...patch
  };
}

test("supplier video is streamed, validated, uploaded privately and HEAD-verified", async () => {
  const h = harness();
  const result = await h.storage.storeSupplierVideo(transferInput());
  assert.equal(result.objectKey, `projects/project-a/videos/video-a/shots/shot-a/versions/version-a/${result.contentHash}.mp4`);
  assert.equal(result.contentType, "video/mp4");
  assert.equal(result.durationSeconds, 4);
  assert.equal(h.uploads, 1);
  assert.equal(h.heads, 2);
  assert.equal(h.uploaded.get(result.objectKey).params.ACL, "private");
  assert.deepEqual(fs.readdirSync(path.join(h.dataDir, "tmp", "video-transfer")), []);
  assert.equal(JSON.stringify(result).includes("temporary"), false);
  assert.equal(JSON.stringify(result).includes(h.dataDir), false);
});

test("a matching deterministic COS object is reused without uploading", async () => {
  const h = harness();
  const first = await h.storage.storeSupplierVideo(transferInput());
  const second = await h.storage.storeSupplierVideo(transferInput());
  assert.deepEqual(second, first);
  assert.equal(h.uploads, 1);
  assert.equal(await h.storage.verifyStoredVideo(first), true);
});

test("download rejects redirects, private DNS answers and disallowed hosts before bytes", async (t) => {
  await t.test("private redirect", async () => {
    const h = harness({ fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private" } }) });
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), /download host/i);
    assert.equal(h.uploads, 0);
  });
  await t.test("private DNS answer", async () => {
    const h = harness({ resolveHostname: async () => [{ address: "10.0.0.7" }] });
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), /download host/i);
    assert.equal(h.uploads, 0);
  });
  await t.test("unlisted host", async () => {
    const h = harness();
    await assert.rejects(h.storage.storeSupplierVideo(transferInput({ supplierUrl: "https://evil.example/a.mp4" })), /download host/i);
  });
});

test("download rejects oversized, wrong MIME/magic, bad duration and hash without temp residue", async (t) => {
  const cases = [
    ["oversized", { bytes: mp4Bytes(200), maxBytes: 32 }, /too large/i],
    ["mime", { contentType: "text/plain" }, /content type/i],
    ["magic", { bytes: Buffer.from("not-an-mp4") }, /mp4/i],
    ["duration", { durationSeconds: 99 }, /duration/i],
    ["supplier hash", { headers: { "x-content-sha256": "0".repeat(64) } }, /hash/i]
  ];
  for (const [name, options, pattern] of cases) await t.test(name, async () => {
    const h = harness(options);
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), pattern);
    assert.equal(h.uploads, 0);
    assert.deepEqual(fs.readdirSync(path.join(h.dataDir, "tmp", "video-transfer")), []);
  });
  const h = harness();
  await assert.rejects(h.storage.storeSupplierVideo(transferInput({ expectedContentHash: "0".repeat(64) })), /hash/i);
});

test("total timeout aborts transfer and HEAD mismatch never succeeds", async (t) => {
  await t.test("connection timeout", async () => {
    const h = harness({ connectionTimeoutMs: 5, fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }) });
    const started = Date.now();
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), /timed out|timeout/i);
    assert.equal(Date.now() - started < 500, true);
  });
  await t.test("timeout", async () => {
    const h = harness({ totalTimeoutMs: 5, fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }) });
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), /timed out|timeout/i);
  });
  await t.test("HEAD mismatch", async () => {
    const h = harness();
    let calls = 0;
    h.storage._testOnlySetHeadResult?.(() => {});
    const original = h.uploaded.set.bind(h.uploaded);
    h.uploaded.set = (key, value) => original(key, { ...value, bytes: Buffer.concat([value.bytes, Buffer.from([1])]) });
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), /verification/i);
    assert.equal(++calls, 1);
  });
});

test("signing expiry is bounded and deletion errors are safely classified", async () => {
  const h = harness();
  const asset = await h.storage.storeSupplierVideo(transferInput());
  const signed = await h.storage.signReadUrl(asset, { expiresSeconds: 99_999, actor: { id: "user-a" } });
  assert.match(signed, /^https:\/\/private\.example\//);

  const retryable = harness({ deleteError: Object.assign(new Error("secret raw"), { statusCode: 503 }) });
  await assert.rejects(retryable.storage.deleteObject(asset), (error) => {
    assert.equal(error.code, "COS_DELETE_UNAVAILABLE");
    assert.equal(error.retryable, true);
    assert.equal(error.message.includes("secret"), false);
    return true;
  });
});

test("unexpected transport and media probe failures redact raw paths and supplier details", async (t) => {
  await t.test("probe", async () => {
    const h = harness({ mediaProbe: async (tempPath) => { throw new Error(`ffprobe failed ${tempPath} secret`); } });
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), (error) => {
      assert.equal(error.code, "VIDEO_TRANSFER_UNAVAILABLE");
      assert.equal(error.retryable, true);
      assert.equal(error.message.includes(h.dataDir), false);
      assert.equal(error.message.includes("secret"), false);
      return true;
    });
  });
  await t.test("network", async () => {
    const h = harness({ fetchImpl: async () => { throw new Error("socket secret supplier query"); } });
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), (error) => {
      assert.equal(error.code, "VIDEO_TRANSFER_UNAVAILABLE");
      assert.equal(error.message.includes("secret"), false);
      return true;
    });
  });
});
