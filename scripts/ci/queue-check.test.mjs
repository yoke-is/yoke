import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve("scripts/ci/queue-check-merge.sh");
let dir, origin, clone;

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const commit = (file, text) => {
  writeFileSync(join(origin, file), text);
  git(origin, "add", ".");
  git(origin, "commit", "-qm", file);
  return git(origin, "rev-parse", "HEAD");
};
const run = (head, more = {}) => {
  const out = join(dir, "out");
  writeFileSync(out, "");
  const r = spawnSync("bash", [script], { cwd: clone, encoding: "utf8", env: { ...env, PR: "7", HEAD_SHA: head, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(dir, "summary"), ...more } });
  return { status: r.status, said: r.stdout, out: readFileSync(out, "utf8") };
};

/** A pull request that leaves main at its first commit and adds `file`; main is checked out again after it. */
const pullRequest = (file, text) => {
  git(origin, "checkout", "-qb", "change");
  const head = commit(file, text);
  git(origin, "update-ref", "refs/pull/7/head", head);
  git(origin, "checkout", "-q", "main");
  return head;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "queue-check-"));
  origin = join(dir, "origin");
  clone = join(dir, "clone");
  git(dir, "init", "-qb", "main", origin);
  commit("shared.txt", "first\n");
  git(dir, "clone", "-q", origin, clone);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("queue-check-merge.sh", () => {
  it("merges the pull request with main as it is now, not as the checkout had it", () => {
    const head = pullRequest("mine.txt", "mine\n");
    const main = commit("later.txt", "landed since\n");
    const r = run(head);
    expect(r.status, r.said).toBe(0);
    expect(r.out).toBe(`main=${main}\n`);
    expect(readFileSync(join(clone, "mine.txt"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(clone, "later.txt"), "utf8")).toBe("landed since\n");
    expect(git(clone, "diff", "--name-only", main, "HEAD")).toBe("mine.txt");
  });

  it("names the files that conflict", () => {
    const head = pullRequest("shared.txt", "mine\n");
    commit("shared.txt", "theirs\n");
    const r = run(head);
    expect(r.status).toBe(1);
    expect(r.said).toMatch(/#7 conflicts with main [0-9a-f]{40} in: shared\.txt/);
    expect(r.out).toBe("");
  });

  it("refuses a head the pull request has moved off", () => {
    const old = pullRequest("mine.txt", "mine\n");
    git(origin, "checkout", "-q", "change");
    const now = commit("mine.txt", "more\n");
    git(origin, "update-ref", "refs/pull/7/head", now);
    const r = run(old);
    expect(r.status).toBe(1);
    expect(r.said).toContain(`#7 is now at ${now}, not ${old}.`);
  });

  it("refuses a number or a commit that isn't one", () => {
    const head = pullRequest("mine.txt", "mine\n");
    expect(run(head, { PR: "7/merge" }).said).toContain("pr must be");
    expect(run(head.slice(0, 8)).said).toContain("head must be a full commit SHA");
  });
});

describe("queue-check.yml", () => {
  const code = readFileSync(".github/workflows/queue-check.yml", "utf8").replace(/^\s*#.*$/gm, "");

  it("runs unlanded code with nothing to steal: no secret, a read-only token, GitHub's own machine, no cache of main's", () => {
    expect(code).not.toMatch(/pull_request_target|secrets|github\.token|self-hosted/);
    expect(code.match(/runs-on:.*/g)).toEqual(["runs-on: ubuntu-latest"]);
    expect(code.match(/permissions:\n(?: .*\n)+/g)).toEqual(["permissions:\n  contents: read\n"]);
    expect(code).toContain("persist-credentials: false");
    expect(code.match(/uses: .*/g)).toEqual(["uses: actions/checkout@v4", "uses: actions/setup-node@v4", "uses: actions/cache/restore@v4"]);
    // Any other event would run on main, or with main's secrets.
    expect(code).toMatch(/\non:\n\s*pull_request:\n\s*types: \[labeled\]\n\s*run-name:/);
    expect(code).toContain("if: github.event.label.name == 'queue-check'");
  });

  it("puts no value from the pull request in a script, in one line or a block", () => {
    const lines = code.split("\n").filter((l) => l.includes("${{"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^\s*(run-name|group|PR|HEAD_SHA|MAIN|key|restore-keys|if): /);
  });
});
