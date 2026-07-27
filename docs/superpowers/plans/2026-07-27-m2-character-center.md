# M2 IP Character Center Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add account-owned, versioned IP characters with secured reference assets, cross-project/account grants, workflow prompt injection, and auditable usage.

**Architecture:** Add focused character, grant, reference, and prompt-composition services beside the existing M1 account/model services. Continue using the normalized JSON repository and JSON/base64 upload convention, while keeping file bytes in project-isolated asset directories. Resolve and snapshot the effective character immediately before every workflow model call, just as M1 resolves accounts and models at execution time.

**Tech Stack:** Node.js CommonJS, native HTTP server, Node `node:test`, browser ES modules, JSON persistence, filesystem asset storage, SHA-256.

## Global Constraints

- Every character has exactly one `ownerAccountId`; one platform account may own many characters.
- Cross-project use requires an active `CharacterGrant` for the consumer project and, when non-empty, the consumer account ID must appear in `allowedAccountIds`.
- Granted consumers can read/use but cannot edit, version, roll back, upload, revoke, or re-grant a character.
- Character grants never share project knowledge, ordinary project assets, account credentials, or owner-side AI configuration.
- Prompt versions are immutable; rollback creates a new monotonically increasing version.
- Workflow/model selection continues to use the consumer project's M1 precedence rules.
- Character, owner account, consumer account, and grant validity are rechecked inside actual job handlers before model invocation.
- Old workflows without `characterId` remain executable for one compatibility version.
- Files are stored only below `data/assets/projects/:projectId/characters/:characterId`; database and API responses never expose absolute paths or file contents.
- API keys, tokens, credentials, absolute paths, and uploaded bytes never enter audit or usage logs.
- No new runtime dependency is introduced in M2.
- Every behavior change uses red-green-refactor and passes the complete regression suite.

---

### Task 1: Normalize M2 Collections and Build Character/Prompt Version Domain Services

**Files:**
- Create: `server/characters.js`
- Create: `test/characters.test.js`
- Modify: `server/db.js`
- Modify: `test/db-normalization.test.js`

**Interfaces:**
- Consumes: `id(prefix)` and normalized `db.platformAccounts`.
- Produces: `listOwnedCharacters(db, projectId, accountId?)`, `getOwnedCharacter(db, projectId, characterId)`, `createCharacter(db, input, actor)`, `updateCharacter(db, projectId, characterId, patch, actor)`, `createPromptVersion(db, projectId, characterId, input, actor)`, `rollbackPromptVersion(db, projectId, characterId, sourceVersionId, expectedCurrentVersionId, actor)`.

- [ ] **Step 1: Write failing database normalization tests**

Add assertions that both default and legacy databases receive these arrays without replacing existing array identities:

```js
for (const key of [
  "characters",
  "characterPromptVersions",
  "characterReferences",
  "characterGrants",
  "characterUsageLogs"
]) {
  assert.ok(Array.isArray(normalized[key]), `${key} must be normalized`);
}
```

- [ ] **Step 2: Write failing character lifecycle tests**

Cover owner account/project validation, multiple characters per account, cross-project update rejection, non-destructive deactivation, and creation of Prompt V1:

```js
const character = createCharacter(db, {
  projectId: "p1",
  ownerAccountId: "a1",
  name: "阿杰",
  type: "真人IP",
  prompt: "你是阿杰。"
}, { id: "u1" });
assert.equal(character.ownerAccountId, "a1");
assert.equal(db.characterPromptVersions[0].version, 1);
assert.equal(character.currentPromptVersionId, db.characterPromptVersions[0].id);
```

- [ ] **Step 3: Run RED tests**

Run: `node --test test/characters.test.js test/db-normalization.test.js`

Expected: FAIL because M2 collections and `server/characters.js` do not exist.

- [ ] **Step 4: Implement character lifecycle and normalization**

Store structured `visualIdentity`, `voiceConfig`, `prohibitedExpressions`, and `knowledgeRules`; strip `id`, `projectId`, `ownerAccountId`, and version pointers from ordinary patches. Validate that owner account is active and belongs to `projectId`.

