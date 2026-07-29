const { readDatabase, transaction } = require("./db");
const jobs = require("./jobs");
const { validateWorkflowExecutionAccounts } = require("./workflowAi");
const { validateWorkflowExecutionCharacter } = require("./characterPrompt");

const CHECK_INTERVAL_MS = 60 * 1000;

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
      created.push(createJob({
        type: "workflow.run",
        projectId: workflow.projectId,
        payload: {
          workflowId: workflow.id,
          platforms: workflow.targetPlatforms,
          userId: workflow.ownerId || "",
          reviewerName: "定时任务"
        }
      }));
    } catch {
      try {
        logFailure({ scheduleId: safeScheduleId(workflow?.id), error: "scheduled workflow failed" });
      } catch {}
    }
  }
  return created;
}

function validateScheduledWorkflow(db, workflow) {
  validateWorkflowExecutionAccounts(db, workflow);
  return validateWorkflowExecutionCharacter(db, workflow, workflow.platformAccountIds?.[0]);
}

let intervalHandle = null;

function start() {
  if (intervalHandle) return;
  intervalHandle = setInterval(() => checkSchedules(), CHECK_INTERVAL_MS);
}

function stop() {
  clearInterval(intervalHandle);
  intervalHandle = null;
}

module.exports = { start, stop, checkSchedules, shouldRunNow, parseDailyTrigger, parseCronTrigger, validateScheduledWorkflow };
