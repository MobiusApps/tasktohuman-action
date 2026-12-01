// The action against the fake API: creating, refusals and retries, fields, cancel-previous, wait mode, outputs, and
// the key never printed. No network beyond 127.0.0.1.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { KEY, TASK_ID, decided, fakeApi, parseOutputFile, problem, runAction, task, withoutMaskLine } from "./helpers.mjs";

const created = { status: 201, headers: { Location: `/v1/tasks/${TASK_ID}` }, body: task() };
const allLogs = [];

async function scenario(routes, inputs) {
  const api = await fakeApi(routes);
  try {
    const result = await runAction(api, { "task-type": "release_approval", ...inputs });
    allLogs.push(result.log);
    return { ...result, api };
  } finally {
    await api.close();
  }
}

describe("creating a task", () => {
  test("201: the body, the headers and the outputs", async () => {
    const { code, outputs, outputText, log, api } = await scenario(
      { "POST /v1/tasks": [created] },
      {
        title: "Release 1.2.3?",
        payload: '{"version": "1.2.3", "notes": "Line one\\nline two"}',
        "deadline-minutes": "120",
        urgency: "high",
        "callback-url": "https://example.com/hook",
        owner: "01a1dcba-b57a-7aa2-b6b1-05d81545c2ba",
        approvers: '[{"step": 2, "email": "ana@example.com"}]',
      },
    );
    assert.equal(code, 0);
    const [sent] = api.of("POST /v1/tasks");
    assert.deepEqual(sent.body, {
      task_type: "release_approval",
      title: "Release 1.2.3?",
      payload: { version: "1.2.3", notes: "Line one\nline two" },
      deadline_minutes: 120,
      owner: "01a1dcba-b57a-7aa2-b6b1-05d81545c2ba",
      urgency: "high",
      callback_url: "https://example.com/hook",
      approvers: [{ step: 2, email: "ana@example.com" }],
    });
    assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
    assert.match(sent.headers["idempotency-key"], /^[0-9a-f-]{36}$/); // made up, so its own retries are safe
    assert.match(sent.headers["user-agent"], /^tasktohuman-github-action\/\d+\.\d+\.\d+$/);
    assert.deepEqual(outputs, {
      "task-id": TASK_ID,
      "task-url": `https://app.tasktohuman.com/tasks/${TASK_ID}`,
      state: "notified",
      replayed: "false",
    });
    assert.match(outputText, /^task-id<<ghadelimiter_[0-9a-f-]+\n01a1e3a7-6489-7106-aa3a-c976287f9999\nghadelimiter_[0-9a-f-]+\n/);
    assert.match(log, /^::notice title=Task created in TaskToHuman::Task created with a test key: https:\/\/app\.tasktohuman\.com\/tasks\//m);
  });

  test("only the inputs given are sent; app-url makes the link", async () => {
    const { outputs, api } = await scenario({ "POST /v1/tasks": [created] }, { "app-url": "https://app.example.test/" });
    assert.deepEqual(api.of("POST /v1/tasks")[0].body, { task_type: "release_approval" });
    assert.equal(outputs["task-url"], `https://app.example.test/tasks/${TASK_ID}`);
  });

  test("200 replay with the caller's key: replayed is true", async () => {
    const { code, outputs, log, api } = await scenario(
      { "POST /v1/tasks": [{ status: 200, headers: { "Idempotent-Replayed": "true" }, body: task() }] },
      { "idempotency-key": "release-1.2.3" },
    );
    assert.equal(code, 0);
    assert.equal(api.of("POST /v1/tasks")[0].headers["idempotency-key"], "release-1.2.3");
    assert.equal(outputs.replayed, "true");
    assert.match(log, /Task already created/);
  });

  test("400 with field errors: the code, title and field messages in an ::error::", async () => {
    const { code, log, outputs } = await scenario(
      {
        "POST /v1/tasks": [
          problem(400, "validation_failed", "Some fields need your attention.", {
            errors: { "payload.amount": [{ code: "field_invalid", message: "This value doesn't match the field's type." }] },
          }),
        ],
      },
      { payload: '{"amount": "x"}' },
    );
    assert.equal(code, 1);
    assert.match(log, /^::error title=TaskToHuman::Some fields need your attention\. \(HTTP 400, validation_failed\) \| payload\.amount: This value doesn't match the field's type\. \[field_invalid\]$/m);
    assert.deepEqual(outputs, {});
  });

  for (const [status, codeName, extra] of [
    [402, "not_enough_credits", { needed: 3, available: 1, held: 2, reason: "no_credits" }],
    [403, "forbidden", {}],
    [401, "unauthorized", {}],
  ]) {
    test(`${status} is reported once, not retried`, async () => {
      const { code, log, api } = await scenario({ "POST /v1/tasks": [problem(status, codeName, "Refused here.", extra)] }, {});
      assert.equal(code, 1);
      assert.equal(api.of("POST /v1/tasks").length, 1);
      assert.match(log, new RegExp(`::error title=TaskToHuman::Refused here\\. \\(HTTP ${status}, ${codeName}\\)`));
      if (status === 402) assert.match(log, /reason: no_credits \| needed: 3 \| available: 1 \| held: 2/);
    });
  }

  test("429 waits for Retry-After, up to 3 times", async () => {
    const limited = problem(429, "rate_limited", "Too many requests.");
    limited.headers["Retry-After"] = "7";
    const ok = await scenario({ "POST /v1/tasks": [limited, limited, created] }, {});
    assert.equal(ok.code, 0);
    assert.deepEqual(ok.sleeps, [7000, 7000]);
    const keys = new Set(ok.api.of("POST /v1/tasks").map((r) => r.headers["idempotency-key"]));
    assert.equal(keys.size, 1);

    const tooMany = await scenario({ "POST /v1/tasks": [limited] }, {});
    assert.equal(tooMany.code, 1);
    assert.equal(tooMany.api.of("POST /v1/tasks").length, 4);
    assert.match(tooMany.log, /rate_limited/);
  });

  test("a Retry-After over a minute is not waited for", async () => {
    const limited = problem(429, "rate_limited", "Too many requests.");
    limited.headers["Retry-After"] = "3600";
    const { code, sleeps, api } = await scenario({ "POST /v1/tasks": [limited] }, {});
    assert.equal(code, 1);
    assert.deepEqual(sleeps, []);
    assert.equal(api.of("POST /v1/tasks").length, 1);
  });

  test("5xx is retried with the same idempotency key", async () => {
    const down = { status: 503, body: "Service Unavailable" };
    const { code, api } = await scenario({ "POST /v1/tasks": [down, { status: 502 }, created] }, { "idempotency-key": "k-1" });
    assert.equal(code, 0);
    assert.deepEqual(api.of("POST /v1/tasks").map((r) => r.headers["idempotency-key"]), ["k-1", "k-1", "k-1"]);
  });

  test("a redirect is not followed", async () => {
    const { code, log, api } = await scenario({ "POST /v1/tasks": [{ status: 307, headers: { Location: "https://elsewhere.test/" } }] }, {});
    assert.equal(code, 1);
    assert.equal(api.requests.length, 1);
    assert.match(log, /redirect \(307\); check api-url/);
  });
});

describe("inputs", () => {
  test("fields: coerced to the task type's number and yes/no fields, and they win over payload", async () => {
    const type = {
      key: "release_approval",
      fields: [
        { key: "version", type: "text" },
        { key: "build", type: "number" },
        { key: "hotfix", type: "boolean" },
        { key: "notes", type: "long_text" },
      ],
    };
    const { code, api } = await scenario(
      { "GET /v1/task-types/release_approval": [{ status: 200, body: type }], "POST /v1/tasks": [created] },
      { payload: '{"version": "old", "owner_team": "web"}', fields: "version=1.2.3\nbuild = 42\n\nhotfix=TRUE\nnotes=a=b, c\nextra=7" },
    );
    assert.equal(code, 0);
    assert.deepEqual(api.of("POST /v1/tasks")[0].body.payload, {
      version: "1.2.3",
      owner_team: "web",
      build: 42,
      hotfix: true,
      notes: "a=b, c",
      extra: "7",
    });
  });

  test("fields: a value that is not a number stops before creating", async () => {
    const type = { key: "release_approval", fields: [{ key: "build", type: "number" }] };
    const { code, log, api } = await scenario(
      { "GET /v1/task-types/release_approval": [{ status: 200, body: type }], "POST /v1/tasks": [created] },
      { fields: "build=forty-two" },
    );
    assert.equal(code, 1);
    assert.equal(api.of("POST /v1/tasks").length, 0);
    assert.match(log, /build is a number field/);
  });

  for (const [name, inputs, message] of [
    ["no key", { "api-key": "" }, /api-key is required/],
    ["not a TaskToHuman key", { "api-key": "ghp_abcdef" }, /tth_live_… or tth_test_…/],
    ["no task type", { "task-type": "" }, /task-type is required/],
    ["payload not an object", { payload: "[1]" }, /payload must be a JSON object/],
    ["payload not JSON", { payload: "{nope" }, /payload is not valid JSON/],
    ["approvers not an array", { approvers: "{}" }, /approvers must be a JSON array/],
    ["a field line without =", { fields: "just text" }, /each line must be key=value/],
    ["deadline out of range", { "deadline-minutes": "0" }, /deadline-minutes must be a whole number from 1 to 525600/],
    ["wait timeout over 355", { "wait-timeout-minutes": "356" }, /from 1 to 355/],
    ["poll interval under 5", { "poll-interval-seconds": "1" }, /from 5 to 300/],
    ["a boolean that is not one", { wait: "yes" }, /wait must be true or false/],
    ["plain http elsewhere", { "api-url": "http://api.example.com" }, /https:\/\//],
    ["an address with a query", { "api-url": "https://api.example.com/?x=1" }, /plain address/],
  ]) {
    test(`refused before any request: ${name}`, async () => {
      const { code, log, api } = await scenario({ "POST /v1/tasks": [created] }, inputs);
      assert.equal(code, 1);
      assert.equal(api.requests.length, 0);
      assert.match(log, /::error title=TaskToHuman%3A check the inputs::/);
      assert.match(log, message);
    });
  }
});

describe("cancel-previous", () => {
  const older = (id, minute) => task({ id, created_at: `2026-11-30T09:${minute}:00.000Z` });

  test("withdraws exactly the type's open tasks created before this one", async () => {
    const lists = {
      open: [older("old-open", "10")],
      notified: [older("old-notified", "20"), task(), task({ id: "newer", created_at: "2026-11-30T10:30:00.000Z" })],
      acknowledged: [older("old-ack", "30"), older("old-finished-meanwhile", "40")],
    };
    const { code, log, api } = await scenario(
      {
        "POST /v1/tasks": [created],
        "GET /v1/tasks": (r) => ({ status: 200, body: { data: lists[r.query.state] } }),
        "POST /v1/tasks/old-open/cancel": [{ status: 200, body: decided("cancelled", {}, "cancelled") }],
        "POST /v1/tasks/old-notified/cancel": [{ status: 200, body: decided("cancelled", {}, "cancelled") }],
        "POST /v1/tasks/old-ack/cancel": [{ status: 200, body: decided("cancelled", {}, "cancelled") }],
        "POST /v1/tasks/old-finished-meanwhile/cancel": [problem(409, "task_already_finished", "This task is already finished.")],
      },
      { "cancel-previous": "true" },
    );
    assert.equal(code, 0);
    assert.deepEqual(
      api.of("GET /v1/tasks").map((r) => r.query),
      ["open", "notified", "acknowledged"].map((state) => ({ state, task_type: "release_approval", limit: "100" })),
    );
    const cancelled = api.requests.filter((r) => r.route.endsWith("/cancel")).map((r) => r.route);
    assert.deepEqual(cancelled, [
      "POST /v1/tasks/old-open/cancel",
      "POST /v1/tasks/old-notified/cancel",
      "POST /v1/tasks/old-ack/cancel",
      "POST /v1/tasks/old-finished-meanwhile/cancel",
    ]);
    assert.match(log, /old-finished-meanwhile was already finished/);
  });

  test("follows next_cursor", async () => {
    const { api } = await scenario(
      {
        "POST /v1/tasks": [created],
        "GET /v1/tasks": (r) =>
          r.query.state === "notified" && !r.query.cursor
            ? { status: 200, body: { data: [], next_cursor: "c2" } }
            : { status: 200, body: { data: r.query.cursor === "c2" ? [older("page-two", "00")] : [] } },
        "POST /v1/tasks/page-two/cancel": [{ status: 200, body: decided("cancelled", {}, "cancelled") }],
      },
      { "cancel-previous": "true" },
    );
    assert.equal(api.of("POST /v1/tasks/page-two/cancel").length, 1);
  });

  test("a failure to list is a warning: the task exists, the step passes", async () => {
    const { code, log } = await scenario(
      { "POST /v1/tasks": [created], "GET /v1/tasks": [problem(403, "forbidden", "Not allowed.")] },
      { "cancel-previous": "true" },
    );
    assert.equal(code, 0);
    assert.match(log, /::warning title=TaskToHuman%3A cancel-previous::Could not withdraw/);
  });
});

describe("wait mode", () => {
  const wait = { wait: "true", "poll-interval-seconds": "10", "wait-timeout-minutes": "1" };

  test("approved by a person: outputs, exit 0", async () => {
    const done = decided("approved", { comment: "Ship it.\n::stop-commands::x\nsecond line", fields: { ticket: "OPS-1" } });
    const { code, outputs, sleeps, log, outputText } = await scenario(
      { "POST /v1/tasks": [created], [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: task({ state: "acknowledged" }) }, { status: 200, body: done }] },
      wait,
    );
    assert.equal(code, 0);
    assert.deepEqual(sleeps, [10000, 10000]);
    assert.deepEqual(parseOutputFile(outputText), outputs);
    assert.equal(outputs.state, "resolved");
    assert.equal(outputs.action, "approved");
    assert.equal(outputs.automatic, "false");
    assert.equal(outputs["decided-by"], "Ana");
    assert.equal(outputs["decided-at"], "2026-11-30T10:05:00.000Z");
    assert.equal(outputs.fields, '{"ticket":"OPS-1"}');
    assert.equal(outputs.payload, "null");
    assert.equal(outputs.comment, "Ship it.\n::stop-commands::x\nsecond line");
    assert.equal(outputs["timed-out"], "false");
    assert.doesNotMatch(log, /^::stop-commands/m); // the comment is never printed as a log line
  });

  test("edited: the changed values in payload", async () => {
    const done = decided("edited", { payload: { version: "1.2.4" } });
    const { code, outputs } = await scenario({ "POST /v1/tasks": [created], [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: done }] }, wait);
    assert.equal(code, 0);
    assert.equal(outputs.payload, '{"version":"1.2.4"}');
  });

  test("rejected: the step fails, unless fail-unless-approved is false", async () => {
    const routes = { "POST /v1/tasks": [created], [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: decided("rejected", { comment: "No." }) }] };
    const failing = await scenario(routes, wait);
    assert.equal(failing.code, 1);
    assert.equal(failing.outputs.action, "rejected");
    assert.match(failing.log, /::error title=TaskToHuman decision::Task resolved: rejected, by Ana\. The step fails/);
    const passing = await scenario(routes, { ...wait, "fail-unless-approved": "false" });
    assert.equal(passing.code, 0);
    assert.equal(passing.outputs.comment, "No.");
  });

  test("expired with the default action approved: automatic, so the step fails", async () => {
    const done = decided("approved", { automatic: true, by: null, reason: "deadline" }, "expired");
    const { code, outputs } = await scenario({ "POST /v1/tasks": [created], [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: done }] }, wait);
    assert.equal(code, 1);
    assert.deepEqual([outputs.state, outputs.action, outputs.automatic, outputs["decided-by"]], ["expired", "approved", "true", ""]);
  });

  test("timeout without cancel-on-timeout: the task stays open, the step fails", async () => {
    const { code, outputs, sleeps, api, log } = await scenario(
      { "POST /v1/tasks": [created], [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: task() }] },
      { ...wait, "poll-interval-seconds": "25" },
    );
    assert.equal(code, 1);
    assert.deepEqual(sleeps, [25000, 25000, 10000]); // never past the one-minute deadline
    assert.equal(api.of(`POST /v1/tasks/${TASK_ID}/cancel`).length, 0);
    assert.equal(outputs["timed-out"], "true");
    assert.equal(outputs.state, "notified");
    assert.equal(outputs.action, "");
    assert.match(log, /::error title=TaskToHuman%3A no decision::No decision within 1 min/);
  });

  test("timeout with cancel-on-timeout: the task is withdrawn", async () => {
    const { code, outputs, api } = await scenario(
      {
        "POST /v1/tasks": [created],
        [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: task() }],
        [`POST /v1/tasks/${TASK_ID}/cancel`]: [{ status: 200, body: decided("cancelled", { by: null, automatic: true }, "cancelled") }],
      },
      { ...wait, "cancel-on-timeout": "true", "fail-unless-approved": "false" },
    );
    assert.equal(code, 0);
    assert.equal(api.of(`POST /v1/tasks/${TASK_ID}/cancel`).length, 1);
    assert.deepEqual([outputs["timed-out"], outputs.state, outputs.action], ["true", "cancelled", "cancelled"]);
  });

  test("timeout, but it was approved just before the withdrawal: the approval counts", async () => {
    const { code, outputs } = await scenario(
      {
        "POST /v1/tasks": [created],
        [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: task() }, { status: 200, body: task() }, { status: 200, body: task() }, { status: 200, body: task() }, { status: 200, body: task() }, { status: 200, body: task() }, { status: 200, body: decided("approved") }],
        [`POST /v1/tasks/${TASK_ID}/cancel`]: [problem(409, "task_already_finished", "This task is already finished.", { state: "resolved", action: "approved" })],
      },
      { ...wait, "cancel-on-timeout": "true" },
    );
    assert.equal(code, 0);
    assert.deepEqual([outputs["timed-out"], outputs.action], ["false", "approved"]);
  });

  test("a passing read failure is a warning and the wait goes on; a refusal ends it", async () => {
    const down = { status: 503 };
    const goesOn = await scenario(
      { "POST /v1/tasks": [created], [`GET /v1/tasks/${TASK_ID}`]: [down, down, down, down, { status: 200, body: decided("done") }] },
      wait,
    );
    assert.equal(goesOn.code, 0);
    assert.match(goesOn.log, /::warning::Reading the task failed, trying again/);
    const refused = await scenario({ "POST /v1/tasks": [created], [`GET /v1/tasks/${TASK_ID}`]: [problem(404, "not_found", "No such task.")] }, wait);
    assert.equal(refused.code, 1);
    assert.match(refused.log, /not_found/);
  });
});

