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
import { beginCharacterRender, isCurrentCharacterRender, renderCharacterDetail } from "./characterDetail.js";

const INACTIVE = new Set(["inactive", "disabled", "停用"]);

export function canManageProjectCharacters(project) {
  if (!state.user || !project) return false;
  if (state.user.role === "超级管理员") return true;
  const membership = state.projectMembers.find((item) => item.projectId === project.id && item.userId === state.user.id);
  return Boolean(membership && (project.ownerId === state.user.id
    || membership.role === "项目负责人"
    || (membership.permissions || []).includes("project:admin")));
}

export function characterCardMarkup({ character, ownerAccount, promptVersion, counts = {}, accessSource, accountId = "" }) {
  const inactive = INACTIVE.has(character.status);
  return `<article class="character-card" data-character-card="${esc(character.id)}">
    <div class="item-top"><div><p class="eyebrow">${accessSource === "granted" ? "外部授权" : "项目自有"}</p><h3>${esc(character.name)}</h3></div><span class="tag ${inactive ? "red" : "green"}">${inactive ? "停用" : "启用"}</span></div>
    <p class="muted">${esc(character.summary || "暂无角色简介")}</p>
    <dl class="character-card-meta">
      <div><dt>归属账号</dt><dd>${esc(ownerAccount?.accountName || character.ownerAccountId || "-")}</dd></div>
      <div><dt>当前版本</dt><dd>V${esc(promptVersion?.version || "-")}</dd></div>
      <div><dt>参考素材</dt><dd>${esc(counts.references ?? "-")}</dd></div>
      <div><dt>授权</dt><dd>${esc(counts.grants ?? (accessSource === "granted" ? 1 : "-"))}</dd></div>
      <div><dt>使用</dt><dd>${esc(counts.usage ?? "-")}</dd></div>
    </dl>
    <div class="button-row"><button class="secondary small" type="button" data-open-character="${esc(character.id)}" data-access-source="${esc(accessSource)}" data-account-id="${esc(accountId)}">${accessSource === "granted" ? "查看并使用" : "查看详情"}</button></div>
  </article>`;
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
    counts: bundle ? { references: bundle.references.length, grants: bundle.grants.length, usage: bundle.usage.length } : {},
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
      counts: bundle ? { references: bundle.references.length, grants: 1, usage: "-" } : { grants: 1 },
      accessSource: "granted",
      accountId: access.consumerAccountId,
      accountIds: [access.consumerAccountId]
    });
  }
  return [...grouped.values()];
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
      <button class="primary wide" type="submit" ${session.connected ? "" : "disabled"}>创建角色</button>
    </form>
    <p class="small muted" id="characterCreateError" role="alert"></p>
  </section>`;
}

function listSection(title, description, cards, emptyText) {
  return `<section class="card stack character-list-section">
    <div class="row"><div><h2>${title}</h2><p class="small muted">${description}</p></div><span class="tag blue">${cards.length} 个</span></div>
    <div class="character-card-grid">${cards.length ? cards.map(characterCardMarkup).join("") : `<div class="empty">${emptyText}</div>`}</div>
  </section>`;
}

export function renderProjectCharacters(root, project) {
  const renderToken = beginCharacterRender(root);
  const canManage = canManageProjectCharacters(project);
  const owned = (state.charactersByProject[project.id] || []).map((item) => ownedCard(project, item));
  const grantedIn = grantedCards(project.id);
  const grantedOut = owned.filter((item) => Number(item.counts.grants) > 0);

  root.innerHTML = `<div class="character-center stack">
    <div class="character-center-head"><div><p class="eyebrow">项目角色中心</p><h1>统一管理品牌角色与使用授权</h1><p class="muted">自有角色可持续迭代；外部授权角色只能查看并用于当前项目。</p></div></div>
    ${canManage ? createForm(project) : `<div class="panel"><p class="small muted">你可以查看本项目角色；创建、修改和授权由项目负责人管理。</p></div>`}
    ${listSection("自有角色", "归属于当前项目，可按权限维护资料与版本。", owned, "当前项目还没有自有角色。")}
    ${listSection("获授权角色", "由其他项目授权，只能读取并用于工作流。", grantedIn, "当前项目暂无外部授权角色。")}
    ${listSection("已授权给其他项目", "展示已有对外授权的自有角色。", grantedOut, canManage ? "尚未向其他项目授权角色。" : "仅项目负责人可查看授权明细。")}
  </div>`;

  root.querySelector("#createCharacterForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const payload = Object.fromEntries(new FormData(form));
    const errorRoot = root.querySelector("#characterCreateError");
    try {
      await api.post(`/api/projects/${project.id}/characters`, payload);
      invalidateCharacterData(project.id);
      await loadProjectCharacters(project.id, { force: true });
      if (currentProject()?.id === project.id && isCurrentCharacterRender(root, renderToken)) {
        renderProjectCharacters(root, project);
      }
    } catch (error) {
      if (isCurrentCharacterRender(root, renderToken)) errorRoot.textContent = `创建失败：${error.message}`;
    }
  });

  $all("[data-open-character]", root).forEach((button) => button.addEventListener("click", () => {
    renderCharacterDetail(root, {
      project,
      characterId: button.dataset.openCharacter,
      accountId: button.dataset.accountId,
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
      detailLoads.push(loadCharacterDetail(project.id, item.character.id, { accountId: item.accountId }));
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