- [ ] **Step 5: Add failing immutable version and rollback tests**

Assert version numbers increment, old objects are unchanged, stale `expectedCurrentVersionId` throws an error with `statusCode = 409`, and rollback from V1 after V2 creates V3 with `sourceVersionId = v1.id`.

- [ ] **Step 6: Implement version creation and rollback**

Use one service operation to append the version and update `character.currentPromptVersionId`. Never update or delete an existing version object.

- [ ] **Step 7: Verify and commit**

Run:

```powershell
node --test test/characters.test.js test/db-normalization.test.js
npm.cmd test
npm.cmd run check
git diff --check
```

Commit:

```bash
git add server/characters.js server/db.js test/characters.test.js test/db-normalization.test.js
git commit -m "feat: add versioned account-owned characters"
```

### Task 2: Add Cross-Project Character Grants and Effective Character Resolution

**Files:**
- Create: `server/characterAccess.js`
- Create: `test/character-access.test.js`
- Modify: `server/characters.js`

**Interfaces:**
- Consumes: characters, prompt versions, platform accounts, projects, and grants.
- Produces: `createCharacterGrant(db, ownerProjectId, characterId, input, actor)`, `updateCharacterGrant(db, ownerProjectId, characterId, grantId, patch, actor)`, `listCharacterGrants(db, ownerProjectId, characterId)`, `listAvailableCharacters(db, consumerProjectId, consumerAccountId, now)`, `resolveCharacterAccess(db, context)`.
- `resolveCharacterAccess` returns `{ character, promptVersion, grant, ownerAccount, consumerAccount, source: "owned" | "granted" }`.

- [ ] **Step 1: Write failing grant creation tests**

Validate target project existence, every allowed account belonging to that project, owner-only mutation, and deduplication of `allowedAccountIds`.

```js
assert.throws(
  () => createCharacterGrant(db, "owner-project", character.id, {
    targetProjectId: "consumer-project",
    allowedAccountIds: ["account-from-third-project"]
  }, owner),
  /allowed account/i
);
```

- [ ] **Step 2: Run RED test**

Run: `node --test test/character-access.test.js`

Expected: FAIL because `server/characterAccess.js` is absent.

- [ ] **Step 3: Implement grant lifecycle**

Support `active`, `inactive`, and `revoked` status plus `startsAt`, `expiresAt`, `revokedAt`, and `revokedBy`. An empty `allowedAccountIds` means all active accounts in the target project.

- [ ] **Step 4: Write failing effective-access matrix tests**

Cover owned use, granted project use, explicit account restriction, wrong project, inactive owner/consumer account, inactive character, future grant, expired grant, and revoked grant.

- [ ] **Step 5: Implement effective resolution**

Set invalid-use errors to `statusCode = 400`; use not-found semantics when the character is outside the consumer's visible scope. Do not return owner project knowledge or AI configuration.

- [ ] **Step 6: Verify and commit**

Run focused tests, `npm.cmd test`, `npm.cmd run check`, and `git diff --check`.

Commit:

```bash
git add server/characterAccess.js server/characters.js test/character-access.test.js
git commit -m "feat: authorize characters across projects and accounts"
```

### Task 3: Store and Serve Secured Character Reference Assets

**Files:**
- Create: `server/characterReferences.js`
- Create: `test/character-references.test.js`
- Modify: `server/config.js`
- Modify: `deploy/operation.env.example`

**Interfaces:**
- Consumes: `resolveCharacterAccess`, `config.dataDir`, JSON `{ filename, mimeType, referenceType, contentBase64 }`.
- Produces: `saveCharacterReference(db, context, input, actor)`, `listCharacterReferences(db, context)`, `deactivateCharacterReference(db, context, referenceId, actor)`, `readCharacterReference(db, context, referenceId)`, `characterReferenceRoot(projectId, characterId)`.

- [ ] **Step 1: Write failing path and upload validation tests**

