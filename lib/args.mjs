// Reads and checks the action's inputs (action.yml). The runner passes each input as the environment variable
// INPUT_<NAME> (upper case, hyphens kept). Everything is checked before any request is sent; values the API judges
// itself (owner, urgency, callback URL, the title's length) are passed on as they are.

import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export class InputError extends Error {}

export const MAX_FILES = 10;

const KEY_PREFIXES = ["tth_live_", "tth_test_"];

/** The input's value, trimmed; "" when not set. */
export function input(env, name) {
  return (env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`] ?? "").trim();
}

/** true / false (any letter case, as YAML writes them); `fallback` when empty. */
export function parseBoolean(name, text, fallback) {
  if (text === "") return fallback;
  const lower = text.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  throw new InputError(`${name} must be true or false, not "${text}".`);
}

/** A whole number from `min` to `max`; `fallback` when empty (undefined: leave it out). */
export function parseInteger(name, text, min, max, fallback) {
  if (text === "") return fallback;
  if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
    throw new InputError(`${name} must be a whole number from ${min} to ${max}, not "${text}".`);
  }
  return Number(text);
}

/** JSON of the given kind ("object" or "array"); undefined when empty. */
export function parseJson(name, text, kind) {
  if (text === "") return undefined;
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new InputError(`${name} is not valid JSON (${error.message}).`);
  }
  const isArray = Array.isArray(value);
  const ok = kind === "array" ? isArray : value !== null && typeof value === "object" && !isArray;
  if (!ok) throw new InputError(`${name} must be a JSON ${kind}.`);
  return value;
}

/** `key=value` lines (the value is the rest of the line, may be empty); blank lines are skipped. */
export function parseFields(text) {
  const fields = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const at = line.indexOf("=");
    const key = at < 0 ? "" : line.slice(0, at).trim();
    if (!key) throw new InputError(`fields: each line must be key=value, not "${line}".`);
    fields[key] = line.slice(at + 1).trim();
  }
  return fields;
}

/**
 * Turns `fields` values into the task type's field types (GET /v1/task-types/{key} `fields[].type`): number and
 * boolean become JSON numbers and booleans; every other type, and a key the type does not have, stays text (the API
 * refuses an unknown key with its own message).
 */
export function coerceFields(fields, typeFields) {
  const types = Object.fromEntries((typeFields ?? []).map((f) => [f.key, f.type]));
  const out = {};
  for (const [key, text] of Object.entries(fields)) {
    if (types[key] === "number") {
      const number = Number(text);
      if (text === "" || !Number.isFinite(number)) {
        throw new InputError(`fields: ${key} is a number field, and "${text}" is not a number.`);
      }
      out[key] = number;
    } else if (types[key] === "boolean") {
      out[key] = parseBoolean(`fields: ${key} (a yes/no field)`, text, undefined);
      if (out[key] === undefined) throw new InputError(`fields: ${key} is a yes/no field: give true or false.`);
    } else {
      out[key] = text;
    }
  }
  return out;
}

/**
 * `files`: one path per line, relative to the workspace (GITHUB_WORKSPACE); blank lines are skipped. Each must be a
 * regular file inside the workspace once symlinks are resolved. [{ path, name, realPath }] in the given order; `name`
 * (the path's last part) is the name the people see.
 */
export function parseFiles(text, workspace) {
  const paths = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
  if (paths.length > MAX_FILES) throw new InputError(`files: at most ${MAX_FILES} files, not ${paths.length}.`);
  if (!workspace) throw new InputError("files needs GITHUB_WORKSPACE (the runner sets it): the paths are relative to it.");
  let root;
  try {
    root = realpathSync(workspace);
  } catch {
    throw new InputError(`files: the workspace ${workspace} does not exist.`);
  }
  return paths.map((path) => {
    let realPath;
    try {
      realPath = realpathSync(resolve(root, path));
    } catch {
      throw new InputError(`files: ${path} does not exist in the workspace.`);
    }
    const inside = relative(root, realPath);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new InputError(`files: ${path} is outside the workspace.`);
    }
    if (!statSync(realPath).isFile()) throw new InputError(`files: ${path} is not a file.`);
    return { path, name: basename(path), realPath };
  });
}

/** The API's address: https, or http only for this machine (local tests). No path, query or credentials. */
export function parseBaseUrl(name, text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new InputError(`${name} is not a URL: "${text}".`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new InputError(`${name} must start with https:// (plain http only for localhost).`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new InputError(`${name} must be a plain address, without credentials, query or fragment.`);
  }
  return url.href.replace(/\/+$/, "");
}

/** Every input, checked. Throws InputError with a message that never contains the API key. */
export function readInputs(env) {
  const apiKey = input(env, "api-key");
  if (!apiKey) throw new InputError("api-key is required (a TaskToHuman API key, from a secret).");
  if (!KEY_PREFIXES.some((p) => apiKey.startsWith(p)) || /\s/.test(apiKey)) {
    throw new InputError("api-key must be a TaskToHuman API key (tth_live_… or tth_test_…).");
  }
  const taskType = input(env, "task-type");
  if (!taskType) throw new InputError("task-type is required (the key of one of your task types).");

  const idempotencyKey = input(env, "idempotency-key");
  if (idempotencyKey && !/^[\x21-\x7e](?:[\x20-\x7e]{0,253}[\x21-\x7e])?$/.test(idempotencyKey)) {
    throw new InputError("idempotency-key must be 1 to 255 printable ASCII characters.");
  }
  const fieldsText = input(env, "fields");
  const filesText = input(env, "files");
  const wait = parseBoolean("wait", input(env, "wait"), false);

  return {
    apiKey,
    apiUrl: parseBaseUrl("api-url", input(env, "api-url") || "https://api.tasktohuman.com"),
    appUrl: parseBaseUrl("app-url", input(env, "app-url") || "https://app.tasktohuman.com"),
    taskType,
    title: input(env, "title") || undefined,
    payload: parseJson("payload", input(env, "payload"), "object"),
    fields: fieldsText ? parseFields(fieldsText) : undefined,
    deadlineMinutes: parseInteger("deadline-minutes", input(env, "deadline-minutes"), 1, 525600, undefined),
    owner: input(env, "owner") || undefined,
    urgency: input(env, "urgency") || undefined,
    callbackUrl: input(env, "callback-url") || undefined,
    approvers: parseJson("approvers", input(env, "approvers"), "array"),
    chain: parseJson("chain", input(env, "chain"), "array"),
    files: filesText ? parseFiles(filesText, env.GITHUB_WORKSPACE) : undefined,
    idempotencyKey: idempotencyKey || undefined,
    cancelPrevious: parseBoolean("cancel-previous", input(env, "cancel-previous"), false),
    wait,
    waitTimeoutMinutes: parseInteger("wait-timeout-minutes", input(env, "wait-timeout-minutes"), 1, 355, 60),
    pollIntervalSeconds: parseInteger("poll-interval-seconds", input(env, "poll-interval-seconds"), 5, 300, 15),
    cancelOnTimeout: parseBoolean("cancel-on-timeout", input(env, "cancel-on-timeout"), false),
    failUnlessApproved: parseBoolean("fail-unless-approved", input(env, "fail-unless-approved"), true),
  };
}
