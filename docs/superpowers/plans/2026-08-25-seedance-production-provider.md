# Seedance 2.0 Production Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove Mock from production model configuration, add real Doubao text routing, generate each AI-video shot through Seedance 2.0, and persist completed videos privately in Tencent COS.

**Architecture:** Keep text LLM execution in the existing model resolver/gateway, but introduce a separate asynchronous `VideoGenerationProvider` boundary for Seedance. Persist supplier task state independently from generic jobs, transfer successful results into a private COS bucket through a dedicated storage adapter, and expose only authorization-checked short-lived playback URLs.

**Tech Stack:** Node.js CommonJS, built-in `fetch`, `node:test`, existing JSON transaction database/job queue, `cos-nodejs-sdk-v5`, Tencent COS, Volcengine Ark Seedance API.

**Spec:** `docs/superpowers/specs/2026-08-25-seedance-production-provider-design.md`

## Global Constraints

- Production APIs and selectors must never expose or allow provider `mock`; test fixtures may continue to use Mock internally.
- Text stages use Doubao as the production primary and DeepSeek as a configurable fallback.
- `video_generate` accepts only models with `video_generation` capability and never falls back to a text model or Mock.
- Seedance Model ID/Endpoint ID and every provider credential come from server environment variables, never model records or browser payloads.
- One current shot version owns one idempotent Seedance task for the same model and controlled input hash.
- Provider success is not domain success until the video is validated, stored in private COS, HEAD-verified, and atomically linked to the current shot version.
- Raw provider responses, temporary URLs, signed COS query strings, credentials, absolute paths, lease tokens, and internal invocation IDs never enter public DTOs.
- Scenes, actions, and camera instructions are derived from the current topic/storyboard; no sample banking or résumé scene may be hard-coded.
- Every behavior change follows RED → GREEN → refactor and receives an independent review before the next task.

## File Structure

- `server/ai/productionModelMigration.js`: idempotently replace production Mock models/routes/references with Doubao and DeepSeek.
- `server/videoGenerationProvider.js`: provider-neutral contract, normalized states, error types, and closed request/result shapes.
- `server/seedanceProvider.js`: Ark request creation, task polling/cancellation, and response normalization.
- `server/cosVideoStorage.js`: secure supplier download, media validation, COS upload/HEAD/sign/delete operations.
- `server/videoGenerationJobs.js`: durable task claim, submit, poll, transfer, recovery, and domain commit orchestration.
- `server/routes/storyboardRoutes.js`: video generation actions, task DTOs, and signed playback endpoint.
- `server/projectDeletion.js`: COS object cleanup staging and retry integration.
- `server/config.js`: bounded Seedance and COS environment configuration.
- `server/db.js`: new collection defaults and normalization.
- `src/views/projectAiConfig.js`: production model labels and unavailable video-stage state.
- `src/views/workflows.js`: Seedance-only video node selection.
- `src/views/storyboards.js`: per-shot generate/cancel/retry/status/playback controls.
- `server/index.js`: handler wiring, production-only admin settings, scheduler recovery, and dependency composition.
- `server/migrate-production-models.js`: repeatable CLI migration with counts and no credential output.
- `test/production-model-migration.test.js`: Mock removal and reference migration contracts.
- `test/seedance-provider.test.js`: provider request/response/error contract.
- `test/video-generation-jobs.test.js`: task lifecycle, idempotency, lease, and recovery contracts.
- `test/cos-video-storage.test.js`: download/COS validation and recovery contracts.
- `test/m3-video-api.test.js`: authorization, DTO, playback, and UI-facing API contracts.
- `test/project-deletion.test.js`: durable COS cleanup behavior.
- `test/seedance-production-smoke.test.js`: isolated end-to-end fake-provider/fake-COS smoke.

---

### Task 1: Production Model Migration and Mock Lockout

**Files:**
- Create: `server/ai/productionModelMigration.js`
- Create: `server/migrate-production-models.js`
- Create: `test/production-model-migration.test.js`
- Modify: `server/routes/aiConfigRoutes.js`
- Modify: `server/index.js`
- Modify: `src/views/settings.js`
- Modify: `test/m1-api.test.js`
- Modify: `test/admin-subpath.test.js`

