import { esc, formatDateTime } from "../render.js";
import { api, currentProject, pollJob, state } from "../store.js";

export function renderMetrics(root) {
  const project = currentProject();
  if (!project) {
    root.innerHTML = `<div class="empty-state">请先选择一个项目。</div>`;
    return;
  }
  const snapshots = state.metricSnapshots.filter((item) => item.projectId === project.id);
  const reports = state.retroReports.filter((item) => item.projectId === project.id);
  const connectedSnapshots = snapshots.filter((item) => item.source === "auto" || item.source === "ingest");
  const ingestSnapshots = snapshots.filter((item) => item.source === "ingest");
  const autoSnapshots = snapshots.filter((item) => item.source === "auto");
  const latestConnected = connectedSnapshots
    .slice()
    .sort((a, b) => new Date(b.updatedAt || b.createdAt || b.date).getTime() - new Date(a.updatedAt || a.createdAt || a.date).getTime())[0];
  const isBackendConnected = connectedSnapshots.length > 0;
  const connectedLabel = isBackendConnected ? "已接入后台" : "待接入后台";
  const connectedTag = isBackendConnected ? "green" : "gold";
  const connectedSource = ingestSnapshots.length ? "后端回传" : autoSnapshots.length ? "前端自动采集" : "暂无数据";
  const latestConnectedTime = latestConnected ? formatDateTime(latestConnected.updatedAt || latestConnected.createdAt || latestConnected.date) : "等待首次数据";

  root.innerHTML = `
    <section class="card stack" style="margin-bottom:14px">
      <div class="row">
        <div>
          <h2>项目接入状态</h2>
          <p class="muted">${isBackendConnected ? "平台已检测到该项目的数据接入，后续复盘会优先使用自动采集与后端回传数据。" : "平台还没有检测到该项目的自动采集或后端回传数据，接入脚本/接口生效后这里会自动变为已接入。"}</p>
        </div>
        <span class="tag ${connectedTag}">${connectedLabel}</span>
      </div>
      <div class="three-col">
        <div class="metric"><span>接入方式</span><strong>${esc(connectedSource)}</strong></div>
        <div class="metric"><span>自动数据</span><strong>${connectedSnapshots.length}</strong></div>
        <div class="metric"><span>最近同步</span><strong>${esc(latestConnectedTime)}</strong></div>
        <div class="metric"><span>Tracking ID</span><strong>${esc(project.trackingId || project.id)}</strong></div>
        <div class="metric"><span>前端采集</span><strong>${autoSnapshots.length}</strong></div>
        <div class="metric"><span>后端回传</span><strong>${ingestSnapshots.length}</strong></div>
      </div>
    </section>
    <div class="two-col">
      <section class="form-card">
        <h2>手动录入数据</h2>
        <form class="form-grid" id="metricForm">
          <label>平台<select name="platform"><option>小红书</option><option>抖音</option><option>视频号</option><option>公众号</option></select></label>
          <label>日期<input name="date" type="date" value="${new Date().toISOString().slice(0, 10)}" /></label>
          <label>曝光<input name="views" type="number" min="0" value="0" /></label>
          <label>点赞<input name="likes" type="number" min="0" value="0" /></label>
          <label>评论<input name="comments" type="number" min="0" value="0" /></label>
          <label>线索<input name="leads" type="number" min="0" value="0" /></label>
          <button class="primary wide" type="submit">保存数据</button>
        </form>
        <button class="secondary wide" type="button" id="runRetroBtn" style="margin-top:12px">运行数据复盘（近 14 天）</button>
        <div id="retroProgress"></div>
      </section>
      <section class="card stack">
        <div class="row"><h2>近期数据快照</h2><span class="tag blue">${snapshots.length} 条</span></div>
        <table class="table">
          <thead><tr><th>来源</th><th>渠道</th><th>日期</th><th>访问</th><th>曝光</th><th>线索</th><th>下单</th><th>收入</th></tr></thead>
          <tbody>
            ${snapshots.length ? snapshots.slice(0, 20).map((item) => {
              const m = item.metrics || {};
              const label = item.source === "auto" ? "自动" : item.source === "ingest" ? "回传" : "手动";
              const tag = item.source === "auto" || item.source === "ingest" ? "green" : "gold";
              return `<tr><td><span class="tag ${tag}">${label}</span></td><td>${esc(item.platform)}</td><td>${esc(item.date)}</td><td>${m.visits || 0}</td><td>${m.views || 0}</td><td>${m.leads || 0}</td><td>${m.orders || 0}</td><td>¥${Number(m.revenue || 0).toFixed(0)}</td></tr>`;
            }).join("") : `<tr><td colspan="8" class="empty">还没有数据。</td></tr>`}
          </tbody>
        </table>
      </section>
    </div>
    <section class="table-card" style="margin-top:14px">
      <h2>复盘报告</h2>
      <div class="list">
        ${reports.length ? reports.map((item) => {
          const gs = item.goalSuggestion;
          const change = gs && gs.action === "调整" && gs.recommendedGoal && gs.recommendedGoal !== project.shortTermGoal;
          return `
          <article class="list-item">
            <div class="item-top"><h3>复盘报告</h3><span class="tag ${item.status === "已确认" ? "green" : item.status === "已拒绝" ? "red" : "gold"}">${esc(item.status)}</span></div>
            <p class="muted">${esc(item.summary)}</p>
            <p class="small">建议选题：${esc((item.nextTopics || []).join("、") || "无")}</p>
            ${gs ? `<p class="small">方向建议：${gs.action === "调整" ? `调整为「${esc(gs.recommendedGoal)}」` : "保持当前方向"}${gs.reason ? `——${esc(gs.reason)}` : ""}</p>` : ""}
            ${change ? `<div class="button-row"><button class="primary small" type="button" data-adopt-goal="${esc(gs.recommendedGoal)}">采纳：把本阶段目标改为「${esc(gs.recommendedGoal)}」</button></div>` : ""}
            <p class="small">${esc(formatDateTime(item.createdAt))}</p>
          </article>
        `;
        }).join("") : `<div class="empty">还没有复盘报告，运行一次数据复盘即可生成，报告会进入审核队列。</div>`}
      </div>
    </section>
  `;

  root.querySelector("#metricForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    try {
      const response = await api.post(`/api/projects/${project.id}/metrics`, data);
      state.metricSnapshots.unshift(response.item);
      form.reset();
      renderMetrics(root);
    } catch (error) {
      alert(`保存失败：${error.message}`);
    }
  });

  root.querySelector("#runRetroBtn").addEventListener("click", () => runRetro(project, root));

  // 采纳复盘报告的方向建议 → 直接改项目的本阶段目标，闭环收回到"方向"。
  root.querySelectorAll("[data-adopt-goal]").forEach((btn) => btn.addEventListener("click", async () => {
    const goal = btn.dataset.adoptGoal;
    if (!confirm(`把本阶段短期目标改为「${goal}」？之后 AI 出选题、写文案都会按这个方向来。`)) return;
    try {
      const response = await api.patch(`/api/projects/${project.id}`, { shortTermGoal: goal });
      const index = state.projects.findIndex((item) => item.id === project.id);
      if (index >= 0) state.projects[index] = response.project;
      document.dispatchEvent(new CustomEvent("ops:refresh"));
    } catch (error) {
      alert(`采纳失败：${error.message}`);
    }
  }));
}

async function runRetro(project, root) {
  const progressEl = root.querySelector("#retroProgress");
  try {
    const created = await api.post(`/api/projects/${project.id}/workflows`, {
      name: `数据复盘 ${new Date().toLocaleDateString("zh-CN")}`,
      type: "数据复盘"
    });
    state.workflows.unshift(created.item);
    const run = await api.post(`/api/workflows/${created.item.id}/run`, {});
    progressEl.innerHTML = `<p class="muted">复盘任务已排队…</p>`;
    const job = await pollJob(run.jobId, {
      onProgress: () => { progressEl.innerHTML = `<p class="muted">正在分析数据…</p>`; }
    });
    if (job.status === "成功") {
      progressEl.innerHTML = `<p class="tag green">复盘完成，报告已进入审核队列。</p>`;
      const bootstrap = await api.get("/api/bootstrap");
      state.retroReports = bootstrap.retroReports || [];
      renderMetrics(root);
    } else {
      progressEl.innerHTML = `<p class="tag red">复盘失败：${job.error || "未知错误"}</p>`;
    }
  } catch (error) {
    progressEl.innerHTML = `<p class="tag red">运行失败：${error.message}</p>`;
  }
}
