import { esc, formatDateTime } from "../render.js";
import { api, isSuperAdmin, state } from "../store.js";

const passwordCard = `
  <section class="card stack">
    <h2>修改密码</h2>
    <form class="form-grid" id="passwordForm">
      <label>当前密码<input name="currentPassword" type="password" required autocomplete="current-password" /></label>
      <label>新密码<input name="newPassword" type="password" required minlength="8" autocomplete="new-password" placeholder="至少 8 位" /></label>
      <label>确认新密码<input name="confirmPassword" type="password" required minlength="8" autocomplete="new-password" /></label>
      <button class="primary wide" type="submit">更新密码</button>
    </form>
    <p class="small muted">默认密码 admin/admin123 务必尽快改掉，部署到公网前更要改。</p>
  </section>
`;

function bindPasswordForm(root) {
  const form = root.querySelector("#passwordForm");
  if (!form) return;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const target = event.currentTarget;
    const data = Object.fromEntries(new FormData(target));
    if (data.newPassword !== data.confirmPassword) {
      alert("两次输入的新密码不一致");
      return;
    }
    try {
      await api.post("/api/me/password", { currentPassword: data.currentPassword, newPassword: data.newPassword });
      target.reset();
      alert("密码已更新，请牢记新密码。");
    } catch (error) {
      alert(`修改失败：${error.message}`);
    }
  });
}

