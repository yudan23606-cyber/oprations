const assert = require("node:assert");

const API_BASE = process.env.API_BASE || "http://127.0.0.1:8787";
const POLL_ATTEMPTS = Number(process.env.SMOKE_POLL_ATTEMPTS || 120);
const POLL_INTERVAL_MS = Number(process.env.SMOKE_POLL_INTERVAL_MS || 1000);

const cleanup = {
  token: "",
  projectId: "",
  userIds: [],
  topicIds: [],
  workflowIds: [],
  contentIds: [],
  accountIds: []
};

async function request(path, options = {}, token = "") {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  return { status: response.status, ok: response.ok, payload };
}

async function requestOk(path, options, token) {
  const { ok, status, payload } = await request(path, options, token);
  if (!ok) {
    throw new Error(`${options?.method || "GET"} ${path} -> ${status}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

async function cleanupCreatedData() {
  if (!cleanup.token || !cleanup.projectId) return;
  const ignore = async (fn) => {
    try {
      await fn();
    } catch {
      // Best-effort cleanup; keep the original smoke-test failure visible.
    }
  };

  for (const contentId of cleanup.contentIds) {
    await ignore(() => requestOk(`/api/projects/${cleanup.projectId}/contents/${contentId}`, { method: "DELETE" }, cleanup.token));
  }
  for (const workflowId of cleanup.workflowIds) {
    await ignore(() => requestOk(`/api/projects/${cleanup.projectId}/workflows/${workflowId}`, { method: "DELETE" }, cleanup.token));
  }
  for (const topicId of cleanup.topicIds) {
    await ignore(() => requestOk(`/api/projects/${cleanup.projectId}/topics/${topicId}`, { method: "DELETE" }, cleanup.token));
  }
  for (const accountId of cleanup.accountIds) {
    await ignore(() => requestOk(`/api/projects/${cleanup.projectId}/platform-accounts/${accountId}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "disabled" })
    }, cleanup.token));
  }
  for (const userId of cleanup.userIds) {
    await ignore(() => requestOk(`/api/users/${userId}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "停用" })
    }, cleanup.token));
  }
  await ignore(() => requestOk("/api/auth/logout", { method: "POST" }, cleanup.token));
}

async function pollJob(jobId, token) {
  let job = null;
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    job = (await requestOk(`/api/jobs/${jobId}`, {}, token)).job;
    if (job.status === "成功" || job.status === "失败") break;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  if (!job || (job.status !== "成功" && job.status !== "失败")) {
    throw new Error(`任务轮询超时：${jobId}`);
  }
  return job;
}

async function main() {
  try {
  const health = await requestOk("/api/health");
  assert.equal(health.ok, true);

  const login = await requestOk("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ phone: "admin", password: "admin123" })
  });
  assert.ok(login.token);
  const token = login.token;
  cleanup.token = token;

  const bootstrap = await requestOk("/api/bootstrap", {}, token);
  assert.ok(bootstrap.projects.length > 0);
  const projectId = bootstrap.projects[0].id;
  cleanup.projectId = projectId;

  // Keep the end-to-end smoke deterministic instead of pausing at review gates.
  await requestOk("/api/admin/settings", {
    method: "PATCH",
    body: JSON.stringify({
      autoMode: true,
      reviewGates: { topic: false, material: false, content: false, publish: false, retro: false }
    })
  }, token);

  // M1: reusable account plus project/account model inheritance.
  const models = await requestOk("/api/ai-models?capability=text_generation", {}, token);
  assert.ok(models.items.length > 0);
  const modelId = models.items[0].id;
  const account = await requestOk(`/api/projects/${projectId}/platform-accounts`, {
    method: "POST",
    body: JSON.stringify({
      platform: "douyin",
      accountName: `M1 smoke account ${Date.now()}`,
      contentTypes: ["short_video"],
      bearerToken: "must-never-persist"
    })
  }, token);
  assert.ok(account.item.id);
  assert.equal(account.item.bearerToken, undefined);
  cleanup.accountIds.push(account.item.id);

  const modelDefaults = { defaults: { text_generation: { primaryModelId: modelId, retryCount: 0 } } };
  const projectAi = await requestOk(`/api/projects/${projectId}/ai-config`, {
    method: "PATCH", body: JSON.stringify(modelDefaults)
  }, token);
  assert.equal(projectAi.effective.text_generation.primaryModel.id, modelId);
  const accountAi = await requestOk(`/api/projects/${projectId}/platform-accounts/${account.item.id}/ai-config`, {
    method: "PATCH", body: JSON.stringify(modelDefaults)
  }, token);
  assert.equal(accountAi.effective.text_generation.source, "account");

  // --- 越权 403：运营人员账号不能管理用户 ---
  const opPhone = `tester_${Date.now()}`;
  const createdOperator = await requestOk("/api/users", {
    method: "POST",
    body: JSON.stringify({ name: "端口验收-运营", phone: opPhone, password: "test123456", role: "运营人员" })
  }, token);
  cleanup.userIds.push(createdOperator.user.id);
  const opLogin = await requestOk("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ phone: opPhone, password: "test123456" })
  });
  const deniedUsers = await request("/api/users", {}, opLogin.token);
  assert.equal(deniedUsers.status, 403);

  // --- 触发工作流 -> 轮询 job ---
  const topic = await requestOk(`/api/projects/${projectId}/topics`, {
    method: "POST",
    body: JSON.stringify({
      title: `端口验收选题 ${Date.now()}`,
      targetUser: "运营测试",
      painPoint: "需要验证后端链路",
      hook: "这条内容用于自动验收",
      cta: "提交给程序员复测"
    })
  }, token);
  assert.ok(topic.item.id);
  cleanup.topicIds.push(topic.item.id);

  const workflow = await requestOk(`/api/projects/${projectId}/workflows`, {
    method: "POST",
    body: JSON.stringify({
      name: `端口验收工作流 ${Date.now()}`,
      topicCount: 1,
      targetPlatforms: ["douyin"],
      platformAccountIds: [account.item.id]
    })
  }, token);
  assert.ok(workflow.item.id);
  assert.deepEqual(workflow.item.platformAccountIds, [account.item.id]);
  cleanup.workflowIds.push(workflow.item.id);

  const queued = await requestOk(`/api/workflows/${workflow.item.id}/run`, { method: "POST" }, token);
  assert.ok(queued.jobId);
  const job = await pollJob(queued.jobId, token);
  assert.equal(job.status, "成功");
  assert.ok(job.result.generatedContentIds.length >= 1, JSON.stringify(job.result));
  cleanup.contentIds.push(...job.result.generatedContentIds);
  const contentId = job.result.generatedContentIds[0];

  const executions = await requestOk(`/api/projects/${projectId}/ai-executions`, {}, token);
  assert.ok(executions.items.some((item) => item.workflowId === workflow.item.id));
  assert.equal(JSON.stringify(executions.items).includes("must-never-persist"), false);

  // --- 队列出现卡片 ---
  const queue = await requestOk("/api/review-queue", {}, token);
  const card = queue.cards.find((item) => item.id === contentId);
  assert.ok(card, "生成的内容应出现在审核队列中");

  // --- 打回（附意见）-> 重做 job -> 新版本出现，旧版本消失 ---
  const revise = await requestOk(`/api/review/content/${contentId}/decision`, {
    method: "POST",
    body: JSON.stringify({ decision: "revise", note: "语气再软一点" })
  }, token);
  assert.ok(revise.jobId);
  const reviseJob = await pollJob(revise.jobId, token);
  assert.equal(reviseJob.status, "成功");
  const newContentId = reviseJob.result.newContentId;
  assert.ok(newContentId);
  cleanup.contentIds.push(newContentId);

  const queueAfterRevise = await requestOk("/api/review-queue", {}, token);
  const newCard = queueAfterRevise.cards.find((item) => item.id === newContentId);
  assert.ok(newCard, "重做后的新版本应出现在审核队列中");
  assert.equal(queueAfterRevise.cards.some((item) => item.id === contentId), false, "旧版本不应再出现在队列中");

  // --- 通过：mock 来源会被拦截，改用一条人工内容验证通过流程 ---
  let approvableContentId = newContentId;
  if (newCard.source === "mock") {
    const manual = await requestOk(`/api/projects/${projectId}/contents`, {
      method: "POST",
      body: JSON.stringify({ title: "端口验收-人工内容", body: "人工撰写，用于验证审核通过流程", status: "待审核" })
    }, token);
    approvableContentId = manual.item.id;
    cleanup.contentIds.push(approvableContentId);
  }
  const approve = await requestOk(`/api/review/content/${approvableContentId}/decision`, {
    method: "POST",
    body: JSON.stringify({ decision: "approve" })
  }, token);
  assert.ok(["审核通过", "已发布"].includes(approve.item.status));

  const ai = await requestOk("/api/ai/generate", {
    method: "POST",
    body: JSON.stringify({ projectId, taskType: "风险审核", input: "请检查这段包含保证录取的文案" })
  }, token);
  assert.equal(ai.output.riskLevel, "高风险");

  const updatedUser = await requestOk(`/api/users/${createdOperator.user.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "停用" })
  }, token);
  assert.equal(updatedUser.user.status, "停用");

  const audits = await requestOk("/api/audit-logs", {}, token);
  assert.ok(audits.auditLogs.length > 0);
  assert.ok(audits.auditLogs.some((item) => item.action === "denied"), "越权尝试应写入审计日志");

  console.log(JSON.stringify({
    ok: true,
    projectId,
    generatedContent: job.result.generatedContentIds.length,
    revisedContentId: newContentId,
    approvedContentId: approvableContentId,
    riskLevel: ai.output.riskLevel,
    auditLogs: audits.auditLogs.length,
    accountId: account.item.id,
    aiExecutions: executions.items.length
  }, null, 2));
  } finally {
    await cleanupCreatedData();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
