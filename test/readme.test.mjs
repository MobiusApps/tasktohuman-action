// action.yml against the README and the callers: the metadata's form, the README's input and output tables, and every
// README example (plus the owner's own pipeline step) parsed as written, its inputs checked against action.yml and
// run against the fake API. No YAML library (no dependencies): a small reader for the parts used here.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { TASK_ID, decided, fakeApi, runAction, task } from "./helpers.mjs";

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const ACTION = read("action.yml");
const README = read("README.md");
const USES = "MobiusApps/tasktohuman-action@";

/** { name: { required, default } } of the `inputs:` or `outputs:` section (names two spaces in, keys four in). */
function section(text, name) {
  const found = {};
  let inSection = false;
  let current;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) inSection = line.startsWith(`${name}:`);
    else if (inSection && /^ {2}[a-z-]+:$/.test(line)) found[(current = line.trim().slice(0, -1))] = {};
    else if (inSection && current && /^ {4}(required|default): /.test(line)) {
      const [, key, value] = /^ {4}(\w+): (.*)$/.exec(line);
      found[current][key] = value.replace(/^"(.*)"$/, "$1");
    }
  }
  return found;
}

const INPUTS = section(ACTION, "inputs");
const OUTPUTS = section(ACTION, "outputs");

/** The rows of the Markdown table under a heading: [[cell, …], …], backticks removed. */
function table(heading) {
  const start = README.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, heading);
  const rows = [];
  for (const line of README.slice(start).split("\n").slice(2)) {
    if (!line.startsWith("|")) {
      if (rows.length) break;
      continue;
    }
    rows.push(line.split("|").slice(1, -1).map((cell) => cell.trim().replaceAll("`", "")));
  }
  return rows.slice(2);
}

/** A block scalar's or a quoted/plain scalar's value, YAML-style, for the forms the examples use. */
function scalar(first, more) {
  if (/^[>|][-+]?$/.test(first)) {
    const indent = Math.min(...more.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
    const lines = more.map((l) => l.slice(indent));
    while (lines.length && lines.at(-1) === "") lines.pop();
    const text = first[0] === "|" ? lines.join("\n") : lines.join(" ").replace(/ ?\n ?/g, "\n");
    return first.endsWith("-") ? text : `${text}\n`;
  }
  if (first.startsWith("'")) return first.slice(1, -1).replaceAll("''", "'");
  if (first.startsWith('"')) return JSON.parse(first);
  return first.replace(/\s+#.*$/, "");
}

/** Every step of a YAML text that uses the action: { with: {input: value} } in order. */
function actionSteps(yaml) {
  const lines = yaml.split("\n");
  const steps = [];
  lines.forEach((line, at) => {
    if (!line.includes(`uses: ${USES}`)) return;
    const stepIndent = line.indexOf("uses:");
    const withAt = lines.findIndex((l, n) => n > at && l.trim() === "with:" && l.indexOf("with:") === stepIndent);
    const inputs = {};
    if (withAt > 0) {
      let n = withAt + 1;
      const keyIndent = lines[n].length - lines[n].trimStart().length;
      while (n < lines.length && (lines[n].trim() === "" || lines[n].length - lines[n].trimStart().length >= keyIndent)) {
        const match = /^\s*([a-z-]+): ?(.*)$/.exec(lines[n]);
        assert.ok(match && lines[n].length - lines[n].trimStart().length === keyIndent, `not a key: ${lines[n]}`);
        const more = [];
        for (n++; n < lines.length && (lines[n].trim() === "" || lines[n].length - lines[n].trimStart().length > keyIndent); n++) more.push(lines[n]);
        inputs[match[1]] = scalar(match[2], more);
      }
    }
    steps.push({ uses: line.slice(line.indexOf(USES)), with: inputs });
  });
  return steps;
}

/** What the runner would pass, roughly: ${{ toJSON(…) }} a JSON string, a number expression a number, else text. */
function evaluate(value) {
  return value.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expr) => {
    if (expr.startsWith("toJSON(")) return '"a commit message"';
    if (/(number|run_id)$/.test(expr)) return "7";
    if (expr.startsWith("secrets.")) return "tth_test_fromTheSecretStore0123";
    return "x";
  });
}