export function renderSettings(root) {
  if (!isSuperAdmin()) {
    root.innerHTML = `
      <div class="stack">
        ${passwordCard}
        <section class="card stack">
          <h2>系统设置</h2>
          <p class="muted">其余系统设置（用户、模型路由、审核开关）仅超级管理员可见。</p>
        </section>
      </div>
    `;
    bindPasswordForm(root);
    return;
  }

  root.innerHTML = `
    ${passwordCard}
    <div class="two-col" style="margin-top:14px">
      <section class="form-card">
        <div class="toolbar"><h2>用户管理</h2></div>
        <form class="form-grid" id="userForm">
          <label>姓名<input name="name" required /></label>
          <label>账号<input name="phone" required /></label>
          <label>初始密码<input name="password" required value="123456" /></label>
          <label>角色<select name="role"><option>运营人员</option><option>审核人员</option><option>超级管理员</option></select></label>
          <button class="primary wide" type="submit">创建账号</button>
        </form>
        <div class="list" style="margin-top:12px" id="usersList"></div>
      </section>
      <section class="card stack">
        <h2>API 与模型开关</h2>
        <form class="form-grid" id="settingsForm">
          <label>API 模式<select name="apiMode"><option value="mock">Mock 调试</option><option value="real">真实 AI</option></select></label>
          <label>当前供应商<select name="activeProvider"><option value="mock">内置 Mock</option><option value="openai">OpenAI</option><option value="deepseek">DeepSeek</option><option value="doubao">豆包</option></select></label>
          <button class="primary wide" type="submit">保存开关</button>
        </form>
      </section>
    </div>
    <section class="card stack" style="margin-top:14px">
      <div class="row"><h2>审核流转开关</h2><span class="tag gold">关掉的环节自动流转，不进审核队列</span></div>
      <p class="muted small">打开某个环节的开关 = 该环节需要你人工审核（进入审核队列）；关掉 = AI 产出后自动流转到下一步。<strong>高风险内容始终强制人工审核</strong>，不受开关影响。</p>
      <form class="gate-form" id="gateForm">
        <label class="gate-row gate-master"><span><strong>全自动模式</strong><br /><span class="small muted">打开后所有环节自动流转，无需任何人工</span></span><input type="checkbox" name="autoMode" /></label>
        <label class="gate-row"><span>选题审核</span><input type="checkbox" name="gateTopic" /></label>
        <label class="gate-row"><span>素材审核</span><input type="checkbox" name="gateMaterial" /></label>
        <label class="gate-row"><span>内容审核</span><input type="checkbox" name="gateContent" /></label>
        <label class="gate-row"><span>发布确认</span><input type="checkbox" name="gatePublish" /></label>
        <label class="gate-row"><span>复盘审核</span><input type="checkbox" name="gateRetro" /></label>
        <button class="primary" type="submit">保存审核开关</button>
      </form>
    </section>
    <div class="two-col" style="margin-top:14px">
      <section class="table-card">
        <h2>模型路由</h2>
        <table class="table">
          <thead><tr><th>任务</th><th>模型</th><th>供应商</th><th>成本</th></tr></thead>
          <tbody>${state.modelRoutes.map((item) => `<tr><td>${esc(item.taskType)}</td><td>${esc(item.modelName)}</td><td>${esc(item.provider)}</td><td>¥${Number(item.unitCost || 0).toFixed(3)}</td></tr>`).join("")}</tbody>
        </table>
      </section>
      <section class="table-card">
        <h2>审计日志（最近 50 条）</h2>
        <table class="table">
          <thead><tr><th>时间</th><th>动作</th><th>资源</th></tr></thead>
          <tbody>${state.auditLogs.slice(0, 50).map((item) => `<tr><td>${esc(formatDateTime(item.createdAt))}</td><td>${esc(item.action)}</td><td>${esc(item.resourceType)}</td></tr>`).join("")}</tbody>
        </table>
      </section>
    </div>
  `;

  renderUsersList(root);
  bindPasswordForm(root);

  const settingsForm = root.querySelector("#settingsForm");
  settingsForm.apiMode.value = state.settings.apiMode || "mock";
  settingsForm.activeProvider.value = state.settings.activeProvider || "mock";
  settingsForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const response = await api.patch("/api/admin/settings", data);
      state.settings = response.settings;
      alert("已保存");
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  const gateForm = root.querySelector("#gateForm");
  const gates = state.settings.reviewGates || {};
  gateForm.autoMode.checked = state.settings.autoMode === true;
  gateForm.gateTopic.checked = gates.topic !== false;
  gateForm.gateMaterial.checked = gates.material !== false;
  gateForm.gateContent.checked = gates.content !== false;
  gateForm.gatePublish.checked = gates.publish !== false;
  gateForm.gateRetro.checked = gates.retro !== false;
  const syncGateDisabled = () => {
    const auto = gateForm.autoMode.checked;
    ["gateTopic", "gateMaterial", "gateContent", "gatePublish", "gateRetro"].forEach((name) => {
      gateForm[name].disabled = auto;
    });
  };
  syncGateDisabled();
  gateForm.autoMode.addEventListener("change", syncGateDisabled);
  gateForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const response = await api.patch("/api/admin/settings", {
        autoMode: form.autoMode.checked,
        reviewGates: {
          topic: form.gateTopic.checked,
          material: form.gateMaterial.checked,
          content: form.gateContent.checked,
          publish: form.gatePublish.checked,
          retro: form.gateRetro.checked
        }
      });
      state.settings = response.settings;
      alert("审核开关已保存");
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  root.querySelector("#userForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      const response = await api.post("/api/users", data);
      state.users.unshift(response.user);
      form.reset();
      renderUsersList(root);
    } catch (error) {
      alert(`创建失败：${error.message}`);
    }
  });
}

function renderUsersList(root) {
  const list = root.querySelector("#usersList");
  list.innerHTML = state.users.map((item) => `
    <article class="list-item">
      <div class="item-top">
        <h3>${esc(item.name)} <span class="small muted">${esc(item.phone)}</span></h3>
        <span class="tag ${item.status === "启用" ? "green" : "red"}">${esc(item.status)}</span>
      </div>
      <div class="row">
        <p class="small">角色：${esc(item.role)}</p>
        <button class="ghost small" type="button" data-toggle="${esc(item.id)}" data-status="${item.status === "启用" ? "停用" : "启用"}">${item.status === "启用" ? "停用" : "启用"}</button>
      </div>
    </article>
  `).join("");

  list.querySelectorAll("[data-toggle]").forEach((btn) => btn.addEventListener("click", async () => {
    try {
      const response = await api.patch(`/api/users/${btn.dataset.toggle}`, { status: btn.dataset.status });
      const index = state.users.findIndex((item) => item.id === response.user.id);
      if (index >= 0) state.users[index] = response.user;
      renderUsersList(root);
    } catch (error) {
      alert(`更新失败：${error.message}`);
    }
  }));
}
