# M3 Short-Video Storyboard Production Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a 9:16 short-video planning pipeline that turns a topic and confirmed script into reviewed, versioned shots with authorized characters, routed visual types, recommended assets, and a stable `READY_FOR_VIDEO` handoff for M4.

**Architecture:** Add an independent storyboard domain beside workflows: `VideoProject -> ScriptVersion -> Storyboard -> Shot -> ShotVersion -> AssetCandidate`. Reuse M1 model routing and M2 character/asset authorization, but revalidate every account, character, grant, and asset in actual job handlers and again when producing the M4 manifest.

**Tech Stack:** Node.js CommonJS, native HTTP server, Node `node:test`, browser ES modules, JSON repository, existing job scheduler/model gateway, no new runtime dependencies.

## Global Constraints

- M3 supports only 9:16 short videos with target duration from 15 through 180 seconds.
- M3 does not call Seedance, generate image/video/audio bytes, run FFmpeg, or publish content.
- Scene, action, dialogue, camera, on-screen text, and generation prompts are dynamically derived from the current topic and script; no banking/interview/resume example becomes a default.
- A video project has exactly one active consumer platform account and one primary character.
- A shot may reference multiple characters, but every non-owner account use requires a current M2 grant, including same-project cross-account use.
- Every save, review, regeneration, rollback, asset lookup, job handler, and M4 handoff revalidates live account/character/grant state.
- M3 never edits M2 character prompts, visual identity, voice configuration, references, or grants.
- Shot and script versions are immutable; rollback creates a new monotonically increasing version.
- Asset discovery uses deterministic authorization filtering before AI ranking and stores controlled IDs only, never absolute paths or bytes.
- AI output is never persisted before schema, enum, duration, identifier, capability, and authorization validation.
- Account review policy is `manual` by default; `ai_auto` may continue only after an explicit AI pass, while reject/uncertain/failure routes to manual review.
- Workflow/model selection follows node override -> account -> project -> system precedence and always uses the consumer project/account.
- Existing M1/M2 workflows without M3 fields remain executable for one compatibility version.
- API keys, credentials, token-shaped values, absolute paths, uploaded bytes, raw provider errors, and unrestricted knowledge context never enter API responses, audit logs, review logs, or snapshots.
- No new runtime dependency is introduced.
- Every behavior change uses red-green-refactor and passes the complete regression suite.

---

### Task 0: Close M2 Release Preconditions Used by M3

**Files:**
- Modify: `server/characterSnapshot.js`
- Modify: `server/contentRevision.js`
- Modify: `server/projectDeletion.js`
- Modify: `server/characterReferences.js`
- Modify: `server/scheduler.js`
- Test: `test/workflow-character.test.js`
- Test: `test/project-deletion.test.js`
- Test: `test/character-references.test.js`

**Interfaces:**
- Consumes: current M2 access resolution, project deletion compensation tasks, workflow-linked content revision, scheduler tick, reference staging.
- Produces: `safeCharacterExecutionSnapshot(access)`, durable project/reference cleanup retry records, isolated scheduler job failures, and account-safe workflow revisions.

- [ ] **Step 1: Write failing residual-security tests**

Add focused tests that prove:

```js
assert.equal(snapshot.prompt, "safe prompt text");
assert.equal(JSON.stringify(snapshot).includes("sk-live"), false);
assert.equal(JSON.stringify(snapshot).includes("private/voice.wav"), false);
```

Also cover a workflow-linked revision with no character and an invalid/missing account, a project cleanup task persistence failure, a reference compensation deletion failure, and one invalid scheduled workflow among two valid schedules.

- [ ] **Step 2: Run the residual tests RED**

Run:

```powershell
node --test test/workflow-character.test.js test/project-deletion.test.js test/character-references.test.js
```

Expected: failures reproduce the five open M2 final-review findings.

- [ ] **Step 3: Implement closed snapshot and revision boundaries**

Make snapshot construction field-allowlisted and recursively redact credential values, not only credential-shaped keys. For workflow-linked revisions, resolve the workflow's single live account before any model call and invoke the workflow node exactly once per revision stage; reject mismatch before the invoker.

- [ ] **Step 4: Implement durable cleanup and scheduler isolation**

Project/reference cleanup failure must leave a persistent, bounded retry record before returning. A failure to persist that record must not silently report success. Scheduler processing must catch each schedule/job independently:

