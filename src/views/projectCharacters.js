import { esc, $all } from "../render.js";
import {
  api,
  currentProject,
  invalidateCharacterData,
  loadCharacterDetail,
  loadProjectCharacters,
  session,
  state
} from "../store.js";
import { beginCharacterRender, createMutationCoordinator, isCurrentCharacterRender, loadGrantedCharacterDetailWithFallback, renderCharacterDetail } from "./characterDetail.js";

const INACTIVE = new Set(["inactive", "disabled", "停用"]);

export function canManageProjectCharacters(project) {
  if (!state.user || !project) return false;
  if (state.user.role === "超级管理员") return true;
  const membership = state.projectMembers.find((item) => item.projectId === project.id && item.userId === state.user.id);
  return Boolean(membership && (project.ownerId === state.user.id
    || membership.role === "项目负责人"
    || (membership.permissions || []).includes("project:admin")));
}

export function characterCardMarkup({ character, ownerAccount, promptVersion, counts = {}, accessSource, accountId = "", accountIds = [] }) {
  const inactive = INACTIVE.has(character.status);
  return `<article class="character-card" data-character-card="${esc(character.id)}">
    <div class="item-top"><div><p class="eyebrow">${accessSource === "granted" ? "外部授权" : "项目自有"}</p><h3>${esc(character.name)}</h3></div><span class="tag ${inactive ? "red" : "green"}">${inactive ? "停用" : "启用"}</span></div>
    <p class="muted">${esc(character.summary || "暂无角色简介")}</p>
    <dl class="character-card-meta">
      <div><dt>归属账号</dt><dd>${esc(ownerAccount?.accountName || (character.ownerAccountId ? "账号信息不可查看" : "-"))}</dd></div>
      <div><dt>当前版本</dt><dd>V${esc(promptVersion?.version || "-")}</dd></div>
      <div><dt>参考素材</dt><dd>${esc(counts.references ?? "-")}</dd></div>
      <div><dt>授权</dt><dd>${esc(counts.grants ?? "-")}</dd></div>
      <div><dt>使用</dt><dd>${esc(counts.usage ?? "-")}</dd></div>
    </dl>
    <div class="button-row"><button class="secondary small" type="button" data-open-character="${esc(character.id)}" data-access-source="${esc(accessSource)}" data-account-id="${esc(accountId)}" data-account-ids="${esc(JSON.stringify(accountIds))}">${accessSource === "granted" ? "查看并使用" : "查看详情"}</button></div>
  </article>`;
}

export function characterCountsForBundle(bundle, accessSource = "owned") {
  if (!bundle) return {};
  const references = Array.isArray(bundle.references) ? bundle.references.length : "不可查看";
  if (accessSource !== "owned" || !bundle.managementLoaded) {
    return { references, grants: "不可查看", usage: "不可查看" };
  }
  return {
    references,
    grants: Array.isArray(bundle.grants) ? bundle.grants.length : "不可查看",
    usage: Array.isArray(bundle.usage) ? bundle.usage.length : "不可查看"
  };
}

export function hasLoadedCharacterDetail(results) {
  return results.some((result) => result.status === "fulfilled");
}

export function shouldRenderHydratedProject(expectedProjectId, activeProjectId, results) {
  return expectedProjectId === activeProjectId && hasLoadedCharacterDetail(results);
}

function detailBundle(projectId, characterId, accountId = "") {
  return state.characterDetails[`${projectId}:${characterId}:${accountId || "owned"}`];
}

function ownedCard(project, character) {
  const bundle = detailBundle(project.id, character.id);
  return {
    character: bundle?.item || character,
    ownerAccount: bundle?.item?.ownerAccount || state.platformAccounts.find((item) => item.id === character.ownerAccountId),
    promptVersion: bundle?.item?.currentPromptVersion || bundle?.promptVersions?.find((item) => item.id === character.currentPromptVersionId),
    counts: characterCountsForBundle(bundle, "owned"),
    accessSource: "owned"
  };
}