Use an isolated `DATA_DIR`. Cover allowed PNG/JPEG/WebP/MP4/WebM, 10 MB image limit, 100 MB video limit, invalid MIME/extension pairs, path traversal filenames, and maximum 20 active references.

- [ ] **Step 2: Run RED test**

Run: `node --test test/character-references.test.js`

Expected: FAIL because the reference service is absent.

- [ ] **Step 3: Implement safe storage**

Decode base64, derive the extension from the validated MIME type rather than the user filename, compute SHA-256, and write below:

```text
<dataDir>/assets/projects/<projectId>/characters/<characterId>/<referenceId>.<ext>
```

Persist only the slash-normalized relative path and metadata.

- [ ] **Step 4: Add failing duplicate and authorization tests**

Assert same-character hash reuse does not create a second file, owner can deactivate, granted consumers can list/read active references, and granted consumers cannot upload/deactivate.

- [ ] **Step 5: Implement authorized read and non-destructive removal**

Return `{ reference, buffer }` internally. Verify the resolved absolute path remains inside the exact character root before reading.

- [ ] **Step 6: Verify and commit**

Run focused/full tests, syntax and diff checks. Confirm temporary directories are removed.

Commit:

```bash
git add server/characterReferences.js server/config.js deploy/operation.env.example test/character-references.test.js
git commit -m "feat: secure character reference assets"
```

### Task 4: Expose Character, Version, Grant, Reference, and Usage APIs

**Files:**
- Create: `server/routes/characterRoutes.js`
- Create: `test/m2-api.test.js`
- Modify: `server/index.js`
- Modify: `server/permissions.js`

**Interfaces:**
- Consumes: Tasks 1-3 services, `canAccessProject`, `transaction`, `auditLog`, and `sanitizeSensitive`.
- Produces: all M2 REST endpoints defined in the design, using `{ items }` and `{ item }` response envelopes.

- [ ] **Step 1: Write failing API contract tests**

Start the real server with a temporary database and assert the character list/create/detail, prompt version, rollback, grant, available-character, reference metadata/content, and usage endpoints return 404 before integration.

- [ ] **Step 2: Run RED test**

Run: `node --test test/m2-api.test.js`

Expected: new endpoints return 404.

- [ ] **Step 3: Implement route module and dispatcher integration**

Project access must be checked before character lookup. Owner mutations require project-admin authority; granted reads require effective grant resolution. Reference content must set validated `Content-Type`, `Content-Length`, and `Content-Disposition: inline` without exposing the path.

- [ ] **Step 4: Add failing permission and audit tests**

Cover owner admin, ordinary owner-project member, granted project member, unrelated project, revoked access, and prohibited re-grant. Verify mutation audits contain IDs/status only and exclude prompt text, base64, absolute paths, voice credentials, and token-shaped keys.

- [ ] **Step 5: Implement sanitized audit events and stable errors**

Use actions `character.create`, `character.update`, `character.prompt.version`, `character.prompt.rollback`, `character.reference.create`, `character.reference.deactivate`, `character.grant.create`, and `character.grant.update`.

- [ ] **Step 6: Verify and commit**

Run M2 API tests, all M1 API tests, full suite, syntax and diff checks.

Commit:

```bash
git add server/routes/characterRoutes.js server/index.js server/permissions.js test/m2-api.test.js
git commit -m "feat: expose M2 character APIs"
```

### Task 5: Inject Effective Character Prompts and Persist Usage Snapshots

**Files:**
- Create: `server/characterPrompt.js`
- Create: `test/workflow-character.test.js`
- Modify: `server/workflowAi.js`
- Modify: `server/index.js`

**Interfaces:**
- Consumes: `resolveCharacterAccess`, M1 `resolveWorkflowAccounts`, `executeWorkflowNode`, and workflow `characterId`.
- Produces: `composeCharacterContext({ knowledgeContext, platformRules, character, promptVersion, brandRules, task, outputFormat })`, `validateWorkflowExecutionCharacter(db, workflow, accountId, now)`, character-aware `executeWorkflowNode`, and appended `characterUsageLogs`.

