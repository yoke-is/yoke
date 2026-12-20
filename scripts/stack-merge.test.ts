import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";
import { chmodSync, existsSync } from "node:fs";

const script = fileURLToPath(new URL("./stack-merge.sh", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  LC_ALL: "C", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
  STACK_MERGE_ROBOREV: roborevStandIn(),
});
const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");

// Stands in for roborev, so no run files a real review: logs each call and the commit it ran on to
// $ROBOREV_LOG, and fails when $ROBOREV_FAIL is set.
function roborevStandIn() {
  const path = join(mkdtempSync(join(tmpdir(), "stack-merge-roborev-")), "roborev");
  writeFileSync(path, '#!/bin/sh\n[ -n "$ROBOREV_LOG" ] && echo "$* @ $(git rev-parse HEAD)" >>"$ROBOREV_LOG"\n[ -z "$ROBOREV_FAIL" ]\n');
  chmodSync(path, 0o755);
  return path;
}

// Runs the compare command a run printed, in `dir`, and returns the changed lines it shows.
function flaggedLines(stdout: string, dir: string) {
  const compare = stdout.split("\n").find((l) => l.startsWith("  diff <("));
  expect(compare, "the run printed no compare command").toBeDefined();
  const shown = spawnSync("bash", ["-c", compare!.trim()], { cwd: dir, encoding: "utf8", env }).stdout;
  return shown.split("\n").filter((l) => /^[<>]/.test(l));
}

