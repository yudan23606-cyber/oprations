import { esc, $all } from "../render.js";
import { api, session, state } from "../store.js";

let editingAccountId = null;

const STATUS_LABELS = { active: "启用", enabled: "启用", inactive: "停用", disabled: "停用" };

function projectAccounts(projectId) {
  return state.platformAccounts.filter((item) => item.projectId === projectId);
}

function accountForm(account) {
  return `
    <form class="form-grid" id="platformAccountForm">
      <label>平台<input name="platform" required value="${esc(account?.platform || "")}" placeholder="例如：抖音" /></label>
      <label>账号名称<input name="accountName" required value="${esc(account?.accountName || "")}" /></label>
      <label>授权状态<select name="authStatus">
        ${["未授权", "已授权", "授权失效"].map((value) => `<option ${value === account?.authStatus ? "selected" : ""}>${value}</option>`).join("")}
      </select></label>
      <label>发布方式<select name="publishMode">
        ${["人工发布", "自动发布", "草稿同步"].map((value) => `<option ${value === account?.publishMode ? "selected" : ""}>${value}</option>`).join("")}
      </select></label>
      <label class="wide">内容类型（逗号分隔）<input name="contentTypes" value="${esc((account?.contentTypes || []).join(", "))}" placeholder="短视频, 图文" /></label>
      <button class="primary" type="submit" ${session.connected ? "" : "disabled"}>${account ? "保存修改" : "创建账号"}</button>
      ${account ? `<button class="ghost" type="button" id="cancelAccountEdit">取消编辑</button>` : ""}
    </form>`;
}

export function renderProjectAccounts(root, project) {
  const accounts = projectAccounts(project.id);
  const editing = accounts.find((item) => item.id === editingAccountId) || null;
  if (editingAccountId && !editing) editingAccountId = null;
  root.innerHTML = `
    <div class="account-management-grid">
      <section class="form-card stack">
        <div><h2>${editing ? "编辑平台账号" : "新建平台账号"}</h2><p class="small muted">账号归属于当前项目。授权密钥只在服务端管理，本页面不会显示。</p></div>
        ${accountForm(editing)}
        <p class="small muted" id="accountFormError" role="alert"></p>
      </section>
      <section class="card stack">
        <div class="row"><h2>项目账号</h2><span class="tag blue">${accounts.length} 个</span></div>
        <div class="list">
          ${accounts.length ? accounts.map((account) => `
            <article class="list-item">
              <div class="item-top"><h3>${esc(account.accountName)}</h3><span class="tag ${["inactive", "disabled", "停用"].includes(account.status) ? "red" : "green"}">${esc(STATUS_LABELS[account.status] || account.status || "启用")}</span></div>
              <p class="small">平台：${esc(account.platform)}｜授权：${esc(account.authStatus || "未授权")}｜发布：${esc(account.publishMode || "人工发布")}</p>
              <p class="small muted">内容类型：${esc((account.contentTypes || []).join("、") || "未设置")}</p>
              <div class="button-row">
                <button class="ghost small" type="button" data-edit-account="${esc(account.id)}">编辑</button>
                ${["inactive", "disabled", "停用"].includes(account.status) ? "" : `<button class="danger small" type="button" data-stop-account="${esc(account.id)}">停用</button>`}
              </div>
            </article>`).join("") : `<div class="empty">当前项目还没有平台账号。</div>`}
        </div>
      </section>
    </div>`;

  root.querySelector("#platformAccountForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const raw = Object.fromEntries(new FormData(form));
    const payload = { ...raw, contentTypes: String(raw.contentTypes || "").split(/[,，]/).map((value) => value.trim()).filter(Boolean) };
    try {
      const response = editing
        ? await api.patch(`/api/projects/${project.id}/platform-accounts/${editing.id}`, payload)
        : await api.post(`/api/projects/${project.id}/platform-accounts`, payload);
      state.platformAccounts = state.platformAccounts.filter((item) => item.id !== response.item.id);
      state.platformAccounts.push(response.item);
      editingAccountId = null;
      renderProjectAccounts(root, project);
    } catch (error) {
      root.querySelector("#accountFormError").textContent = `保存失败：${error.message}`;
    }
  });
  root.querySelector("#cancelAccountEdit")?.addEventListener("click", () => {
    editingAccountId = null;
    renderProjectAccounts(root, project);
  });
  $all("[data-edit-account]", root).forEach((button) => button.addEventListener("click", () => {
    editingAccountId = button.dataset.editAccount;
    renderProjectAccounts(root, project);
  }));
  $all("[data-stop-account]", root).forEach((button) => button.addEventListener("click", async () => {
    if (!confirm("确认停用这个账号？已绑定的工作流将不能继续运行。")) return;
    try {
      const response = await api.patch(`/api/projects/${project.id}/platform-accounts/${button.dataset.stopAccount}`, { status: "inactive" });
      const index = state.platformAccounts.findIndex((item) => item.id === response.item.id);
      if (index >= 0) state.platformAccounts[index] = response.item;
      renderProjectAccounts(root, project);
    } catch (error) {
      root.querySelector("#accountFormError").textContent = `停用失败：${error.message}`;
    }
  }));
}
