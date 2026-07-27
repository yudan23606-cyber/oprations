# M1 Account AI Orchestration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build reusable project platform accounts and real project/account/workflow-node AI model inheritance with auditable execution.

**Architecture:** Add focused domain modules beside the existing monolithic HTTP entrypoint, retain the JSON repository for this milestone, and expose stable API contracts that can later move to PostgreSQL. Resolve effective model configuration before every model call and record the actual attempt rather than treating the front-end selector as metadata.

**Tech Stack:** Node.js CommonJS, Node built-in `node:test`, native HTTP server, browser ES modules, JSON persistence.

## Global Constraints

- Preserve existing project, workflow, content, review, and deployment behavior.
- API keys remain server-side environment variables and never enter API responses or execution logs.
- Model precedence is node override > account default > project default > system route > compatible enabled model.
- Explicit invalid model selections fail visibly; they never silently fall back to Mock.
- Existing `workflow.platformAccounts` remains readable for one compatibility version.
- No new runtime or test dependency is introduced in M1.
- Every behavior change follows red-green-refactor and must pass the full regression suite.

---

### Task 1: Establish the Node Test Harness and Database Normalization Contract

**Files:**
- Create: `test/helpers/temp-db.js`
- Create: `test/db-normalization.test.js`
- Modify: `package.json`
- Modify: `server/db.js`

**Interfaces:**
- Consumes: `normalizeDatabase(db)` and existing JSON database shape.
- Produces: exported `normalizeDatabase(db)`, `npm test`, and normalized collections `platformAccounts`, `projectAiConfigs`, `accountAiConfigs`, `aiExecutionLogs`.

- [ ] **Step 1: Write the failing normalization test**

```js
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeDatabase } = require("../server/db");

test("normalizes M1 collections without replacing existing arrays", () => {
  const accounts = [{ id: "account_1" }];
  const db = normalizeDatabase({ projects: [], workflows: [], platformAccounts: accounts });
  assert.equal(db.platformAccounts, accounts);
  assert.deepEqual(db.projectAiConfigs, []);
  assert.deepEqual(db.accountAiConfigs, []);
  assert.deepEqual(db.aiExecutionLogs, []);
});
```

- [ ] **Step 2: Run the test and verify the expected failure**

Run: `node --test test/db-normalization.test.js`

Expected: FAIL because `normalizeDatabase` is not exported or the M1 collections are absent.

- [ ] **Step 3: Export normalization and add collection defaults**

Add the four arrays in `defaultDatabase()` and `normalizeDatabase()`, return the normalized database, and export `normalizeDatabase` without changing current persistence behavior.

- [ ] **Step 4: Add portable scripts**

```json
{
  "scripts": {
    "test": "node --test test/*.test.js",
    "check": "node server/check-syntax.js"
  }
}
```

Create `server/check-syntax.js` only if needed to replace the current Unix-only loop; it must check `src/*.js`, `src/views/*.js`, and `server/*.js` using `node --check`.

- [ ] **Step 5: Run Task 1 verification**

Run: `node --test test/db-normalization.test.js`

Expected: 1 test passes.

- [ ] **Step 6: Commit**

```bash
git add package.json server/db.js server/check-syntax.js test/helpers/temp-db.js test/db-normalization.test.js
git commit -m "test: establish M1 database contracts"
```

### Task 2: Add Platform Account Domain Service and Legacy Migration

**Files:**
- Create: `server/platformAccounts.js`
- Create: `test/platform-accounts.test.js`
- Modify: `server/db.js`

**Interfaces:**
- Consumes: normalized `db.platformAccounts`, `db.workflows`, and `id(prefix)`.
- Produces: `listPlatformAccounts(db, projectId)`, `createPlatformAccount(db, input)`, `updatePlatformAccount(db, projectId, accountId, patch)`, `migrateLegacyPlatformAccounts(db)`.

- [ ] **Step 1: Write failing account lifecycle tests**

```js
test("creates project-owned accounts and prevents cross-project updates", () => {
  const db = { platformAccounts: [] };
  const account = createPlatformAccount(db, {
    projectId: "project_a", platform: "抖音", accountName: "银行求职号"
  });
  assert.equal(account.projectId, "project_a");
  assert.throws(
    () => updatePlatformAccount(db, "project_b", account.id, { accountName: "越权" }),
    /not found/i
  );
});

test("deactivates referenced accounts instead of removing them", () => {
  const db = { platformAccounts: [{ id: "a1", projectId: "p1", status: "启用" }] };
  const account = updatePlatformAccount(db, "p1", "a1", { status: "停用" });
  assert.equal(account.status, "停用");
  assert.equal(db.platformAccounts.length, 1);
});
```

