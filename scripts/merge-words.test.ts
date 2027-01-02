import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const script = fileURLToPath(new URL("./merge-words.mjs", import.meta.url));
const env = gitFixtureEnv({
  GIT_AUTHOR_NAME: "Tests", GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Tests", GIT_COMMITTER_EMAIL: "test@example.test",
  LC_ALL: "C", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
});
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

// A branch and main that each change NOTES.md so that git conflicts, then the script run on it.
function merged(base: string, yours: string, theirs: string) {
  const dir = mkdtempSync(join(tmpdir(), "merge-words-"));
  dirs.push(dir);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env });
  const commit = (data: string) => { writeFileSync(join(dir, "NOTES.md"), data); git("add", "NOTES.md"); git("commit", "-qm", "fixture"); };
  git("init", "-q", "-b", "main");
  commit(base);
  git("switch", "-qc", "branch");
  commit(yours);
  git("switch", "-q", "main");
  commit(theirs);
  git("switch", "-q", "branch");
  expect(git("merge", "-q", "main").status, "the fixture should conflict").not.toBe(0);
  const run = spawnSync("node", [script, "NOTES.md"], { cwd: dir, encoding: "utf8", env });
  return { dir, run, file: readFileSync(join(dir, "NOTES.md"), "utf8"), unmerged: git("diff", "--name-only", "--diff-filter=U").stdout };
}

const one = "# Notes\n\n- **Rooms:** The relay keeps members. The host sends records. Guests read them later.\n\n- **Links:** A link opens once.\n";
const split = "# Notes\n\n- **Rooms:** The relay keeps members.\n  The host sends records.\n  Guests read them later.\n\n- **Links:** A link opens once.\n";

it("moves edits to a long line onto main's version of it, split into sentences", () => {
  const { run, file, unmerged } = merged(one, one.replace("sends records", "sends sealed records").replace("later.", "later. Nobody else can."), split);
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(file).toBe(split.replace("sends records", "sends sealed records").replace("later.", "later. Nobody else can."));
  expect(unmerged).toBe("");
});

it("merges edits to different sentences of one line", () => {
  const { run, file } = merged(one, one.replace("keeps members", "keeps no members"), one.replace("Guests read", "Guests never read"));
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(file).toBe(one.replace("keeps members", "keeps no members").replace("Guests read", "Guests never read"));
  expect(run.stdout).not.toContain("before you commit");
});

it("keeps the branch's own line breaks where main left them alone", () => {
  const { run, file } = merged(one, split, one.replace("Guests read", "Guests never read"));
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(file).toBe(split.replace("Guests read", "Guests never read"));
});

it("marks only the sentence both sides rewrote, and leaves the file unmerged", () => {
  const { run, file, unmerged } = merged(one,
    one.replace("The host sends records.", "The host sends sealed records.").replace("opens once", "opens twice"),
    split.replace("The host sends records.", "The host sends short records."));
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("NOTES.md: one place still clashes, marked at line 4; the rest is settled");
  expect(file).toBe([
    "# Notes", "", "- **Rooms:** The relay keeps members.",
    "<<<<<<< yours", "  The host sends sealed records.", "=======", "  The host sends short records.", ">>>>>>> theirs",
    "  Guests read them later.", "", "- **Links:** A link opens twice.", "",
  ].join("\n"));
  expect(unmerged).toBe("NOTES.md\n");
});

it("counts edits one or two words apart in a sentence as a clash, and lists a sentence both changed further apart", () => {
  const long = "- The host sends every sealed record to each guest who asks for it today.\n";
  const near = merged(long, long.replace("host", "owner"), long.replace("every", "each"));
  expect(near.run.status).toBe(1);
  const far = merged(long, long.replace("host", "owner"), long.replace("today", "tomorrow"));
  expect(far.run.status, far.run.stdout).toBe(0);
  expect(far.file).toBe("- The owner sends every sealed record to each guest who asks for it tomorrow.\n");
  expect(far.run.stdout).toContain("line 1: both sides changed this sentence");
});

it("keeps both sides' added sentences, theirs first, and says where", () => {
  const { run, file } = merged(one, one.replace("later.", "later. Mine is new."), split.replace("later.", "later.\n  Theirs is new."));
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(file).toBe(split.replace("later.", "later.\n  Theirs is new. Mine is new."));
  expect(run.stdout).toContain("both sides added here; kept theirs, then yours");
});

it("keeps a sentence added to an entry in that entry when the other side adds a new entry after it", () => {
  const { run, file } = merged(one, one.replace("later.", "later. Mine is new."), one.replace("keeps members", "keeps no members").replace("later.", "later.\n\n- **Calls:** Theirs is new."));
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(file).toBe(one.replace("keeps members", "keeps no members").replace("later.", "later. Mine is new.\n\n- **Calls:** Theirs is new."));
});

