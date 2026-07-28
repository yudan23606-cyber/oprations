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

function checkSchedules(now = new Date()) {
  const db = readDatabase();
  const due = db.workflows.filter((workflow) => shouldRunNow(workflow, now));

  return due.map((workflow) => {
    validateScheduledWorkflow(db, workflow);
    transaction((nextDb) => {
      const nextWorkflow = nextDb.workflows.find((item) => item.id === workflow.id);
      if (nextWorkflow) nextWorkflow.lastScheduledRunAt = now.toISOString();
    });
    return jobs.createJob({
      type: "workflow.run",
      projectId: workflow.projectId,
      payload: {
        workflowId: workflow.id,
        platforms: workflow.targetPlatforms,
        userId: workflow.ownerId || "",
        reviewerName: "定时任务"
      }
    });
  });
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