```js
for (const schedule of dueSchedules) {
  try {
    await processSchedule(schedule);
  } catch (error) {
    recordSanitizedScheduleFailure(schedule.id, error);
  }
}
```

- [ ] **Step 5: Verify and commit**

Run the focused tests, `npm.cmd test`, `npm.cmd run check`, isolated smoke, and `git diff --check`.

Commit:

```text
fix: close M2 prerequisites for storyboard production
```

### Task 1: Add M3 Collections, Review Policy, Video Projects, and Script Versions

**Files:**
- Create: `server/videoProjects.js`
- Create: `server/storyboardPolicy.js`
- Create: `test/video-projects.test.js`
- Modify: `server/db.js`
- Modify: `test/db-normalization.test.js`

**Interfaces:**
- Consumes: normalized projects, platform accounts, workflows, `resolveCharacterAccess`, `id(prefix)`.
- Produces: `createVideoProject(db, input, actor)`, `getVideoProject(db, projectId, id)`, `listVideoProjects(db, projectId, filters)`, `updateVideoProject(db, projectId, id, patch, expectedUpdatedAt, actor)`, `createScriptVersion(db, context, input, actor)`, `confirmScriptVersion(db, context, versionId, expectedCurrentVersionId, actor)`, `getStoryboardReviewPolicy(db, projectId, accountId)`, `updateStoryboardReviewPolicy(db, projectId, accountId, input, actor)`.

- [ ] **Step 1: Write failing collection-normalization tests**

Assert these arrays are added without replacing existing array identities:

```js
for (const key of [
  "videoProjects",
  "scriptVersions",
  "storyboards",
  "shots",
  "shotVersions",
  "assetCandidates",
  "storyboardReviews",
  "storyboardReviewPolicies"
]) assert.ok(Array.isArray(normalized[key]));
```

- [ ] **Step 2: Write failing project and policy tests**

Cover 9:16 enforcement, duration 15/180 inclusive and 14/181 rejection, exactly one active account, account/project/platform ownership, primary-character access, `manual` default, admin-only policy mutation, and review-policy snapshot creation.

- [ ] **Step 3: Run RED tests**

```powershell
node --test test/video-projects.test.js test/db-normalization.test.js
```

- [ ] **Step 4: Implement project lifecycle and immutable scripts**

Store topic/title as free task content, never inject example defaults. Accept only:

```js
const REVIEW_POLICIES = new Set(["manual", "ai_auto"]);
const VIDEO_STATUSES = new Set([
  "DRAFT", "SCRIPT_GENERATING", "SCRIPT_READY", "STORYBOARD_GENERATING",
  "STORYBOARD_REVIEW", "STORYBOARD_APPROVED", "ASSET_PLANNING",
  "ASSET_REVIEW", "READY_FOR_VIDEO", "FAILED", "CANCELLED",
  "AUTHORIZATION_REQUIRED"
]);
```

Script confirmation and rollback append a new immutable version or update only a current-version pointer with optimistic concurrency.

- [ ] **Step 5: Add project/account/character revalidation tests**

After creation, deactivate the account, revoke a grant, stop the character, or delete the consumer project and prove every mutation fails before changing arrays.

- [ ] **Step 6: Verify and commit**

Run focused/full tests, syntax and whitespace checks.

Commit:

```text
feat: add M3 video project and script domain
```

### Task 2: Build Storyboards, Versioned Shots, Multi-Character Bindings, and Router Validation

**Files:**
- Create: `server/storyboards.js`
- Create: `server/shotRouter.js`
- Create: `test/storyboards.test.js`

**Interfaces:**
- Consumes: Task 1 video project/current script, M2 `resolveCharacterAccess`, active consumer account.
- Produces: `createStoryboard(db, context, input, actor)`, `replaceGeneratedShots(db, context, input, actor)`, `createShot(db, context, input, actor)`, `createShotVersion(db, context, shotId, input, expectedCurrentVersionId, actor)`, `rollbackShotVersion(db, context, shotId, sourceVersionId, expectedCurrentVersionId, actor)`, `reorderShots(db, context, orderedShotIds, expectedRevision, actor)`, `deactivateShot(db, context, shotId, actor)`, `validateShotRoute(input, context)`.