- [ ] **Step 2: Run tests and verify failure**

Run: `node --test test/platform-accounts.test.js`

Expected: FAIL because `server/platformAccounts.js` does not exist.

- [ ] **Step 3: Implement lifecycle functions**

Validate `projectId`, `platform`, and `accountName`; default `contentTypes` to an array, `authStatus` to `未授权`, `publishMode` to `人工发布`, and `status` to `启用`. Update only accounts whose `projectId` matches.

- [ ] **Step 4: Write failing idempotent migration test**

```js
test("migrates embedded workflow accounts once and backfills accountId", () => {
  const db = {
    platformAccounts: [],
    workflows: [{
      projectId: "p1",
      platformAccounts: [{ platform: "抖音", accountName: "账号A", contentType: "短视频" }]
    }]
  };
  migrateLegacyPlatformAccounts(db);
  migrateLegacyPlatformAccounts(db);
  assert.equal(db.platformAccounts.length, 1);
  assert.equal(db.workflows[0].platformAccounts[0].accountId, db.platformAccounts[0].id);
});
```

- [ ] **Step 5: Implement migration and invoke it from normalization**

Deduplicate by exact tuple `projectId`, `platform`, normalized `accountName`; preserve embedded fields and write `accountId`. Running normalization repeatedly must not create more accounts.

- [ ] **Step 6: Run Task 2 tests**

Run: `node --test test/platform-accounts.test.js test/db-normalization.test.js`

Expected: all tests pass.

- [ ] **Step 7: Commit**

```bash
git add server/platformAccounts.js server/db.js test/platform-accounts.test.js
git commit -m "feat: add reusable platform accounts"
```

### Task 3: Build the AI Model Catalog and Effective Configuration Resolver

**Files:**
- Create: `server/ai/modelCatalog.js`
- Create: `server/ai/modelResolver.js`
- Create: `test/model-resolver.test.js`
- Modify: `server/db.js`

**Interfaces:**
- Consumes: `db.aiModels`, `db.projectAiConfigs`, `db.accountAiConfigs`, `db.modelRoutes`, and node config.
- Produces: `listCompatibleModels(db, capability)`, `validateModelSelection(db, modelId, capability)`, `resolveModelConfig(db, context)`.

- [ ] **Step 1: Write failing precedence tests**

```js
test("resolves node then account then project then system model", () => {
  const db = fixtureDb();
  assert.equal(resolveModelConfig(db, context({ nodeModel: "node" })).primaryModel.id, "node");
  assert.equal(resolveModelConfig(db, context({ accountModel: "account" })).primaryModel.id, "account");
  assert.equal(resolveModelConfig(db, context({ projectModel: "project" })).primaryModel.id, "project");
  assert.equal(resolveModelConfig(db, context({})).primaryModel.id, "system");
});
```

- [ ] **Step 2: Run and verify failure**

Run: `node --test test/model-resolver.test.js`

Expected: FAIL because the resolver module does not exist.

- [ ] **Step 3: Implement catalog normalization and resolver**

The return contract is:

```js
{
  primaryModel,
  fallbackModel: null,
  source: "node" | "account" | "project" | "system-route" | "system-compatible",
  parameters: { temperature: 0.7, maxTokens: 2000, timeoutMs: 60000, retryCount: 1 }
}
```

- [ ] **Step 4: Write failing validation tests**

Cover disabled models, missing model IDs, mismatched capability, invalid fallback, and the rule that explicit invalid selections throw instead of choosing Mock.

- [ ] **Step 5: Implement validation and fallback resolution**

`validateModelSelection` throws errors naming the invalid model and required capability. A fallback must be enabled and capability-compatible.

- [ ] **Step 6: Run Task 3 tests**

Run: `node --test test/model-resolver.test.js`

Expected: all precedence and validation tests pass.

- [ ] **Step 7: Commit**

```bash
git add server/ai/modelCatalog.js server/ai/modelResolver.js server/db.js test/model-resolver.test.js
git commit -m "feat: resolve hierarchical AI model configuration"
```

### Task 4: Execute Resolved Models with Retry, Fallback, and Audit Logs

**Files:**
- Create: `server/ai/modelExecutor.js`
- Create: `server/ai/executionLog.js`
- Create: `test/model-executor.test.js`
- Modify: `server/modelGateway.js`

**Interfaces:**
- Consumes: `resolveModelConfig(db, context)` and injected `invoke(model, request)` function.
- Produces: `executeModel({ db, context, request, invoke, now })` and `sanitizeExecutionSnapshot(value)`.

- [ ] **Step 1: Write failing retry and fallback tests**