**Interfaces:**
- Produces: `migrateProductionModels(db, { doubao, deepseekFallback, seedance }): MigrationCounts`.
- `MigrationCounts` is `{ createdModels, removedMockModels, migratedRoutes, migratedPrimaryRefs, migratedFallbackRefs }` with nonnegative integers.
- The CLI reads `DOUBAO_MODEL`, `SEEDANCE_MODEL_ID`, and existing DeepSeek catalog entries; it never reads or writes key values into the database.

- [ ] **Step 1: Write the failing migration tests**

```js
test("production migration removes mock and rewrites every controlled reference", () => {
  const db = fixtureWithMockModelsRoutesProjectAccountAndWorkflowRefs();
  const counts = migrateProductionModels(db, {
    doubao: { id: "doubao", modelName: "doubao-seed-1-6" },
    deepseekFallback: { id: "deepseek", modelName: "deepseek-chat" },
    seedance: { id: "seedance", modelName: "seedance-endpoint" }
  });
  assert.equal(db.aiModels.some((model) => model.provider === "mock"), false);
  assert.equal(JSON.stringify(db.projectAiConfigs).includes("mock-model"), false);
  assert.equal(JSON.stringify(db.accountAiConfigs).includes("mock-model"), false);
  assert.equal(JSON.stringify(db.workflows).includes("mock-model"), false);
  assert.equal(db.modelRoutes.every((route) => route.provider !== "mock"), true);
  assert.deepEqual(counts, {
    createdModels: 3, removedMockModels: 4, migratedRoutes: 4,
    migratedPrimaryRefs: 3, migratedFallbackRefs: 3
  });
});

test("production migration is idempotent", () => {
  const db = fixtureWithMockModelsRoutesProjectAccountAndWorkflowRefs();
  const options = productionModels();
  migrateProductionModels(db, options);
  assert.deepEqual(migrateProductionModels(db, options), {
    createdModels: 0, removedMockModels: 0, migratedRoutes: 0,
    migratedPrimaryRefs: 0, migratedFallbackRefs: 0
  });
});
```

- [ ] **Step 2: Run the tests and verify RED**

Run: `node --test test/production-model-migration.test.js test/m1-api.test.js test/admin-subpath.test.js`  
Expected: FAIL because `productionModelMigration` does not exist and current production routes/catalog still accept Mock.

- [ ] **Step 3: Implement the migration and production restrictions**

```js
function migrateSelection(selection, mockIds, primaryId, fallbackId, counts) {
  if (!selection || typeof selection !== "object") return;
  if (mockIds.has(selection.primaryModelId) || mockIds.has(selection.modelId)) {
    if (Object.hasOwn(selection, "primaryModelId")) selection.primaryModelId = primaryId;
    if (Object.hasOwn(selection, "modelId")) selection.modelId = primaryId;
    counts.migratedPrimaryRefs += 1;
  }
  if (mockIds.has(selection.fallbackModelId)) {
    if (fallbackId && fallbackId !== primaryId) selection.fallbackModelId = fallbackId;
    else delete selection.fallbackModelId;
    counts.migratedFallbackRefs += 1;
  }
}
```

Walk only controlled config branches: project/account `defaults`, project/account `stages`, workflow `nodeAiConfig`, and M3 node model selections. Rewrite `modelRoutes` to Doubao and remove Mock catalog records only after a final controlled-reference scan returns zero unknown references. Reject `provider=mock`, `apiMode=mock`, and `activeProvider=mock` at admin APIs; remove Mock options from both settings UIs.

- [ ] **Step 4: Verify GREEN and migration double-run**

Run: `node --test test/production-model-migration.test.js test/m1-api.test.js test/admin-subpath.test.js test/frontend-contract.test.js`  
Expected: PASS. Run the CLI twice against a copied fixture database; the second JSON summary must contain five zero counts.

- [ ] **Step 5: Commit**

```bash
git add server/ai/productionModelMigration.js server/migrate-production-models.js server/routes/aiConfigRoutes.js server/index.js src/views/settings.js test/production-model-migration.test.js test/m1-api.test.js test/admin-subpath.test.js test/frontend-contract.test.js
git commit -m "feat: replace production mock models"
```

