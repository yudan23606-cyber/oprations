const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createVideoReferenceAssetResolver, serveVideoReferenceAsset } = require("../server/videoReferenceAssets");

test("server resolver issues memory-only short-lived URLs for image, video, and audio assets", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-video-references-"));
  try {
    for (const [name, value] of [["face.png", "image"], ["motion.mp4", "video"], ["voice.mp3", "audio"]]) {
      fs.writeFileSync(path.join(dataDir, name), value);
    }
    const resolver = createVideoReferenceAssetResolver({
      dataDir, publicBaseUrl: "https://operation.example.test/operation",
      now: () => new Date("2026-08-25T00:00:00Z"), ttlMs: 60_000
    });
    const urls = await resolver.resolve({ assets: [
      { id: "image-a", mimeType: "image/png", relativePath: "face.png" },
      { id: "video-a", mimeType: "video/mp4", relativePath: "motion.mp4" },
      { id: "audio-a", mimeType: "audio/mpeg", relativePath: "voice.mp3" }
    ] });
    assert.equal(urls.referenceImageUrls.length, 1);
    assert.equal(urls.referenceVideoUrls.length, 1);
    assert.equal(urls.referenceAudioUrls.length, 1);
    assert.equal(JSON.stringify(resolver.snapshot()), "[]", "tokens and URLs are never exposed or persisted");
    for (const url of Object.values(urls).flat()) {
      assert.match(url, /^https:\/\/operation\.example\.test\/operation\/api\/internal\/video-references\/[A-Za-z0-9_-]+$/);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("reference endpoint supports HEAD and bounded Range without exposing path or token metadata", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-video-references-"));
  try {
    fs.writeFileSync(path.join(dataDir, "clip.mp4"), "0123456789");
    const resolver = createVideoReferenceAssetResolver({
      dataDir, publicBaseUrl: "https://operation.example.test", now: () => new Date("2026-08-25T00:00:00Z")
    });
    const issued = await resolver.resolve({ bindingId: "task-a", assets: [
      { id: "video-a", mimeType: "video/mp4", relativePath: "clip.mp4" }
    ] });
    const pathname = new URL(issued.referenceVideoUrls[0]).pathname;
    const response = () => ({
      headers: {}, chunks: [], statusCode: 0,
      setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value); },
      end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.ended = true; }
    });
    const head = response();
    assert.equal(await serveVideoReferenceAsset({ method: "HEAD", headers: {} }, head, resolver, pathname), true);
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["cache-control"], "private, no-store");
    assert.equal(head.headers["x-content-type-options"], "nosniff");
    assert.equal(head.headers["content-length"], "10");
    assert.equal(head.chunks.length, 0);
    const range = response();
    assert.equal(await serveVideoReferenceAsset({ method: "GET", headers: { range: "bytes=2-5" } }, range, resolver, pathname), true);
    assert.equal(range.statusCode, 206);
    assert.equal(range.headers["content-range"], "bytes 2-5/10");
    assert.equal(Buffer.concat(range.chunks).toString(), "2345");
    assert.doesNotMatch(JSON.stringify(range.headers), /clip\.mp4|video-a|task-a/i);
    resolver.revoke("task-a");
    const revoked = response();
    await serveVideoReferenceAsset({ method: "GET", headers: {} }, revoked, resolver, pathname);
    assert.equal(revoked.statusCode, 404);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("resolver rejects symlinks even when their target exists", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-video-references-"));
  const outside = path.join(os.tmpdir(), `operation-outside-${process.pid}.png`);
  try {
    fs.writeFileSync(outside, "outside");
    try { fs.symlinkSync(outside, path.join(dataDir, "linked.png")); }
    catch { t.skip("symlink creation is unavailable"); return; }
    const resolver = createVideoReferenceAssetResolver({ dataDir, publicBaseUrl: "https://operation.example.test" });
    await assert.rejects(resolver.resolve({ assets: [
      { id: "linked", mimeType: "image/png", relativePath: "linked.png" }
    ] }), /invalid/i);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test("server resolver fails closed for unsupported or escaping internal assets", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "operation-video-references-"));
  try {
    fs.writeFileSync(path.join(dataDir, "document.pdf"), "pdf");
    const resolver = createVideoReferenceAssetResolver({
      dataDir, publicBaseUrl: "https://operation.example.test", now: () => new Date()
    });
    await assert.rejects(resolver.resolve({ assets: [
      { id: "unsupported", mimeType: "application/pdf", relativePath: "document.pdf" }
    ] }), /unsupported/i);
    await assert.rejects(resolver.resolve({ assets: [
      { id: "escaping", mimeType: "image/png", relativePath: "../outside.png" }
    ] }), /invalid/i);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
