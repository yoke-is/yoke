import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";

const env = gitFixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" });
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "changed-copy-")); git("init", "-q"); });
afterEach(() => rmSync(dir, { recursive: true }));
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
const write = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
};
const release = (tag: string, files: Record<string, string>) => { write(files); git("add", "."); git("commit", "-qm", tag); git("tag", tag); };
const run = (...args: string[]) => execFileSync(process.execPath, [fileURLToPath(new URL("./changed-copy.mjs", import.meta.url)), ...args], { cwd: dir, env, encoding: "utf8" });

it("lists renamed, added and removed text by file, without code, moves or tests, and the old text left in the docs", () => {
  release("v1", {
    "src/inbox.ts": 'section("Needs your answer", n);\nconst a = 1;\nh("p", {}, "Moved words");\nconst b = 2;\nh("p", {}, `Send to ${who}`);\nconst c = 3;\nh("b", {}, "Discard");\n',
    "src/other.ts": "", "src/inbox.test.ts": "", "relay/src/sharedItemPage.ts": "const PAGE = `<style>p{color:red}</style>\n<p>Old page words</p>`;\n",
  });
  release("v2", {
    "src/inbox.ts": `section("Needs you", n);\nconst a = 1;\nconst b = 2;\nh("p", {}, \`Send it to \${who} now\`);\nconst c = 3;\n// "Comment words"
h("div", { class: "Big card", title: "Shown on hover" }, kind === "Kind word" ? "Status" : null);
button({ a: "Press me" }[kind], go, "Primary wide"); img(url, "Logo class", "Alt words");
el.className = "Some class"; errors.set(names["Index words"], "Set words"); toast.error("Failed words"); el.querySelector("Dialog p"); console.log("Log words");
const same = kind === "Other kind"; const csp = "default-src 'none'; img-src https://example.com"; import("./a"); box.setAttribute("aria-label", "Spoken words"); box.setAttribute("class", "Not shown");\n`,
    "src/other.ts": 'h("p", {}, "Moved words");\n', "src/inbox.test.ts": 'it("Test words", go);\n',
    "relay/src/sharedItemPage.ts": 'const PAGE = `<style>p{color:blue}</style>\n<p>New page words</p>\n<a title="Link words">x</a>`;\n',
  });
  write({ "docs/a.html": "<p>See\n<b>Needs your\nanswer</b>. Send to a friend.</p>\n<p>Discard it. Discarded.</p>", "docs/b.md": "Needs you" });
  expect(run("v1", "v2", "docs")).toBe(`v1 to v2: 3 renamed, 8 added, 1 removed

relay/src/sharedItemPage.ts
  renamed  Old page words  →  New page words
src/inbox.ts
  renamed  Needs your answer  →  Needs you
  renamed  Send to …  →  Send it to … now
src/inbox.ts
  removed  Discard
relay/src/sharedItemPage.ts
  added    Link words
src/inbox.ts
  added    Shown on hover
  added    Status
  added    Press me
  added    Alt words
  added    Set words
  added    Failed words
  added    Spoken words

Old text still in the docs:
  a.html:2: Needs your answer
  a.html:4: Discard
`);
  for (const [from, folder, said] of [["v1", "src", 'in "src".'], ["v1", "nowhere", 'in "nowhere".'], ["--output=stray", "docs", "Command failed"]]) expect(() => run(from, "v2", folder)).toThrow(said);
  // Four Node starts and some thirty of git: about 2 s alone, 11 to 17 s with a tenth of a core.
  // The most loadedTimeout (vitest-slot.mjs) gives, which reads the load only as the run starts.
}, 60_000);