- [ ] **Step 1: Write failing shot-schema and router tests**

Use all eight values:

```js
const VISUAL_TYPES = [
  "ai_video", "project_asset", "screen_recording", "image",
  "ui_demo", "text_animation", "chart", "avatar"
];
```

Reject guessed character IDs, duplicate characters, missing primary role where required, invalid camera enums, non-positive duration, product UI routed to AI video, exact text routed to an unsuitable generated visual, and charts without a consumer fact source.

- [ ] **Step 2: Run RED test**

```powershell
node --test test/storyboards.test.js
```

- [ ] **Step 3: Implement immutable shot lifecycle**

Persist stable `Shot` identity/current pointer separately from immutable `ShotVersion`. Rollback creates `version + 1` with `sourceVersionId`. Deactivation is non-destructive. Reorder changes only sequence and storyboard revision.

- [ ] **Step 4: Add multi-character and authorization tests**

Cover owned primary character, same-project granted peer, cross-project grant, allowed-account restriction, expiry/revocation after queue, and one invalid supporting character causing only its shot to become `AUTHORIZATION_REQUIRED`.

- [ ] **Step 5: Implement material reconfirmation invalidation**

Any shot version change marks current asset confirmations `needs_reconfirmation` without deleting history.

- [ ] **Step 6: Verify and commit**

Run focused/full tests, check and diff.

Commit:

```text
feat: add versioned storyboards and shot routing
```

### Task 3: Add Structured AI Script, Storyboard, Prompt, Router, and Review Nodes

**Files:**
- Create: `server/storyboardAi.js`
- Create: `server/storyboardSchemas.js`
- Create: `test/storyboard-ai.test.js`
- Modify: `server/workflowAi.js`
- Modify: `server/modelGateway.js`

**Interfaces:**
- Consumes: M1 node model resolution/executor, Task 1/2 services, consumer knowledge/platform/account, M2 execution snapshots.
- Produces: `executeStoryboardNode(db, context, nodeType, input, invoker)`, `validateStoryboardOutput(nodeType, output, context)`, `composeStoryboardPrompt(context)`.

- [ ] **Step 1: Write failing model-precedence and schema tests**

Cover node override -> account -> project -> system, primary retry/fallback, capability mismatch, malformed JSON repair once, unknown IDs, invalid visual types, duration mismatch, and model output containing forbidden path/token fields.

- [ ] **Step 2: Write dynamic-content isolation tests**

Use three fixtures, for example a restaurant menu launch, a fitness course, and a museum exhibition. Assert none receives banking/interview/resume content unless that text exists in its own topic, script, or knowledge.

- [ ] **Step 3: Run RED tests**

```powershell
node --test test/storyboard-ai.test.js
```

- [ ] **Step 4: Implement the six node types**

```js
const STORYBOARD_NODE_TYPES = new Set([
  "video_script", "storyboard_generate", "shot_prompt_generate",
  "shot_route", "asset_rank", "storyboard_review"
]);
```

Build system context only from consumer data and server-resolved role snapshots. Build user context from topic, confirmed script, current shot, and user instructions after removing project/knowledge/brand override keys.

- [ ] **Step 5: Implement strict output validation before transaction**

Validate JSON shape, enumerations, total duration tolerance, current allowed character IDs, safe candidate IDs, and model capability. The invoker output must remain outside database arrays until validation succeeds.

- [ ] **Step 6: Add runtime revocation tests**

Queue with valid access, revoke before every retry/fallback invocation, and assert zero later invoker calls and no partial storyboard write.

- [ ] **Step 7: Verify and commit**

Run storyboard/model/workflow focused tests and full regression.

Commit:

```text
feat: orchestrate structured storyboard AI nodes
```

### Task 4: Add Storyboard Jobs, State Transitions, and Account-Level Review Automation

**Files:**
- Create: `server/storyboardJobs.js`
- Create: `test/storyboard-jobs.test.js`
- Modify: `server/index.js`
- Modify: `server/scheduler.js`

**Interfaces:**
- Consumes: Tasks 1-3, existing job queue/scheduler.
- Produces: `queueStoryboardJob(db, context, type, input, actor)`, `processStoryboardJob(job, dependencies)`, allowed status transition table, idempotency keys for each node/version.

- [ ] **Step 1: Write failing transition/idempotency tests**

