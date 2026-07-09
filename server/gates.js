// 判断某个审核环节是否需要人工审核。
// autoMode 为全自动总开关：打开后所有环节都自动流转；
// 关闭时按 reviewGates 里每个环节的独立开关决定。
function reviewRequired(settings, node) {
  if (!settings) return true;
  if (settings.autoMode) return false;
  const gates = settings.reviewGates || {};
  return gates[node] !== false;
}

// 选题环节：需要审核 -> 备选（进队列）；否则 -> 使用中（直接可用）。
function initialTopicStatus(settings) {
  return reviewRequired(settings, "topic") ? "备选" : "使用中";
}

// 内容环节：高风险始终人工；mock 演示数据不允许自动通过；
// 其余在关闭内容审核时直接置为审核通过。
function initialContentStatus(settings, { riskLevel, source }) {
  if (riskLevel === "高风险") return "需修改";
  if (reviewRequired(settings, "content")) return "待审核";
  if (source === "mock") return "待审核";
  return "审核通过";
}

// 素材环节：需要审核 -> 等待素材审核；否则 -> 素材通过。
function initialMaterialStatus(settings) {
  return reviewRequired(settings, "material") ? "等待素材审核" : "素材通过";
}

// 复盘环节：需要审核 -> 待审核（进队列）；否则 -> 已确认。
function initialRetroStatus(settings) {
  return reviewRequired(settings, "retro") ? "待审核" : "已确认";
}

// 内容到达“审核通过”后，是否应自动发布（发布环节关闭且非 mock）。
function shouldAutoPublish(settings, content) {
  return content.status === "审核通过" && content.source !== "mock" && !reviewRequired(settings, "publish");
}

module.exports = {
  reviewRequired,
  initialTopicStatus,
  initialMaterialStatus,
  initialContentStatus,
  initialRetroStatus,
  shouldAutoPublish
};
