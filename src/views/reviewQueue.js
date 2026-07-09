import { esc, formatDateTime, riskTag, $ } from "../render.js";
import { api, canReview, currentProject, ui } from "../store.js";

const KIND_LABEL = { topic: "选题审核", material: "素材审核", content: "成品审核", publish: "发布确认", retro: "复盘审核", knowledge: "知识审核" };

let cards = [];
let selectedIndex = 0;
let keyboardBound = false;
let pendingReviseId = null;

export async function renderReviewQueue(root) {
  const project = currentProject();
  if (!project) {
    root.innerHTML = `<div class="empty-state">还没有可访问的项目，请先在“项目空间”或后台新建项目。</div>`;
    return;
  }
  root.innerHTML = `<div class="loading">正在加载审核队列…</div>`;
  let data;
  try {
    // 各项目相互隔离：审核队列只显示当前所选项目的待审内容。
    data = await api.get(`/api/review-queue?projectId=${encodeURIComponent(project.id)}`);
  } catch (error) {
    root.innerHTML = `<div class="empty-state">加载审核队列失败：${esc(error.message)}</div>`;
    return;
  }
  cards = data.cards || [];
  if (selectedIndex >= cards.length) selectedIndex = Math.max(0, cards.length - 1);
  renderCards(root, project);
  bindKeyboard(root);
}

function renderCards(root, project) {
  const total = cards.length;
  const highRisk = cards.filter((card) => card.risk?.level === "高风险").length;

  root.innerHTML = `
    <div class="review-summary">
      <article class="metric"><span>当前项目</span><strong class="small">${esc(project.name)}</strong></article>
      <article class="metric"><span>今日待审</span><strong>${total}</strong></article>
      <article class="metric"><span>素材/知识</span><strong>${cards.filter((card) => ["material", "knowledge"].includes(card.kind)).length}</strong></article>
      <article class="metric"><span>高风险</span><strong>${highRisk}</strong></article>
      <article class="metric muted-metric"><span>快捷键</span><strong class="small">J/K 移动 · A 通过 · R 打回 · X 拒绝</strong></article>
    </div>
    <div class="review-stream" id="reviewStream">
      ${total ? cards.map((card, index) => cardHtml(card, index === selectedIndex)).join("") : `<div class="empty-state">队列已清空，暂无待审内容。</div>`}
    </div>
  `;

  $all("[data-approve]", root).forEach((btn) => btn.addEventListener("click", () => decide(btn.dataset.approve, btn.dataset.kind, "approve")));
  $all("[data-reject]", root).forEach((btn) => btn.addEventListener("click", () => decide(btn.dataset.reject, btn.dataset.kind, "reject")));
  $all("[data-revise]", root).forEach((btn) => btn.addEventListener("click", () => openRevise(btn.dataset.revise, btn.dataset.kind)));
  $all("[data-expand]", root).forEach((btn) => btn.addEventListener("click", () => {
    const card = btn.closest(".review-card");
    card.classList.toggle("expanded");
  }));
  $all(".review-card", root).forEach((card, index) => card.addEventListener("click", (event) => {
    if (event.target.closest("button")) return;
    selectedIndex = index;
    highlightSelected(root);
  }));
}

function $all(selector, root) {
  return Array.from(root.querySelectorAll(selector));
}

function cardHtml(card, focused) {
  const mockBadge = card.source === "mock" ? `<span class="tag gold">演示数据</span>` : "";
  return `
    <article class="review-card ${focused ? "focused" : ""}" data-id="${esc(card.id)}">
      <div class="review-card-head">
        <div>
          <span class="tag blue">${esc(card.projectName)}</span>
          <span class="tag">${esc(KIND_LABEL[card.kind] || card.kind)}</span>
          ${mockBadge}
          ${riskTag(card.risk?.level)}
        </div>
        <span class="small muted">${esc(formatDateTime(card.createdAt))}</span>
      </div>
      <h3>${esc(card.title)}</h3>
      <p class="review-preview muted">${esc(card.preview || "（无预览内容）")}</p>
      ${card.assetSuggestion ? `<p class="small"><span class="tag gold">素材</span> ${esc(card.assetSuggestion)}</p>` : ""}
      <button class="ghost small" type="button" data-expand>展开全文</button>
      <div class="review-card-actions">
        <button class="primary" type="button" data-approve="${esc(card.id)}" data-kind="${esc(card.kind)}">通过</button>
        <button class="secondary" type="button" data-revise="${esc(card.id)}" data-kind="${esc(card.kind)}">打回</button>
        <button class="danger" type="button" data-reject="${esc(card.id)}" data-kind="${esc(card.kind)}">拒绝</button>
      </div>
    </article>
  `;
}

function highlightSelected(root) {
  $all(".review-card", root).forEach((card, index) => card.classList.toggle("focused", index === selectedIndex));
}

function bindKeyboard(root) {
  if (keyboardBound) return;
  keyboardBound = true;
  document.addEventListener("keydown", (event) => {
    if (ui.view !== "review") return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    const key = event.key.toLowerCase();
    if (!cards.length) return;
    if (key === "j") {
      selectedIndex = Math.min(cards.length - 1, selectedIndex + 1);
      highlightSelected(root);
    } else if (key === "k") {
      selectedIndex = Math.max(0, selectedIndex - 1);
      highlightSelected(root);
    } else if (key === "a") {
      const card = cards[selectedIndex];
      if (card) decide(card.id, card.kind, "approve");
    } else if (key === "r") {
      const card = cards[selectedIndex];
      if (card) openRevise(card.id, card.kind);
    } else if (key === "x") {
      const card = cards[selectedIndex];
      if (card) decide(card.id, card.kind, "reject");
    }
  });
}

async function decide(id, kind, decision, note) {
  if (!canReview()) {
    alert("当前账号没有审核权限（需要审核人员或超级管理员）。");
    return;
  }
  try {
    await api.post(`/api/review/${kind}/${id}/decision`, { decision, note });
  } catch (error) {
    alert(`操作失败：${error.message}`);
    return;
  }
  const root = $("#viewRoot");
  if (root) renderReviewQueue(root);
}

function openRevise(id, kind) {
  pendingReviseId = { id, kind };
  const dialog = document.getElementById("reviseDialog");
  dialog.querySelector('[name="note"]').value = "";
  dialog.showModal();
}

document.addEventListener("submit", (event) => {
  if (event.target.id !== "reviseForm") return;
  event.preventDefault();
  const note = new FormData(event.target).get("note");
  const dialog = document.getElementById("reviseDialog");
  if (pendingReviseId) {
    decide(pendingReviseId.id, pendingReviseId.kind, "revise", note);
    pendingReviseId = null;
  }
  dialog.close();
  event.target.reset();
});

document.addEventListener("click", (event) => {
  if (event.target.id === "closeReviseBtn") {
    document.getElementById("reviseDialog").close();
  }
});