function grantedCards(projectId) {
  const grouped = new Map();
  for (const access of state.availableCharactersByProject[projectId] || []) {
    if (access.source !== "granted") continue;
    const character = access.character;
    const existing = grouped.get(character.id);
    if (existing) {
      existing.accountIds.push(access.consumerAccountId);
      continue;
    }
    const bundle = detailBundle(projectId, character.id, access.consumerAccountId);
    grouped.set(character.id, {
      character: bundle?.item || character,
      ownerAccount: access.ownerAccount,
      promptVersion: access.promptVersion,
      counts: bundle ? characterCountsForBundle(bundle, "granted") : { grants: "不可查看", usage: "不可查看" },
      accessSource: "granted",
      accountId: access.consumerAccountId,
      accountIds: [access.consumerAccountId]
    });
  }
  return [...grouped.values()].map((card) => {
    const preferredAccountId = card.accountIds.find((candidate) => detailBundle(projectId, card.character.id, candidate));
    if (!preferredAccountId) return card;
    const bundle = detailBundle(projectId, card.character.id, preferredAccountId);
    return {
      ...card,
      accountId: preferredAccountId,
      character: bundle.item || card.character,
      counts: characterCountsForBundle(bundle, "granted")
    };
  });
}

function createForm(project) {
  const accounts = state.platformAccounts.filter((item) => item.projectId === project.id && !INACTIVE.has(item.status));
  return `<section class="form-card stack">
    <div><h2>新建角色</h2><p class="small muted">角色永久保留历史版本；需要停用时不会物理删除。</p></div>
    <form class="form-grid" id="createCharacterForm">
      <label>角色名称<input name="name" required placeholder="例如：品牌主理人" /></label>
      <label>角色类型<input name="type" required placeholder="例如：品牌人格" /></label>
      <label>归属账号<select name="ownerAccountId" required><option value="">请选择账号</option>${accounts.map((account) => `<option value="${esc(account.id)}">${esc(account.accountName)}</option>`).join("")}</select></label>
      <label>版本说明<input name="changeSummary" value="首次创建" /></label>
      <label class="wide">角色简介<textarea name="summary" placeholder="告诉团队这个角色负责什么"></textarea></label>
      <label class="wide">初始 Prompt<textarea name="prompt" required placeholder="描述角色的身份、表达习惯与边界"></textarea></label>
      <button class="primary wide" type="submit" data-character-mutation ${session.connected ? "" : "disabled"}>创建角色</button>
    </form>
    <div class="small muted" id="characterCreateError" role="alert"></div>
  </section>`;
}

function listSection(title, description, cards, emptyText) {
  return `<section class="card stack character-list-section">
    <div class="row"><div><h2>${title}</h2><p class="small muted">${description}</p></div><span class="tag blue">${cards.length} 个</span></div>
    <div class="character-card-grid">${cards.length ? cards.map(characterCardMarkup).join("") : `<div class="empty">${emptyText}</div>`}</div>
  </section>`;
}

function grantedOutSection(owned, canManage) {
  if (!canManage) return `<div class="panel"><p class="small muted">仅项目负责人可查看对外授权明细。</p></div>`;
  const countsKnown = owned.every((item) => Number.isFinite(item.counts.grants));
  if (!countsKnown) {
    return `<section class="card stack character-list-section">
      <div class="row"><div><h2>已授权给其他项目</h2><p class="small muted">展示已有对外授权的自有角色。</p></div><span class="tag blue">待加载</span></div>
      <div class="empty">授权明细正在加载或暂不可用，页面不会用 0 代替未知结果。</div>
    </section>`;
  }
  const grantedOut = owned.filter((item) => item.counts.grants > 0);
  return listSection("已授权给其他项目", "展示已有对外授权的自有角色。", grantedOut, "尚未向其他项目授权角色。");
}

