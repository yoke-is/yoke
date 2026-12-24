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
  return conflictedFrom(start, branchSide, mainSide, ...flags);
}
function conflictedFrom(base: string, branchSide: string, mainSide: string, ...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "merge-appends-"));
  dirs.push(dir);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env });
  const commit = (data: string) => { writeFileSync(join(dir, "src/tests.rs"), data); git("add", "src/tests.rs"); git("commit", "-qm", "fixture"); };
  mkdirSync(join(dir, "src"));
  git("init", "-q", "-b", "main");
  commit(base);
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
  expect(run.stdout).toContain("tests.rs: there is no place where both sides added lines");
  expect(file()).toContain("<<<<<<<");
});

it("leaves the file as git left it when a side also changed a line it didn't add", () => {
  const changed = (to: string, name: string) => withTest(name).replace("assert!(true)", to);
  const { run, file } = conflicted(changed("assert!(!false)", "b"), changed("assert!(1 == 1)", "c"));
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("tests.rs: mine is not one block of added lines");
  expect(file()).toContain("<<<<<<<");
});

// Rules far apart, then a list both sides add to at its end.
const doc = lines("# Rules", "one", "two", "three", "four", "five", "## List", "- a");

it("resolves the conflict when either side also edited lines far from it, keeping those edits", () => {
  const { run, file, git } = conflictedFrom(doc,
    doc.replace("four\n", "") + "- mine\n",
    doc.replace("one", "ONE").replace("two\n", "two\ntwo and a half\n") + "- theirs\n");
  expect(run.status, run.stdout).toBe(0);
  expect(file()).toBe(lines("# Rules", "ONE", "two", "two and a half", "three", "five", "## List", "- a", "- theirs", "- mine"));
  expect(git("diff", "--name-only", "--diff-filter=U").stdout).toBe("");
});

it("resolves two conflicts in one file, each at its own place, and keeps once an edit both sides made", () => {
  const side = (name: string) => doc.replace("one\n", `one\n${name} rule\n`).replace("four", "FOUR") + `- ${name}\n`;
  const { run, file } = conflictedFrom(doc, side("mine"), side("theirs"));
  expect(run.status, run.stdout).toBe(0);
  expect(file()).toBe(lines("# Rules", "one", "theirs rule", "mine rule", "two", "three", "FOUR", "five", "## List", "- a", "- theirs", "- mine"));
});

it("finds the same place for both blocks when git's diff puts them at different equal spots", () => {
  // Each block holds a line equal to the one after it, so a diff can start it in more than one place.
  const base = lines("top", "", "", "", "", "    }", "    fn", "}", "        x", "", "", "", "", "end");
  const at = (block: string[], top: string, end: string) => base.replace("top", top).replace("end", end).replace("    fn\n", lines("    fn", ...block));
  const { run, file } = conflictedFrom(base, at(["}", "mine", ""], "TOP", "end"), at(["}", "    }", "    fn"], "top", "END"));
  expect(run.status, run.stdout).toBe(0);
  expect(file()).toBe(lines("TOP", "", "", "", "", "    }", "    fn", "}", "    }", "    fn", "}", "mine", "", "}", "        x", "", "", "", "", "END"));
});

it("leaves the whole file when one of its conflicts is more than added lines, and says where", () => {
  const { run, file } = conflictedFrom(doc, doc.replace("two", "2") + "- mine\n", doc.replace("two", "II") + "- theirs\n");
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("tests.rs: mine is not one block of added lines near line 3 of the merge base; left as git left it");
  expect(file().match(/<<<<<<</g)).toHaveLength(2);
});

it("leaves a block that could sit where the other side added, but reads as one place further down", () => {
  const base = "p\nq\nr\n" + doc;
  const { run, file } = conflictedFrom(base, base.replace("q\n", "q\nn\nq\n") + "- mine\n", base.replace("p\n", "p\nT\n") + "- theirs\n");
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("tests.rs: the two sides added lines in different places near line 2 of the merge base");
  expect(file()).toContain("<<<<<<<");
});

it("names each line both sides added, which it keeps twice", () => {
  const { run, file } = conflictedFrom(doc, doc + lines("- both", "});", "- mine"), doc + lines("- theirs", "});", "- both"));
  expect(run.status).toBe(0);
  expect(file()).toBe(doc + lines("- theirs", "});", "- both", "- both", "});", "- mine"));
  expect(run.stdout).toContain("tests.rs: warning: both sides added this line, so it is there twice:\n  - both (first at line 11)\n");
});

it("names a line two added tests share, but not their braces or an attribute the file already used", () => {
  const { run } = conflicted(withTest("b"));
  expect(run.stdout).toContain("there twice:\n          assert_eq!(1, 1); (first at line 9)\n");
  expect(run.stdout).not.toMatch(/#\[test\]|^ *}/m);
});

it("says nothing of a shared line when the two blocks have only a blank one in common", () => {
  const { run } = conflictedFrom(doc, doc + lines("", "- mine"), doc + lines("", "- theirs"));
  expect(run.status).toBe(0);
  expect(run.stdout).not.toContain("warning");
});

it("leaves a file whose other side ends without a newline, which would join two lines", () => {
  const { run, file } = conflictedFrom(doc, doc + "- mine\n", doc + "- theirs");
  expect(run.status).toBe(1);
  expect(file()).toContain("<<<<<<<");
});

it("says how to use it when given no file", () => {
  const run = spawnSync("node", [script], { encoding: "utf8", env });
  expect(run.status).toBe(2);
  expect(run.stderr).toContain("usage: merge-appends.mjs FILE... [--base REF]");
});
