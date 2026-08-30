const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,200}$/;
const MIME_KINDS = Object.freeze({
  "image/jpeg": "image", "image/png": "image", "image/webp": "image",
  "video/mp4": "video", "video/webm": "video",
  "audio/mpeg": "audio", "audio/mp4": "audio", "audio/wav": "audio", "audio/webm": "audio"
});

function controlledError(message, statusCode = 409) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function boundedTtl(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 10 * 60_000;
  return Math.max(30_000, Math.min(Math.floor(numeric), 15 * 60_000));
}

function secureBaseUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw controlledError("Video reference public base URL is invalid", 500); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw controlledError("Video reference public base URL is invalid", 500);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function controlledFile(dataRoot, realDataRoot, relativePath, maxBytes) {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\\")
    || path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) {
    throw controlledError("Video reference asset path is invalid");
  }
  const filePath = path.resolve(dataRoot, ...relativePath.split("/"));
  const relative = path.relative(dataRoot, filePath);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw controlledError("Video reference asset path is invalid");
  }
  let stat;
  try {
    const linkStat = fs.lstatSync(filePath);
    if (linkStat.isSymbolicLink()) throw new Error("symlink");
    const realPath = fs.realpathSync(filePath);
    const realRelative = path.relative(realDataRoot, realPath);
    if (!realRelative || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new Error("outside");
    }
    stat = fs.statSync(realPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) throw new Error("size");
    return { filePath: realPath, size: stat.size, device: stat.dev, inode: stat.ino };
  } catch { throw controlledError("Video reference asset path is invalid"); }
}

function createVideoReferenceAssetResolver({
  dataDir, publicBaseUrl, now = () => new Date(), ttlMs, maxBytes = 100 * 1024 * 1024
} = {}) {
  const dataRoot = path.resolve(String(dataDir || ""));
  let realDataRoot;
  try { realDataRoot = fs.realpathSync(dataRoot); }
  catch { throw controlledError("Video reference data directory is invalid", 500); }
  const baseUrl = secureBaseUrl(publicBaseUrl);
  const lifetimeMs = boundedTtl(ttlMs);
  const maximumBytes = Math.max(1, Math.min(Number(maxBytes) || 100 * 1024 * 1024, 500 * 1024 * 1024));
  const grants = new Map();
  const bindings = new Map();

  function currentTime() {
    const value = now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.valueOf())) throw controlledError("Video reference clock is invalid", 500);
    return date.valueOf();
  }

  function purgeExpired(timestamp = currentTime()) {
    for (const [token, grant] of grants) {
      if (grant.expiresAt > timestamp) continue;
      grants.delete(token);
      const tokens = bindings.get(grant.bindingId);
      tokens?.delete(token);
      if (tokens?.size === 0) bindings.delete(grant.bindingId);
    }
  }

  async function resolve({ bindingId, assets } = {}) {
    if (!Array.isArray(assets) || assets.length > 8) throw controlledError("Video reference assets are invalid");
    const normalizedBindingId = typeof bindingId === "string" && bindingId ? bindingId : crypto.randomUUID();
    const prepared = assets.map((asset) => {
      const kind = MIME_KINDS[String(asset?.mimeType || "").toLowerCase()];
      if (!kind) throw controlledError("Video reference asset type is unsupported");
      return {
        kind, mimeType: String(asset.mimeType).toLowerCase(),
        ...controlledFile(dataRoot, realDataRoot, asset.relativePath, maximumBytes)
      };
    });
    const issuedAt = currentTime();
    purgeExpired(issuedAt);
    const result = { referenceImageUrls: [], referenceVideoUrls: [], referenceAudioUrls: [] };
    for (const item of prepared) {
      const token = crypto.randomBytes(32).toString("base64url");
      grants.set(token, { ...item, bindingId: normalizedBindingId, expiresAt: issuedAt + lifetimeMs });
      if (!bindings.has(normalizedBindingId)) bindings.set(normalizedBindingId, new Set());
      bindings.get(normalizedBindingId).add(token);
      const url = `${baseUrl}/api/internal/video-references/${token}`;
      result[`reference${item.kind[0].toUpperCase()}${item.kind.slice(1)}Urls`].push(url);
    }
    return result;
  }

  function consume(token) {
    purgeExpired();
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const grant = grants.get(token);
    return grant ? {
      filePath: grant.filePath, mimeType: grant.mimeType, contentLength: grant.size,
      device: grant.device, inode: grant.inode, expiresAt: grant.expiresAt
    } : null;
  }

  function revoke(bindingId) {
    const tokens = bindings.get(bindingId);
    if (!tokens) return;
    for (const token of tokens) grants.delete(token);
    bindings.delete(bindingId);
  }

  const cleanupHandle = setInterval(() => {
    try { purgeExpired(); } catch {}
  }, Math.min(lifetimeMs, 60_000));
  cleanupHandle.unref?.();

  return {
    resolve,
    consume,
    revoke,
    close: () => clearInterval(cleanupHandle),
    snapshot: () => []
  };
}

function tokenFromPath(pathname) {
  const match = String(pathname || "").match(/(?:^|\/)api\/internal\/video-references\/([A-Za-z0-9_-]{32,200})$/);
  return match?.[1] || null;
}

function parseRange(value, size) {
  if (value == null) return { start: 0, end: size - 1, partial: false };
  const match = String(value).match(/^bytes=(\d+)-(\d*)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= size) return null;
  return { start, end, partial: true };
}

async function serveVideoReferenceAsset(req, res, resolver, pathname) {
  const token = tokenFromPath(pathname);
  if (!token) return false;
  const grant = resolver?.consume?.(token);
  if (!grant || !["GET", "HEAD"].includes(req.method)) {
    res.statusCode = grant ? 405 : 404;
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end();
    return true;
  }
  let fileDescriptor;
  try {
    fileDescriptor = fs.openSync(grant.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fileDescriptor);
    if (!stat.isFile() || stat.size !== grant.contentLength
      || stat.dev !== grant.device || stat.ino !== grant.inode) throw new Error("identity changed");
  } catch {
    if (fileDescriptor !== undefined) fs.closeSync(fileDescriptor);
    res.statusCode = 404;
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end();
    return true;
  }
  const range = parseRange(req.headers?.range, grant.contentLength);
  if (!range) {
    fs.closeSync(fileDescriptor);
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${grant.contentLength}`);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end();
    return true;
  }
  res.statusCode = range.partial ? 206 : 200;
  res.setHeader("Content-Type", grant.mimeType);
  res.setHeader("Content-Length", range.end - range.start + 1);
  res.setHeader("Accept-Ranges", "bytes");
  if (range.partial) res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${grant.contentLength}`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "HEAD") { fs.closeSync(fileDescriptor); res.end(); return true; }
  const stream = fs.createReadStream(null, {
    fd: fileDescriptor, autoClose: true, start: range.start, end: range.end
  });
  try {
    for await (const chunk of stream) {
      if (typeof res.write === "function") res.write(chunk); else res.chunks?.push(Buffer.from(chunk));
    }
    res.end();
  } catch {
    if (!res.headersSent) res.statusCode = 404;
    res.end();
  }
  return true;
}

module.exports = { createVideoReferenceAssetResolver, serveVideoReferenceAsset };
