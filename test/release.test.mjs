// The release script (.github/scripts/release.sh) against a throwaway git repository with a bare "remote", and a fake
// `curl` on PATH for the GitHub Releases API: what it tags and creates, and what it refuses. No network.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../.github/scripts/release.sh", import.meta.url));

// The fake curl: logs each call (its URL, and the JSON it sends), writes a body to -o and prints the status for -w.
const FAKE_CURL = `#!/usr/bin/env bash
out= data= url= method=GET
while (($#)); do
  case $1 in
    -o) out=$2; shift ;;
    -X) method=$2; shift ;;
    --data-binary) data=$(cat "\${2#@}"); shift ;;
    -H|-w) shift ;;
    -*) ;;
    *) url=$1 ;;
  esac
  shift
done
printf '%s %s %s\\n' "$method" "$url" "$data" >>"$FAKE_LOG"
if [[ $method == POST ]]; then echo '{"html_url":"https://example.test/release"}' >"$out"; printf 201
else echo '{}' >"$out"; printf '%s' "\${FAKE_GET_STATUS:-404}"; fi
`;

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repository whose remote has main; `files` overrides package.json's version, the CHANGELOG and the README. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "tth-release-"));
  dirs.push(root);
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  mkdirSync(work);
  mkdirSync(bin);
  writeFileSync(join(bin, "curl"), FAKE_CURL);
  chmodSync(join(bin, "curl"), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.test",
    RELEASE_REMOTE: remote,
    GH_TOKEN: "fake-token",
    GITHUB_REPOSITORY: "acme/action",
    GITHUB_API_URL: "https://api.example.test",
    FAKE_LOG: join(root, "curl.log"),
  };
  delete env.RELEASE_SHA;
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);

  /** Commits this version (CHANGELOG top entry and README pin to match unless given) and pushes main; its SHA. */
  const commit = (version, { changelog, readme } = {}) => {
    writeFileSync(join(work, "package.json"), JSON.stringify({ name: "x", version }));
    writeFileSync(join(work, "CHANGELOG.md"), changelog ?? `# Changelog\n\nIntro.\n\n## ${version} (2026-12-07)\n\n- What changed.\n- More.\n\n## 0.9.0 (2026-11-01)\n\n- Older.\n`);
    writeFileSync(join(work, "README.md"), readme ?? `# Action\n\n## Use it\n\n    - uses: acme/action@<full commit SHA> # v${version}\n\n## More\n\n# v0.0.1\n`);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", `version ${version}`);
    git("push", "-q", "origin", "main");
    return git("rev-parse", "HEAD");
  };
  /** { tag: commit } on the remote (an annotated tag's peeled line, which comes after it, gives its commit). */
  const remoteTags = () => {
    const tags = {};
    for (const line of git("ls-remote", "--tags", remote).split("\n").filter(Boolean)) {
      const [sha, ref] = line.split("\t");
      tags[ref.replace("refs/tags/", "").replace("^{}", "")] = sha;
    }
    return tags;
  };
  const release = (...args) => {
    const r = spawnSync("bash", [SCRIPT, ...args], { cwd: work, env, encoding: "utf8" });
    const calls = existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, "utf8").split("\n").filter(Boolean) : [];
    rmSync(env.FAKE_LOG, { force: true });
    return { code: r.status, out: r.stdout, err: r.stderr, calls };
  };
  return { env, git, commit, remoteTags, release };
}