// main, then a base PR that adds a function (with a review fix pushed after the stack branched),
// a stack that edits that function, the base squash-merged, and another PR landing on main.
function fixture(otherPr: Record<string, string>, reviewFix = "  a") {
  const dir = mkdtempSync(join(tmpdir(), "stack-merge-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  const commit = (changes: Record<string, string>) => {
    for (const [path, data] of Object.entries(changes)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), data);
    }
    git("add", "--", ...Object.keys(changes));
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const start = lines("top", "1", "2", "3", "4", "5", "6", "7", "8", "bottom");
  git("init", "-q", "-b", "main");
  commit({ "board.ts": start, "mock.ts": "mock\n", "src/keep.ts": "keep\n" });
  git("switch", "-qc", "base");
  const withFn = lines("top", "fn() {", "  a", "  x", "  b", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom");
  commit({ "board.ts": withFn });
  git("switch", "-qc", "stack");
  commit({ "board.ts": withFn.replace("  b\n", "  b, mine\n") });
  git("switch", "-q", "base");
  const baseHead = commit({ "board.ts": withFn.replace(`${reviewFix}\n`, `${reviewFix}, reviewed\n`) });
  git("switch", "-q", "main");
  git("merge", "-q", "--squash", "base");
  git("commit", "-qm", "base PR (squashed)");
  commit(otherPr);
  git("switch", "-q", "stack");
  return { dir, git, baseHead };
}

it("merges main after the base PR squash-merged, keeping only the stack's own edits", () => {
  const { dir, git, baseHead } = fixture({
    "board.ts": lines("top", "fn() {", "  a, reviewed", "  x", "  b", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom, other PR"),
    "mock.ts": "mock, other PR\n",
  });
  try {
    // The plain merge the old instructions gave conflicts on the base PR's own lines.
    expect(spawnSync("git", ["merge", "-q", "--no-edit", "main"], { cwd: dir, env }).status).not.toBe(0);
    git("merge", "--abort");
    const before = git("rev-parse", "HEAD");

    // Run from a subfolder: git names conflicted files from the top of the checkout.
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: join(dir, "src"), encoding: "utf8", env });
    expect(run.stdout).toContain("resolved against the base PR's head: board.ts");
    expect(run.stdout).toContain("the diff against main equals the diff against the base PR's head");
    expect(run.stdout).toContain("before you push, build and test the merged tree");
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, "board.ts"), "utf8")).toBe(
      lines("top", "fn() {", "  a, reviewed", "  x", "  b, mine", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom, other PR"),
    );
    expect(readFileSync(join(dir, "mock.ts"), "utf8")).toBe("mock, other PR\n");
    expect(git("diff", "--stat", "main", "HEAD")).toContain("board.ts | 2 +-");
    // Merge commits on top of what was pushed (the base's review fix, then main): no rewrite, so no force-push.
    expect(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ")[2]).toBe(git("rev-parse", "main"));
    expect(spawnSync("git", ["merge-base", "--is-ancestor", before, "HEAD"], { cwd: dir, env }).status).toBe(0);
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("leaves a line both the stack and another PR changed for a person, and says so", () => {
  const { dir, git, baseHead } = fixture({
    "board.ts": lines("top", "fn() {", "  a, reviewed", "  x", "  b, theirs", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom"),
  });
  try {
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("still conflicted");
    expect(run.stdout).toContain("  board.ts");
    expect(run.stdout).toContain("before you push, build and test the merged tree");
    expect(readFileSync(join(dir, "board.ts"), "utf8")).toContain("<<<<<<< mine");
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe("board.ts");
    // Finish by hand, keeping the stack's line, then run the compare it printed.
    writeFileSync(join(dir, "board.ts"), lines("top", "fn() {", "  a, reviewed", "  x", "  b, mine", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom"));
    git("add", "board.ts");
    git("commit", "-q", "--no-edit");
    expect(flaggedLines(run.stdout, dir)).toEqual(["< -  b, theirs", "> -  b"]);
    // Run again on the resolved merge. It compares main..HEAD with base..HEAD. Main's other PR
    // changed only the line resolved by hand, and the base PR's own lines are in main, so that
    // line is the only one the two diffs disagree on: the check flags it and exits 1.
    const again = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(again.status).toBe(1);
    expect(flaggedLines(again.stdout, dir)).toEqual(["< -  b, theirs", "> -  b"]);
    expect(again.stdout).toContain("a line that differs can be one the merge needed, such as a field main's code now requires: read each one");
    expect(again.stdout).toContain("before you push, build and test the merged tree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stops when the base PR's later review fix clashes with the stack, before touching main", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "x\n" }, "  x");
  try {
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("merging the base PR's last head");
    // main isn't merged yet, so it's too early to say what to build before pushing.
    expect(run.stdout).not.toContain("build and test the merged tree");
    expect(git("rev-parse", "MERGE_HEAD")).toBe(baseHead);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("asks roborev to review the merge commit it made, since git merge runs no post-commit hook", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  const log = join(dir, "..", `${dir.split("/").pop()}-roborev.log`);
  try {
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env: { ...env, ROBOREV_LOG: log } });
    expect(run.status).toBe(0);
    expect(readFileSync(log, "utf8")).toBe(`review --quiet HEAD @ ${git("rev-parse", "HEAD")}\n`);
    expect(run.stdout).toContain(`asked roborev to review the merge commit ${git("rev-parse", "--short", "HEAD")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
});

it("says to ask roborev by hand when it can't, and asks nothing while conflicts are left", () => {
  const clean = fixture({ "mock.ts": "mock, other PR\n" });
  const clash = fixture({
    "board.ts": lines("top", "fn() {", "  a, reviewed", "  x", "  b, theirs", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom"),
  });
  const log = join(clash.dir, "..", `${clash.dir.split("/").pop()}-roborev.log`);
  try {
    const failed = spawnSync("bash", [script, clean.baseHead, "main"], { cwd: clean.dir, encoding: "utf8", env: { ...env, ROBOREV_FAIL: "1" } });
    expect(failed.status).toBe(0);
    expect(failed.stdout).toContain("couldn't ask roborev to review the merge commit; run roborev review --quiet HEAD");

    const left = spawnSync("bash", [script, clash.baseHead, "main"], { cwd: clash.dir, encoding: "utf8", env: { ...env, ROBOREV_LOG: log } });
    expect(left.status).toBe(1);
    expect(existsSync(log)).toBe(false);
    expect(left.stdout).not.toContain("roborev");
  } finally {
    rmSync(clean.dir, { recursive: true, force: true });
    rmSync(clash.dir, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
});

it("says so when merging main fails for a reason other than conflicts", () => {
  const { dir, baseHead } = fixture({ "new.ts": "from main\n" });
  try {
    writeFileSync(join(dir, "new.ts"), "mine, untracked\n");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(2);
    expect(run.stdout).toContain("untracked working tree files would be overwritten");
    expect(run.stdout).toContain("failed for a reason other than conflicts");
    expect(spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, env }).status).not.toBe(0);
    expect(readFileSync(join(dir, "new.ts"), "utf8")).toBe("mine, untracked\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses to start over uncommitted changes, leaving them and HEAD as they were", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "x\n" });
  try {
    const before = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "mock.ts"), "half done\n");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(2);
    expect(run.stdout).toContain("commit or set aside your changes first");
    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(dir, "mock.ts"), "utf8")).toBe("half done\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