const YAML_BLOCKS = [...README.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
const README_STEPS = YAML_BLOCKS.flatMap(actionSteps);

// The owner's own pipeline step (design §11.2, ci-infra.yml's caddy-approval job), as it will be written there.
const OWNER_STEP = `
      - name: Ask for approval in TaskToHuman
        id: ask
        continue-on-error: true
        uses: ${USES}0123456789abcdef0123456789abcdef01234567 # v1.0.0
        with:
          api-key: \${{ secrets.TTH_API_KEY }}
          task-type: caddy_deploy
          title: "Deploy the Caddy image of \${{ github.sha }}"
          payload: >-
            {"artifact": "caddy@\${{ needs.caddy.outputs.digest }}",
             "commit": "\${{ github.sha }}",
             "run_url": "\${{ github.server_url }}/\${{ github.repository }}/actions/runs/\${{ github.run_id }}",
             "changes": \${{ toJSON(github.event.head_commit.message) }}}
          idempotency-key: caddy-\${{ needs.caddy.outputs.digest }}
          cancel-previous: "true"
`;

describe("action.yml", () => {
  test("a node24 action whose main is index.mjs, and package.json has no dependencies", () => {
    assert.match(ACTION, /^runs:\n {2}using: node24\n {2}main: index\.mjs\n?$/m);
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.private, true);
    for (const kind of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) assert.equal(pkg[kind], undefined, kind);
  });

  test("the README tables list exactly its inputs (with their defaults) and outputs", () => {
    const inputs = table("Inputs");
    assert.deepEqual(inputs.map((r) => r[0]).sort(), Object.keys(INPUTS).sort());
    for (const [name, defaultCell] of inputs) {
      if (INPUTS[name].required === "true") assert.equal(defaultCell, "required", name);
      if (INPUTS[name].default !== undefined) assert.equal(defaultCell, INPUTS[name].default, name);
    }
    assert.deepEqual(table("Outputs").map((r) => r[0]).sort(), Object.keys(OUTPUTS).sort());
  });

  test("CHANGELOG.md's top entry is package.json's version, and the metadata keeps its Marketplace fields", () => {
    const { version } = JSON.parse(read("package.json"));
    assert.equal(/^## (\S+) \(/m.exec(read("CHANGELOG.md"))[1], version);
    for (const key of ["name: TaskToHuman", "description: ", "author: ", "branding:"]) assert.ok(ACTION.split("\n").some((l) => l.startsWith(key)), key);
  });
});

describe("the README's references", () => {
  const moved = README.indexOf("\n## Moved from tasktohuman-integrations\n");
  const movedEnd = README.indexOf("\n## ", moved + 1);

  test("the old folder reference appears only in the section on the move", () => {
    assert.ok(moved > 0 && movedEnd > moved);
    const outside = README.slice(0, moved) + README.slice(movedEnd);
    assert.doesNotMatch(outside, /tasktohuman-integrations\/github-action|github-action-v\d/);
  });

  test("it names the releases page, the v1 tag and the Marketplace listing, near the top and in \"Use it\"", () => {
    assert.ok(README.includes("https://github.com/MobiusApps/tasktohuman-action/releases"));
    assert.ok(README.includes("`MobiusApps/tasktohuman-action@v1`"));
    const MARKETPLACE = "https://github.com/marketplace/actions/tasktohuman";
    const useIt = README.indexOf("\n## Use it\n");
    const useItEnd = README.indexOf("\n## ", useIt + 1);
    assert.ok(README.slice(0, useIt).includes(`(${MARKETPLACE})`), "intro");
    assert.ok(README.slice(useIt, useItEnd).includes(MARKETPLACE), "Use it");
    for (const url of README.match(/https:\/\/github\.com\/marketplace\/[^\s)>]*/g)) assert.equal(url, MARKETPLACE);
  });
});