it("breaks a line that comes out very long after its sentences, never inside code or brackets", () => {
  const filler = `It goes on ${"and on ".repeat(150)}here.`;
  const added = [filler, "Mine sends one. Another (see A. B) stays whole.", "`x. Y` is code. The last one ends here."].join(" ");
  const { run, file } = merged(one, one.replace("later.", `later. ${added}`), split);
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(file).toContain("here.\n  Mine sends one.\n  Another (see A. B) stays whole.\n  `x. Y` is code.\n  The last one ends here.\n");
});

it("leaves a long line whole when the other side has lines that long, so nobody else's edit to it conflicts", () => {
  const long = one.replace("Guests read them later.", "Guests read them later. ".repeat(60).trim());
  const { run, file } = merged(long, long.replace("sends records", "sends sealed records"), long.replace("keeps members", "keeps no members"));
  expect(run.status, run.stdout + run.stderr).toBe(0);
  expect(file).toBe(long.replace("sends records", "sends sealed records").replace("keeps members", "keeps no members"));
});

it("leaves the closing marker alone on its line when text was added right after the clash", () => {
  const { run, file } = merged(one,
    one.replace("The host sends records.", "The host sends sealed records. Mine is new."),
    split.replace("The host sends records.", "The host sends short records."));
  expect(run.status).toBe(1);
  expect(file).toContain("\n>>>>>>> theirs\n");
  expect(file).toContain("Mine is new.");
});

it("keeps main's line break when the branch changed, deleted or added words at the start of that line", () => {
  const changed = merged(one, one.replace("The host sends", "Our host sends"), split);
  expect(changed.file).toBe(split.replace("The host sends", "Our host sends"));
  const deleted = merged(one, one.replace("The host sends", "host sends"), split);
  expect(deleted.file).toBe(split.replace("The host sends", "host sends"));
  const added = merged(one, one.replace("The host sends", "Unless stopped, The host sends"), split);
  expect(added.file).toBe(split.replace("The host sends", "Unless stopped, The host sends"));
});

it("keeps the next entry's own break when the branch deletes the last sentence before it", () => {
  const last = merged(one, one.replace(" Guests read them later.", ""), split);
  expect(last.run.status, last.run.stdout).toBe(0);
  expect(last.file).toBe(split.replace("\n  Guests read them later.", ""));
  const swapped = merged(one, split, one.replace(" Guests read them later.", ""));
  expect(swapped.file).toBe(split.replace("\n  Guests read them later.", ""));
});

it("keeps the breaks after a clash when the branch deleted or added words just before it", () => {
  const base = one.replace("The host", "Old sentence here. The host").replace(" Guests read them later.", "");
  const theirs = base.replace("members. Old", "members.\n  Old").replace("here. The", "here.\n  The").replace("sends records", "sends short records");
  for (const mine of [base.replace("Old sentence here. ", ""), base.replace("The host", "Unless stopped, The host")]) {
    const { run, file } = merged(base, mine.replace("sends records", "sends sealed records"), theirs);
    expect(run.status).toBe(1);
    expect(file).toMatch(/\n>>>>>>> theirs\n\n- \*\*Links:\*\* A link opens once\.\n$/);
    const yours = mine.includes("Unless") ? "Unless stopped, The host sends sealed records." : "The host sends sealed records.";
    expect(file).toContain(`<<<<<<< yours\n  ${yours}\n=======\n  The host sends short records.\n>>>>>>> theirs`);
    expect(file.match(/Unless/g)?.length ?? 0).toBe(mine.includes("Unless") ? 1 : 0);
  }
});

it("marks words that begin a clashing sentence even when the same edit ends the sentence before", () => {
  const base = "- It starts now. The host sends records.\n";
  const { run, file } = merged(base, "- It starts today. Unless stopped, The host sends sealed records.\n", base.replace("records", "short records"));
  expect(run.status).toBe(1);
  expect(file).toBe("<<<<<<< yours\n- It starts today. Unless stopped, The host sends sealed records.\n=======\n- It starts now. The host sends short records.\n>>>>>>> theirs\n");
});

it("keeps a sentence the branch deleted before a clashing one out of the markers", () => {
  for (const old of ["Old one.", "The old one."]) {
    const base = `- ${old} The host sends records.\n`;
    const { run, file } = merged(base, "- The host sends sealed records.\n", base.replace("records", "short records"));
    expect(run.status).toBe(1);
    expect(file).toBe("<<<<<<< yours\n- The host sends sealed records.\n=======\n- The host sends short records.\n>>>>>>> theirs\n");
  }
});

