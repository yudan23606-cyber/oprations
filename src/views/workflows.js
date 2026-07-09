import { esc, formatDateTime } from "../render.js";
import { api, currentProject, pollJob, state } from "../store.js";

export function renderWorkflows(root) {
  const project = currentProject();
  if (!project) {
    root.innerHTML = `<div class="empty-state">请先选择一个项目。</div>`;
    return;
  }
  const workflows = state.workflows.filter((item) => item.projectId === project.id);
  const topics = state.topics.filter((item) => item.projectId === project.id && !["已删除", "已拒绝", "已废弃"].includes(item.status));

  root.innerHTML = `
    <div class="two-col">
      <section class="form-card">
        <h2>新建工作流</h2>
        <form class="form-grid" id="workflowForm">
          <label class="wide">工作流名称<input name="name" required value="${esc(project.name)} 内容生产流水线" /></label>
          <label>类型<select name="type"><option value="内容生成">内容生成</option><option value="数据复盘">数据复盘</option></select></label>
          <label class="wide">选择要做成内容的选题（勾选后，每条 × 各平台生成一版）
            <div class="topic-picker" style="display:flex;flex-direction:column;gap:6px;max-height:220px;overflow:auto;border:1px solid var(--line,#dde5ea);border-radius:8px;padding:10px;margin-top:6px">
              ${topics.length ? topics.map((t) => `<label style="display:flex;align-items:center;gap:8px;font-weight:400;cursor:pointer"><input type="checkbox" name="topicIds" value="${esc(t.id)}" ${t.status === "使用中" ? "checked" : ""} /><span class="tag ${t.status === "使用中" ? "green" : "gold"}">${esc(t.status)}</span><span>${esc(t.title)}</span></label>`).join("") : `<p class="small muted" style="margin:0">还没有选题。先去「项目空间 → 选题」生成或新建选题，再回来。</p>`}
            </div>
          </label>
          <p class="small muted" style="grid-column:1/-1;margin:0">默认勾选"使用中"（已审核通过）的选题。不勾任何一条时，按"使用中"优先取 3 条。数据复盘类型可忽略此项。</p>
          <label class="wide">目标平台（每条选题 × 勾选的平台，各出一版内容）
            <div style="display:flex;flex-wrap:wrap;gap:14px;margin-top:6px">
              ${["小红书", "抖音", "视频号", "公众号", "朋友圈", "社群"].map((p, i) => `<label style="display:flex;align-items:center;gap:6px;font-weight:400;cursor:pointer"><input type="checkbox" name="targetPlatforms" value="${p}" ${i < 3 ? "checked" : ""} />${p}</label>`).join("")}
            </div>
          </label>
          <label class="wide">触发方式<input name="trigger" value="手动运行" placeholder="手动运行 / daily@09:00 / 分 时 日 月 周" /></label>
          <p class="small muted">定时触发支持 daily@HH:mm，或标准 5 段 cron 表达式（分 时 日 月 周），系统每分钟检查一次。</p>
          <button class="primary wide" type="submit">创建工作流</button>
        </form>
      </section>
      <section class="card stack">
        <h2>说明</h2>
        <p class="muted"><strong>内容生成</strong>工作流会读取你<strong>已有的选题</strong>（优先"使用中"的），每条选题 × 每个平台生成一版内容、跑一遍风险预审，再进审核队列——它<strong>不新建选题</strong>。<strong>数据复盘</strong>工作流会读取近 14 天数据和已发布内容，产出复盘报告并进入审核队列。</p>
        <p class="small muted">选题 × 平台 = 生成条数。例如勾 3 条选题 + 2 个平台，会生成 6 版内容。</p>
      </section>
    </div>
    <section class="table-card" style="margin-top:14px">
      <h2>工作流列表</h2>
      <table class="table">
        <thead><tr><th>名称</th><th>类型</th><th>状态</th><th>触发方式</th><th>更新时间</th><th>操作</th></tr></thead>
        <tbody id="workflowRows">
          ${workflows.length ? workflows.map(workflowRow).join("") : `<tr><td colspan="6" class="empty">还没有工作流。</td></tr>`}
        </tbody>
      </table>
    </section>
    <div id="jobProgress"></div>
  `;

  root.querySelector("#workflowForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const data = Object.fromEntries(formData);
    data.topicIds = formData.getAll("topicIds");
    data.targetPlatforms = formData.getAll("targetPlatforms");
    try {
      const response = await api.post(`/api/projects/${project.id}/workflows`, data);
      state.workflows.unshift(response.item);
      form.reset();
      renderWorkflows(root);
    } catch (error) {
      alert(`创建失败：${error.message}`);
    }
  });

  root.querySelectorAll("[data-run]").forEach((btn) => btn.addEventListener("click", () => runWorkflow(btn.dataset.run, root)));
}

function workflowRow(item) {
  return `
    <tr>
      <td>${esc(item.name)}</td>
      <td>${esc(item.type || "内容生成")}</td>
      <td><span class="tag ${item.status === "已完成" ? "green" : item.status === "失败" ? "red" : "gold"}">${esc(item.status)}</span></td>
      <td>${esc(item.trigger)}</td>
      <td>${esc(formatDateTime(item.updatedAt))}</td>
      <td><button class="secondary" type="button" data-run="${esc(item.id)}">运行</button></td>
    </tr>
  `;
}

async function runWorkflow(workflowId, root) {
  const progressEl = root.querySelector("#jobProgress");
  try {
    const response = await api.post(`/api/workflows/${workflowId}/run`, {});
    progressEl.innerHTML = `<p class="muted">任务已排队，进度：0/0</p>`;
    const job = await pollJob(response.jobId, {
      onProgress: (job) => {
        progressEl.innerHTML = `<p class="muted">第 ${job.progress.done}/${job.progress.total} 条生成中，状态：${esc(job.status)}</p>`;
      }
    });
    if (job.status === "成功") {
      progressEl.innerHTML = `<p class="tag green">完成，结果已进入审核队列。</p>`;
    } else {
      progressEl.innerHTML = `<p class="tag red">失败：${esc(job.error || "未知错误")}</p>`;
    }
  } catch (error) {
    progressEl.innerHTML = `<p class="tag red">运行失败：${esc(error.message)}</p>`;
  }
}