Assert illegal transitions fail with 409, repeated job delivery does not duplicate scripts/shots/reviews, and a failed shot does not erase successful shots.

- [ ] **Step 2: Run RED test**

```powershell
node --test test/storyboard-jobs.test.js
```

- [ ] **Step 3: Implement job types and handler-time revalidation**

Use:

```js
const JOB_TYPES = new Set([
  "video.script.generate", "video.storyboard.generate",
  "video.storyboard.review", "video.assets.plan", "video.shot.regenerate"
]);
```

Load a fresh database inside the handler, resolve the account and every character immediately before each model attempt, and persist one successful result per idempotency key.

- [ ] **Step 4: Implement manual and ai_auto policy behavior**

`manual` always stops at `STORYBOARD_REVIEW`. `ai_auto` continues only on exact `pass`; `reject`, `uncertain`, malformed output, timeout, or fallback exhaustion stays in review with a visible reason.

- [ ] **Step 5: Add scheduler isolation tests**

One invalid M3 job must not terminate the scheduler or prevent other due jobs. Queue-time validity must not substitute for handler-time validation.

- [ ] **Step 6: Verify and commit**

Run job/scheduler/workflow/full tests and checks.

Commit:

```text
feat: run M3 storyboard jobs and review policies
```

### Task 5: Add Authorized Asset Discovery, Ranking, Confirmation, and Requirement Sheets

**Files:**
- Create: `server/storyboardAssets.js`
- Create: `test/storyboard-assets.test.js`
- Modify: `server/storyboardAi.js`

**Interfaces:**
- Consumes: project asset records, account-scoped product/UI/recording assets, M2 `listCharacterReferences` through authorized service methods, Task 2 routes.
- Produces: `discoverAssetCandidates(db, context, shotId, now)`, `rankAssetCandidates(db, context, shotId, candidates, invoker)`, `confirmAssetCandidate(db, context, shotId, candidateId, expectedShotVersionId, actor)`, `createAssetRequirement(db, context, shotId, input)`.

- [ ] **Step 1: Write failing deterministic-filter tests**

Cover project isolation, owner-project ordinary assets exclusion, inactive/expired references, account restrictions, type/capability mismatch, 9:16 compatibility, and path/byte absence.

- [ ] **Step 2: Run RED test**

```powershell
node --test test/storyboard-assets.test.js
```

- [ ] **Step 3: Implement safe discovery DTOs**

Return only controlled IDs and metadata:

```js
{
  assetSource, assetId, assetVersion, assetType,
  compatibility: { aspectRatio, duration, resolution },
  authorizationSnapshot
}
```

- [ ] **Step 4: Implement AI ranking over the filtered set only**

Reject any model response that introduces an asset ID absent from the server candidate set. Store score and bounded reason only after validation.

- [ ] **Step 5: Implement confirmation and requirement sheets**

Confirmation requires the current shot version. If none is suitable, create a structured requirement for `ai_video`, `image`, `screen_recording`, `chart`, `avatar`, or another routed need without generating bytes.

- [ ] **Step 6: Add stale/revoked confirmation tests**

Change shot version or revoke role access after discovery and prove confirmation fails and old confirmation becomes `needs_reconfirmation`.

- [ ] **Step 7: Verify and commit**

Run focused/full/check/diff.

Commit:

```text
feat: recommend and confirm authorized shot assets
```

### Task 6: Expose M3 APIs, Permissions, Audits, and the M4 Manifest

**Files:**
- Create: `server/routes/storyboardRoutes.js`
- Create: `test/m3-api.test.js`
- Modify: `server/index.js`
- Modify: `server/permissions.js`

**Interfaces:**
- Consumes: Tasks 1-5 services, `canAccessProject`, project-admin checks, transaction, audit sanitization.
- Produces: all resources in design section 14 and `buildReadyForVideoManifest(db, context)`.

- [ ] **Step 1: Write failing endpoint/envelope tests**

Start the real temporary server and cover list/create/detail/PATCH, script generate/confirm, storyboard generate/read/review, shot create/PATCH/reorder/regenerate/rollback/version history, asset plan/list/confirm, policy GET/PATCH, finalize, and manifest retrieval. JSON responses use `{ item }`, `{ items }`, or `{ job }` consistently.

- [ ] **Step 2: Run RED test**

```powershell
node --test test/m3-api.test.js
```