describe("release.sh", () => {
  test("nothing to do when the version's tag exists (at an earlier commit): the tag is never moved", () => {
    const { git, commit, remoteTags, release } = setup();
    const first = commit("1.1.0");
    git("push", "-q", "origin", `${first}:refs/tags/v1.1.0`, `${first}:refs/tags/v1`);
    commit("1.1.0", { readme: "# Readme without a pin\n" }); // the checks are not even reached
    const { code, out, calls } = release();
    assert.equal(code, 0);
    assert.match(out, new RegExp(`v1\\.1\\.0 is already tagged at ${first}: nothing to release`));
    assert.deepEqual(remoteTags(), { "v1.1.0": first, v1: first });
    assert.deepEqual(calls, []);
  });

  test("a new version: tags vX.Y.Z and vX on the commit and creates the release with the entry and the SHA", () => {
    const { commit, remoteTags, release } = setup();
    const sha = commit("2.0.0");
    const { code, out, calls } = release();
    assert.equal(code, 0, out);
    assert.deepEqual(remoteTags(), { "v2.0.0": sha, v2: sha });
    assert.equal(calls.length, 2);
    assert.equal(calls[0], "GET https://api.example.test/repos/acme/action/releases/tags/v2.0.0 ");
    const [method, url, ...json] = calls[1].split(" ");
    assert.deepEqual([method, url], ["POST", "https://api.example.test/repos/acme/action/releases"]);
    assert.deepEqual(JSON.parse(json.join(" ")), { tag_name: "v2.0.0", name: "v2.0.0", body: `- What changed.\n- More.\n\nCommit: ${sha}` });
    assert.match(out, /created the release v2\.0\.0: https:\/\/example\.test\/release/);
  });

  test("moves the major tag from the older version (v1.0.0 annotated, as by hand); v1.0.0 stays", () => {
    const { git, commit, remoteTags, release } = setup();
    const old = commit("1.0.0");
    git("tag", "-a", "-m", "1.0.0", "v1.0.0", old);
    git("push", "-q", "origin", "v1.0.0", `${old}:refs/tags/v1`);
    const sha = commit("1.1.0");
    const { code, out } = release();
    assert.equal(code, 0, out);
    assert.deepEqual(remoteTags(), { "v1.0.0": old, "v1.1.0": sha, v1: sha });
  });

  test("a re-run: the tag already at this commit and an existing release are fine", () => {
    const { env, git, commit, remoteTags, release } = setup();
    const sha = commit("1.1.0");
    git("push", "-q", "origin", `${sha}:refs/tags/v1.1.0`, `${sha}:refs/tags/v1`);
    env.FAKE_GET_STATUS = "200";
    const { code, out, calls } = release();
    assert.equal(code, 0, out);
    assert.match(out, /v1\.1\.0 is already at/);
    assert.match(out, /the release v1\.1\.0 already exists/);
    assert.deepEqual(remoteTags(), { "v1.1.0": sha, v1: sha });
    assert.equal(calls.length, 1);
  });

  test("a re-run after the push but before the release: moves nothing, creates the release", () => {
    const { git, commit, release } = setup();
    const sha = commit("1.1.0");
    git("push", "-q", "origin", `${sha}:refs/tags/v1.1.0`); // v1 not moved yet either
    const { code, out, calls } = release();
    assert.equal(code, 0, out);
    assert.match(out, /pushed \+[0-9a-f]{40}:refs\/tags\/v1\n/);
    assert.match(calls[1], /^POST /);
  });

  test("--dry-run checks and says what it would do, and pushes and creates nothing", () => {
    const { commit, remoteTags, release } = setup();
    const sha = commit("1.1.0");
    const { code, out, calls } = release("--dry-run");
    assert.equal(code, 0, out);
    assert.match(out, new RegExp(`would push to .*: ${sha}:refs/tags/v1\\.1\\.0 \\+${sha}:refs/tags/v1\n`));
    assert.match(out, new RegExp(`- What changed\\.\n- More\\.\n\nCommit: ${sha}\n$`));
    assert.deepEqual(remoteTags(), {});
    assert.deepEqual(calls, []);
  });

  const refusals = [
    ["a version that is not plain X.Y.Z", (s) => s.commit("1.1.0-beta.1", { changelog: "## 1.1.0-beta.1 (2026-12-07)\n" }), /'1\.1\.0-beta\.1' is not a plain X\.Y\.Z/],
    ["a missing CHANGELOG entry", (s) => s.commit("1.1.0", { changelog: "# Changelog\n\n## 1.0.0 (2026-11-30)\n" }), /top entry is '## 1\.0\.0 \(2026-11-30\)'; expected '## 1\.1\.0 \(YYYY-MM-DD\)'/],
    ["a CHANGELOG without entries", (s) => s.commit("1.1.0", { changelog: "# Changelog\n" }), /top entry is ''/],
    ["a CHANGELOG entry without its date", (s) => s.commit("1.1.0", { changelog: "## 1.1.0\n" }), /top entry is '## 1\.1\.0'/],
    ["a CHANGELOG entry of a similar version", (s) => s.commit("1.1.0", { changelog: "## 1.1.0.1 (2026-12-07)\n" }), /expected '## 1\.1\.0/],
    [
      "a version lower than an existing tag",
      (s) => {
        const later = s.commit("1.2.0");
        s.git("push", "-q", "origin", `${later}:refs/tags/v1.2.0`);
        s.commit("1.1.0");
      },
      /1\.1\.0 is not above the existing tag v1\.2\.0/,
    ],
    [
      "a version below an existing tag by number, not by text (v1.10.0 above v1.9.0)",
      (s) => {
        const later = s.commit("1.10.0");
        s.git("push", "-q", "origin", `${later}:refs/tags/v1.10.0`);
        s.commit("1.9.0");
      },
      /1\.9\.0 is not above the existing tag v1\.10\.0/,
    ],
    ["a README whose pinned example names another version", (s) => s.commit("1.1.0", { readme: "## Use it\n\n    uses: a@b # v1.0.0\n\n## Other\n\n# v1.1.0\n" }), /pinned example \("Use it"\) does not name v1\.1\.0/],
  ];
  for (const [name, arrange, message] of refusals) {
    test(`refuses ${name}, and pushes nothing`, () => {
      const s = setup();
      arrange(s);
      const before = s.remoteTags();
      const { code, err, calls } = s.release();
      assert.equal(code, 1);
      assert.match(err, message);
      assert.deepEqual(s.remoteTags(), before);
      assert.deepEqual(calls, []);
    });
  }
});
