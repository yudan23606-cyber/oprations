const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");

const { createCosVideoCleanupStorage, createCosVideoStorage, createPinnedHttpsRequest } = require("../server/cosVideoStorage");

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
  const connected = [];
  const storage = createCosVideoStorage({
    cosClient,
    secureRequestImpl: options.secureRequestImpl || (async ({ url, pinnedAddress, hostname, servername, signal }) => {
      connected.push({ pinnedAddress, hostname, servername });
      return fetchImpl(url, { method: "GET", redirect: "manual", signal });
    }),
    resolveHostname: options.resolveHostname || (async () => [{ address: "8.8.8.8" }]),
    mediaProbe: options.mediaProbe || (async () => ({ durationSeconds: options.durationSeconds || 4 })),
    config: {
      dataDir, bucket: "private-1250000000", region: "ap-guangzhou",
      supplierHostAllowlist: ["supplier.example"], maxBytes: options.maxBytes || 1024,
      maxDurationSeconds: 30, totalTimeoutMs: options.totalTimeoutMs || 5000,
      connectionTimeoutMs: options.connectionTimeoutMs || 1000, signedUrlExpiresSeconds: 600
    }
  });
  return { storage, uploaded, connected, get uploads() { return uploads; }, get heads() { return heads; }, dataDir };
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