- [ ] **Step 3: Implement project-first permission checks and closed DTOs**

Project members read; account operators edit drafts and confirm candidates; project admins change review policy, approve, and finalize. Granted character use never grants project-management authority.

- [ ] **Step 4: Write failing audit/security tests**

Assert mutation logs contain IDs/status/version/model identifiers only and exclude knowledge text, prompts containing credentials, absolute/relative storage paths, bytes, API keys, and provider error bodies.

- [ ] **Step 5: Implement READY_FOR_VIDEO invariant checks**

Reject finalize unless the confirmed script, approved storyboard, fixed active shot versions, duration tolerance, live character authorization, required asset confirmations/requirements, and zero blocking statuses all pass.

- [ ] **Step 6: Build immutable M4 manifest**

Return stable `videoProjectId`, `scriptVersionId`, `storyboardRevision`, `shotId`, `shotVersionId`, routed requirements, controlled asset IDs, and authorization verification time. Do not include database paths or assume M4 may skip revalidation.

- [ ] **Step 7: Verify and commit**

Run M3/M2/M1 APIs, full tests and checks.

Commit:

```text
feat: expose M3 storyboard and M4 handoff APIs
```

### Task 7: Add the Video Planning, Script, Timeline, Shot Version, Asset, and Review UI

**Files:**
- Create: `src/views/videoProjects.js`
- Create: `src/views/videoProjectDetail.js`
- Create: `src/views/storyboardTimeline.js`
- Create: `src/views/shotEditor.js`
- Create: `test/m3-frontend-contract.test.js`
- Modify: `src/store.js`
- Modify: `src/views/projectSpace.js`
- Modify: `src/styles.css`

**Interfaces:**
- Consumes: Task 6 APIs.
- Produces: project `video-planning` tab, creation wizard, script confirmation, timeline, shot editor/version history, character multi-select, candidate confirmation, review history, account policy editor.

- [ ] **Step 1: Write failing behavior tests**

Cover old tabs, exported render functions, 9:16/15-180 form constraints, account-first role loading, multi-character choices, manual/ai_auto labels, shot reorder/edit/regenerate/rollback, candidate confirmation, and no Seedance/render controls.

- [ ] **Step 2: Run RED test**

```powershell
node --test test/m3-frontend-contract.test.js
```

- [ ] **Step 3: Implement video project list and wizard**

Select project -> single account -> primary character -> topic -> duration. Auto-lock platform to the account platform and show names rather than raw IDs.

- [ ] **Step 4: Implement script and storyboard timeline**

Render current confirmed script, status, total duration, shot cards, visual type, characters, review and asset state. Dynamic content is escaped; no example defaults are prefilled.

- [ ] **Step 5: Implement shot editor and immutable history**

Support allowed character multi-select, editing, regeneration, rollback, non-destructive deactivation, drag/order controls, expected-version conflicts, and an explicit reload path.

- [ ] **Step 6: Implement asset and review panels**

Show safe candidate names/scores/reasons, confirm one or create a requirement sheet, and render manual/AI review history. Granted role consumers never see M2 mutation controls.

- [ ] **Step 7: Implement safe async state**

Add project/video/shot-scoped caches and in-flight maps. Force bypasses completed cache only, never the same-scope in-flight request. Session generation prevents old project/logout responses from writing into current state.

- [ ] **Step 8: Verify and commit**

Run frontend/full/check/diff.

Commit:

```text
feat: manage M3 video planning and storyboards
```

### Task 8: Integrate Workflows and Preserve Runtime Revalidation

**Files:**
- Modify: `src/views/workflows.js`
- Modify: `server/index.js`
- Modify: `server/workflowAi.js`
- Create: `test/m3-workflow.test.js`
- Modify: `test/m3-frontend-contract.test.js`

**Interfaces:**
- Consumes: selected workflow account/character/model config, Task 4 jobs, Task 6 video project APIs.
- Produces: workflow M3 settings and creation/run linkage through stable `videoProjectId`.

- [ ] **Step 1: Write failing workflow compatibility tests**

Cover old workflows, character workflows with one account/platform, new M3-enabled workflows, node-level model overrides for all six nodes, and rejected malformed platform/account/character relationships.

- [ ] **Step 2: Run RED test**