---

### Task 2: Provider Contract and Seedance 2.0 Adapter

**Files:**
- Create: `server/videoGenerationProvider.js`
- Create: `server/seedanceProvider.js`
- Create: `test/seedance-provider.test.js`
- Modify: `server/config.js`
- Modify: `test/deploy-env-contract.test.js`

**Interfaces:**
- Produces: `createSeedanceProvider({ fetchImpl, baseUrl, apiKey, modelId, now }): VideoGenerationProvider`.
- `createTask(input)` returns `{ providerTaskId, status: "GENERATING", submittedAt }`.
- `getTask(id)` returns `{ status: "GENERATING" | "SUCCEEDED" | "FAILED" | "CANCELLED", temporaryVideoUrl?, safeErrorCode?, safeErrorMessage? }`.
- `cancelTask(id)` returns `{ status: "CANCELLED" | "SUCCEEDED" }`.

- [ ] **Step 1: Write failing contract tests with a real HTTP-shaped fake transport**

```js
test("Seedance submits a closed Ark video task and normalizes its id", async () => {
  const requests = [];
  const provider = createSeedanceProvider({
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    apiKey: "test-key",
    modelId: "seedance-endpoint",
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(200, { id: "task-1" });
    }
  });
  assert.deepEqual(await provider.createTask(validInput()), {
    providerTaskId: "task-1", status: "GENERATING", submittedAt: "2026-08-25T00:00:00.000Z"
  });
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.model, "seedance-endpoint");
  assert.equal(body.content[0].type, "text");
  assert.equal(JSON.stringify(body).includes("test-key"), false);
});

test("Seedance maps supplier success without exposing the raw response", async () => {
  const provider = providerReturning({ status: "succeeded", content: { video_url: "https://allowed/video.mp4" } });
  assert.deepEqual(await provider.getTask("task-1"), {
    status: "SUCCEEDED", temporaryVideoUrl: "https://allowed/video.mp4"
  });
});
```

- [ ] **Step 2: Run and verify RED**

Run: `node --test test/seedance-provider.test.js test/deploy-env-contract.test.js`  
Expected: FAIL because the provider modules/config fields are missing.

- [ ] **Step 3: Implement closed request/response normalization**

Use `POST /contents/generations/tasks` for creation, `GET /contents/generations/tasks/{id}` for polling, and the documented delete/cancel endpoint for cancellation. Validate IDs with a bounded safe identifier pattern; accept a temporary URL only from a successful response and return no raw object. Map HTTP 408/429/5xx to retryable safe errors and 400/401/403/content-policy failures to non-retryable safe errors.

Add bounded config fields:

```js
seedanceApiKey: process.env.SEEDANCE_API_KEY || process.env.DOUBAO_API_KEY || "",
seedanceModelId: process.env.SEEDANCE_MODEL_ID || "",
seedanceBaseUrl: process.env.SEEDANCE_BASE_URL || "https://ark.cn-beijing.volces.com/api/v3"
```

- [ ] **Step 4: Verify GREEN**

Run: `node --test test/seedance-provider.test.js test/deploy-env-contract.test.js`  
Expected: PASS for create/poll/cancel, timeout, rate limit, policy rejection, malformed response, and secret-redaction cases.

- [ ] **Step 5: Commit**

```bash
git add server/videoGenerationProvider.js server/seedanceProvider.js server/config.js test/seedance-provider.test.js test/deploy-env-contract.test.js
git commit -m "feat: add Seedance video provider"
```

---

### Task 3: Durable Video Generation Lifecycle

**Files:**
- Create: `server/videoGenerationJobs.js`
- Create: `test/video-generation-jobs.test.js`
- Modify: `server/db.js`
- Modify: `server/index.js`
- Modify: `server/storyboardJobs.js`

**Interfaces:**
- Produces: `queueShotVideoGeneration(db, input, actor): VideoGenerationTask`.
- Produces: `processVideoGenerationTask(taskId, dependencies): Promise<VideoGenerationTask>`.
- Produces: `recoverDueVideoGenerationTasks(dependencies): Promise<number>`.
- Consumes the Task 2 `VideoGenerationProvider`.

- [ ] **Step 1: Write failing lifecycle and idempotency tests**

