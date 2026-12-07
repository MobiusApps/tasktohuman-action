// The action's steps: read the inputs, create the task, optionally withdraw this type's older open tasks, optionally
// wait for the decision, and write the outputs. Returns the exit code (0 or 1). Never logs the API key: it is masked
// before anything else, and no message is built from it.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Api, ApiError } from "./api.mjs";
import { InputError, coerceFields, input, readInputs } from "./args.mjs";
import { Log, Outputs } from "./outputs.mjs";
import { waitForTask } from "./poll.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const OPEN_STATES = ["open", "notified", "acknowledged"];
const APPROVING = new Set(["approved", "edited", "done"]);

/**
 * `env`: the process environment (INPUT_*, GITHUB_OUTPUT). `write`: where log lines go. `sleep` and `now` are injected
 * so tests do not wait.
 */
export async function run({
  env,
  write = (text) => process.stdout.write(text),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  const log = new Log(write);
  log.mask(input(env, "api-key"));
  const outputs = new Outputs(env.GITHUB_OUTPUT);
  try {
    const config = readInputs(env);
    const api = new Api({
      baseUrl: config.apiUrl,
      apiKey: config.apiKey,
      userAgent: `tasktohuman-github-action/${VERSION}`,
      sleep,
    });
    return await createAndMaybeWait(config, api, log, outputs, { sleep, now });
  } catch (error) {
    if (error instanceof InputError) log.error(error.message, "TaskToHuman: check the inputs");
    else if (error instanceof ApiError) log.error(error.describe(), "TaskToHuman");
    else log.error(`Unexpected ${error?.name ?? "error"}: ${error?.message ?? error}`, "TaskToHuman");
    return 1;
  }
}

async function createAndMaybeWait(config, api, log, outputs, clock) {
  const { task, replayed } = await api.createTask(await taskBody(config, api, log), config.idempotencyKey ?? randomUUID());
  if (!task?.id) throw new ApiError("POST /v1/tasks: the answer has no task.");
  // A replay with a key the action made up itself is its own retry, not an earlier task.
  const wasReplay = replayed && config.idempotencyKey !== undefined;
  const taskUrl = `${config.appUrl}/tasks/${encodeURIComponent(task.id)}`;
  outputs.set("task-id", task.id);
  outputs.set("task-url", taskUrl);
  outputs.set("state", task.state);
  outputs.set("replayed", wasReplay);
  outputs.set("files", JSON.stringify(task.files ?? []));
  if (wasReplay) log.notice(`This idempotency key already has a task (${task.state}): ${taskUrl}`, "Task already created");
  else log.notice(`Task created${task.test ? " with a test key" : ""}: ${taskUrl}`, "Task created in TaskToHuman");

  if (config.cancelPrevious) await cancelPrevious(api, config.taskType, task, log);
  if (!config.wait) return 0;

  log.info(`Waiting up to ${config.waitTimeoutMinutes} min for the decision (a read every ${config.pollIntervalSeconds} s).`);
  let { task: last, timedOut } = await waitForTask(api, task, {
    timeoutMs: config.waitTimeoutMinutes * 60_000,
    intervalMs: config.pollIntervalSeconds * 1000,
    log,
    ...clock,
  });
  if (timedOut && config.cancelOnTimeout) ({ task: last, withdrawn: timedOut } = await withdraw(api, last, log));
  writeDecision(outputs, last, timedOut);

  const decision = last.decision;
  const approved = Boolean(decision && !decision.automatic && APPROVING.has(decision.action));
  if (timedOut) {
    const message = `No decision within ${config.waitTimeoutMinutes} min (task ${last.state}).`;
    if (config.failUnlessApproved) log.error(message, "TaskToHuman: no decision");
    else log.warning(message, "TaskToHuman: no decision");
  } else {
    const who = decision?.automatic ? "automatically" : `by ${decision?.by?.name ?? "a person"}`;
    const text = `Task ${last.state}: ${decision?.action ?? "no decision"}, ${who}.`;
    if (approved || !config.failUnlessApproved) log.notice(text, "TaskToHuman decision");
    else log.error(`${text} The step fails because no person approved it (fail-unless-approved).`, "TaskToHuman decision");
  }
  return approved || !config.failUnlessApproved ? 0 : 1;
}

/** The POST /v1/tasks body (CreateTaskBody), leaving out what was not given. `fields` win over `payload` per key; the
 *  `files` are uploaded first, one at a time, and named by their ids in the given order. */
async function taskBody(config, api, log) {
  let payload = config.payload;
  if (config.fields) {
    const type = await api.getTaskType(config.taskType);
    payload = { ...(payload ?? {}), ...coerceFields(config.fields, type?.fields) };
  }
  const body = {
    task_type: config.taskType,
    title: config.title,
    payload,
    deadline_minutes: config.deadlineMinutes,
    owner: config.owner,
    urgency: config.urgency,
    callback_url: config.callbackUrl,
    approvers: config.approvers,
    chain: config.chain,
    files: config.files && (await uploadFiles(config.files, api, log)),
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

/** The staged files' ids. Each file is read only now (checked by readInputs before any request). A rerun uploads the
 *  files again: with the same idempotency key the API still returns the same task, as it compares content and names. */
async function uploadFiles(files, api, log) {
  const ids = [];
  for (const file of files) {
    try {
      const staged = await api.uploadFile(file.name, readFileSync(file.realPath));
      if (!staged?.id) throw new ApiError("POST /v1/attachments: the answer has no file id.");
      log.info(`Uploaded ${file.path} (${staged.size} bytes).`);
      ids.push(staged.id);
    } catch (error) {
      if (error instanceof ApiError) {
        error.context = error.status === 429 ? `files: ${file.path} (at most 60 uploads per key and hour)` : `files: ${file.path}`;
      }
      throw error;
    }
  }
  return ids;
}

/**
 * Withdraws this type's open tasks created before `task` (the new one, or the earlier task an idempotency key
 * returned): a newer task created by a later run is never withdrawn by an older one. Failing here does not fail the
 * step (the task exists); it is a warning.
 */
async function cancelPrevious(api, taskType, task, log) {
  try {
    const created = Date.parse(task.created_at);
    const older = [];
    for (const state of OPEN_STATES) {
      for (const other of await api.listTasks(state, taskType)) {
        if (other.id !== task.id && Date.parse(other.created_at) < created) older.push(other);
      }
    }
    for (const other of older) {
      try {
        await api.cancelTask(other.id);
        log.info(`Withdrew the earlier open task ${other.id}.`);
      } catch (error) {
        if (!(error instanceof ApiError) || (error.status !== 409 && error.status !== 404)) throw error;
        log.info(`The earlier task ${other.id} was already finished.`);
      }
    }
    if (older.length === 0) log.info(`No earlier open task of ${taskType} to withdraw.`);
  } catch (error) {
    const text = error instanceof ApiError ? error.describe() : String(error?.message ?? error);
    log.warning(`Could not withdraw the earlier open tasks of ${taskType}: ${text}`, "TaskToHuman: cancel-previous");
  }
}

/** { task, withdrawn }: cancels the task after a timeout. A task that finished meanwhile (409) is read again and
 *  reported as it is (withdrawn false: its decision counts). */
async function withdraw(api, task, log) {
  try {
    const cancelled = await api.cancelTask(task.id);
    log.info("The wait timed out: the task was withdrawn (cancel-on-timeout).");
    return { task: cancelled ?? task, withdrawn: true };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    return { task: await api.getTask(task.id), withdrawn: false };
  }
}

/** The wait-mode outputs. `fields` and `payload` are JSON (`{}` and `null` when there are none). */
function writeDecision(outputs, task, timedOut) {
  const decision = task.decision;
  outputs.set("state", task.state);
  outputs.set("timed-out", timedOut);
  outputs.set("action", decision?.action ?? "");
  outputs.set("automatic", decision ? decision.automatic : "");
  outputs.set("decided-by", decision?.by?.name ?? decision?.by?.id ?? "");
  outputs.set("decided-at", decision?.at ?? "");
  outputs.set("fields", JSON.stringify(decision?.fields ?? {}));
  outputs.set("payload", JSON.stringify(decision?.payload ?? null));
  outputs.set("comment", decision?.comment ?? "");
}
