const { readDatabase, transaction } = require("./db");
const jobs = require("./jobs");
const {
  buildWorkflowRunDelivery,
  validateM3WorkflowRuntime,
  validateWorkflowExecutionAccounts
} = require("./workflowAi");
const { validateWorkflowExecutionCharacter } = require("./characterPrompt");
const {
  STORYBOARD_JOB_TYPES,
  isRecoverableStoryboardJob,
  processStoryboardJob,
  queueStoryboardJob
} = require("./storyboardJobs");

const DEFAULT_CHECK_INTERVAL_MS = 60 * 1000;
const MIN_CHECK_INTERVAL_MS = 10;
const MAX_CHECK_INTERVAL_MS = 2_147_483_647;

function resolveCheckIntervalMs(value) {
  const configured = Number(value);
  if (!Number.isSafeInteger(configured) || configured < MIN_CHECK_INTERVAL_MS) {
    return DEFAULT_CHECK_INTERVAL_MS;
  }
  return Math.min(configured, MAX_CHECK_INTERVAL_MS);
}

const CHECK_INTERVAL_MS = resolveCheckIntervalMs(process.env.STORYBOARD_JOB_CHECK_INTERVAL_MS);

function parseDailyTrigger(trigger) {
  const match = /^daily@(\d{1,2}):(\d{2})$/.exec(String(trigger || "").trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function matchCronField(field, value) {
  if (field === "*") return true;
  return field.split(",").some((part) => Number(part) === value);
}

function parseCronTrigger(trigger) {
  const parts = String(trigger || "").trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

function cronMatchesNow(cron, now) {
  return matchCronField(cron.minute, now.getMinutes())
    && matchCronField(cron.hour, now.getHours())
    && matchCronField(cron.dayOfMonth, now.getDate())
    && matchCronField(cron.month, now.getMonth() + 1)
    && matchCronField(cron.dayOfWeek, now.getDay());
}

function minuteKey(date) {
  return date.toISOString().slice(0, 16);
}

function shouldRunNow(workflow, now) {
  const daily = parseDailyTrigger(workflow.trigger);
  const cron = daily ? null : parseCronTrigger(workflow.trigger);
  if (!daily && !cron) return false;

  const matches = daily
    ? now.getHours() === daily.hour && now.getMinutes() === daily.minute
    : cronMatchesNow(cron, now);
  if (!matches) return false;

  if (workflow.lastScheduledRunAt && minuteKey(new Date(workflow.lastScheduledRunAt)) === minuteKey(now)) {
    return false;
  }
  return true;
}

function safeScheduleId(value) {
  const id = String(value || "");
  return /^[a-z0-9_-]{1,100}$/i.test(id) ? id : "unknown-schedule";
}

function checkSchedules(now = new Date(), dependencies = {}) {
  const load = dependencies.readDatabase || readDatabase;
  const transact = dependencies.transaction || transaction;
  const createJob = dependencies.createJob || jobs.createJob;
  const queueM3Job = dependencies.queueStoryboardJob || queueStoryboardJob;
  const logFailure = dependencies.logFailure
    || ((failure) => console.error("Scheduled workflow failed", failure));
  const db = load();
  const created = [];

  for (const workflow of Array.isArray(db.workflows) ? db.workflows : []) {
    try {
      if (!shouldRunNow(workflow, now)) continue;
      validateScheduledWorkflow(db, workflow);
      transact((nextDb) => {
        const nextWorkflow = nextDb.workflows.find((item) => item?.id === workflow.id);
        if (nextWorkflow) nextWorkflow.lastScheduledRunAt = now.toISOString();
      });
      const delivery = workflow.m3?.enabled === true
        ? buildWorkflowRunDelivery(db, workflow, {
            platforms: workflow.targetPlatforms,
            userId: workflow.ownerId || "",
            reviewerName: "定时任务"
          }, { id: workflow.ownerId || "" })
        : {
            type: "workflow.run",
            projectId: workflow.projectId,
            payload: {
              executionMode: "legacy",
              workflowId: workflow.id,
              platforms: workflow.targetPlatforms,
              userId: workflow.ownerId || "",
              reviewerName: "定时任务"
            }
          };
      created.push(createJob(delivery));
    } catch {
      try {
        logFailure({ scheduleId: safeScheduleId(workflow?.id), error: "scheduled workflow failed" });
      } catch {}
    }
  }
  for (const schedule of Array.isArray(db.storyboardSchedules) ? db.storyboardSchedules : []) {
    try {
      if (!shouldRunNow(schedule, now)) continue;
      const queued = transact((nextDb) => {
        const nextSchedule = (nextDb.storyboardSchedules || [])
          .find((item) => item?.id === schedule.id);
        if (!nextSchedule) throw new Error("Storyboard schedule is not available");
        const job = queueM3Job(
          nextDb,
          { projectId: nextSchedule.projectId, videoProjectId: nextSchedule.videoProjectId },
          nextSchedule.type,
          nextSchedule.input || {},
          { id: nextSchedule.actorId || nextSchedule.ownerId || "" }
        );
        nextSchedule.lastScheduledRunAt = now.toISOString();
        return job;
      });
      created.push(queued);
    } catch {
      try {
        logFailure({ scheduleId: safeScheduleId(schedule?.id), error: "scheduled storyboard failed" });
      } catch {}
    }
  }
  return created;
}

async function checkStoryboardJobs(dependencies = {}) {
  const load = dependencies.readDatabase || readDatabase;
  const processor = dependencies.processStoryboardJob || processStoryboardJob;
  const logFailure = dependencies.logFailure
    || ((failure) => console.error("Storyboard job failed", failure));
  const db = load();
  const nowValue = typeof dependencies.now === "function" ? dependencies.now() : new Date();
  const now = nowValue instanceof Date ? nowValue : new Date(nowValue);
  const supported = new Set(STORYBOARD_JOB_TYPES);
  const pending = (Array.isArray(db.jobs) ? db.jobs : [])
    .filter((job) => job && supported.has(job.type) && isRecoverableStoryboardJob(job, now))
    .map((job) => ({
      id: job.id,
      type: job.type,
      projectId: job.projectId,
      videoProjectId: job.videoProjectId,
      idempotencyKey: job.idempotencyKey
    }));
  const completed = [];
  for (const job of pending) {
    try {
      completed.push(await processor(job, dependencies));
    } catch {
      try {
        logFailure({ jobId: safeScheduleId(job.id), error: "storyboard job failed" });
      } catch {}
    }
  }
  return completed;
}

function validateScheduledWorkflow(db, workflow) {
  if (workflow.m3?.enabled === true) {
    return validateM3WorkflowRuntime(db, workflow, { id: workflow.ownerId || "" });
  }
  validateWorkflowExecutionAccounts(db, workflow);
  return validateWorkflowExecutionCharacter(db, workflow, workflow.platformAccountIds?.[0]);
}

let intervalHandle = null;

async function runTick() {
  try {
    checkSchedules();
  } catch {}
  try {
    await checkStoryboardJobs();
  } catch {}
}

function start() {
  if (intervalHandle) return;
  void checkStoryboardJobs().catch(() => {});
  intervalHandle = setInterval(() => { void runTick(); }, CHECK_INTERVAL_MS);
}

function stop() {
  clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = {
  start,
  stop,
  checkSchedules,
  checkStoryboardJobs,
  resolveCheckIntervalMs,
  shouldRunNow,
  parseDailyTrigger,
  parseCronTrigger,
  validateScheduledWorkflow
};