export function renderProjectCharacters(root, project) {
  const renderToken = beginCharacterRender(root);
  const canManage = canManageProjectCharacters(project);
  const owned = (state.charactersByProject[project.id] || []).map((item) => ownedCard(project, item));
  const grantedIn = grantedCards(project.id);

  root.innerHTML = `<div class="character-center stack">
    <div class="character-center-head"><div><p class="eyebrow">项目角色中心</p><h1>统一管理品牌角色与使用授权</h1><p class="muted">自有角色可持续迭代；外部授权角色只能查看并用于当前项目。</p></div></div>
    ${canManage ? createForm(project) : `<div class="panel"><p class="small muted">你可以查看本项目角色；创建、修改和授权由项目负责人管理。</p></div>`}
    ${listSection("自有角色", "归属于当前项目，可按权限维护资料与版本。", owned, "当前项目还没有自有角色。")}
    ${listSection("获授权角色", "由其他项目授权，只能读取并用于工作流。", grantedIn, "当前项目暂无外部授权角色。")}
    ${grantedOutSection(owned, canManage)}
  </div>`;

  const createCharacterForm = root.querySelector("#createCharacterForm");
  const createErrorRoot = root.querySelector("#characterCreateError");
  const refreshCreatedCharacters = async () => {
    invalidateCharacterData(project.id);
    await loadProjectCharacters(project.id, { force: true });
    if (currentProject()?.id === project.id && isCurrentCharacterRender(root, renderToken)) {
      renderProjectCharacters(root, project);
    }
  };
  const showCreateRefreshFailure = (error) => {
    if (!isCurrentCharacterRender(root, renderToken) || !createErrorRoot) return;
    createErrorRoot.innerHTML = `<span>角色已创建，但列表刷新失败：${esc(error.message)}</span> <button class="ghost small" type="button" id="retryCreatedCharacterRefresh">仅重试刷新</button>`;
    createErrorRoot.querySelector("#retryCreatedCharacterRefresh")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await refreshCreatedCharacters();
      } catch (retryError) {
        showCreateRefreshFailure(retryError);
      } finally {
        if (button.isConnected) button.disabled = false;
      }
    });
  };
  let createRefreshRequired = false;
  const runCreate = createMutationCoordinator({
    refresh: refreshCreatedCharacters,
    setPending: (pending) => {
      $all("input, textarea, select, button", createCharacterForm || root).forEach((control) => { control.disabled = pending || createRefreshRequired; });
    },
    onMutationSuccess: () => {
      createRefreshRequired = true;
      if (createErrorRoot) createErrorRoot.textContent = "角色已创建，正在刷新列表…";
    },
    onMutationError: (error) => {
      if (isCurrentCharacterRender(root, renderToken) && createErrorRoot) createErrorRoot.textContent = `创建失败：${error.message}`;
    },
    onRefreshSuccess: () => { createRefreshRequired = false; },
    onRefreshError: showCreateRefreshFailure
  });
  createCharacterForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const payload = Object.fromEntries(new FormData(form));
    runCreate(() => api.post(`/api/projects/${project.id}/characters`, payload));
  });

  $all("[data-open-character]", root).forEach((button) => button.addEventListener("click", () => {
    let accountIds = [];
    try { accountIds = JSON.parse(button.dataset.accountIds || "[]"); } catch { accountIds = []; }
    renderCharacterDetail(root, {
      project,
      characterId: button.dataset.openCharacter,
      accountId: button.dataset.accountId,
      accountIds,
      accessSource: button.dataset.accessSource,
      canManage,
      onBack: () => renderProjectCharacters(root, project)
    });
  }));

  const detailLoads = [];
  for (const item of owned) {
    if (!detailBundle(project.id, item.character.id) || (canManage && !detailBundle(project.id, item.character.id).managementLoaded)) {
      detailLoads.push(loadCharacterDetail(project.id, item.character.id, { includeManagement: canManage }));
    }
  }
  for (const item of grantedIn) {
    if (!detailBundle(project.id, item.character.id, item.accountId)) {
      detailLoads.push(loadGrantedCharacterDetailWithFallback(project.id, item.character.id, item.accountIds).then((result) => result.bundle));
    }
  }
  if (detailLoads.length) {
    Promise.allSettled(detailLoads).then((results) => {
      if (shouldRenderHydratedProject(project.id, currentProject()?.id, results)
        && isCurrentCharacterRender(root, renderToken)
        && state.charactersByProject[project.id]) renderProjectCharacters(root, project);
    });
  }
}