```js
test("recovery reuses the supplier task after submit commit succeeds", async () => {
  const seed = fixtureReadyShot();
  let creates = 0;
  const provider = {
    createTask: async () => ({ providerTaskId: `supplier-${++creates}`, status: "GENERATING" }),
    getTask: async () => ({ status: "GENERATING" })
  };
  const first = await processVideoGenerationTask(seed.task.id, deps(seed, provider));
  assert.equal(first.providerTaskId, "supplier-1");
  expireLease(seed.db, seed.task.id);
  await processVideoGenerationTask(seed.task.id, deps(seed, provider));
  assert.equal(creates, 1);
});

test("stale shot versions never receive a completed video", async () => {
  const seed = fixtureGeneratingShot();
  replaceCurrentShotVersion(seed.db, seed.shot.id);
  await assert.rejects(
    processVideoGenerationTask(seed.task.id, deps(seed, succeededProvider())),
    /shot version changed/i
  );
  assert.equal(seed.db.shotVersions.some((version) => version.generatedVideoAssetId), false);
});
```

- [ ] **Step 2: Run and verify RED**

Run: `node --test test/video-generation-jobs.test.js`  
Expected: FAIL because lifecycle storage and processor do not exist.

- [ ] **Step 3: Implement the state machine and lease ownership**

Add `videoGenerationTasks` to default/normalized DB. Calculate:

```js
idempotencyKey = sha256(JSON.stringify({
  shotVersionId, modelId, controlledInputHash
}));
```

Claim tasks with a random lease token and bounded expiry. Commit `providerTaskId` immediately after creation. Poll only when `nextPollAt <= now`; use bounded exponential delay plus jitter. Revalidate live user, project, account, storyboard, current shot version, character grants, assets, and model route before supplier creation, each poll, transfer, and final domain commit.

- [ ] **Step 4: Register handlers and recovery scheduler**

Add one generic job type `video.shot.generate`; its handler operates on the stable `videoGenerationTaskId`. Startup/scheduler recovery scans only due `SUBMITTING`, `GENERATING`, and `TRANSFERRING` records with expired leases. Local active claims cannot be stolen.

- [ ] **Step 5: Verify GREEN**

Run: `node --test test/video-generation-jobs.test.js test/storyboard-jobs.test.js test/m3-api.test.js`  
Expected: PASS for single submit, concurrent workers, restart recovery, cancellation race, stale model/role/asset/shot, retryable failure, and non-retryable failure.

- [ ] **Step 6: Commit**

```bash
git add server/videoGenerationJobs.js server/db.js server/index.js server/storyboardJobs.js test/video-generation-jobs.test.js test/storyboard-jobs.test.js test/m3-api.test.js
git commit -m "feat: orchestrate durable shot video tasks"
```

---

### Task 4: Private Tencent COS Storage Adapter

**Files:**
- Create: `server/cosVideoStorage.js`
- Create: `test/cos-video-storage.test.js`
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `server/config.js`
- Modify: `server/videoGenerationJobs.js`

**Interfaces:**
- Produces: `createCosVideoStorage({ cosClient, fetchImpl, config, mediaProbe }): CosVideoStorage`.
- `storeSupplierVideo(input)` returns `{ bucket, region, objectKey, contentHash, contentType, contentLength, durationSeconds }`.
- `signReadUrl(asset, { expiresSeconds, actor })` returns a URL string but callers must never persist it.
- `deleteObject(asset)` returns `{ deleted: true }` or throws a classified retryable error.

- [ ] **Step 1: Add dependency and write failing storage tests**

Run: `npm install cos-nodejs-sdk-v5 --save`.

```js
test("supplier video is validated, uploaded, and HEAD-verified", async () => {
  const storage = storageHarness({ bytes: minimalMp4(), durationSeconds: 4 });
  const result = await storage.storeSupplierVideo(validTransferInput());
  assert.equal(result.objectKey, `projects/project-a/videos/video-a/shots/shot-a/versions/version-a/${result.contentHash}.mp4`);
  assert.equal(storage.uploadCount, 1);
  assert.equal(storage.headCount, 1);
  assert.equal(storage.tempFiles.length, 0);
});

test("download rejects private-network redirects before reading bytes", async () => {
  const storage = storageHarness({ redirect: "http://127.0.0.1/private" });
  await assert.rejects(() => storage.storeSupplierVideo(validTransferInput()), /download host/i);
  assert.equal(storage.uploadCount, 0);
});
```

