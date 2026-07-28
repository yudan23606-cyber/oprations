const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const SECRET_SENTINEL = "m2-smoke-secret-never-persist";
const REFERENCE_BYTES = Buffer.from("m2-smoke-reference-bytes");

async function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForServer(baseUrl, child, childFailure = () => null) {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (childFailure()) throw childFailure();
    if (childHasExited(child)) {
      throw new Error(`isolated server exited with ${child.exitCode ?? child.signalCode}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("isolated server did not become ready");
}

function childHasExited(child) {
  return !child || child.exitCode != null || child.signalCode != null;
}

async function waitForChildExit(child, timeoutMs) {
  if (childHasExited(child)) return true;
  return new Promise((resolve) => {
    let timer;
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
    timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(childHasExited(child));
    }, timeoutMs);
  });
}

async function stopServer(child, {
  gracefulTimeoutMs = 2000,
  forceTimeoutMs = 2000,
  startupFailed = false
} = {}) {
  if (startupFailed || childHasExited(child)) return;
  child.kill("SIGTERM");
  if (await waitForChildExit(child, gracefulTimeoutMs)) return;

  child.kill("SIGKILL");
  if (await waitForChildExit(child, forceTimeoutMs)) return;
  throw new Error("isolated server did not exit after forced termination");
}

async function cleanupIsolatedSmoke({ child, dataDir, primaryError = null, startupFailed = false }) {
  const cleanupErrors = [];
  try {
    await stopServer(child, { startupFailed });
  } catch (error) {
    cleanupErrors.push(error);
  }

  if (dataDir) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
      assert.equal(fs.existsSync(dataDir), false, "temporary DATA_DIR must be removed");
    } catch (error) {
      cleanupErrors.push(error);
    }
  }

  if (cleanupErrors.length) {
    const errors = [...(primaryError ? [primaryError] : []), ...cleanupErrors];
    const detail = errors.map((error) => error.message).join("\ncleanup error: ");
    throw new AggregateError(errors, detail);
  }
  if (primaryError) throw primaryError;
}

function createClient(baseUrl) {
  const jsonPayloads = [];

  async function request(method, pathname, token = "", body) {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" })
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.startsWith("application/json")
      ? await response.json()
      : Buffer.from(await response.arrayBuffer());
    if (!Buffer.isBuffer(payload)) jsonPayloads.push(payload);
    return { status: response.status, ok: response.ok, payload, headers: response.headers };
  }

  async function ok(method, pathname, token = "", body) {
    const response = await request(method, pathname, token, body);
    if (!response.ok) {
      throw new Error(`${method} ${pathname} -> ${response.status}: ${JSON.stringify(response.payload)}`);
    }
    return response.payload;
  }

  return { request, ok, jsonPayloads };
}

async function pollJob(client, jobId, token) {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const job = (await client.ok("GET", `/api/jobs/${jobId}`, token)).job;
    if (job.status === "成功") return job;
    if (job.status === "失败") throw new Error(`workflow job failed: ${job.error}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`workflow job timed out: ${jobId}`);
}

async function runIsolatedSmoke({
  createDataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "ops-platform-m2-smoke-")),
  reservePort = availablePort,
  startServer = spawn
} = {}) {
  let dataDir = "";
  let child = null;
  let childError = null;
  let stdout = "";
  let stderr = "";
  let primaryError = null;

  try {
    dataDir = createDataDir();
    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = startServer(process.execPath, ["server/index.js"], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        PORT: String(port),
        AI_PROVIDER: "mock",
        AI_API_KEY: "",
        OPENAI_API_KEY: "",
        DEEPSEEK_API_KEY: "",
        DOUBAO_API_KEY: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.once("error", (error) => { childError = error; });
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    const client = createClient(baseUrl);

    await waitForServer(baseUrl, child, () => childError);
    assert.equal((await client.ok("GET", "/api/health")).ok, true);

    const ownerLogin = await client.ok("POST", "/api/auth/login", "", {
      phone: "admin",
      password: "admin123"
    });
    const ownerToken = ownerLogin.token;
    assert.ok(ownerToken);

    await client.ok("PATCH", "/api/admin/settings", ownerToken, {
      autoMode: true,
      reviewGates: { topic: false, material: false, content: false, publish: false, retro: false }
    });

    const consumerUser = (await client.ok("POST", "/api/users", ownerToken, {
      name: "M2 smoke consumer",
      phone: `m2_smoke_${Date.now()}`,
      password: "smoke-password-123",
      role: "运营人员"
    })).user;
    const consumerLogin = await client.ok("POST", "/api/auth/login", "", {
      phone: consumerUser.phone,
      password: "smoke-password-123"
    });
    const consumerToken = consumerLogin.token;

    const ownerProject = (await client.ok("POST", "/api/projects", ownerToken, {
      name: "M2 smoke owner project"
    })).project;
    const consumerProject = (await client.ok("POST", "/api/projects", consumerToken, {
      name: "M2 smoke consumer project"
    })).project;

    const ownerAccount = (await client.ok(
      "POST",
      `/api/projects/${ownerProject.id}/platform-accounts`,
      ownerToken,
      {
        platform: "douyin",
        accountName: "M2 owner account",
        contentTypes: ["short_video"],
        bearerToken: SECRET_SENTINEL
      }
    )).item;
    assert.equal(ownerAccount.bearerToken, undefined);

    const consumerAccounts = [];
    for (const accountName of ["M2 consumer account A", "M2 consumer account B", "M2 restricted account"]) {
      consumerAccounts.push((await client.ok(
        "POST",
        `/api/projects/${consumerProject.id}/platform-accounts`,
        consumerToken,
        { platform: "wechat", accountName, contentTypes: ["article"] }
      )).item);
    }

    const character = (await client.ok(
      "POST",
      `/api/projects/${ownerProject.id}/characters`,
      ownerToken,
      {
        ownerAccountId: ownerAccount.id,
        name: "M2 smoke character",
        type: "human",
        prompt: "M2 smoke Prompt V1",
        visualIdentity: { appearance: "professional" },
        voiceConfig: { style: "calm", credentials: { apiToken: SECRET_SENTINEL } },
        prohibitedExpressions: ["guarantee"],
        knowledgeRules: ["cite sources"]
      }
    )).item;
    const v1 = (await client.ok(
      "GET",
      `/api/projects/${ownerProject.id}/characters/${character.id}/prompt-versions`,
      ownerToken
    )).items[0];
    const v2 = (await client.ok(
      "POST",
      `/api/projects/${ownerProject.id}/characters/${character.id}/prompt-versions`,
      ownerToken,
      {
        prompt: "M2 smoke Prompt V2",
        changeSummary: "Smoke V2",
        expectedCurrentVersionId: v1.id,
        accessToken: SECRET_SENTINEL
      }
    )).item;
    assert.equal(v2.version, 2);

    const reference = (await client.ok(
      "POST",
      `/api/projects/${ownerProject.id}/characters/${character.id}/references`,
      ownerToken,
      {
        filename: "smoke.png",
        mimeType: "image/png",
        referenceType: "face",
        contentBase64: REFERENCE_BYTES.toString("base64"),
        apiKey: SECRET_SENTINEL
      }
    )).item;
    assert.equal(reference.contentBase64, undefined);
    assert.equal(reference.relativePath, undefined);

    const grant = (await client.ok(
      "POST",
      `/api/projects/${ownerProject.id}/characters/${character.id}/grants`,
      ownerToken,
      {
        targetProjectId: consumerProject.id,
        allowedAccountIds: [consumerAccounts[0].id, consumerAccounts[1].id],
        credentials: { token: SECRET_SENTINEL }
      }
    )).item;
    assert.deepEqual(grant.allowedAccountIds, [consumerAccounts[0].id, consumerAccounts[1].id]);

    const available = await client.ok(
      "GET",
      `/api/projects/${consumerProject.id}/available-characters?accountId=${consumerAccounts[0].id}`,
      consumerToken
    );
    assert.deepEqual(available.items.map((item) => item.character.id), [character.id]);
    const restricted = await client.ok(
      "GET",
      `/api/projects/${consumerProject.id}/available-characters?accountId=${consumerAccounts[2].id}`,
      consumerToken
    );
    assert.deepEqual(restricted.items, []);
    const crossProject = await client.request(
      "GET",
      `/api/projects/${ownerProject.id}/characters`,
      consumerToken
    );
    assert.equal(crossProject.status, 403);

    const sharedReference = await client.ok(
      "GET",
      `/api/projects/${consumerProject.id}/characters/${character.id}/references/${reference.id}/content?accountId=${consumerAccounts[0].id}`,
      consumerToken
    );
    assert.deepEqual(sharedReference, REFERENCE_BYTES);

    await client.ok("POST", `/api/projects/${consumerProject.id}/topics`, consumerToken, {
      title: "M2 smoke topic",
      targetUser: "smoke",
      painPoint: "verify character runtime",
      hook: "smoke",
      cta: "smoke"
    });
    const workflow = (await client.ok(
      "POST",
      `/api/projects/${consumerProject.id}/workflows`,
      consumerToken,
      {
        name: "M2 smoke character workflow",
        topicCount: 1,
        targetPlatforms: ["wechat"],
        platformAccountIds: [consumerAccounts[0].id],
        characterId: character.id
      }
    )).item;
    assert.equal(workflow.characterId, character.id);
    assert.equal(workflow.characterSnapshot.promptVersionId, v2.id);

    const queued = await client.ok("POST", `/api/workflows/${workflow.id}/run`, consumerToken, {});
    const job = await pollJob(client, queued.jobId, consumerToken);
    assert.ok(job.result.generatedContentIds.length > 0);

    const usage = await client.ok(
      "GET",
      `/api/projects/${ownerProject.id}/characters/${character.id}/usage`,
      ownerToken
    );
    const v2Usage = usage.items.filter((item) => item.promptVersionId === v2.id);
    assert.ok(v2Usage.length > 0);
    assert.ok(v2Usage.every((item) => item.consumerProjectId === consumerProject.id));
    assert.ok(v2Usage.every((item) => item.consumerAccountId === consumerAccounts[0].id));

    await client.ok(
      "PATCH",
      `/api/projects/${ownerProject.id}/characters/${character.id}/grants/${grant.id}`,
      ownerToken,
      { status: "revoked" }
    );
    const blocked = await client.request("POST", `/api/workflows/${workflow.id}/run`, consumerToken, {});
    assert.equal(blocked.ok, false);
    assert.ok([400, 403].includes(blocked.status));

    const v3 = (await client.ok(
      "POST",
      `/api/projects/${ownerProject.id}/characters/${character.id}/rollback`,
      ownerToken,
      { sourceVersionId: v1.id, expectedCurrentVersionId: v2.id }
    )).item;
    assert.equal(v3.version, 3);
    assert.equal(v3.sourceVersionId, v1.id);

    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "ops-platform-db.json"), "utf8"));
    const persistedJson = JSON.stringify(persisted);
    const responseJson = JSON.stringify(client.jsonPayloads);
    const logs = `${stdout}\n${stderr}`;
    for (const unsafe of [SECRET_SENTINEL, REFERENCE_BYTES.toString("base64"), dataDir]) {
      assert.equal(persistedJson.includes(unsafe), false, `database leaked ${unsafe}`);
      assert.equal(responseJson.includes(unsafe), false, `JSON API leaked ${unsafe}`);
      assert.equal(logs.includes(unsafe), false, `logs leaked ${unsafe}`);
    }
    assert.ok(persisted.characterReferences.every((item) => !path.isAbsolute(item.relativePath || "")));

    return {
      dataDir,
      ownerProjectId: ownerProject.id,
      consumerProjectId: consumerProject.id,
      characterId: character.id,
      workflowId: workflow.id,
      promptVersions: [v1.version, v2.version, v3.version],
      grantedAccountCount: grant.allowedAccountIds.length,
      v2UsageCount: v2Usage.length,
      revokeBlockedStatus: blocked.status
    };
  } catch (error) {
    primaryError = error;
    error.message = `${error.message}\nserver stdout:\n${stdout}\nserver stderr:\n${stderr}`;
  } finally {
    await cleanupIsolatedSmoke({
      child,
      dataDir,
      primaryError,
      startupFailed: Boolean(childError)
    });
  }
}

async function main() {
  const result = await runIsolatedSmoke();
  assert.equal(fs.existsSync(result.dataDir), false, "temporary DATA_DIR must be removed");
  const { dataDir: ignoredDataDir, ...safeResult } = result;
  console.log(JSON.stringify({ ok: true, isolatedDataRemoved: true, ...safeResult }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { cleanupIsolatedSmoke, runIsolatedSmoke, stopServer };
