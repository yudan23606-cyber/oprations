const { id, readDatabase, transaction } = require("./db");

const handlers = {};
const queue = [];
let processing = false;

const PUBLIC_RESULT_ID_FIELDS = Object.freeze([
  "runId", "workflowId", "workflowRunId", "reportId", "newReportId",
  "newTopicId", "newContentId", "videoProjectId", "storyboardJobId"
]);
const PUBLIC_RESULT_ID_LIST_FIELDS = Object.freeze([
  "generatedContentIds", "materialPackIds", "videoProjectIds", "newTopicIds"
]);

function workflowJobDto(job) {
  if (!job || typeof job !== "object") return null;
  const dto = {
    id: String(job.id || ""),
    type: String(job.type || ""),
    projectId: String(job.projectId || ""),
    status: String(job.status || ""),
    progress: {
      done: Number.isFinite(job.progress?.done) ? Math.max(0, Math.trunc(job.progress.done)) : 0,
      total: Number.isFinite(job.progress?.total) ? Math.max(0, Math.trunc(job.progress.total)) : 0
    },
    result: null,
    error: job.error ? "Workflow job failed safely." : "",
    createdAt: String(job.createdAt || ""),
    updatedAt: String(job.updatedAt || "")
  };
  if (job.result && typeof job.result === "object" && !Array.isArray(job.result)) {
    const result = {};
    for (const field of PUBLIC_RESULT_ID_FIELDS) {
      if (typeof job.result[field] === "string" && /^[a-z0-9_-]{1,200}$/i.test(job.result[field])) {
        result[field] = job.result[field];
      }
    }
    for (const field of PUBLIC_RESULT_ID_LIST_FIELDS) {
      if (!Array.isArray(job.result[field])) continue;
      result[field] = job.result[field]
        .filter((value) => typeof value === "string" && /^[a-z0-9_-]{1,200}$/i.test(value))
        .slice(0, 500);
    }
    if (Object.keys(result).length) dto.result = result;
  }
  return dto;
}

function registerHandler(type, handler) {
  handlers[type] = handler;
}

function createJob({ type, projectId, payload }) {
  const job = transaction((db) => {
    db.jobs ||= [];
    const item = {
      id: id("job"),
      type,
      projectId,
      payload,
      status: "排队中",
      progress: { done: 0, total: 0 },
      error: "",
      result: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    db.jobs.unshift(item);
    return item;
  });
  queue.push(job.id);
  processQueue();
  return job;
}

function getJob(jobId) {
  const db = readDatabase();
  return (db.jobs || []).find((item) => item.id === jobId) || null;
}

function updateJob(jobId, patch) {
  return transaction((db) => {
    db.jobs ||= [];
    const job = db.jobs.find((item) => item.id === jobId);
    if (!job) return null;
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    return job;
  });
}

async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    while (queue.length) {
      const jobId = queue.shift();
      const job = getJob(jobId);
      if (!job || job.status !== "排队中") continue;

      const handler = handlers[job.type];
      if (!handler) {
        updateJob(jobId, { status: "失败", error: `未知任务类型：${job.type}` });
        continue;
      }

      updateJob(jobId, { status: "执行中" });
      try {
        const result = await handler(job, (progress) => updateJob(jobId, { progress }));
        updateJob(jobId, { status: "成功", result: result || null });
      } catch (error) {
        updateJob(jobId, { status: "失败", error: error.message || "任务执行失败" });
      }
    }
  } finally {
    processing = false;
  }
}

// 进程重启后，把遗留的"执行中"任务重置为"排队中"并重新入队。
function resumeStaleJobs() {
  transaction((db) => {
    db.jobs ||= [];
    db.jobs.forEach((job) => {
      if (job.status === "执行中") job.status = "排队中";
    });
  });
  const db = readDatabase();
  (db.jobs || [])
    .filter((job) => job.status === "排队中")
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
    .forEach((job) => queue.push(job.id));
  processQueue();
}

module.exports = { registerHandler, createJob, getJob, updateJob, resumeStaleJobs, workflowJobDto };