- [ ] **Step 1: Write failing prompt-order and isolation tests**

Assert the composed system context is ordered exactly:

```text
knowledge -> platform -> character prompt -> prohibited expressions -> brand -> task -> output format
```

For a granted character, assert knowledge and brand rules come from the consumer project fixture, not the owner project.

- [ ] **Step 2: Run RED test**

Run: `node --test test/workflow-character.test.js`

Expected: composer and workflow character validator are absent.

- [ ] **Step 3: Implement prompt composition and workflow persistence**

Accept `characterId` only with exactly one selected consumer `platformAccountId`. Save `characterId` plus a display snapshot containing character name, owner account ID, and current prompt version ID; never accept a client-provided prompt snapshot.

- [ ] **Step 4: Add failing runtime revocation tests**

Cover manual queue, scheduler-created `workflow.run`, and `retro.run` after character/grant/account revocation between queue and handler. Assert the model invoker is not called.

- [ ] **Step 5: Implement handler-time validation and usage logs**

Resolve the current character version immediately before each character-aware model call. Append one usage record per successful invocation with owner/consumer IDs, grant ID, node context, and sanitized role snapshot. Persist the usage record atomically with the workflow result where practical.

- [ ] **Step 6: Add old-workflow compatibility tests**

Workflows without `characterId` continue through the existing M1 path and do not create character usage logs.

- [ ] **Step 7: Verify and commit**

Run workflow character, workflow AI, model executor/resolver, full suite, syntax and diff checks.

Commit:

```bash
git add server/characterPrompt.js server/workflowAi.js server/index.js test/workflow-character.test.js
git commit -m "feat: apply characters to workflow execution"
```

### Task 6: Add the Project Character Center UI

**Files:**
- Create: `src/views/projectCharacters.js`
- Create: `src/views/characterDetail.js`
- Create: `test/m2-frontend-contract.test.js`
- Modify: `src/views/projectSpace.js`
- Modify: `src/store.js`
- Modify: `src/styles.css`

**Interfaces:**
- Consumes: M2 character/version/reference/grant/usage APIs.
- Produces: project `characters` tab; owned, granted-in, and granted-out lists; owner editor; version history/rollback; reference upload; grant management; read-only granted view.

- [ ] **Step 1: Write failing static and behavior contract tests**

Assert both view modules export render functions, required endpoint strings exist, old project tabs remain, no physical character DELETE action exists, granted view omits mutation controls, and project switching reloads scoped character data.

- [ ] **Step 2: Run RED test**

Run: `node --test test/m2-frontend-contract.test.js`

Expected: view modules and tab are absent.

- [ ] **Step 3: Implement project character lists**

Render owner account, status, current version, reference count, grant count, and usage count. Provide create/edit/deactivate for owned characters and read-only cards for granted characters.

- [ ] **Step 4: Implement detail panels**

Use separate panels for basics, Prompt/version history, visual identity, voice, references, grants, and usage. Upload references through `FileReader.readAsDataURL`, strip the data URL prefix, and submit JSON base64 to match the server convention.

- [ ] **Step 5: Implement safe loading and project switching**

Extend store state with `charactersByProject`, `availableCharactersByProject`, `characterDetails`, and in-flight request maps. Deduplicate same-project loads and reload on project changes.

- [ ] **Step 6: Verify and commit**

Run frontend/full tests, syntax and diff checks.

Commit:

```bash
git add src/views/projectCharacters.js src/views/characterDetail.js src/views/projectSpace.js src/store.js src/styles.css test/m2-frontend-contract.test.js
git commit -m "feat: manage IP characters in project space"
```

### Task 7: Add Character Selection to Workflow Editing

**Files:**
- Modify: `src/views/workflows.js`
- Modify: `src/store.js`
- Modify: `server/index.js`
- Modify: `test/workflow-character.test.js`
- Modify: `test/m2-frontend-contract.test.js`

**Interfaces:**
- Consumes: selected `platformAccountIds`, `/available-characters`, and server character validation.
- Produces: stable `characterId` workflow field and a server-generated compatibility display snapshot.