```powershell
node --test test/m3-workflow.test.js test/m3-frontend-contract.test.js
```

- [ ] **Step 3: Implement workflow M3 configuration**

Persist only stable IDs, review-mode override if stricter than the account policy, target duration, and node model configuration. Ignore client snapshots and regenerate display snapshots server-side.

- [ ] **Step 4: Integrate actual run handlers**

Manual run, scheduler run, and retrospective/revision paths load a fresh DB and validate account, platform, primary/supporting characters, current script/shot versions, and authorization before every M3 model call.

- [ ] **Step 5: Add queue-after-revocation tests**

Queue valid work, revoke account/role/grant or delete project before handler, then assert invoker zero, job blocked, and no partial versions/candidates/reviews.

- [ ] **Step 6: Verify and commit**

Run workflow/model/scheduler/frontend/full tests and checks.

Commit:

```text
feat: integrate storyboards with account workflows
```

### Task 9: Complete Migration, Isolated Smoke, Documentation, and Release Evidence

**Files:**
- Modify: `server/migrate.js`
- Modify: `server/smoke-test.js`
- Modify: `docs/BACKEND_MVP_GUIDE.md`
- Create: `docs/PHASE6_DELIVERY.md`
- Modify: `test/db-normalization.test.js`
- Modify: `test/deploy-env-contract.test.js`
- Create: `test/m3-smoke-lifecycle.test.js`

**Interfaces:**
- Consumes: all M3 services and APIs.
- Produces: repeatable M3 migration metrics/backups, isolated acceptance proof, operator runbook, rollback steps, and M4 contract documentation.

- [ ] **Step 1: Write failing pre-M3 migration tests**

Load a realistic M2 database, normalize twice, preserve M1/M2 data deep-equal, add M3 collections exactly once, and keep workflows without M3 fields unchanged. Preserve every older migration output field while adding M3 counts.

- [ ] **Step 2: Implement migration and backup metrics**

Add explicit fields such as:

```js
{
  createdStoryboardCollections,
  normalizedVideoProjects,
  repairedStoryboardPointers,
  backupPath
}
```

Back up before writing and report zero new mutations on rerun.

- [ ] **Step 3: Extend isolated smoke**

In a temporary `DATA_DIR`: create project/account/roles, configure AI nodes and review policy, generate and confirm a dynamic non-banking script, generate multi-role shots, review, route all eight types across fixtures, recommend/confirm assets, regenerate and roll back one shot, revoke then restore authorization, finalize, and verify a path-free `READY_FOR_VIDEO` manifest. Assert no video/provider/FFmpeg output exists.

- [ ] **Step 4: Add cleanup-failure lifecycle tests**

Initialization, server spawn, model failure, migration failure, and shutdown failure must still terminate children and remove temporary data or leave a durable bounded retry record.

- [ ] **Step 5: Document operations and boundaries**

Document payloads, permission matrix, statuses, review policies, node routing, version rules, asset recommendation, migration backup/rollback, JSON single-process limitation, security redaction, and the M4 revalidation contract.

- [ ] **Step 6: Run final verification**

```powershell
npm.cmd test
npm.cmd run check
node server/smoke-test.js
git diff --check
```

Also rerun migration in an isolated directory and assert all M1/M2/M3 mutation counters are zero on the second pass.

- [ ] **Step 7: Commit**

```text
docs: complete M3 storyboard production delivery
```

## Final Requirement Checklist

- [ ] M2 prerequisite findings are closed before M3 runtime publication.
- [ ] 9:16 and 15-180 second constraints are enforced front and back.
- [ ] Dynamic content is isolated across at least three industries.
- [ ] Script and shot versions are immutable with rollback-as-new-version.
- [ ] Multi-character access is revalidated on every critical boundary.
- [ ] All eight Shot Router types have deterministic validation.
- [ ] Asset filtering occurs before AI ranking and never leaks owner-project assets.
- [ ] Account-level manual/ai_auto review behavior is covered.
- [ ] Single-shot failures and regeneration do not overwrite other shots.
- [ ] M4 manifests use fixed versions and controlled IDs only.
- [ ] Legacy M1/M2 workflows and migration contracts remain intact.
- [ ] No M3 code calls Seedance, emits video bytes, or runs FFmpeg.
- [ ] Full tests, syntax, isolated smoke, migration rerun, and diff checks pass.

