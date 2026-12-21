import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const script = fileURLToPath(new URL("./merge-appends.mjs", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  LC_ALL: "C", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
});
const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const start = lines("mod tests {", "    #[test]", "    fn a() {", "        assert!(true);", "    }", "}");
const withTest = (name: string, extra = start) =>
  extra.replace(/}\n$/, lines("", "    #[test]", `    fn ${name}() {`, `        assert_eq!(${name.length}, 1);`, "    }", "}"));

// A branch and main that each add a test after the file's last one, then main merged into the branch.
// The file sits in src/ and the script runs from there, as it would from src-tauri.
function conflicted(branchSide: string, mainSide = withTest("c"), ...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "merge-appends-"));
  dirs.push(dir);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env });
  const commit = (data: string) => { writeFileSync(join(dir, "src/tests.rs"), data); git("add", "src/tests.rs"); git("commit", "-qm", "fixture"); };
  mkdirSync(join(dir, "src"));
  git("init", "-q", "-b", "main");
  commit(start);
  git("switch", "-qc", "branch");
  commit(branchSide);
  git("switch", "-q", "main");
  commit(mainSide);
  git("switch", "-q", "branch");
  expect(git("merge", "-q", "main").status, "the fixture should conflict").not.toBe(0);
  const run = spawnSync("node", [script, "tests.rs", ...flags], { cwd: join(dir, "src"), encoding: "utf8", env });
  return { dir, run, file: () => readFileSync(join(dir, "src/tests.rs"), "utf8"), git };
}

it("puts main's added test, then the branch's, where both sides added theirs", () => {
  const { run, file, git } = conflicted(withTest("b"));
  expect(run.status, run.stderr).toBe(0);
  expect(file()).toBe(lines(
    "mod tests {", "    #[test]", "    fn a() {", "        assert!(true);", "    }",
    "", "    #[test]", "    fn c() {", "        assert_eq!(1, 1);", "    }",
    "", "    #[test]", "    fn b() {", "        assert_eq!(1, 1);", "    }",
    "}",
  ));
  expect(git("diff", "--name-only", "--diff-filter=U").stdout).toBe("");
});

it("measures each side from --base REF when given", () => {
  // Measured from main's own file, this branch's added test replaces main's instead of adding to it.
  const { run, file } = conflicted(withTest("b"), withTest("c"), "--base", "main");
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("tests.rs: mine is not one block of added lines");
  expect(file()).toContain("<<<<<<<");
});

it("leaves the file as git left it when a side also changed a line it didn't add", () => {
  const changed = (to: string, name: string) => withTest(name).replace("assert!(true)", to);
  const { run, file } = conflicted(changed("assert!(!false)", "b"), changed("assert!(1 == 1)", "c"));
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("tests.rs: mine is not one block of added lines");
  expect(file()).toContain("<<<<<<<");
});

it("says how to use it when given no file", () => {
  const run = spawnSync("node", [script], { encoding: "utf8", env });
  expect(run.status).toBe(2);
  expect(run.stderr).toContain("usage: merge-appends.mjs FILE... [--base REF]");
});
