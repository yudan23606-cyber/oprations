const { buildModelResult } = require("./modelGateway");

const GLOBAL_HIGH_RISK_WORDS = ["包过", "保证", "百分百", "官方指定", "内部渠道"];

function forbiddenWordHits(project, text) {
  const projectWords = String(project?.forbiddenWords || "")
    .split(/[、,，/]/)
    .map((word) => word.trim())
    .filter(Boolean);
  const allWords = [...new Set([...projectWords, ...GLOBAL_HIGH_RISK_WORDS])];
  return allWords.filter((word) => text.includes(word));
}

// Local forbidden-word screen + model-layer risk review (real model when in
// real mode, existing mock heuristic when in mock mode via buildModelResult).
async function assessContentRisk({ project, text }) {
  const hits = forbiddenWordHits(project, text);
  const modelResult = await buildModelResult({ taskType: "风险审核", input: text });
  const modelOutput = modelResult.output || {};
  const level = hits.length ? "高风险" : (modelOutput.riskLevel || "低风险");
  const summary = hits.length
    ? `命中禁词：${hits.join("、")}。${modelOutput.summary || ""}`.trim()
    : (modelOutput.summary || "未发现明显风险");
  return {
    risk: { level, summary, hits, suggestions: modelOutput.suggestions || [] },
    modelResult
  };
}

module.exports = { assessContentRisk, forbiddenWordHits, GLOBAL_HIGH_RISK_WORDS };