- [ ] **Step 1: Write failing account-first selection tests**

Assert the UI disables the character selector until exactly one account is selected, filters characters to the selected account, includes valid grants, excludes inactive/expired/revoked records, and serializes only `characterId`.

- [ ] **Step 2: Run RED tests**

Run: `node --test test/m2-frontend-contract.test.js test/workflow-character.test.js`

Expected: workflow UI and server workflow persistence lack `characterId` handling.

- [ ] **Step 3: Implement account-to-character loading**

When account selection changes, request:

```text
GET /api/projects/:projectId/available-characters?accountId=:accountId
```

Clear a selected character that is no longer in the returned set.

- [ ] **Step 4: Implement create/PATCH validation**

Resolve the selected account first, then effective character access. Persist:

```js
{
  characterId,
  characterSnapshot: {
    name,
    ownerAccountId,
    promptVersionId
  }
}
```

Ignore any client-supplied `characterSnapshot`.

- [ ] **Step 5: Verify and commit**

Run focused workflow/frontend/API tests, full suite, syntax and diff checks.

Commit:

```bash
git add src/views/workflows.js src/store.js server/index.js test/workflow-character.test.js test/m2-frontend-contract.test.js
git commit -m "feat: select characters in workflows"
```

### Task 8: Complete Migration, Smoke Flow, Security Regression, and Documentation

**Files:**
- Modify: `server/migrate.js`
- Modify: `server/smoke-test.js`
- Modify: `docs/BACKEND_MVP_GUIDE.md`
- Create: `docs/PHASE5_DELIVERY.md`
- Modify: `deploy/operation.env.example`
- Modify: `test/db-normalization.test.js`
- Modify: `test/deploy-env-contract.test.js`

**Interfaces:**
- Consumes: all M2 services and APIs.
- Produces: repeatable M2 collection migration, complete smoke proof, operator documentation, rollback instructions, and release evidence.

- [ ] **Step 1: Write failing pre-M2 migration regression**

Load a realistic M1 database, normalize twice, and assert all M1 data remains deep-equal while M2 arrays are added exactly once. Existing workflows must remain unchanged when they have no character fields.

- [ ] **Step 2: Implement migration counts and backup reporting**

Extend migration output with:

```js
{
  createdCharacterCollections,
  normalizedCharacters,
  repairedPromptPointers,
  backupPath
}
```

Back up before writing and make reruns report zero additional mutations.

- [ ] **Step 3: Extend isolated smoke flow**

In a temporary `DATA_DIR`, execute the acceptance scenario: create owner/consumer projects and accounts, create role V1/V2, upload a reference, grant two accounts, run a consumer workflow, verify V2 usage snapshot and no secrets/paths, revoke grant, reject new execution, and roll back V1 into V3.

- [ ] **Step 4: Document operations and security**

Document payloads, permission matrix, prompt version semantics, file limits, grant expiry/revocation, workflow compatibility, migration backup/rollback, environment variables, JSON single-process limit, and the M3/M4 integration boundary.

- [ ] **Step 5: Run final verification**

Run:

```powershell
npm.cmd test
npm.cmd run check
node server/smoke-test.js
git diff --check
```

Expected: all tests pass, syntax exits 0, isolated smoke exits 0, migration rerun reports no new mutations, and no whitespace errors exist.

- [ ] **Step 6: Complete the requirement checklist**

Confirm automated coverage for ownership, multiple roles/account, immutable versions, rollback, project/account grants, expiry/revocation, reference security, workflow selection, prompt order, runtime revalidation, usage snapshots, legacy workflows, secret/path redaction, migration, and UI permissions.

- [ ] **Step 7: Commit**

```bash
git add server/migrate.js server/smoke-test.js docs/BACKEND_MVP_GUIDE.md docs/PHASE5_DELIVERY.md deploy/operation.env.example test/db-normalization.test.js test/deploy-env-contract.test.js
git commit -m "docs: complete M2 character center delivery"
```