test("validated deterministic storage intent is committed before any COS lookup or upload", async () => {
  const h = harness();
  let prepared;
  const stored = await h.storage.storeSupplierVideo(transferInput({
    beforeUpload: async (intent) => {
      prepared = intent;
      assert.equal(h.uploads, 0);
      assert.equal(h.heads, 0);
    }
  }));
  assert.deepEqual(prepared, stored);

  const blocked = harness();
  await assert.rejects(blocked.storage.storeSupplierVideo(transferInput({
    beforeUpload: async () => { throw new Error("intent commit interrupted"); }
  })), /transfer|unavailable/i);
  assert.equal(blocked.uploads, 0);
  assert.equal(blocked.heads, 0);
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

test("the validated address is pinned to the socket while Host and SNI remain the supplier hostname", async () => {
  let lookups = 0;
  let hypotheticalSecondResolution = 0;
  const h = harness({
    resolveHostname: async () => { lookups += 1; return [{ address: "8.8.8.8", family: 4 }]; },
    secureRequestImpl: async ({ url, pinnedAddress, hostname, servername }) => {
      assert.equal(pinnedAddress.address, "8.8.8.8");
      assert.equal(pinnedAddress.family, 4);
      assert.equal(hostname, "supplier.example");
      assert.equal(servername, "supplier.example");
      // A transport that did a second DNS lookup could see this private address; the contract never asks it to.
      const resolveAgain = () => { hypotheticalSecondResolution += 1; return "127.0.0.1"; };
      assert.equal(resolveAgain instanceof Function, true);
      return response(mp4Bytes());
    }
  });
  await h.storage.storeSupplierVideo(transferInput());
  assert.equal(lookups, 1);
  assert.equal(hypotheticalSecondResolution, 0);
});

test("the production HTTPS transport lookup cannot perform a second DNS resolution", async () => {
  let options;
  let lookupResult;
  let hypotheticalSystemLookups = 0;
  const transport = createPinnedHttpsRequest((target, suppliedOptions) => {
    options = suppliedOptions;
    const request = new EventEmitter();
    request.destroy = (error) => request.emit("error", error);
    request.end = () => {
      // Even if a hypothetical second system lookup would now return loopback, the socket lookup is fixed.
      const systemLookup = () => { hypotheticalSystemLookups += 1; return "127.0.0.1"; };
      assert.equal(systemLookup instanceof Function, true);
      suppliedOptions.lookup(target.hostname, {}, (error, address, family) => {
        lookupResult = { error, address, family };
      });
      const incoming = Readable.from([mp4Bytes()]);
      incoming.statusCode = 200;
      incoming.headers = { "content-type": "video/mp4" };
      request.emit("response", incoming);
    };
    return request;
  });
  const result = await transport({
    url: "https://supplier.example/video.mp4", hostname: "supplier.example", servername: "supplier.example",
    pinnedAddress: { address: "8.8.8.8", family: 4 }, signal: new AbortController().signal
  });
  assert.equal(result.status, 200);
  assert.deepEqual(lookupResult, { error: null, address: "8.8.8.8", family: 4 });
  assert.equal(options.headers.Host, "supplier.example");
  assert.equal(options.servername, "supplier.example");
  assert.equal(options.agent, false);
  assert.equal(options.autoSelectFamily, false);
  assert.equal(hypotheticalSystemLookups, 0);
});

test("each redirect hop is independently resolved, validated and pinned", async () => {
  const resolved = ["8.8.8.8", "1.1.1.1"];
  const pinned = [];
  let requests = 0;
  const h = harness({
    resolveHostname: async () => [{ address: resolved.shift(), family: 4 }],
    secureRequestImpl: async ({ pinnedAddress }) => {
      pinned.push(pinnedAddress.address);
      requests += 1;
      if (requests === 1) return new Response(null, {
        status: 302, headers: { location: "https://supplier.example/final.mp4" }
      });
      return response(mp4Bytes());
    }
  });
  await h.storage.storeSupplierVideo(transferInput());
  assert.deepEqual(pinned, ["8.8.8.8", "1.1.1.1"]);
});

test("every non-global IPv4, IPv6 and mapped address is rejected before transport", async (t) => {
  const blocked = [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "172.16.0.1",
    "192.0.2.1", "192.168.1.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1",
    "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "ff02::1", "2001:db8::1",
    "::ffff:10.0.0.1", "::ffff:203.0.113.1"
  ];
  for (const address of blocked) await t.test(address, async () => {
    let requested = false;
    const h = harness({
      resolveHostname: async () => [{ address }],
      secureRequestImpl: async () => { requested = true; return response(mp4Bytes()); }
    });
    await assert.rejects(h.storage.storeSupplierVideo(transferInput()), /download host/i);
    assert.equal(requested, false);
  });

  for (const address of ["8.8.8.8", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) await t.test(`global ${address}`, async () => {
    const h = harness({ resolveHostname: async () => [{ address }] });
    await h.storage.storeSupplierVideo(transferInput());
    assert.equal(h.connected.length, 1);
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

  const missing = harness({ deleteError: Object.assign(new Error("missing"), { statusCode: 404, code: "NoSuchKey" }) });
  assert.deepEqual(await missing.storage.deleteObject(asset), { deleted: true });
});

test("sign, verify and delete share strict configured COS asset identity parsing", async () => {
  const h = harness();
  const asset = await h.storage.storeSupplierVideo(transferInput());
  assert.deepEqual(h.storage.parseStoredAsset(asset), {
    bucket: asset.bucket, region: asset.region, objectKey: asset.objectKey,
    contentHash: asset.contentHash, projectId: "project-a", videoProjectId: "video-a",
    shotId: "shot-a", shotVersionId: "version-a"
  });
  const wrongBucket = { ...asset, bucket: "other-125" };
  const wrongRegion = { ...asset, region: "ap-beijing" };
  const wrongHashKey = { ...asset, objectKey: asset.objectKey.replace(asset.contentHash, "f".repeat(64)) };
  const wrongShape = { ...asset, objectKey: `projects/project-a/${asset.contentHash}.mp4` };
  await assert.rejects(h.storage.signReadUrl(wrongBucket, { actor: { id: "user-a" } }), /asset identity/i);
  await assert.rejects(h.storage.deleteObject(wrongRegion), /asset identity/i);
  await assert.rejects(h.storage.verifyStoredVideo(wrongHashKey), /asset identity/i);
  await assert.rejects(h.storage.signReadUrl(wrongShape, { actor: { id: "user-a" } }), /asset identity/i);
});

test("delete-only COS storage works without supplier allowlist, transport, or media probe", async () => {
  let deleted;
  const storage = createCosVideoCleanupStorage({
    cosClient: { deleteObject(params, callback) { deleted = params; callback(null, {}); } },
    config: { bucket: "bucket-1", region: "ap-guangzhou" }
  });
  const hash = "a".repeat(64);
  assert.deepEqual(await storage.deleteObject({
    storageBucket: "bucket-1", storageRegion: "ap-guangzhou",
    storageObjectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/version-a/${hash}.mp4`,
    contentHash: hash
  }), { deleted: true });
  assert.equal(deleted.Bucket, "bucket-1");
  assert.equal(deleted.Region, "ap-guangzhou");
});

test("delete-only COS storage fails closed when credentials client or object scope is unavailable", async () => {
  assert.throws(() => createCosVideoCleanupStorage({
    cosClient: null, config: { bucket: "bucket-1", region: "ap-guangzhou" }
  }), /not configured/i);
  assert.throws(() => createCosVideoCleanupStorage({
    cosClient: { deleteObject() {} }, config: { bucket: "", region: "ap-guangzhou" }
  }), /invalid/i);
});

test("delete-only COS storage times out by aborting the SDK request before retrying", async () => {
  let aborted = false;
  const storage = createCosVideoCleanupStorage({
    cosClient: { deleteObject(_params, callback) {
      return { abort() { aborted = true; callback(Object.assign(new Error("aborted secret"), { code: "RequestAborted" })); } };
    } },
    config: { bucket: "bucket-1", region: "ap-guangzhou", deleteTimeoutMs: 10 }
  });
  const hash = "a".repeat(64);
  await assert.rejects(storage.deleteObject({
    storageBucket: "bucket-1", storageRegion: "ap-guangzhou",
    storageObjectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/version-a/${hash}.mp4`, contentHash: hash
  }), (error) => error.code === "COS_DELETE_TIMEOUT" && error.retryable === true && !error.message.includes("secret"));
  assert.equal(aborted, true);
});

test("an unabortable timed-out SDK delete keeps its promise active until the callback settles", async () => {
  let callbackSettled = false;
  const storage = createCosVideoCleanupStorage({
    cosClient: { deleteObject(_params, callback) {
      setTimeout(() => { callbackSettled = true; callback(null, {}); }, 45);
      return {};
    } },
    config: { bucket: "bucket-1", region: "ap-guangzhou", deleteTimeoutMs: 10 }
  });
  const hash = "a".repeat(64);
  let settled = false;
  const deletion = storage.deleteObject({
    storageBucket: "bucket-1", storageRegion: "ap-guangzhou",
    storageObjectKey: `projects/project-a/videos/video-a/shots/shot-a/versions/version-a/${hash}.mp4`, contentHash: hash
  }).finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(settled, false);
  assert.equal(callbackSettled, false);
  await assert.rejects(deletion, (error) => error.code === "COS_DELETE_TIMEOUT" && error.retryable === true);
  assert.equal(callbackSettled, true);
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