- [ ] **Step 2: Run and verify RED**

Run: `node --test test/cos-video-storage.test.js`  
Expected: FAIL because COS storage adapter does not exist.

- [ ] **Step 3: Implement secure streaming transfer**

Require HTTPS, a configured supplier-host allowlist, at most three redirects, connection/total timeouts, and a configured maximum byte count. Stream to a random file below `DATA_DIR/tmp/video-transfer`; reject non-MP4 magic, MIME mismatch, invalid duration, and hash mismatch. Upload using the stable object key, set SHA-256 metadata, then HEAD-check length and metadata. Always remove temporary files in `finally`.

Add config fields for COS credential presence, bucket, region, 600-second signed URLs, maximum bytes, and supplier hostname allowlist. Do not put credential values into returned config/status objects.

- [ ] **Step 4: Integrate `TRANSFERRING` recovery**

When Seedance returns success, keep the temporary URL only in the active worker's memory. Recovery re-queries the stored `providerTaskId` to obtain a fresh supplier result; it never persists the temporary URL or its query string. Before download, check whether the deterministic COS object and matching asset already exist. If upload succeeded but the asset transaction failed, HEAD and reuse the object without calling Seedance or uploading again.

- [ ] **Step 5: Verify GREEN**

Run: `node --test test/cos-video-storage.test.js test/video-generation-jobs.test.js`  
Expected: PASS for upload, deduplication, restart recovery, temp cleanup, SSRF, redirects, oversized files, wrong magic/MIME, invalid duration, HEAD mismatch, and secret/path redaction.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json server/cosVideoStorage.js server/config.js server/videoGenerationJobs.js test/cos-video-storage.test.js test/video-generation-jobs.test.js
git commit -m "feat: persist generated videos in Tencent COS"
```

---

### Task 5: Shot APIs, Playback Authorization, and Frontend Controls

**Files:**
- Create: `test/m3-video-api.test.js`
- Modify: `server/routes/storyboardRoutes.js`
- Modify: `server/index.js`
- Modify: `src/views/storyboards.js`
- Modify: `src/views/projectAiConfig.js`
- Modify: `src/views/workflows.js`
- Modify: `test/frontend-contract.test.js`

**Interfaces:**
- `POST /api/projects/:projectId/video-projects/:videoProjectId/shots/:shotId/video-tasks` queues the current shot version.
- `GET .../video-tasks/:taskId` returns a closed task DTO.
- `POST .../video-tasks/:taskId/cancel` requests cancellation.
- `POST .../shots/:shotId/video-tasks/regenerate` creates a new shot version/task under exact concurrency tokens.
- `GET /api/projects/:projectId/video-assets/:assetId/playback` returns `{ url, expiresAt }` after live authorization.

- [ ] **Step 1: Write failing authenticated API tests**

```js
test("only an account operator can queue the current AI-video shot", async () => {
  assert.equal((await queueAs(readerToken)).status, 403);
  assert.equal((await queueAs(operatorToken)).status, 202);
  assert.equal(providerCreates, 0, "HTTP request only queues; worker performs provider call");
});