```js
test("retries primary then uses fallback and records every attempt", async () => {
  const attempts = [];
  const result = await executeModel({
    db: fixtureDb(),
    context: fixtureContext(),
    request: { prompt: "hello" },
    invoke: async (model) => {
      attempts.push(model.id);
      if (model.id === "primary") throw new Error("primary failed");
      return { output: { ok: true }, usage: { total_tokens: 12 } };
    }
  });
  assert.deepEqual(attempts, ["primary", "primary", "fallback"]);
  assert.equal(result.model.id, "fallback");
  assert.equal(result.logs.length, 3);
});
```

- [ ] **Step 2: Run and verify failure**

Run: `node --test test/model-executor.test.js`

Expected: FAIL because executor is missing.

- [ ] **Step 3: Implement retry and fallback executor**

Retry `retryCount` times after the first primary attempt, then try fallback once. Return the successful model and logs; if all attempts fail, throw an error carrying the attempt logs.

- [ ] **Step 4: Write failing sanitization tests**

Test removal of keys matching `/apiKey|authorization|password|token/i`, truncation of strings over 8,000 characters, and SHA-256 `promptHash` generation.

- [ ] **Step 5: Implement sanitized persistent logs**

Append each attempt to `db.aiExecutionLogs`; keep existing `aiCostLogs` for dashboard compatibility. Update `modelGateway.runModel` and workflow calls to pass project, account, workflow, run, node, task, and capability context.

- [ ] **Step 6: Run Task 4 tests and gateway regression**

Run: `node --test test/model-executor.test.js test/model-resolver.test.js`

Expected: all tests pass.

- [ ] **Step 7: Commit**

```bash
git add server/ai/modelExecutor.js server/ai/executionLog.js server/modelGateway.js test/model-executor.test.js
git commit -m "feat: execute models with fallback and audit logs"
```

### Task 5: Expose Project-Scoped Account and AI Configuration APIs

**Files:**
- Create: `server/routes/platformAccountRoutes.js`
- Create: `server/routes/aiConfigRoutes.js`
- Create: `test/m1-api.test.js`
- Modify: `server/index.js`
- Modify: `server/permissions.js`

**Interfaces:**
- Consumes: platform account service, model catalog, normalized database, `canAccessProject`.
- Produces: the M1 REST endpoints defined in the design document.

- [ ] **Step 1: Write failing API contract tests**

Use the existing server startup pattern and assert:

```js
assert.equal((await request("GET", `/api/projects/${projectId}/platform-accounts`, token)).status, 200);
assert.equal((await request("GET", `/api/projects/${otherProjectId}/platform-accounts`, token)).status, 403);
assert.equal((await request("PATCH", `/api/projects/${projectId}/ai-config`, token, config)).status, 200);
```

- [ ] **Step 2: Run and verify endpoint failures**

Run: `node --test test/m1-api.test.js`

Expected: FAIL with 404 for new endpoints.

- [ ] **Step 3: Implement focused route handlers**

Handlers return `{ items }`, `{ item }`, or `{ config, effective }`; validate project access before account lookup. AI model mutations require `ROLES.SUPER_ADMIN`; model list and project-scoped execution list require project membership.

- [ ] **Step 4: Add audit assertions**

Extend the API test to verify account and AI config changes create audit events without storing secrets.

- [ ] **Step 5: Run Task 5 tests**

Run: `node --test test/m1-api.test.js`

Expected: all account, configuration, permission, and audit tests pass.

- [ ] **Step 6: Commit**

```bash
git add server/routes/platformAccountRoutes.js server/routes/aiConfigRoutes.js server/index.js server/permissions.js test/m1-api.test.js
git commit -m "feat: expose account AI configuration APIs"
```

### Task 6: Replace Free-Text Workflow Accounts and Apply Node Configuration

**Files:**
- Create: `test/workflow-ai-config.test.js`
- Modify: `server/index.js`
- Modify: `src/views/workflows.js`
- Modify: `src/store.js`

**Interfaces:**
- Consumes: `platformAccountId`, account list, and `resolveModelConfig` execution context.
- Produces: workflows that persist account IDs and node model IDs and execute with their resolved settings.

- [ ] **Step 1: Write failing workflow inheritance test**

Create a workflow whose content node inherits an account model while its review node specifies a different model; execute both through an injected model invoker and assert the two selected IDs.

- [ ] **Step 2: Run and verify failure**

Run: `node --test test/workflow-ai-config.test.js`

Expected: FAIL because workflow execution ignores effective M1 configuration.

- [ ] **Step 3: Update workflow persistence and execution**

