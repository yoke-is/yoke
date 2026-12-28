import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as yieldToRunner } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

// Each test runs dozens of git commands, which on a busy CI Mac can take longer than vitest's 5 s.
vi.setConfig({ testTimeout: 30_000 });
// Synchronous Git fixtures block the worker; let it handle runner messages between tests.
afterEach(() => yieldToRunner());

const script = fileURLToPath(new URL("./stack-merge.sh", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  LC_ALL: "C", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
});
const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");

// Runs the compare command a run printed, in `dir`, and returns the changed lines it shows.
function flaggedLines(stdout: string, dir: string) {
  const compare = stdout.split("\n").find((l) => l.startsWith("  diff -a <("));
  expect(compare, "the run printed no compare command").toBeDefined();
  const shown = spawnSync("bash", ["-c", compare!.trim()], { cwd: dir, encoding: "utf8", env }).stdout;
  return shown.split("\n").filter((l) => /^[<>]/.test(l));
}

// main, then a base PR that adds a function (with a review fix pushed after the stack branched),
// a stack that edits that function, the base squash-merged, and another PR landing on main.
function fixture(otherPr: Record<string, string>, reviewFix = "  a", baseAdds: Record<string, string> = {}) {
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
  commit({ "board.ts": withFn, ...baseAdds });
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

it("checks successive merges of main without flagging earlier main changes", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    const run = () => spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run().status).toBe(0);
    for (const n of [2, 3]) {
      git("switch", "-q", "main");
      writeFileSync(join(dir, "mock.ts"), `mock, other PR ${n}\n`);
      git("commit", "-qam", "another PR");
      git("switch", "-q", "stack");
      const merged = run();
      expect(merged.stdout).not.toContain("not checked");
      expect(merged.status, merged.stdout).toBe(0);
      expect(git("diff", "--name-only", "main", "HEAD")).toBe("board.ts");
      expect(run().status).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["revert", "restore"])("keeps main's %s on a successive merge", (kind) => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    if (kind === "restore") {
      git("switch", "-q", "main");
      git("rm", "-q", "src/keep.ts");
      git("commit", "-qm", "delete file");
      git("switch", "-q", "stack");
    }
    const run = () => spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run().status).toBe(0);
    git("switch", "-q", "main");
    const path = kind === "restore" ? "src/keep.ts" : "mock.ts";
    const content = kind === "restore" ? "keep\n" : "mock\n";
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
    git("add", path);
    git("commit", "-qm", "restore old content");
    git("switch", "-q", "stack");
    const merged = run();
    expect(merged.status, merged.stdout).toBe(0);
    expect(readFileSync(join(dir, path), "utf8")).toBe(content);
    expect(git("diff", "--name-only", "main", "HEAD")).toBe("board.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("flags only a hand-resolved line in a later merge of main", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    const run = () => spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run().status).toBe(0);
    const board = readFileSync(join(dir, "board.ts"), "utf8");
    writeFileSync(join(dir, "board.ts"), board.replace("5\n", "5, mine\n"));
    git("commit", "-qam", "own later edit");
    git("switch", "-q", "main");
    writeFileSync(join(dir, "board.ts"), readFileSync(join(dir, "board.ts"), "utf8").replace("5\n", "5, theirs\n"));
    git("commit", "-qam", "another PR");
    git("switch", "-q", "stack");
    const conflict = run();
    expect(conflict.status).toBe(1);
    writeFileSync(join(dir, "board.ts"), board.replace("5\n", "5, mine\n"));
    git("add", "board.ts");
    git("commit", "-q", "--no-edit");
    expect(flaggedLines(conflict.stdout, dir)).toEqual(["< -5, theirs", "> -5"]);
    const again = run();
    expect(again.status).toBe(1);
    expect(flaggedLines(again.stdout, dir)).toEqual(["< -5, theirs", "> -5"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("run again after a clean merge, finds the same work on top of main and exits 0", () => {
  const { dir, git, baseHead } = fixture({
    "board.ts": lines("top", "fn() {", "  a, reviewed", "  x", "  b", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom, other PR"),
    "mock.ts": "mock, other PR\n",
  });
  try {
    expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(0);
    const merged = git("rev-parse", "HEAD");
    // Nothing is left to merge, and main's other PR (mock.ts, board.ts's last line) isn't the stack's work.
    const again = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(again.stdout).toContain("stack-merge: checked, that merge's diff against main equals the diff against the base PR's head");
    expect(again.status).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(merged);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("run again after a line resolved by hand, flags that line alone, whichever line and whatever else main changed", () => {
  const { dir, git, baseHead } = fixture({
    "board.ts": lines("top", "fn() {", "  a, reviewed", "  x", "  b", "}", "1", "2", "3", "4", "5, theirs", "6", "7", "8", "bottom"),
    "mock.ts": "mock, other PR\n",
  });
  try {
    // The stack also edits a line that was there before the base PR, which the other PR changed too.
    writeFileSync(join(dir, "board.ts"), lines("top", "fn() {", "  a", "  x", "  b, mine", "}", "1", "2", "3", "4", "5, mine", "6", "7", "8", "bottom"));
    git("commit", "-qam", "stack edits 5");
    expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(1);
    writeFileSync(join(dir, "board.ts"), lines("top", "fn() {", "  a, reviewed", "  x", "  b, mine", "}", "1", "2", "3", "4", "5, mine", "6", "7", "8", "bottom"));
    git("add", "board.ts");
    git("commit", "-q", "--no-edit");
    const again = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(again.status).toBe(1);
    expect(again.stdout).toContain("this checks the merge that brought it in");
    expect(flaggedLines(again.stdout, dir)).toEqual(["< -5, theirs", "> -5"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("run again with commits after the merge, says they aren't part of the check", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(0);
    writeFileSync(join(dir, "src/keep.ts"), "keep, later\n");
    git("commit", "-qam", "later");
    const again = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(again.stdout).toContain("the 1 commit(s) on your branch since that merge aren't part of this check");
    expect(again.stdout).toContain("stack-merge: checked, that merge's diff against main equals the diff against the base PR's head");
    expect(again.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The stack's own edit, and the function of the base PR a second time, as a careless resolution leaves it.
const doubled = lines("top", "fn() {", "  a, reviewed", "  x", "  b, mine", "}", "fn() {", "  a, reviewed", "  x", "  b", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom");

it("run again on a branch that merged main before the base PR landed, never passes a merge that doubled lines", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    git("switch", "-qc", "early", "main~2");
    writeFileSync(join(dir, "src/keep.ts"), "keep, an early PR\n");
    git("commit", "-qam", "an early PR");
    git("switch", "-q", "main");
    git("merge", "-q", "--no-edit", "early");
    git("switch", "-q", "stack");
    git("merge", "-q", "--no-edit", baseHead);
    git("merge", "-q", "--no-edit", "early");
    spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd: dir, env });
    writeFileSync(join(dir, "board.ts"), doubled);
    git("add", "-A");
    git("commit", "-qm", "merge main");
    const again = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(again.stdout).not.toContain("stack-merge: checked");
    expect(again.status).toBe(1);
    expect(again.stdout).toContain("stack-merge: not checked:");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// With only the squash on main then, it holds the same files as the base PR's head, so a line the
// first merge dropped is missing from both diffs of the second.
it.each(["main", "main~1"])("merging main a second time after %s, never passes what the first merge dropped", (first) => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    expect(spawnSync("bash", [script, baseHead, first], { cwd: dir, encoding: "utf8", env }).status).toBe(0);
    git("checkout", "-q", "main", "--", "board.ts");
    git("commit", "-q", "--amend", "--no-edit");
    const earlier = git("rev-parse", "HEAD");
    git("switch", "-q", "main");
    writeFileSync(join(dir, "src/keep.ts"), "keep, a third PR\n");
    git("commit", "-qam", "a third PR");
    git("switch", "-q", "stack");
    for (const run of ["the merge", "again"]) {
      const { status, stdout } = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
      expect(stdout, run).toContain(`checking earlier merge ${earlier}`);
      expect(stdout, run).toContain(`not checked: earlier merge ${earlier} could not be verified`);
      expect(status, run).toBe(1);
      expect(git("rev-parse", "HEAD")).toBe(earlier);
      expect(stdout, run).toContain("nothing merged");
      expect(stdout, run).toContain("After reviewing that diff, merge main manually:");
    }
    // Once the earlier diff has been reviewed, the printed route still updates the branch.
    const manual = spawnSync("git", ["merge", git("rev-parse", "main")], {
      cwd: dir, encoding: "utf8", env: { ...env, GIT_MERGE_AUTOEDIT: "no" },
    });
    expect(manual.status, manual.stderr).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("never passes a branch that dropped the stack's edit with no merge of this main to check", () => {
  const ways: Record<string, (git: (...args: string[]) => string) => string> = {
    "rebased onto main": (git) => (git("reset", "-q", "--hard", "main"), "main"),
    "the stack merged into main": (git) => (git("switch", "-qC", "stack2", "main"), git("merge", "-q", "-s", "ours", "--no-edit", "stack"), "main"),
    // It holds the same files as the base PR's head, so both diffs are equal whatever the branch lost.
    "a main older than the one it holds": (git) => (git("merge", "-q", "-s", "ours", "--no-edit", "main"), git("checkout", "-q", "main", "--", "."), git("commit", "-qm", "drop"), "main~1"),
  };
  for (const [way, make] of Object.entries(ways)) {
    const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
    try {
      git("merge", "-q", "--no-edit", baseHead);
      const main = make(git);
      writeFileSync(join(dir, "own.ts"), "own\n");
      git("add", "own.ts");
      git("commit", "-qm", "own work");
      const run = spawnSync("bash", [script, baseHead, main], { cwd: dir, encoding: "utf8", env });
      expect(run.stdout, way).toContain("stack-merge: not checked:");
      expect(run.stdout, way).not.toContain("stack-merge: checked");
      expect(run.status, way).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("run again after main was merged by hand without the base PR's review fix, never passes the merge that lost it", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    spawnSync("git", ["merge", "-q", "--no-commit", "main"], { cwd: dir, env });
    git("checkout", "-q", "stack", "--", "board.ts");
    git("commit", "-qm", "merge main, keeping the stack's board.ts");
    git("merge", "-q", "-s", "ours", "--no-edit", baseHead);
    expect(readFileSync(join(dir, "board.ts"), "utf8")).not.toContain("reviewed");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain("not checked: your branch didn't hold the base PR's last head before it merged main");
    expect(run.status).toBe(1);
    // The diff it says to read shows the lost fix.
    const [, ...read] = run.stdout.split("\n").find((l) => l.startsWith("  git diff "))!.trim().split(" ");
    expect(git(...read)).toContain("-  a, reviewed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("run again after a binary file clash was resolved with the stack's copy, flags the file", () => {
  const { dir, git, baseHead } = fixture({ "icon.bin": "main\0icon\n" }, "  a", { "icon.bin": "base\0icon\n" });
  try {
    writeFileSync(join(dir, "icon.bin"), "stack\0icon\n");
    git("add", "icon.bin");
    git("commit", "-qm", "stack's icon");
    expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(1);
    git("checkout", "-q", "--ours", "--", "icon.bin");
    git("add", "icon.bin");
    git("commit", "-q", "--no-edit");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain("this checks the merge that brought it in");
    expect(run.stdout).not.toContain("stack-merge: checked");
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("these files' changes differ:\n  icon.bin\n");
    expect(flaggedLines(run.stdout, dir)).not.toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("never takes an earlier merge of main that dropped the stack's work for its copy of the base PR's head", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    git("switch", "-qC", "stack", "main~2");
    git("commit", "-q", "--allow-empty", "-m", "so the copies get SHAs of their own");
    git("cherry-pick", `${baseHead}~1`, baseHead);
    writeFileSync(join(dir, "own.ts"), "own\n");
    git("add", "own.ts");
    git("commit", "-qm", "own work");
    git("merge", "-q", "--no-edit", "-X", "theirs", "main~1");
    git("rm", "-q", "own.ts");
    git("commit", "-q", "--amend", "--no-edit");
    expect(git("diff", baseHead, "HEAD")).toBe("");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain("your branch holds a copy of the base PR's last head");
    expect(run.stdout).toContain("stack-merge: not checked:");
    expect(run.status).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Git reads a file as text when its first 8000 bytes hold no NUL, so one later on reaches the diff as it is.
it.each([
  ["another file's edit", "board.ts"],
  ["nothing but the NUL", "log.txt"],
])("run again after a merge that lost %s, flags it beside a text file with a late NUL byte", (_, lost) => {
  const log = (end: string) => `${"a line of the log\n".repeat(600)}${end}\n`;
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" }, "  a", { "log.txt": log("end") });
  try {
    writeFileSync(join(dir, "log.txt"), log("end\0mine"));
    git("commit", "-qam", "stack's log");
    expect(git("diff", "--numstat", "HEAD~1", "HEAD")).toBe("1\t1\tlog.txt");
    expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(0);
    if (lost === "board.ts") git("checkout", "-q", "main", "--", "board.ts");
    else writeFileSync(join(dir, "log.txt"), log("endmine"));
    git("commit", "-qa", "--amend", "--no-edit");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).not.toContain("stack-merge: checked");
    expect(run.status).toBe(1);
    expect(run.stdout).toContain(`these files' changes differ:\n  ${lost}\n`);
    expect(flaggedLines(run.stdout, dir)).not.toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("merging main a second time, flags the file whose late NUL byte the first merge lost", () => {
  const log = (end: string) => `${"a line of the log\n".repeat(600)}${end}\n`;
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" }, "  a", { "log.txt": log("end") });
  try {
    writeFileSync(join(dir, "log.txt"), log("end\0mine"));
    git("commit", "-qam", "stack's log");
    expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(0);
    writeFileSync(join(dir, "log.txt"), log("endmine"));
    git("commit", "-qa", "--amend", "--no-edit");
    const earlier = git("rev-parse", "HEAD");
    git("switch", "-q", "main");
    writeFileSync(join(dir, "src/keep.ts"), "keep, a third PR\n");
    git("commit", "-qam", "a third PR");
    git("switch", "-q", "stack");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain(`not checked: earlier merge ${earlier} could not be verified`);
    expect(run.stdout).toContain("these files' changes differ:\n  log.txt\n");
    expect(run.status).toBe(1);
    expect(git("rev-parse", "HEAD")).toBe(earlier);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([0, 1])("never takes a merge that dropped the stack's work for its copy of a base PR's head that merged main itself, with %i empty commits after it", (empty) => {
  const { dir, git } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    git("switch", "-q", "base");
    git("merge", "-q", "--no-edit", "main");
    const baseHead = git("rev-parse", "HEAD");
    git("switch", "-qC", "stack", "main~2");
    git("commit", "-q", "--allow-empty", "-m", "so the copies get SHAs of their own");
    git("cherry-pick", "base~2", "base~1");
    writeFileSync(join(dir, "own.ts"), "own\n");
    git("add", "own.ts");
    git("commit", "-qm", "own work");
    git("merge", "-q", "--no-edit", "-X", "theirs", "main");
    git("rm", "-q", "own.ts");
    git("commit", "-q", "--amend", "--no-edit");
    for (let i = 0; i < empty; i++) git("commit", "-q", "--allow-empty", "-m", "nothing");
    expect(git("diff", baseHead, "HEAD")).toBe("");
    git("switch", "-q", "main");
    writeFileSync(join(dir, "src/keep.ts"), "keep, a third PR\n");
    git("commit", "-qam", "a third PR");
    git("switch", "-q", "stack");
    const before = git("rev-parse", "HEAD");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).not.toContain("stack-merge: checked");
    expect(run.stdout).toContain("stack-merge: nothing merged");
    expect(run.stdout).toContain("or only one that got them from a merge");
    expect(run.status).toBe(2);
    expect(git("rev-parse", "HEAD")).toBe(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("run again on copies of the base PR with no work of their own, finds the copy and not the merge of main", () => {
  const made = fixture({ "mock.ts": "mock, other PR\n" });
  const { dir, git, baseHead } = made;
  try {
    const { copy } = copyBase(made);
    // Only the squash is on main, so the merge holds the same files as the base PR's head.
    for (const run of ["the merge", "again"]) {
      const { status, stdout } = spawnSync("bash", [script, baseHead, "main~1"], { cwd: dir, encoding: "utf8", env });
      expect(stdout, run).toContain(`using ${copy}, whose files are all the same`);
      expect(stdout, run).toContain("stack-merge: checked");
      expect(status, run).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("says the diff to read can show other PRs when the branch holds a newer main than the one given", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(0);
    const run = spawnSync("bash", [script, baseHead, "main~1"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(1);
    const [, ...read] = run.stdout.split("\n").find((l) => l.startsWith("  git diff "))!.trim().split(" ");
    expect(git(...read)).toContain("+mock, other PR");
    expect(run.stdout).not.toContain("nothing else");
    expect(run.stdout).toContain("it should show all of your own changes, and other PRs' only if your branch holds a newer main than main~1:");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("never says a branch's work matches because of a sibling that brought main in with work of its own", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    // The sibling's own merge of main is a clean one, but it isn't the stack's.
    git("switch", "-qc", "sibling", baseHead);
    git("merge", "-q", "-X", "theirs", "--no-edit", "main");
    writeFileSync(join(dir, "sibling.ts"), "sibling\n");
    git("add", "sibling.ts");
    git("commit", "-qm", "sibling work");
    git("switch", "-q", "stack");
    git("merge", "-q", "--no-edit", baseHead);
    git("merge", "-q", "-X", "ours", "--no-edit", "sibling");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).not.toContain("stack-merge: checked");
    expect(run.status).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("re-merges a file git merged with no conflict but with the base PR's lines twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "stack-merge-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  const commit = (data: string) => {
    writeFileSync(join(dir, "notes.md"), data);
    git("add", "notes.md");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q", "-b", "main");
    commit(lines("- A", "", "- C"));
    git("switch", "-qc", "base");
    const baseHead = commit(lines("- A", "", "- B", "", "- C"));
    git("switch", "-qc", "stack");
    commit(lines("- A", "- S", "", "- B", "", "- C"));
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "base");
    git("commit", "-qm", "base PR (squashed)");
    commit(lines("- A", "", "- B", "", "- C", "- X", ""));
    git("switch", "-q", "stack");

    // A plain merge sees two separate inserts of the bullet and keeps both, with no conflict.
    git("merge", "-q", "--no-edit", "main");
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe(lines("- A", "- S", "", "- B", "", "- B", "", "- C", "- X", ""));
    git("reset", "-q", "--hard", "HEAD^");

    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain("re-merged against the base PR's head: notes.md");
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe(lines("- A", "- S", "", "- B", "", "- C", "- X", ""));
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("leaves a symlink the stack changed as git merged it, never writing through it", () => {
  const dir = mkdtempSync(join(tmpdir(), "stack-merge-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "old.txt"), "old\n");
    writeFileSync(join(dir, "new.txt"), "outside the merge\n");
    symlinkSync("old.txt", join(dir, "link"));
    git("add", ".");
    git("commit", "-qm", "start");
    git("switch", "-qc", "base");
    writeFileSync(join(dir, "base.ts"), "base\n");
    git("add", "base.ts");
    git("commit", "-qm", "base PR");
    const baseHead = git("rev-parse", "HEAD");
    git("switch", "-qc", "stack");
    rmSync(join(dir, "link"));
    symlinkSync("new.txt", join(dir, "link"));
    git("add", "link");
    git("commit", "-qm", "stack points the link elsewhere");
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "base");
    git("commit", "-qm", "base PR (squashed)");
    writeFileSync(join(dir, "other.ts"), "other PR\n");
    git("add", "other.ts");
    git("commit", "-qm", "other PR");
    git("switch", "-q", "stack");

    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe("outside the merge\n");
    expect(readlinkSync(join(dir, "link"))).toBe("new.txt");
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("leaves a symlink both sides changed for a person, never writing through it", () => {
  const dir = mkdtempSync(join(tmpdir(), "stack-merge-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  const point = (to: string, why: string) => {
    rmSync(join(dir, "link"));
    symlinkSync(to, join(dir, "link"));
    git("add", "link");
    git("commit", "-qm", why);
  };
  try {
    git("init", "-q", "-b", "main");
    for (const f of ["old.txt", "mine.txt", "theirs.txt"]) writeFileSync(join(dir, f), `${f}\n`);
    symlinkSync("old.txt", join(dir, "link"));
    git("add", ".");
    git("commit", "-qm", "start");
    git("switch", "-qc", "base");
    writeFileSync(join(dir, "base.ts"), "base\n");
    git("add", "base.ts");
    git("commit", "-qm", "base PR");
    const baseHead = git("rev-parse", "HEAD");
    git("switch", "-qc", "stack");
    point("mine.txt", "stack");
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "base");
    git("commit", "-qm", "base PR (squashed)");
    point("theirs.txt", "other PR");
    git("switch", "-q", "stack");

    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("link (not a plain file: left as git left it)");
    for (const f of ["old.txt", "mine.txt", "theirs.txt"]) expect(readFileSync(join(dir, f), "utf8")).toBe(`${f}\n`);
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

it("runs the post-commit hook on every merge commit it makes, so the review hook sees them", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  const hooks = mkdtempSync(join(tmpdir(), "stack-merge-hooks-"));
  const log = join(hooks, "post-commit.log");
  try {
    writeFileSync(join(hooks, "post-commit"), `#!/bin/sh\ngit rev-parse HEAD >>"${log}"\n`, { mode: 0o755 });
    const hooked = gitFixtureEnv({ ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks });
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env: hooked });
    expect(run.status).toBe(0);
    // The base PR's late review fix merges with no conflict (git merge alone would skip the hook), then main.
    expect(readFileSync(log, "utf8")).toBe(`${git("rev-parse", "HEAD^1")}\n${git("rev-parse", "HEAD")}\n`);
    expect(git("rev-list", "--parents", "-n", "1", "HEAD^1").split(" ")[2]).toBe(baseHead);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(hooks, { recursive: true, force: true });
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

it.each([
  ["deleted", ["rm", "-q", "dev/slider.check.mjs"], "D\tdev/slider.check.mjs"],
  ["renamed", ["mv", "dev/slider.check.mjs", "dev/moved.check.mjs"], "A\tdev/moved.check.mjs\nD\tdev/slider.check.mjs"],
])("keeps gone a file the base PR added and the stack %s", (_, move, gone) => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" }, "  a", { "dev/slider.check.mjs": "check\n" });
  try {
    git(...move);
    git("commit", "-qm", "drop the check");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain("kept deleted, as your branch has it: dev/slider.check.mjs");
    expect(run.stdout).toContain("the diff against main equals the diff against the base PR's head");
    expect(run.status).toBe(0);
    expect(git("ls-files", "dev/slider.check.mjs")).toBe("");
    expect(git("diff", "--no-renames", "--name-status", "main", "HEAD")).toBe(`M\tboard.ts\n${gone}`);
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("leaves for a person a file the stack deleted that another PR then changed on main", () => {
  const { dir, git, baseHead } = fixture({ "dev/slider.check.mjs": "check, other PR\n" }, "  a", { "dev/slider.check.mjs": "check\n" });
  try {
    git("rm", "-q", "dev/slider.check.mjs");
    git("commit", "-qm", "drop the check");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("  dev/slider.check.mjs (your branch deleted it and main changed it since the base PR's head: keep it, or git rm it)");
    expect(readFileSync(join(dir, "dev/slider.check.mjs"), "utf8")).toBe("check, other PR\n");
    expect(git("rev-parse", "MERGE_HEAD")).toBe(git("rev-parse", "main"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Puts the checkout on a branch off the old main that holds copies of the base PR's two commits.
function copyBase({ dir, git, baseHead }: ReturnType<typeof fixture>, ownFirst = false) {
  const own = (path: string, from: string, to: string) => {
    writeFileSync(join(dir, path), readFileSync(join(dir, path), "utf8").replace(from, to));
    git("commit", "-qam", "own work");
  };
  git("switch", "-qc", "copied", "main~2");
  if (ownFirst) own("src/keep.ts", "keep", "keep, mine");
  git("cherry-pick", "-x", `${baseHead}~1`, baseHead);
  const copy = git("rev-parse", "HEAD");
  expect(copy).not.toBe(baseHead);
  return { copy, own };
}

it.each([1, 2])("uses the branch's own copy of the base PR's head, with %i commits holding its files", (matches) => {
  const made = fixture({ "mock.ts": "mock, other PR\n" });
  const { dir, git, baseHead } = made;
  try {
    let { copy, own } = copyBase(made);
    if (matches === 2) {
      git("commit", "-q", "--allow-empty", "-m", "same files again");
      copy = git("rev-parse", "HEAD");
    }
    own("board.ts", "  b\n", "  b, mine\n");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain(`using ${copy}, whose files are all the same`);
    expect(run.stdout).toContain("the diff against main equals the diff against the base PR's head");
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, "board.ts"), "utf8")).toBe(
      lines("top", "fn() {", "  a, reviewed", "  x", "  b, mine", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom"),
    );
    expect(readFileSync(join(dir, "mock.ts"), "utf8")).toBe("mock, other PR\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stops before merging when the branch's copies also hold its own work", () => {
  const made = fixture({ "mock.ts": "mock, other PR\n" });
  const { dir, git, baseHead } = made;
  try {
    const { copy, own } = copyBase(made, true);
    const firstCopy = git("rev-parse", "HEAD~1");
    own("board.ts", "  b\n", "  b, mine\n");
    const before = git("rev-parse", "HEAD");
    const run = spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(2);
    expect(run.stdout).toContain("stack-merge: nothing merged");
    expect(run.stdout).toContain(`  ${firstCopy}\n  ${copy}\n`);
    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(git("status", "--porcelain")).toBe("");
    expect(spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, env }).status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("gives main's merge commit the message passed with -F, read from where the run started", () => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    writeFileSync(join(dir, "src", "merge-message.txt"), "Merging main after the base PR landed\n\nBody line.\n");
    const run = spawnSync("bash", [script, "-F", "merge-message.txt", baseHead, "main"], { cwd: join(dir, "src"), encoding: "utf8", env });
    expect(run.stdout).toContain("the diff against main equals the diff against the base PR's head");
    expect(run.status).toBe(0);
    expect(git("log", "-1", "--format=%B", "HEAD")).toBe("Merging main after the base PR landed\n\nBody line.");
    expect(git("rev-parse", "HEAD^2")).toBe(git("rev-parse", "main"));
    // The base PR's late review fix is its own merge, under git's message.
    expect(git("log", "-1", "--format=%s", "HEAD^1")).toBe(`Merge commit '${baseHead}' into stack`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps the -m message for the commit a person makes after resolving what still clashes", () => {
  const { dir, git, baseHead } = fixture({
    "board.ts": lines("top", "fn() {", "  a, reviewed", "  x", "  b, theirs", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom"),
  });
  try {
    const run = spawnSync("bash", [script, "-m", "Merge main into the stack", baseHead, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("still conflicted");
    expect(run.stdout).toContain("git commit --no-edit keeps the message you passed");
    writeFileSync(join(dir, "board.ts"), lines("top", "fn() {", "  a, reviewed", "  x", "  b, mine", "}", "1", "2", "3", "4", "5", "6", "7", "8", "bottom"));
    git("add", "board.ts");
    git("commit", "-q", "--no-edit");
    expect(git("log", "-1", "--format=%B", "HEAD")).toBe("Merge main into the stack");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// BASE stands for the base PR's head.
it.each([
  [["BASE", "main", "-m"], "usage"],
  [["-m", "", "BASE", "main"], "the merge message is empty"],
  [["-m", " \t\n ", "BASE", "main"], "the merge message is empty"],
  [["-m", "one", "-F", "msg.txt", "BASE", "main"], "give one -m or one -F"],
  [["-m", "one", "-m", "two", "BASE", "main"], "give one -m or one -F"],
  [["-F", "no-such-file.txt", "BASE", "main"], "can't read no-such-file.txt"],
  [["-x", "BASE", "main"], "usage"],
  [["BASE", "main", "extra"], "usage"],
])("refuses %j before merging anything", (args, says) => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    writeFileSync(join(dir, "msg.txt"), "message\n");
    const before = git("rev-parse", "HEAD");
    const run = spawnSync("bash", [script, ...args.map((a) => (a === "BASE" ? baseHead : a))], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(2);
    expect(run.stdout + run.stderr).toContain(says);
    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: dir, env }).status).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([true, false])("with merge.ff %s, says what became of the message when the stack is only behind main", (ff) => {
  const { dir, git } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    // A stack with no commits of its own, two behind main.
    git("switch", "-qC", "behind", "main~2");
    const fork = git("rev-parse", "HEAD");
    git("config", "merge.ff", String(ff));
    const run = spawnSync("bash", [script, "-m", "Catch up with main", fork, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.status).toBe(0);
    if (ff) {
      expect(git("rev-parse", "HEAD")).toBe(git("rev-parse", "main"));
      expect(run.stdout).toContain("main fast-forwarded with no merge commit, so the message you passed went unused");
    } else {
      expect(git("log", "-1", "--format=%B", "HEAD")).toBe("Catch up with main");
      expect(git("rev-parse", "HEAD^2")).toBe(git("rev-parse", "main"));
    }
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["at main", "past an earlier merge of main"])("says the message went unused when the stack is %s already", (where) => {
  const { dir, git, baseHead } = fixture({ "mock.ts": "mock, other PR\n" });
  try {
    let base = baseHead;
    if (where === "at main") {
      git("switch", "-qC", "level", "main");
      base = git("rev-parse", "HEAD");
    } else {
      expect(spawnSync("bash", [script, baseHead, "main"], { cwd: dir, encoding: "utf8", env }).status).toBe(0);
    }
    const before = git("rev-parse", "HEAD");
    const run = spawnSync("bash", [script, "-m", "Catch up with main", base, "main"], { cwd: dir, encoding: "utf8", env });
    expect(run.stdout).toContain("main is already in your branch, so the message you passed went unused");
    // Level with main, there is no merge to check.
    expect(run.status).toBe(where === "at main" ? 1 : 0);
    expect(run.stdout).not.toContain("fast-forwarded");
    expect(git("rev-parse", "HEAD")).toBe(before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// chat.ts before and after a function lands in it. When main also edits the line above, git reads the
// function as added after the shared "}" on one side and before it on the other, and keeps both.
const chat = lines("fn first {", "  a", "}", "", "NAME", "1", "2", "3", "4", "bottom");
const withSecond = lines("fn first {", "  a", "}", "", "fn second {", "  s", "}", "", "NAME", "1", "2", "3", "4", "bottom");

// A repo whose main holds chat.ts and own.ts, with `on(branch, files)` to commit on a branch.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "stack-merge-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  const on = (branch: string, files: Record<string, string>) => {
    git("switch", "-q", branch);
    for (const [path, data] of Object.entries(files)) writeFileSync(join(dir, path), data);
    git("add", "-A");
    git("commit", "-qm", `change on ${branch}`);
    return git("rev-parse", "HEAD");
  };
  const squash = () => {
    git("switch", "-q", "main");
    git("merge", "-q", "--squash", "base");
    git("commit", "-qm", "base PR (squashed)");
  };
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  const run = () => spawnSync("bash", [script, "base", "main"], { cwd: dir, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "seed"), "");
  git("add", "-A");
  git("commit", "-qm", "seed");
  on("main", { "chat.ts": chat, "own.ts": "own\n" });
  git("branch", "base");
  return { dir, git, on, squash, read, run };
}

it("takes main's copy of a file the stack never changed, where git doubles the base PR's lines", () => {
  const { dir, git, on, squash, read, run } = repo();
  try {
    on("base", { "chat.ts": withSecond });
    git("switch", "-qc", "stack");
    on("stack", { "own.ts": "own, mine\n" });
    squash();
    on("main", { "chat.ts": withSecond.replace("  a\n", "  a, other PR\n") });
    git("switch", "-q", "stack");

    const { status, stdout } = run();
    expect(read("chat.ts")).toBe(lines("fn first {", "  a, other PR", "}", "", "fn second {", "  s", "}", "", "NAME", "1", "2", "3", "4", "bottom"));
    expect(stdout).toContain("took main's copy, as your branch didn't change it: chat.ts");
    expect(git("diff", "--name-only", "main", "HEAD")).toBe("own.ts");
    expect(status, stdout).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["elsewhere in the file", "bottom, other PR", "bottom, other PR"],
  ["on the same line", "NAME, theirs", "<<<<<<< "],
])("keeps the stack's edit to a file main renamed and changed %s", (where, theirs, expected) => {
  const { dir, git, on, squash, read, run } = repo();
  try {
    on("base", { "base.ts": "base PR\n" });
    git("switch", "-qc", "stack");
    on("stack", { "chat.ts": chat.replace("NAME\n", "NAME, mine\n") });
    squash();
    git("mv", "chat.ts", "talk.ts");
    on("main", { "talk.ts": chat.replace(`${theirs.split(",")[0]}\n`, `${theirs}\n`) });
    git("switch", "-q", "stack");

    const { status, stdout } = run();
    expect(read("talk.ts")).toContain("NAME, mine\n");
    expect(read("talk.ts")).toContain(expected);
    expect(stdout).not.toContain("took main's copy");
    // The two diffs name different files, so the check asks a person to read them.
    expect(status).toBe(1);
    const clash = where === "on the same line";
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe(clash ? "talk.ts" : "");
    if (clash) expect(stdout).toContain("  talk.ts (left as git left it: your branch has no file of this name)");
    else expect(git("diff", "--name-only", "main", "HEAD")).toBe("talk.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The stack merged a newer main, then the base PR's head, whose main is older.
function heldNewerMain(stackEdit: Record<string, string>) {
  const r = repo();
  r.git("branch", "stack", "base");
  r.on("main", { "chat.ts": withSecond });
  r.on("base", { "base.ts": "base PR\n" });
  r.git("switch", "-q", "stack");
  r.git("merge", "-q", "--no-edit", "main");
  r.git("merge", "-q", "--no-edit", "base");
  r.on("stack", stackEdit);
  r.squash();
  r.on("main", { "chat.ts": withSecond.replace("  a\n", "  a, other PR\n") });
  r.git("switch", "-q", "stack");
  return r;
}

it.each([
  ["a file the stack never changed", { "own.ts": "own, mine\n" }, "own.ts", "bottom"],
  ["a file the stack edited", { "chat.ts": withSecond.replace("bottom\n", "bottom, mine\n") }, "chat.ts", "bottom, mine"],
])("doesn't double a newer main's lines the stack already held, in %s", (_, stackEdit, changed, bottom) => {
  const { dir, git, read, run } = heldNewerMain(stackEdit as Record<string, string>);
  try {
    const { status, stdout } = run();
    expect(read("chat.ts")).toBe(lines("fn first {", "  a, other PR", "}", "", "fn second {", "  s", "}", "", "NAME", "1", "2", "3", "4", bottom));
    expect(read("base.ts")).toBe("base PR\n");
    // The diff the run says to read holds the stack's own work and none of main's.
    const shown = stdout.split("\n").find((l) => l.startsWith("  git diff "))!.trim().split(" ").slice(1);
    expect(git(...shown, "--name-only")).toBe(changed);
    expect(git(...shown).split("\n").filter((l) => /^[-+](?![-+])/.test(l))).toHaveLength(2);
    // An earlier merge on the stack could have lost work, which this can't see.
    expect(status).toBe(1);
    expect(stdout).toContain("not checked: your branch already held commits of main that the base PR's head lacks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("still merges, unchecked, when the stack merged a newer main before it held the base PR's head", () => {
  const { dir, git, on, squash, read, run } = repo();
  try {
    git("switch", "-qc", "stack");
    on("stack", { "own.ts": "own, mine\n" });
    on("main", { "chat.ts": withSecond });
    on("base", { "base.ts": "base PR\n" });
    git("switch", "-q", "stack");
    git("merge", "-q", "--no-edit", "main");
    git("merge", "-q", "--no-edit", "base");
    squash();
    on("main", { "chat.ts": withSecond.replace("  a\n", "  a, other PR\n") });
    git("switch", "-q", "stack");

    const { status, stdout } = run();
    expect(stdout).not.toContain("nothing merged");
    expect(git("rev-parse", "HEAD^2")).toBe(git("rev-parse", "main"));
    expect(read("chat.ts")).toBe(lines("fn first {", "  a, other PR", "}", "", "fn second {", "  s", "}", "", "NAME", "1", "2", "3", "4", "bottom"));
    expect(git("diff", "--name-only", "main", "HEAD")).toBe("own.ts");
    expect(stdout).toContain("stack-merge: not checked: ");
    expect(status).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("after a conflict, compares with the stack's own work and not a newer main's lines it held", () => {
  const { dir, git, on, run } = heldNewerMain({ "own.ts": "own, mine\n" });
  try {
    on("main", { "own.ts": "own, theirs\n" });
    git("switch", "-q", "stack");
    const { status, stdout } = run();
    expect(status).toBe(1);
    expect(stdout).toContain("  own.ts (markers against the base PR's head and the main your branch held)");
    writeFileSync(join(dir, "own.ts"), "own, mine\n");
    git("add", "own.ts");
    git("commit", "-q", "--no-edit");
    expect(flaggedLines(stdout, dir)).toEqual(["< -own, theirs", "> -own"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps git's own merge of a file where the base PR and the newer main the stack held clash", () => {
  const { dir, git, on, read, run } = repo();
  try {
    git("branch", "stack", "base");
    on("main", { "chat.ts": chat.replace("NAME\n", "NAME, newer main\n") });
    on("base", { "chat.ts": chat.replace("NAME\n", "NAME, base PR\n") });
    const both = chat.replace("NAME\n", "NAME, both\n");
    for (const [branch, other] of [["stack", "main"], ["stack", "base"], ["main", "base"]]) {
      git("switch", "-q", branch);
      const squashed = branch === "main" ? ["--squash"] : ["--no-edit"];
      if (spawnSync("git", ["merge", "-q", ...squashed, other], { cwd: dir, env }).status !== 0) {
        writeFileSync(join(dir, "chat.ts"), both);
        git("commit", "-qam", "resolved");
      }
    }
    on("main", { "chat.ts": both.replace("bottom\n", "bottom, other PR\n") });
    on("stack", { "own.ts": "own, mine\n" });

    const { status, stdout } = run();
    expect(status).toBe(1);
    expect(stdout).toContain("kept git's own merge, so read it (the base PR and the main your branch held clash in it): chat.ts");
    expect(read("chat.ts")).toBe(both.replace("bottom\n", "bottom, other PR\n"));
    expect(git("diff", "--name-only", "main", "HEAD")).toBe("own.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