test("playback signing revalidates access and returns no storage identity", async () => {
  const response = await requestPlayback(operatorToken, "asset-a");
  assert.equal(response.status, 200);
  assert.match(response.body.url, /^https:\/\//);
  assert.equal(JSON.stringify(response.body).includes("Secret"), false);
  assert.equal(JSON.stringify(response.body).includes("objectKey"), false);
  revokeMembership();
  assert.equal((await requestPlayback(operatorToken, "asset-a")).status, 403);
});
```

- [ ] **Step 2: Run and verify RED**

Run: `node --test test/m3-video-api.test.js test/frontend-contract.test.js`  
Expected: FAIL because video task routes and controls are missing.

- [ ] **Step 3: Implement routes and closed DTOs**

Require live project membership, platform-account operation authority, exact storyboard revision, and exact current shot version for writes. DTO fields are limited to controlled IDs, normalized status, model display name, bounded progress, safe error, timestamps, and `resultAssetId`; supplier task ID, temporary URL, object key, hashes, leases, and raw errors remain server-only.

- [ ] **Step 4: Implement frontend controls**

Show Seedance model, status, safe progress, generate/cancel/retry/view controls per shot. Disable writes for stale storyboard versions, non-operators, missing Seedance model, unauthorized character/assets, or an active task. Fetch playback URL only on explicit view and do not cache it in global state or local storage.

- [ ] **Step 5: Verify GREEN**

Run: `node --test test/m3-video-api.test.js test/frontend-contract.test.js test/m3-api.test.js`  
Expected: PASS for authorization, concurrency, single-flight, cancellation, regeneration, expiry, stale access, XSS-safe rendering, and DTO redaction.

- [ ] **Step 6: Commit**

```bash
git add server/routes/storyboardRoutes.js server/index.js src/views/storyboards.js src/views/projectAiConfig.js src/views/workflows.js test/m3-video-api.test.js test/frontend-contract.test.js test/m3-api.test.js
git commit -m "feat: manage Seedance shots from storyboard UI"
```

---

### Task 6: COS Deletion and Durable Cleanup

**Files:**
- Modify: `server/projectDeletion.js`
- Modify: `server/db.js`
- Modify: `server/index.js`
- Modify: `test/project-deletion.test.js`
- Modify: `test/cos-video-storage.test.js`

**Interfaces:**
- Produces: `stageCosAssetCleanup(db, assets, reason): CosCleanupTask[]`.
- Produces: `retryPendingCosCleanups({ storage, now, limit }): Promise<CleanupSummary>`.
- Cleanup summary is `{ attempted, deleted, retried, exhausted }`.

- [ ] **Step 1: Write failing deletion tests**

```js
test("project deletion persists COS retry evidence when object deletion fails", async () => {
  const seed = fixtureProjectWithGeneratedCosAsset();
  await deleteProject(seed, { deleteObject: async () => { throw new Error("temporary COS failure"); } });
  assert.equal(seed.db.projects.some((project) => project.id === seed.projectId), false);
  assert.equal(seed.db.cosCleanupTasks.length, 1);
  assert.equal(seed.db.cosCleanupTasks[0].status, "RETRY_PENDING");
  assert.equal(JSON.stringify(seed.db.cosCleanupTasks).includes("Secret"), false);
});
```

- [ ] **Step 2: Run and verify RED**

Run: `node --test test/project-deletion.test.js test/cos-video-storage.test.js`  
Expected: FAIL because COS assets are not staged for durable deletion.

- [ ] **Step 3: Implement bounded durable cleanup**

Collect generated assets by project/video/storyboard/shot/version ownership before deleting domain rows. Persist only bucket, region, object key, asset ID, attempt count, next attempt, status, and safe error code. Retry with bounded backoff; after the configured ceiling mark `MANUAL_REQUIRED` and retain evidence. Never report the cleanup complete while an object deletion failed.

- [ ] **Step 4: Verify GREEN**

Run: `node --test test/project-deletion.test.js test/cos-video-storage.test.js`  
Expected: PASS for success, temporary failure/retry, missing object idempotency, ownership ambiguity fail-closed, and exhausted/manual paths.

- [ ] **Step 5: Commit**

```bash
git add server/projectDeletion.js server/db.js server/index.js test/project-deletion.test.js test/cos-video-storage.test.js
git commit -m "feat: clean generated COS assets durably"
```

---

### Task 7: End-to-End Seedance/COS Smoke and Operations Documentation

**Files:**
- Create: `test/seedance-production-smoke.test.js`
- Create: `docs/SEEDANCE_COS_OPERATIONS.md`
- Modify: `server/smoke-test.js`
- Modify: `docs/PHASE6_DELIVERY.md`
- Modify: `.env.example`

**Interfaces:**
- Produces one isolated smoke covering Mock-free routing, one AI-video shot, Seedance asynchronous completion, COS transfer, playback authorization, and cleanup.

- [ ] **Step 1: Write the failing isolated smoke**

```js
test("Mock-free workflow persists one Seedance shot to private COS", async () => {
  const result = await runIsolatedSeedanceCosSmoke();
  assert.deepEqual(result, {
    productionMockModels: 0,
    seedanceCreates: 1,
    cosObjects: 1,
    currentShotAssets: 1,
    unauthorizedPlaybackStatus: 403,
    temporaryFiles: 0,
    leakedChildren: 0
  });
});
```

- [ ] **Step 2: Run and verify RED**

Run: `node --test test/seedance-production-smoke.test.js`  
Expected: FAIL until all earlier task boundaries are wired together.

- [ ] **Step 3: Complete smoke wiring and write exact runbook**

Document required variables, CAM least-privilege policy scope, private Bucket requirement, incomplete multipart lifecycle rule, migration double-run, backup/restore, task inspection, retry/manual recovery, signed playback checks, and rollback behavior for already-submitted Seedance tasks. Examples print only booleans, counts, safe IDs, and statuses.

- [ ] **Step 4: Run focused and full verification**

Run:

```bash
node --test test/production-model-migration.test.js test/seedance-provider.test.js test/video-generation-jobs.test.js test/cos-video-storage.test.js test/m3-video-api.test.js test/project-deletion.test.js test/seedance-production-smoke.test.js
npm test
npm run check
node server/smoke-test.js
git diff --check
```

Expected: all tests pass; smoke reports one provider creation, one COS object, zero Mock production models, zero temporary files, and zero leaked child processes.

- [ ] **Step 5: Commit**

```bash
git add test/seedance-production-smoke.test.js server/smoke-test.js docs/SEEDANCE_COS_OPERATIONS.md docs/PHASE6_DELIVERY.md .env.example
git commit -m "docs: complete Seedance COS operations delivery"
```

---

### Task 8: Independent Review, Production Migration, and Controlled Live Probe

**Files:**
- No new production source files expected.
- Review report: `.superpowers/sdd/2026-08-25-seedance-production-provider/final-review.md` (ignored, not committed).

**Interfaces:**
- Consumes every prior task and the operations runbook.
- Produces a reviewed commit range, an idempotent production migration, and one safely stored live video asset.

- [ ] **Step 1: Request an independent whole-branch review**

Reviewer must inspect model migration, authorization, asynchronous idempotency, restart recovery, supplier/COS secret boundaries, SSRF, stale shot protection, duplicate billing, signed playback, and deletion cleanup. A `NOT READY` finding blocks deployment.

- [ ] **Step 2: Re-run mandatory release gates on the reviewed tree**

Run:

```bash
npm test
npm run check
node server/smoke-test.js
git diff --check 83553f0..HEAD
git status --short
```

Expected: all pass and worktree is clean.

- [ ] **Step 3: Validate production configuration without printing values**

Report only booleans for `DOUBAO_API_KEY`, `DOUBAO_MODEL`, `DOUBAO_BASE_URL`, `SEEDANCE_API_KEY`, `SEEDANCE_MODEL_ID`, `SEEDANCE_BASE_URL`, `TENCENT_COS_SECRET_ID`, `TENCENT_COS_SECRET_KEY`, `TENCENT_COS_BUCKET`, and `TENCENT_COS_REGION`. Missing values block deployment.

- [ ] **Step 4: Back up and deploy**

Stop the service, create fixed-path application/data backups, deploy the reviewed archive, install locked dependencies, run syntax checks, and execute `server/migrate-production-models.js` twice against production data. The second run must report all zero counts before service start.

- [ ] **Step 5: Execute one controlled real probe**

Use a non-personal prompt, no reference media, minimum supported duration, platform-default ratio, and one shot. Verify one Seedance task, one private COS object, one generated asset, authorized playback success, unauthorized playback denial, no temporary URL in DB/log/API, and no residual local file. Delete the probe through the normal durable cleanup path and verify COS deletion.

- [ ] **Step 6: Push and open the PR**

```bash
git push github feature/m2-character-center
gh pr create --repo yudan23606-cyber/oprations --base main --head feature/m2-character-center --title "feat: generate storyboard shots with Seedance 2.0" --body-file docs/SEEDANCE_COS_OPERATIONS.md
```

If GitHub CLI lacks `public_repo`, report the exact compare URL and do not claim a PR was created.