describe("the key", () => {
  test("is masked first and never printed otherwise, in any scenario above", () => {
    assert.ok(allLogs.length > 20);
    for (const log of allLogs) {
      assert.ok(!withoutMaskLine(log).includes(KEY));
      assert.ok(!withoutMaskLine(log).includes(KEY.slice(9))); // nor its secret part
    }
    const withKey = allLogs.find((log) => log.includes(KEY));
    assert.ok(withKey.startsWith(`::add-mask::${KEY}\n`));
  });

  test("index.mjs as the runner starts it: stdout and stderr hold the key only in the mask line", async () => {
    const api = await fakeApi({ "POST /v1/tasks": [problem(403, "forbidden", "Boom.")] });
    const folder = mkdtempSync(join(tmpdir(), "tth-action-"));
    try {
      const output = join(folder, "output");
      writeFileSync(output, "");
      // Asynchronous (not spawnSync): the fake API answers in this process.
      const result = await new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(new URL("../index.mjs", import.meta.url))], {
          env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, "INPUT_API-KEY": KEY, "INPUT_API-URL": api.url, "INPUT_TASK-TYPE": "x" },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(result.status, 1);
      assert.ok(result.stdout.startsWith(`::add-mask::${KEY}\n`));
      assert.ok(!withoutMaskLine(result.stdout).includes(KEY));
      assert.ok(!result.stderr.includes(KEY));
      assert.match(result.stdout, /Boom\. \(HTTP 403, forbidden\)/);
      assert.equal(readFileSync(output, "utf8"), "");
    } finally {
      rmSync(folder, { recursive: true, force: true });
      await api.close();
    }
  });
});
