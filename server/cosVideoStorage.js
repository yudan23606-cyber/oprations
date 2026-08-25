const crypto = require("node:crypto");
const dns = require("node:dns");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;

function storageError(code, message, retryable = false) {
  const error = new Error(message);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function bounded(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.floor(number))) : fallback;
}

function segment(value, label) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!SAFE_SEGMENT.test(normalized) || normalized === "." || normalized === "..") {
    throw storageError("STORAGE_INPUT_INVALID", `${label} is invalid`);
  }
  return normalized;
}

function isPrivateIp(address) {
  if (!net.isIP(address)) return true;
  if (address.includes(":")) {
    const lower = address.toLowerCase();
    return lower === "::" || lower === "::1" || lower.startsWith("fe80:")
      || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("::ffff:127.")
      || lower.startsWith("::ffff:10.") || lower.startsWith("::ffff:192.168.");
  }
  const parts = address.split(".").map(Number);
  return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || parts[0] >= 224
    || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
}

function sdkCall(client, method, params) {
  return new Promise((resolve, reject) => {
    client[method](params, (error, result) => error ? reject(error) : resolve(result || {}));
  });
}

function header(result, name) {
  const lower = name.toLowerCase();
  const containers = [result, result?.headers];
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    const key = Object.keys(container).find((item) => item.toLowerCase() === lower);
    if (key) return container[key];
  }
  return undefined;
}