Accept `platformAccountIds[]`; resolve accounts server-side; persist embedded compatibility snapshots with `accountId`. Pass `accountId`, `workflowId`, `workflowRunId`, and node keys to the model gateway for material, content, review, and retro nodes.

- [ ] **Step 4: Replace the free-text account UI**

Render checkboxes/selectors from `state.platformAccounts`, filter them by current project, and show node model selectors filtered by capability. Serialize stable account and model IDs.

- [ ] **Step 5: Run Task 6 tests**

Run: `node --test test/workflow-ai-config.test.js test/model-resolver.test.js test/model-executor.test.js`

Expected: all tests pass.

- [ ] **Step 6: Commit**

```bash
git add server/index.js src/views/workflows.js src/store.js test/workflow-ai-config.test.js
git commit -m "feat: apply account and node AI settings to workflows"
```

### Task 7: Add Project Account and AI Configuration Screens

**Files:**
- Create: `src/views/projectAccounts.js`
- Create: `src/views/projectAiConfig.js`
- Create: `test/frontend-contract.test.js`
- Modify: `src/views/projectSpace.js`
- Modify: `src/store.js`
- Modify: `src/styles.css`

**Interfaces:**
- Consumes: M1 account/config APIs and `state.aiModels`.
- Produces: project tabs for account management and hierarchical AI configuration.

- [ ] **Step 1: Write failing static contract test**

Read the view sources and assert exported render functions, required endpoint strings, account status controls, primary/fallback selectors, and inheritance labels are present.

- [ ] **Step 2: Run and verify failure**

Run: `node --test test/frontend-contract.test.js`

Expected: FAIL because the views do not exist.

- [ ] **Step 3: Implement platform account screen**

Support create, edit, and stop actions; display platform, name, authorization, publishing method, content types, and status. Do not expose destructive deletion.

- [ ] **Step 4: Implement project and account AI configuration screen**

Render one row per capability, with primary/fallback model selectors. Account view displays inherited project values and only writes explicit overrides.

- [ ] **Step 5: Integrate project tabs and store bootstrap data**

Add `accounts` and `ai-config` project tabs, load account and effective configuration data when selected, and preserve the existing project tabs.

- [ ] **Step 6: Run Task 7 tests**

Run: `node --test test/frontend-contract.test.js`

Expected: all static contracts pass.

- [ ] **Step 7: Commit**

```bash
git add src/views/projectAccounts.js src/views/projectAiConfig.js src/views/projectSpace.js src/store.js src/styles.css test/frontend-contract.test.js
git commit -m "feat: manage account AI configuration in project space"
```

### Task 8: Full Migration, Regression, and Documentation Verification

**Files:**
- Modify: `server/migrate.js`
- Modify: `server/smoke-test.js`
- Modify: `docs/BACKEND_MVP_GUIDE.md`
- Modify: `docs/PHASE4_DELIVERY.md`
- Modify: `deploy/operation.env.example`

**Interfaces:**
- Consumes: all M1 services and APIs.
- Produces: repeatable migration, smoke coverage, operator documentation, and release evidence.

- [ ] **Step 1: Write a failing migration regression test**

Extend `test/db-normalization.test.js` with a realistic pre-M1 database fixture and assert accounts are created once, workflow references are backfilled, existing contents remain byte-for-byte equivalent, and legacy routes remain available.

- [ ] **Step 2: Run and verify failure**

Run: `node --test test/db-normalization.test.js`

Expected: FAIL until migration behavior preserves and backfills all required fields.

- [ ] **Step 3: Finalize migration command and smoke flow**

`server/migrate.js` must back up before writing, print created/backfilled counts, and be safe to rerun. Extend smoke testing to create an account, configure project/account models, create a workflow by account ID, and query execution logs.

- [ ] **Step 4: Document operations**

Document API payloads, precedence rules, permissions, rollback from backup, environment variables, compatibility window, and the explicit separation between M1 JSON persistence and the later PostgreSQL migration.

- [ ] **Step 5: Run complete verification**

Run:

```bash
npm test
npm run check
node server/smoke-test.js
git diff --check
```

Expected: all tests pass, syntax check exits 0, smoke test exits 0 against the local test server, and no whitespace errors are reported.

- [ ] **Step 6: Review the requirement checklist**

Confirm platform account CRUD/isolation, four-level model selection, capability validation, retries/fallback, execution logs, legacy migration, workflow application, front-end management, security, and audit coverage each has a passing automated test.

- [ ] **Step 7: Commit**

```bash
git add server/migrate.js server/smoke-test.js docs/BACKEND_MVP_GUIDE.md docs/PHASE4_DELIVERY.md deploy/operation.env.example test/db-normalization.test.js
git commit -m "docs: complete M1 account AI orchestration delivery"
```
