// Test helpers: a fake TaskToHuman API on 127.0.0.1 (node:http), a fake clock, and a way to run the action in-process
// with its inputs, its log captured and its GITHUB_OUTPUT file read back.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../lib/run.mjs";

export const KEY = "tth_test_k3y5ecretValue0123456789";
export const TASK_ID = "01a1e3a7-6489-7106-aa3a-c976287f9999";

/** A task as the API returns it (fixtures/api/create.json), with `more` merged in. */
export function task(more = {}) {
  return {
    id: TASK_ID,
    state: "notified",
    task_type: "release_approval",
    title: "Release 1.2.3?",
    test: true,
    owner: { id: "01a1dcba-b57a-7aa2-b6b1-05d81545c2ba", name: "Ana" },
    expires_at: null,
    created_at: "2026-11-30T10:00:00.000Z",
    finished_at: null,
    escalations: 0,
    decision: null,
    ...more,
  };
}

/** A finished task with this decision. */
export function decided(action, more = {}, state = "resolved") {
  return task({
    state,
    owner: null,
    finished_at: "2026-11-30T10:05:00.000Z",
    decision: {
      action,
      by: { id: "01a1dcba-b57a-7aa2-b6b1-05d81545c2ba", name: "Ana" },
      at: "2026-11-30T10:05:00.000Z",
      automatic: false,
      reason: null,
      comment: null,
      payload: null,
      ...more,
    },
  });
}

export function problem(status, code, title, more = {}) {
  return { status, headers: { "Content-Type": "application/problem+json" }, body: { type: "about:blank", title, status, code, ...more } };
}

/**
 * The fake API. `routes` maps "METHOD /path" (no query) to a list of answers used in turn (the last one repeats) or a
 * function (request) => answer. An answer is { status, headers, body }. Every request is kept in `requests`.
 */
export async function fakeApi(routes) {
  const requests = [];
  const used = {};
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, "http://fake");
      const route = `${req.method} ${url.pathname}`;
      const json = raw.length > 0 && (req.headers["content-type"] ?? "").startsWith("application/json");
      const request = { route, query: Object.fromEntries(url.searchParams), headers: req.headers, raw, body: json ? JSON.parse(raw.toString("utf8")) : undefined };
      requests.push(request);
      let answer = routes[route];
      if (typeof answer === "function") answer = answer(request);
      else if (Array.isArray(answer)) {
        const n = used[route] ?? 0;
        used[route] = n + 1;
        answer = answer[Math.min(n, answer.length - 1)];
      }
      answer ??= problem(404, "not_found", `No fake route for ${route}`);
      res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
      res.end(answer.body === undefined ? "" : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    of: (route) => requests.filter((r) => r.route === route),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The parts of a multipart/form-data request: [{ name, filename, contentType, content (Buffer) }]. */
export function multipartParts(request) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(request.headers["content-type"] ?? "");
  if (!request.headers["content-type"]?.startsWith("multipart/form-data") || !boundary) throw new Error("not multipart");
  const delimiter = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
  const parts = [];
  let at = request.raw.indexOf(delimiter);
  for (;;) {
    const start = at + delimiter.length;
    if (request.raw.subarray(start, start + 2).toString() === "--") break;
    const next = request.raw.indexOf(delimiter, start);
    const part = request.raw.subarray(start + 2, next - 2); // without the CRLF after the delimiter and before the next
    const split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString("utf8");
    parts.push({
      name: /name="([^"]*)"/.exec(head)?.[1],
      filename: /filename="([^"]*)"/.exec(head)?.[1],
      contentType: /content-type: *(.*)/i.exec(head)?.[1]?.trim(),
      content: part.subarray(split + 4),
    });
    at = next;
  }
  return parts;
}

/** Parses a GITHUB_OUTPUT file written in the heredoc form; a name written twice keeps its last value (as GitHub). */
export function parseOutputFile(text) {
  const values = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z0-9_-]+)<<(ghadelimiter_[0-9a-f-]+)$/.exec(lines[i]);
    if (!match) continue;
    const value = [];
    for (i++; lines[i] !== match[2]; i++) {
      if (i >= lines.length) throw new Error(`no closing delimiter for ${match[1]}`);
      value.push(lines[i]);
    }
    values[match[1]] = value.join("\n");
  }
  return values;
}

/**
 * Runs the action in-process against `api` with these inputs (names as in action.yml) and other environment variables
 * (`more`, such as GITHUB_WORKSPACE). Returns { code, log, outputs, outputFile, sleeps }. The clock is fake: each sleep
 * advances it at once.
 */
export async function runAction(api, inputs, more = {}) {
  const folder = mkdtempSync(join(tmpdir(), "tth-action-"));
  const outputFile = join(folder, "output");
  writeFileSync(outputFile, "");
  const env = { GITHUB_OUTPUT: outputFile, ...more };
  for (const [name, value] of Object.entries({ "api-key": KEY, "api-url": api?.url ?? "", ...inputs })) {
    env[`INPUT_${name.toUpperCase()}`] = String(value);
  }
  let log = "";
  let clock = 0;
  const sleeps = [];
  try {
    const code = await run({
      env,
      write: (text) => (log += text),
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    const outputText = readFileSync(outputFile, "utf8");
    return { code, log, outputs: parseOutputFile(outputText), outputText, sleeps };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The log without the one line that hands the key to the runner to mask. */
export function withoutMaskLine(log) {
  return log
    .split("\n")
    .filter((line) => !line.startsWith("::add-mask::"))
    .join("\n");
}
