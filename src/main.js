import { esc, $, $all } from "./render.js";
import { api, currentProject, hasToken, loadBootstrap, login, logout, session, setCurrentProject, state, ui, saveUiPrefs } from "./store.js";
import { renderReviewQueue } from "./views/reviewQueue.js";
import { renderProjectSpace } from "./views/projectSpace.js";
import { renderWorkflows } from "./views/workflows.js";
import { renderMetrics } from "./views/metrics.js";
import { renderSettings } from "./views/settings.js";

const NAV = [
  ["review", "审核队列"],
  ["projects", "项目空间"],
  ["workflows", "工作流"],
  ["metrics", "数据复盘"],
  ["settings", "系统设置"]
];

const VIEWS = {
  review: { label: "审核队列", render: renderReviewQueue },
  projects: { label: "项目空间", render: renderProjectSpace },
  workflows: { label: "工作流", render: renderWorkflows },
  metrics: { label: "数据复盘", render: renderMetrics },
  settings: { label: "系统设置", render: renderSettings }
};

function showLogin(message) {
  $("#loginScreen").classList.remove("hidden");
  $("#appShell").classList.add("hidden");
  const errorEl = $("#loginError");
  if (message) {
    errorEl.textContent = message;
    errorEl.classList.remove("hidden");
  } else {
    errorEl.classList.add("hidden");
  }
}

function showApp() {
  $("#loginScreen").classList.add("hidden");
  $("#appShell").classList.remove("hidden");
}

function renderNav() {
  $("#nav").innerHTML = NAV.map(([id, label]) => `<button type="button" class="${id === ui.view ? "active" : ""}" data-view="${id}">${label}</button>`).join("");
  $all("#nav button").forEach((btn) => btn.addEventListener("click", () => switchView(btn.dataset.view)));
}

function renderProjectSelect() {
  const select = $("#projectSelect");
  select.innerHTML = state.projects.map((project) => `<option value="${esc(project.id)}">${esc(project.name)}</option>`).join("");
  const active = currentProject();
  if (active) select.value = active.id;
  select.onchange = () => {
    setCurrentProject(select.value);
    renderCurrentView();
  };
}

function renderApiStatus() {
  const el = $("#apiStatus");
  if (session.offline) {
    el.textContent = "离线，只读";
    el.className = "api-status error";
  } else {
    el.textContent = `已连接：${state.user?.name || ""}`;
    el.className = "api-status online";
  }
}

function switchView(view) {
  ui.view = view;
  saveUiPrefs();
  renderShell();
}

function renderShell() {
  renderNav();
  renderProjectSelect();
  renderApiStatus();
  $("#viewTitle").textContent = VIEWS[ui.view]?.label || "审核队列";
  $("#sidebarUser").textContent = state.user ? `${state.user.name} · ${state.user.role}` : "";
  renderCurrentView();
}

function renderCurrentView() {
  const root = $("#viewRoot");
  const view = VIEWS[ui.view] || VIEWS.review;
  view.render(root);
}

// Views mutate state.projects (e.g. deleting a project) then ask the shell
// to redraw the project selector, nav, and current view.
document.addEventListener("ops:refresh", renderShell);

async function boot() {
  if (!hasToken()) {
    showLogin();
    return;
  }
  try {
    await loadBootstrap();
    showApp();
    renderShell();
  } catch (error) {
    showLogin(error.message);
  }
}

$("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget));
  try {
    await login(data.phone, data.password);
    await loadBootstrap();
    showApp();
    renderShell();
  } catch (error) {
    showLogin(error.message);
  }
});

$("#logoutBtn").addEventListener("click", async () => {
  await logout();
  showLogin();
});

$("#createProjectBtn").addEventListener("click", () => $("#projectDialog").showModal());
$("#closeProjectBtn").addEventListener("click", () => $("#projectDialog").close());

$("#projectForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  const data = Object.fromEntries(formData);
  data.businessGoals = formData.getAll("businessGoals");
  try {
    const response = await api.post("/api/projects", data);
    state.projects.unshift(response.project);
    setCurrentProject(response.project.id);
    form.reset();
    $("#projectDialog").close();
    renderShell();
  } catch (error) {
    alert(`创建失败：${error.message}`);
  }
});

boot();
