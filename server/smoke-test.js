const assert = require("node:assert");

const API_BASE = process.env.API_BASE || "http://127.0.0.1:8787";

let token = "";

async function request(path, options = {}) {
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
  if (!response.ok) {
    throw new Error(`${options.method || "GET"} ${path} -> ${response.status}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

async function main() {
  const health = await request("/api/health");
  assert.equal(health.ok, true);

  const login = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ phone: "admin", password: "admin123" })
  });
  assert.ok(login.token);
  token = login.token;

  const bootstrap = await request("/api/bootstrap");
  assert.ok(bootstrap.projects.length > 0);
  const projectId = bootstrap.projects[0].id;

  const topic = await request(`/api/projects/${projectId}/topics`, {
    method: "POST",
    body: JSON.stringify({
      title: `端口验收选题 ${Date.now()}`,
      targetUser: "运营测试",
      painPoint: "需要验证后端链路",
      hook: "这条内容用于自动验收",
      cta: "提交给程序员复测"
    })
  });
  assert.ok(topic.item.id);

  const workflow = await request(`/api/projects/${projectId}/workflows`, {
    method: "POST",
    body: JSON.stringify({
      name: `端口验收工作流 ${Date.now()}`,
      topicCount: 1,
      targetPlatforms: ["小红书", "视频号"]
    })
  });
  assert.ok(workflow.item.id);

  const queued = await request(`/api/workflows/${workflow.item.id}/run`, { method: "POST" });
  assert.ok(queued.jobId);

  let job = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    job = (await request(`/api/jobs/${queued.jobId}`)).job;
    if (job.status === "成功" || job.status === "失败") break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(job.status, "成功");
  assert.ok(job.result.generatedContentIds.length >= 2);

  const ai = await request("/api/ai/generate", {
    method: "POST",
    body: JSON.stringify({
      projectId,
      taskType: "风险审核",
      input: "请检查这段包含保证录取的文案"
    })
  });
  assert.equal(ai.output.riskLevel, "高风险");

  const userPhone = `tester_${Date.now()}`;
  const createdUser = await request("/api/users", {
    method: "POST",
    body: JSON.stringify({
      name: "端口验收账号",
      phone: userPhone,
      password: "test123456",
      role: "运营人员"
    })
  });
  assert.equal(createdUser.user.phone, userPhone);

  const updatedUser = await request(`/api/users/${createdUser.user.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "停用" })
  });
  assert.equal(updatedUser.user.status, "停用");

  const audits = await request("/api/audit-logs");
  assert.ok(audits.auditLogs.length > 0);

  await request("/api/auth/logout", { method: "POST" });

  console.log(JSON.stringify({
    ok: true,
    projectId,
    generatedContent: job.result.generatedContentIds.length,
    riskLevel: ai.output.riskLevel,
    auditLogs: audits.auditLogs.length
  }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