it("keeps a list number when one side deleted the clashing sentence after it", () => {
  const base = "1. The host sends records. Guests read them later.\n";
  const { run, file } = merged(base, "1. Guests read them later.\n", base.replace("records", "short records"));
  expect(run.status).toBe(1);
  expect(file.replace(/<<<<<<< yours\n([^]*?)=======\n[^]*?>>>>>>> theirs\n/, "$1").split(/\s+/).join(" ")).toBe("1. Guests read them later. ");
});

it("lists a sentence that one side gave a new beginning and the other changed further on", () => {
  const long = "- It starts. The host sends every sealed record to each guest who asks today.\n";
  const { run, file } = merged(long, long.replace("The host", "Unless stopped, The host"), long.replace("today", "tomorrow"));
  expect(run.status, run.stdout).toBe(0);
  expect(file).toBe("- It starts. Unless stopped, The host sends every sealed record to each guest who asks tomorrow.\n");
  expect(run.stdout).toContain("both sides changed this sentence: The host sends");
});

it("names a clash's line as it is after a long line above it was broken up", () => {
  const added = `It goes on ${"and on ".repeat(150)}here. One more. And another.`;
  const { run, file } = merged(one, one.replace("members.", `members. ${added}`).replace("opens once", "opens twice"), split.replace("opens once", "opens often"));
  expect(run.status).toBe(1);
  const at = file.split("\n").indexOf("<<<<<<< yours") + 1;
  expect(at).toBeGreaterThan(8);
  expect(run.stdout).toContain(`marked at line ${at};`);
});

it("keeps a nested item's indentation inside the markers", () => {
  const nested = "- **Rooms:** They open.\n    - The host sends records.\n";
  const { file } = merged(nested, nested.replace("records", "sealed records"), nested.replace("records", "short records"));
  expect(file).toContain("<<<<<<< yours\n    - The host sends sealed records.\n=======\n    - The host sends short records.\n>>>>>>> theirs\n");
});

it("says the file was rewritten when only staging it fails", () => {
  const { dir } = merged(one, one.replace("keeps members", "keeps no members"), split.replace("Guests read", "Guests never read"));
  spawnSync("git", ["reset", "-q", "--hard"], { cwd: dir, env });
  spawnSync("git", ["merge", "-q", "main"], { cwd: dir, env });
  writeFileSync(join(dir, ".git/index.lock"), "");
  const run = spawnSync("node", [script, "NOTES.md"], { cwd: dir, encoding: "utf8", env });
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("NOTES.md: settled and written, but not staged");
});

it("keeps a paragraph apart from the entry above when the branch deletes its first sentence and main splits its lines", () => {
  const base = "- An entry.\n\nThe first goes. The second stays. So does the third.\n";
  const { run, file } = merged(base, base.replace("The first goes. ", ""), base.replace("goes. ", "goes.\n").replace("stays. ", "stays.\n"));
  expect(run.status, run.stdout).toBe(0);
  expect(file).toBe("- An entry.\n\nThe second stays.\nSo does the third.\n");
});

it("keeps a sentence added to an entry in that entry when main adds to it and starts another", () => {
  const base = "- A link opens once.\n";
  for (const added of ["It can be sent again.", "Send it with `again`"]) {
    const { run, file } = merged(base, "- A link opens once. Then it is spent.\n", `- A link opens once. ${added}\n- A room keeps its members. They stay.\n`);
    expect(run.status, run.stdout).toBe(0);
    expect(file).toBe(`- A link opens once. ${added} Then it is spent.\n- A room keeps its members. They stay.\n`);
    expect(run.stdout).toContain("line 1: both sides added here");
  }
});

it("doesn't put an added sentence inside one that main wrapped in a quote", () => {
  const base = "> A link opens once.\n";
  for (const added of ["It can be sent\n> again later.", "It can be sent.\n> Then again."]) {
    const { run, file } = merged(base, "> A link opens once. Then it is spent.\n", `> A link opens once. ${added}\n`);
    expect(run.status, run.stdout).toBe(0);
    expect(file).toBe(`> A link opens once. ${added} Then it is spent.\n`);
  }
});

it("names the line of two added entries that a blank line sets apart", () => {
  const base = "- A link opens once.\n";
  const { run, file } = merged(base, `${base}\n- Yours.\n`, `${base}\n- Theirs.\n`);
  expect(file).toBe(`${base}\n- Theirs.\n\n- Yours.\n`);
  expect(run.stdout).toContain("line 3: both sides added here");
});

it("refuses a file that isn't Markdown", () => {
  const run = spawnSync("node", [script, "main.ts"], { encoding: "utf8", env });
  expect(run.status).toBe(2);
  expect(run.stderr).toContain("Markdown only");
});
