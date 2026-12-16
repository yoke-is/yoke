import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const script = fileURLToPath(new URL("./mutation-check.sh", import.meta.url));
let root: string;
let repo: string;
let scratch: string;

function git(...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitFixtureEnv() });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mutation-check-"));
  repo = join(root, "source checkout");
  scratch = join(root, "temporary trees");
  const hooks = join(root, "hooks");
  mkdirSync(repo);
  mkdirSync(scratch);
  mkdirSync(hooks);
  git("-c", `core.hooksPath=${hooks}`, "init", "-q");
  git("config", "--local", "core.hooksPath", hooks);
  writeFileSync(join(repo, "subject.txt"), "committed\n");
  git("add", "subject.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "base");
  writeFileSync(join(repo, "subject.txt"), "local edit\n");
  writeFileSync(join(repo, "untracked.txt"), "local work\n");
  writeFileSync(join(root, "mutation.patch"), [
    "diff --git a/subject.txt b/subject.txt",
    "--- a/subject.txt",
    "+++ b/subject.txt",
    "@@ -1 +1 @@",
    "-committed",
    "+mutated",
    "",
  ].join("\n"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(...command: string[]) {
  return spawnSync("bash", [script, "../mutation.patch", "--", ...command], {
    cwd: repo,
    env: gitFixtureEnv({ TMPDIR: scratch }),
    encoding: "utf8",
  });
}

function expectSourceAndCleanup() {
  expect(readFileSync(join(repo, "subject.txt"), "utf8")).toBe("local edit\n");
  expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("local work\n");
  expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(readdirSync(scratch)).toEqual([]);
}

it.each([0, 17])("runs from the patched commit and preserves test exit status %i", (code) => {
  const result = run("sh", "-c", `test ! -e untracked.txt && cat subject.txt && exit ${code}`);
  expect(result.status).toBe(code);
  expect(result.stdout).toBe("mutated\n");
  expectSourceAndCleanup();
});

it("removes the scratch worktree when the patch fails before the test runs", () => {
  const patch = join(root, "mutation.patch");
  writeFileSync(patch, readFileSync(patch, "utf8").replace("-committed\n", "-different\n"));
  const result = run("printf", "test ran");
  expect(result.status).toBeGreaterThan(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("subject.txt");
  expectSourceAndCleanup();
});

it("cleans up after the helper receives SIGTERM during the test command", async () => {
  const marker = join(root, "terminated");
  const command = `trap 'printf terminated > "$1"; exit 0' TERM; sleep 2 & timer=$!; cat subject.txt && wait "$timer"`;
  const child = spawn("bash", [script, "../mutation.patch", "--", "sh", "-c", command, "test", marker], {
    cwd: repo,
    env: gitFixtureEnv({ TMPDIR: scratch }),
  });
  let output = "";
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output === "mutated\n") child.kill("SIGTERM");
    });
  });
  expect(output).toBe("mutated\n");
  expect(exitCode).toBe(143);
  expect(readFileSync(marker, "utf8")).toBe("terminated");
  expectSourceAndCleanup();
});

it("preserves the test failure and reports a worktree that Git refuses to remove", () => {
  const result = run("sh", "-c", 'git worktree lock "$PWD" && exit 17');
  expect(result.status).toBe(17);
  expect(result.stderr).toContain("Temporary worktree still at");
  expect(readFileSync(join(repo, "subject.txt"), "utf8")).toBe("local edit\n");
  expect(readdirSync(scratch)).toHaveLength(1);
});

it("runs a noninteractive command even when the caller's stdin is a terminal", () => {
  const withTty = `
import os, pty, subprocess, sys
master, slave = pty.openpty()
try:
    sys.exit(subprocess.run(sys.argv[1:], stdin=slave).returncode)
finally:
    os.close(slave)
    os.close(master)
`;
  const args = ["-c", withTty, "bash", script, "../mutation.patch", "--", "sh", "-c", "test ! -t 0"];
  const result = spawnSync("python3", args, { cwd: repo, env: gitFixtureEnv({ TMPDIR: scratch }) });
  expect(result.status).toBe(0);
  expectSourceAndCleanup();
});
