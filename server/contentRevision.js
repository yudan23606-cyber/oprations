const { buildModelResult } = require("./modelGateway");
const { assessContentRisk, forbiddenWordHits } = require("./risk");
const { executeWorkflowNode } = require("./workflowAi");

function revisionInput(project, topic, original, note) {
  return {
    project,
    topic,
    platform: original.platform,
    contentType: original.contentType || "",
    revisionNote: note || "",
    previousContent: { title: original.title || "", body: original.body || "" }
  };
}

function riskFromModel(project, text, modelResult) {
  const hits = forbiddenWordHits(project, text);
  const output = modelResult.output || {};
  return {
    level: hits.length ? "高风险" : (output.riskLevel || "低风险"),
    summary: hits.length
      ? `命中禁词：${hits.join("、")}。${output.summary || ""}`.trim()
      : (output.summary || "未发现明显风险"),
    hits,
    suggestions: output.suggestions || []
  };
}

async function runContentRevision({ db, original, note, workflowRunId }, dependencies = {}) {
  if (!db || !original) throw new Error("原内容不存在");
  const project = (db.projects || []).find((item) => item.id === original.projectId);
  if (!project) throw new Error("项目不存在");
  const topic = (db.topics || []).find((item) => item.id === original.topicId)
    || { title: original.title, painPoint: "", hook: "", cta: "" };
  const input = revisionInput(project, topic, original, note);
  const workflow = original.workflowId
    ? (db.workflows || []).find((item) => item.id === original.workflowId && item.projectId === original.projectId)
    : null;
  if (original.workflowId && !workflow) throw new Error("工作流不存在");

  if (!workflow) {
    const directGenerate = dependencies.directGenerate || buildModelResult;
    const directReview = dependencies.directReview || assessContentRisk;
    const ai = await directGenerate({ taskType: "文案生成", input });
    const riskText = [ai.output?.title, ai.output?.body, ai.output?.script, ai.output?.coverPrompt]
      .filter(Boolean).join("\n");
    const reviewed = await directReview({ project, text: riskText });
    return { ai, risk: reviewed.risk, riskResult: reviewed.modelResult, workflow: null };
  }

  const executeNode = dependencies.executeNode || executeWorkflowNode;
  const accountId = workflow.platformAccountIds?.[0];
  const ai = await executeNode({
    db, workflow, workflowRunId, accountId,
    nodeKey: "content", capability: "text_generation", taskType: "文案生成", input
  });
  const riskText = [ai.output?.title, ai.output?.body, ai.output?.script, ai.output?.coverPrompt]
    .filter(Boolean).join("\n");
  const riskResult = await executeNode({
    db, workflow, workflowRunId, accountId,
    nodeKey: "review", capability: "review", taskType: "风险审核", input: riskText
  });
  return { ai, risk: riskFromModel(project, riskText, riskResult), riskResult, workflow };
}

module.exports = { runContentRevision };
