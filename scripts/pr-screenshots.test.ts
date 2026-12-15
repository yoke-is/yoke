import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("./pr-screenshots.sh", import.meta.url));
const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...identity } }).trim();

function run(cwd: string, remote: string, ...args: string[]) {
  return runWith({}, cwd, remote, ...args);
}

function runWith(env: Record<string, string>, cwd: string, remote: string, ...args: string[]) {
  return execFileSync("bash", [script, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...identity, PR_SCREENSHOTS_REMOTE: remote, PR_SCREENSHOTS_REPO: "o/r", ...env },
  });
}

it("adds images under the PR's folder on one branch, keeping earlier folders, and prints raw links", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-shots-"));
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", work]);
  git(work, "commit", "-q", "--allow-empty", "-m", "main");
  writeFileSync(join(dir, "before.png"), "B");
  writeFileSync(join(dir, "after.png"), "A");

  const first = run(work, remote, "12", join(dir, "before.png"));
  expect(first).toContain("![before](https://raw.githubusercontent.com/o/r/pr-screenshots/12/before.png)");
  const second = run(work, remote, "34", join(dir, "after.png"));
  expect(second).toContain("![after](https://raw.githubusercontent.com/o/r/pr-screenshots/34/after.png)");

  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots").split("\n")).toEqual(["12/before.png", "34/after.png"]);
  // Pushed as a fast-forward: the second commit sits on top of the first, nothing rewritten.
  expect(git(remote, "rev-list", "--count", "pr-screenshots")).toBe("2");
  // The working tree, index and current branch are untouched.
  expect(git(work, "status", "--porcelain")).toBe("");
  expect(git(work, "ls-remote", remote, "refs/heads/main")).toBe("");
});

it("builds on the remote tip without reading FETCH_HEAD, which another fetch in the same checkout can rewrite", () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-shots-"));
  const remote = join(dir, "remote.git");
  const work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", work]);
  git(work, "commit", "-q", "--allow-empty", "-m", "main");
  // A `git` on PATH that empties FETCH_HEAD after every fetch, as a concurrent fetch in the
  // same checkout does between this script's fetch and its next command.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n"${realGit}" "$@" || exit $?\nif [ "$1" = fetch ]; then : > "$("${realGit}" rev-parse --git-path FETCH_HEAD)"; fi\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  writeFileSync(join(dir, "one.png"), "1");
  writeFileSync(join(dir, "two.png"), "2");

  runWith(env, work, remote, "1", join(dir, "one.png"));
  runWith(env, work, remote, "2", join(dir, "two.png"));

  expect(git(remote, "ls-tree", "-r", "--name-only", "pr-screenshots").split("\n")).toEqual(["1/one.png", "2/two.png"]);
  expect(git(remote, "rev-list", "--count", "pr-screenshots")).toBe("2");
});

it("refuses a PR number that isn't a number", () => {
  expect(() => run(tmpdir(), "/nonexistent", "../x", "a.png")).toThrow(expect.objectContaining({ status: 2 }));
});

it("refuses a file name that would break the link", () => {
  expect(() => run(tmpdir(), "/nonexistent", "12", "my shot (1).png")).toThrow(expect.objectContaining({ status: 2 }));
});
