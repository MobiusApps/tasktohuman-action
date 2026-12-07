// The calls to TaskToHuman's public API /v1 (openapi/public-v1.json), with the platform's fetch.
// Retries: a 429 waits for its Retry-After (up to MAX_RETRY_AFTER_SECONDS) and is retried; a 5xx, a timeout or a lost
// connection is retried only where repeating is safe: reads, uploading a file (a repeat after a lost answer leaves an
// unused copy, deleted after 24 hours) and creating a task (always sent with an Idempotency-Key, so a repeat returns the
// same task). Cancelling retries only a 429: a lost success repeated would come back as a misleading 409. Redirects are never followed, so the key never reaches another host.

export const MAX_RETRIES = 3;
const MAX_RETRY_AFTER_SECONDS = 60;
const TIMEOUT_MS = 30_000;

/** What to do about a refusal, by its code or a field's code (one line each, after the API's own words). */
const HINTS = {
  feature_not_in_plan: (p) =>
    p.feature === "page.task_files" ? "Files on tasks need a plan that includes them: remove the files input or change the plan." : undefined,
  attachment_storage_full: () => "The organization's attachment storage is full: free some in TaskToHuman or change the plan.",
  attachment_type_not_allowed: () =>
    "Accepted: PDF, PNG, JPEG, GIF, WebP, HEIC, plain text, CSV, DOCX, XLSX, PPTX, ODT and ODS, checked by name and content.",
  attachment_too_large: () => "The file is over the size limit (max, in bytes; 10 MB unless support set another).",
  attachments_too_many: () => "A task takes at most 10 files.",
  task_file_invalid: () => "An uploaded file was refused (expired, or already on another task): run the step again.",
};

/** A refusal or a failure. `status` is the HTTP status (undefined when no answer came); `code`, `title` and `errors`
 *  come from the API's problem body (PublicProblem). */
export class ApiError extends Error {
  constructor(message, { status, problem } = {}) {
    super(message);
    this.status = status;
    this.code = problem?.code;
    this.title = problem?.title;
    this.problem = problem;
    /** What the call was about (such as the file being uploaded), put first in describe(). */
    this.context = undefined;
  }

  /** One line for the log: code, title, the field messages, the credit counts of a 402 and a hint. */
  describe() {
    const prefix = this.context ? `${this.context}: ` : "";
    if (!this.problem) return prefix + this.message;
    const p = this.problem;
    const parts = [`${prefix}${this.title ?? "Refused"} (HTTP ${this.status}, ${this.code ?? "no code"})`];
    const codes = [p.code];
    for (const [field, messages] of Object.entries(p.errors ?? {})) {
      parts.push(`${field}: ${(messages ?? []).map((m) => `${m.message} [${m.code}]`).join("; ")}`);
      codes.push(...(messages ?? []).map((m) => m.code));
    }
    for (const name of ["feature", "reason", "limit", "max", "state", "action", "needed", "available", "held"]) {
      if (p[name] !== undefined && p[name] !== null) parts.push(`${name}: ${p[name]}`);
    }
    for (const code of new Set(codes)) {
      const hint = HINTS[code]?.(p);
      if (hint) parts.push(hint);
    }
    return parts.join(" | ");
  }
}

export class Api {
  /** `sleep(ms)` is injected so tests do not wait. */
  constructor({ baseUrl, apiKey, userAgent, sleep }) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.userAgent = userAgent;
    this.sleep = sleep;
  }

  /** { status, headers, body } of a 2xx answer, after the retries above; anything else throws ApiError. `form`
   *  (FormData) is sent as multipart instead of a JSON `body`. */
  async request(method, path, { body, form, headers = {}, retry = "safe" } = {}) {
    const init = {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json",
        "User-Agent": this.userAgent,
        ...headers,
      },
    };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (form !== undefined) init.body = form; // fetch writes the multipart Content-Type with its boundary
    const where = `${method} ${path.split("?")[0]}`;
    for (let attempt = 0; ; attempt++) {
      const canRetry = attempt < MAX_RETRIES;
      let response;
      try {
        response = await fetch(this.baseUrl + path, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (error) {
        const reason = error?.name === "TimeoutError" ? `no answer within ${TIMEOUT_MS / 1000} s` : "connection failed";
        if (canRetry && retry === "safe") {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        throw new ApiError(`${where}: ${reason}.`);
      }
      if (response.status >= 300 && response.status < 400) {
        throw new ApiError(`${where}: the API answered with a redirect (${response.status}); check api-url.`, {
          status: response.status,
        });
      }
      const text = await response.text();
      if (response.ok) {
        return { status: response.status, headers: response.headers, body: parseJson(text) };
      }
      const problem = parseJson(text);
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      const retryable = response.status === 429 || (retry === "safe" && response.status >= 500);
      if (canRetry && retryable && (retryAfter === null || retryAfter <= MAX_RETRY_AFTER_SECONDS)) {
        await this.sleep(retryAfter === null ? backoffMs(attempt) : retryAfter * 1000);
        continue;
      }
      throw new ApiError(`${where}: HTTP ${response.status}.`, {
        status: response.status,
        problem: problem && typeof problem === "object" && problem.code ? problem : undefined,
      });
    }
  }

  /** GET /v1/task-types/{key}: the type with its fields. */
  async getTaskType(key) {
    return (await this.request("GET", `/v1/task-types/${encodeURIComponent(key)}`)).body;
  }

  /** POST /v1/attachments: uploads one file (the multipart part `file`) for the task created next; the staged file
   *  { id, name, size, content_type, sha256, expires_at }. */
  async uploadFile(name, bytes) {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "application/octet-stream" }), name);
    return (await this.request("POST", "/v1/attachments", { form })).body;
  }

  /** POST /v1/tasks: { task, replayed } (replayed: 200 with Idempotent-Replayed: true). */
  async createTask(body, idempotencyKey) {
    const answer = await this.request("POST", "/v1/tasks", { body, headers: { "Idempotency-Key": idempotencyKey } });
    const replayed = answer.status === 200 && answer.headers.get("idempotent-replayed") === "true";
    return { task: answer.body, replayed };
  }

  /** GET /v1/tasks/{id}. */
  async getTask(id) {
    return (await this.request("GET", `/v1/tasks/${encodeURIComponent(id)}`)).body;
  }

  /** GET /v1/tasks?state=…&task_type=…, every page (up to `maxPages` of 100). */
  async listTasks(state, taskType, maxPages = 10) {
    const tasks = [];
    let cursor;
    for (let page = 0; page < maxPages; page++) {
      const query = new URLSearchParams({ state, task_type: taskType, limit: "100" });
      if (cursor) query.set("cursor", cursor);
      const body = (await this.request("GET", `/v1/tasks?${query}`)).body;
      tasks.push(...(body?.data ?? []));
      cursor = body?.next_cursor;
      if (!cursor) break;
    }
    return tasks;
  }

  /** POST /v1/tasks/{id}/cancel: the cancelled task. */
  async cancelTask(id) {
    return (await this.request("POST", `/v1/tasks/${encodeURIComponent(id)}/cancel`, { retry: "rate-limit-only" })).body;
  }
}

/** 1 s, 2 s, 4 s. */
function backoffMs(attempt) {
  return 1000 * 2 ** attempt;
}

/** Retry-After in whole seconds; null when absent or not a number of seconds. */
function parseRetryAfter(value) {
  const trimmed = (value ?? "").trim();
  return /^\d{1,6}$/.test(trimmed) ? Number(trimmed) : null;
}

function parseJson(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