describe("the README examples and the owner's pipeline", () => {
  const steps = [...README_STEPS.map((s, n) => ({ ...s, name: `README example step ${n + 1}` })), { ...actionSteps(OWNER_STEP)[0], name: "owner's caddy-approval step" }];

  test("found: every example that uses the action", () => {
    assert.equal(README_STEPS.length, 5); // "Use it", "Attach files" and the three examples
    assert.ok(steps.every((s) => /^MobiusApps\/tasktohuman-action@(v1|<full commit SHA>|[0-9a-f]{40})( #|$)/.test(s.uses)), steps.map((s) => s.uses).join("\n"));
  });

  for (const step of steps) {
    test(`${step.name}: only known inputs, the required ones given, and it runs against the fake`, async () => {
      for (const name of Object.keys(step.with)) assert.ok(INPUTS[name], `${name} is not an input of action.yml`);
      for (const [name, meta] of Object.entries(INPUTS)) if (meta.required === "true") assert.ok(step.with[name], `${name} missing`);

      const inputs = Object.fromEntries(Object.entries(step.with).map(([k, v]) => [k, evaluate(v)]));
      const type = inputs["task-type"];
      const api = await fakeApi({
        [`GET /v1/task-types/${type}`]: [{ status: 200, body: { key: type, fields: [{ key: "amount", type: "number" }, { key: "recurring", type: "boolean" }] } }],
        "POST /v1/attachments": (r) => ({ status: 201, body: { id: `file-${api.of("POST /v1/attachments").indexOf(r) + 1}`, size: 1 } }),
        "POST /v1/tasks": [{ status: 201, body: task({ task_type: type }) }],
        "GET /v1/tasks": [{ status: 200, body: { data: [] } }],
        [`GET /v1/tasks/${TASK_ID}`]: [{ status: 200, body: decided("approved", { fields: { contact: "ana@example.com" } }) }],
      });
      // The example's files, in a workspace of their own.
      const workspace = mkdtempSync(join(tmpdir(), "tth-readme-"));
      const paths = (inputs.files ?? "").split("\n").filter(Boolean);
      for (const path of paths) {
        mkdirSync(dirname(join(workspace, path)), { recursive: true });
        writeFileSync(join(workspace, path), "x");
      }
      try {
        const { code, log, outputs } = await runAction(api, { ...inputs, "api-url": api.url }, { GITHUB_WORKSPACE: workspace });
        assert.equal(code, 0, log);
        assert.equal(outputs["task-id"], TASK_ID);
        const sent = api.of("POST /v1/tasks")[0].body;
        assert.equal(sent.task_type, type);
        if (inputs.payload) assert.equal(typeof sent.payload, "object");
        if (inputs.fields) assert.deepEqual([sent.payload.amount, sent.payload.recurring], [1250, true]);
        if (inputs.wait === "true") assert.equal(outputs.action, "approved");
        if (paths.length) assert.deepEqual(sent.files, paths.map((_, n) => `file-${n + 1}`));
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        await api.close();
      }
    });
  }

  test("the owner's step sends the digest in a JSON payload and withdraws older approvals", async () => {
    const inputs = Object.fromEntries(Object.entries(actionSteps(OWNER_STEP)[0].with).map(([k, v]) => [k, evaluate(v)]));
    assert.deepEqual(JSON.parse(inputs.payload), { artifact: "caddy@x", commit: "x", run_url: "x/x/actions/runs/7", changes: "a commit message" });
    assert.equal(inputs["cancel-previous"], "true");
    assert.equal(inputs["idempotency-key"], "caddy-x");
  });
});