function createCosVideoStorage({ cosClient, fetchImpl = fetch, config = {}, mediaProbe, resolveHostname } = {}) {
  if (!cosClient || typeof cosClient.putObject !== "function" || typeof cosClient.headObject !== "function") {
    throw storageError("COS_NOT_CONFIGURED", "COS storage is not configured");
  }
  if (typeof fetchImpl !== "function" || typeof mediaProbe !== "function") {
    throw storageError("STORAGE_NOT_CONFIGURED", "Video storage dependencies are not configured");
  }
  const bucket = segment(config.bucket, "COS bucket");
  const region = segment(config.region, "COS region");
  const allowlist = new Set((config.supplierHostAllowlist || []).map((value) => String(value).trim().toLowerCase()).filter(Boolean));
  if (!allowlist.size) throw storageError("STORAGE_NOT_CONFIGURED", "Supplier download hosts are not configured");
  const maxBytes = bounded(config.maxBytes, 250 * 1024 * 1024, 1, 2 * 1024 * 1024 * 1024);
  const maxDuration = bounded(config.maxDurationSeconds, 30, 1, 300);
  const connectionTimeoutMs = bounded(config.connectionTimeoutMs, 10_000, 1, 60_000);
  const totalTimeoutMs = bounded(config.totalTimeoutMs, 120_000, 1, 30 * 60_000);
  const signedExpiry = bounded(config.signedUrlExpiresSeconds, 600, 30, 3600);
  const tempDir = path.join(path.resolve(config.dataDir || process.cwd()), "tmp", "video-transfer");
  const lookup = resolveHostname || ((hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true }));

  function abortable(promise, signal) {
    if (signal.aborted) return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    return new Promise((resolve, reject) => {
      const aborted = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      signal.addEventListener("abort", aborted, { once: true });
      Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
    });
  }

  async function validateDownloadUrl(value, signal) {
    let url;
    try { url = new URL(value); } catch { throw storageError("SUPPLIER_URL_INVALID", "Supplier download host is invalid"); }
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || !allowlist.has(hostname)) {
      throw storageError("SUPPLIER_HOST_REJECTED", "Supplier download host is not allowed");
    }
    let addresses;
    try { addresses = net.isIP(hostname) ? [{ address: hostname }] : await abortable(lookup(hostname), signal); } catch (error) {
      if (error?.name === "AbortError") throw error;
      throw storageError("SUPPLIER_DNS_FAILED", "Supplier download host could not be resolved", true);
    }
    if (!Array.isArray(addresses) || !addresses.length || addresses.some((item) => isPrivateIp(item?.address))) {
      throw storageError("SUPPLIER_HOST_REJECTED", "Supplier download host is not allowed");
    }
    return url;
  }

  async function fetchFollowingRedirects(initialUrl, signal) {
    let url = initialUrl;
    for (let redirect = 0; redirect <= 3; redirect += 1) {
      const requestController = new AbortController();
      const parentAbort = () => requestController.abort();
      signal.addEventListener("abort", parentAbort, { once: true });
      const connectionTimer = setTimeout(() => requestController.abort(), connectionTimeoutMs);
      connectionTimer.unref?.();
      let response;
      try {
        const checkedUrl = await validateDownloadUrl(url, requestController.signal);
        response = await fetchImpl(checkedUrl, { method: "GET", redirect: "manual", signal: requestController.signal });
        url = checkedUrl;
      } finally {
        clearTimeout(connectionTimer);
        signal.removeEventListener("abort", parentAbort);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (redirect === 3) throw storageError("SUPPLIER_REDIRECT_LIMIT", "Supplier download redirected too many times");
        const location = response.headers.get("location");
        url = new URL(location || "", url).toString();
        continue;
      }
      if (!response.ok) throw storageError("SUPPLIER_DOWNLOAD_FAILED", "Supplier video download failed", response.status >= 500);
      return response;
    }
    throw storageError("SUPPLIER_REDIRECT_LIMIT", "Supplier download redirected too many times");
  }

  async function verifiedHead(objectKey, contentLength, contentHash) {
    try {
      const result = await sdkCall(cosClient, "headObject", { Bucket: bucket, Region: region, Key: objectKey });
      const length = Number(header(result, "content-length"));
      const hash = String(header(result, "x-cos-meta-sha256") || "").toLowerCase();
      return Number.isSafeInteger(length) && length === contentLength && hash === contentHash;
    } catch (error) {
      if ([404, "NoSuchKey", "NotFound"].includes(error?.statusCode) || ["NoSuchKey", "NotFound"].includes(error?.code)) return false;
      throw storageError("COS_HEAD_UNAVAILABLE", "COS object verification is unavailable", true);
    }
  }

  async function storeSupplierVideo(input = {}) {
    const ids = {
      projectId: segment(input.projectId, "projectId"),
      videoProjectId: segment(input.videoProjectId, "videoProjectId"),
      shotId: segment(input.shotId, "shotId"),
      shotVersionId: segment(input.shotVersionId, "shotVersionId")
    };
    const expectedHash = input.expectedContentHash == null ? null : String(input.expectedContentHash).toLowerCase();
    if (expectedHash && !HASH.test(expectedHash)) throw storageError("STORAGE_INPUT_INVALID", "Expected content hash is invalid");
    fs.mkdirSync(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, `${crypto.randomBytes(20).toString("hex")}.part`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), totalTimeoutMs);
    timer.unref?.();
    try {
      let response;
      try { response = await fetchFollowingRedirects(input.supplierUrl, controller.signal); } catch (error) {
        if (error?.name === "AbortError") throw storageError("SUPPLIER_TIMEOUT", "Supplier video transfer timed out", true);
        throw error;
      }
      const contentType = String(response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
      if (contentType !== "video/mp4") throw storageError("MEDIA_TYPE_INVALID", "Supplier video content type is invalid");
      const declaredHeader = response.headers.get("content-length");
      const declaredLength = declaredHeader == null ? null : Number(declaredHeader);
      if (declaredLength != null && Number.isFinite(declaredLength) && declaredLength > maxBytes) throw storageError("MEDIA_TOO_LARGE", "Supplier video is too large");
      const hash = crypto.createHash("sha256");
      let length = 0;
      const limiter = new Transform({ transform(chunk, _encoding, callback) {
        length += chunk.length;
        if (length > maxBytes) return callback(storageError("MEDIA_TOO_LARGE", "Supplier video is too large"));
        hash.update(chunk);
        callback(null, chunk);
      } });
      const source = response.body && typeof response.body.getReader === "function" ? Readable.fromWeb(response.body) : response.body;
      if (!source) throw storageError("SUPPLIER_DOWNLOAD_FAILED", "Supplier video download failed", true);
      await pipeline(source, limiter, fs.createWriteStream(tempPath, { flags: "wx", mode: 0o600 }), { signal: controller.signal });
      if (declaredLength != null && Number.isFinite(declaredLength) && declaredLength >= 0 && declaredLength !== length) {
        throw storageError("MEDIA_LENGTH_MISMATCH", "Supplier video length did not match");
      }
      const contentHash = hash.digest("hex");
      const supplierHash = response.headers.get("x-content-sha256") || response.headers.get("x-checksum-sha256");
      if (supplierHash && (!HASH.test(supplierHash.toLowerCase()) || supplierHash.toLowerCase() !== contentHash)) {
        throw storageError("MEDIA_HASH_MISMATCH", "Supplier video hash did not match");
      }
      if (expectedHash && expectedHash !== contentHash) throw storageError("MEDIA_HASH_MISMATCH", "Supplier video hash did not match");
      const prefix = Buffer.alloc(12);
      const descriptor = fs.openSync(tempPath, "r");
      try { fs.readSync(descriptor, prefix, 0, prefix.length, 0); } finally { fs.closeSync(descriptor); }
      if (length < 12 || prefix.toString("ascii", 4, 8) !== "ftyp") throw storageError("MEDIA_FORMAT_INVALID", "Supplier video is not a valid MP4");
      const probe = await mediaProbe(tempPath);
      const durationSeconds = Number(probe?.durationSeconds);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > maxDuration) {
        throw storageError("MEDIA_DURATION_INVALID", "Supplier video duration is invalid");
      }
      const expectedDuration = Number(input.expectedDurationSeconds);
      if (Number.isFinite(expectedDuration) && Math.abs(durationSeconds - expectedDuration) > Math.max(2, expectedDuration * 0.25)) {
        throw storageError("MEDIA_DURATION_INVALID", "Supplier video duration is invalid");
      }
      const objectKey = `projects/${ids.projectId}/videos/${ids.videoProjectId}/shots/${ids.shotId}/versions/${ids.shotVersionId}/${contentHash}.mp4`;
      if (!(await verifiedHead(objectKey, length, contentHash))) {
        await sdkCall(cosClient, "putObject", {
          Bucket: bucket, Region: region, Key: objectKey, ACL: "private", ContentType: "video/mp4",
          ContentLength: length, Headers: { "x-cos-meta-sha256": contentHash }, Body: fs.createReadStream(tempPath)
        }).catch(() => { throw storageError("COS_UPLOAD_UNAVAILABLE", "COS upload is unavailable", true); });
        if (!(await verifiedHead(objectKey, length, contentHash))) {
          throw storageError("COS_HEAD_MISMATCH", "COS object verification failed", true);
        }
      }
      return { bucket, region, objectKey, contentHash, contentType: "video/mp4", contentLength: length, durationSeconds };
    } catch (error) {
      if (error?.name === "AbortError") throw storageError("SUPPLIER_TIMEOUT", "Supplier video transfer timed out", true);
      if (typeof error?.code === "string" && /^(?:SUPPLIER|MEDIA|COS|STORAGE|VIDEO_TRANSFER)_[A-Z0-9_]{2,80}$/.test(error.code)) throw error;
      throw storageError("VIDEO_TRANSFER_UNAVAILABLE", "Generated video transfer is temporarily unavailable", true);
    } finally {
      clearTimeout(timer);
      try { fs.rmSync(tempPath, { force: true }); } catch {}
    }
  }

  async function signReadUrl(asset = {}, options = {}) {
    const expires = bounded(options.expiresSeconds, signedExpiry, 30, signedExpiry);
    segment(options.actor?.id, "actor.id");
    const objectKey = String(asset.objectKey || "");
    if (!objectKey.startsWith("projects/") || objectKey.includes("..")) throw storageError("STORAGE_INPUT_INVALID", "Asset object key is invalid");
    const result = await sdkCall(cosClient, "getObjectUrl", {
      Bucket: bucket, Region: region, Key: objectKey, Sign: true, Expires: expires
    }).catch(() => { throw storageError("COS_SIGN_UNAVAILABLE", "Video playback is temporarily unavailable", true); });
    const url = typeof result === "string" ? result : result?.Url;
    if (typeof url !== "string" || !url.startsWith("https://")) throw storageError("COS_SIGN_UNAVAILABLE", "Video playback is temporarily unavailable", true);
    return url;
  }

  async function verifyStoredVideo(asset = {}) {
    if (asset.bucket !== bucket || asset.region !== region || !HASH.test(String(asset.contentHash || ""))
      || !Number.isSafeInteger(Number(asset.contentLength)) || Number(asset.contentLength) <= 0) return false;
    const objectKey = String(asset.objectKey || "");
    if (!objectKey.startsWith("projects/") || objectKey.includes("..")) return false;
    return verifiedHead(objectKey, Number(asset.contentLength), asset.contentHash);
  }

  async function deleteObject(asset = {}) {
    const objectKey = String(asset.objectKey || "");
    if (!objectKey.startsWith("projects/") || objectKey.includes("..")) throw storageError("STORAGE_INPUT_INVALID", "Asset object key is invalid");
    try {
      await sdkCall(cosClient, "deleteObject", { Bucket: bucket, Region: region, Key: objectKey });
      return { deleted: true };
    } catch (error) {
      const retryable = Number(error?.statusCode) >= 500 || ["RequestTimeout", "NetworkingError", "SlowDown"].includes(error?.code);
      throw storageError(retryable ? "COS_DELETE_UNAVAILABLE" : "COS_DELETE_REJECTED",
        retryable ? "COS deletion is temporarily unavailable" : "COS object could not be deleted", retryable);
    }
  }

  return Object.freeze({ storeSupplierVideo, verifyStoredVideo, signReadUrl, deleteObject });
}

module.exports = { createCosVideoStorage };
