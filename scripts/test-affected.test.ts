import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { gitFixtureEnv } from "./git-fixture-env";
import { checkCommand, knownFlakes, onlyWorkerTimedOut, unhandledErrors, pick, rustFilters } from "./test-affected.mjs";

// Put together here, because a test with either of them in its text counts as reading folders, and always runs.
const READ_FOLDER = `${"readdir"}Sync`, SHELL_TESTS = `${"scripts/tests"}/*.test.sh`;

/** A small repository: path → text. */
const REPO: Record<string, string> = {
  "src/price.ts": "export const price = 1;",
  "src/cart.ts": 'import { price } from "./price";',
  "src/shop.ts": 'import { cart } from "./cart";',
  "src/price.test.ts": 'import { price } from "./price";',
  "src/cart.test.ts": 'import { cart } from "./cart";',
  "src/shop.test.ts": 'import { shop } from "./shop";',
  "src/pill.css": ".pill {}",
  "src/pill.ts": 'import "./pill.css";',
  "src/pill.test.ts": 'const pill = await import("./pill");',
  "src/names.ts": 'import names from "../src-tauri/agent-names.txt?raw";',
  "src/names.test.ts": 'import { names } from "./names";',
  "src/commands.test.ts": 'const root = readFileSync("src-tauri/src/lib.rs");',
  "src/colors.test.ts": `for (const f of ${READ_FOLDER}("src")) check(f);`,
  "src-tauri/agent-names.txt": "iris",
  "scripts/clean.py": "def clean(): ...",
  "scripts/tests/test_clean.py": 'SCRIPT = Path(__file__).parents[1] / "clean.py"',
  "scripts/clean.test.ts": 'run("python3", ["scripts/tests/test_clean.py"]);',
  "scripts/slot.sh": "echo held",
  "scripts/tests/slot.test.sh": 'bash "$root/scripts/slot.sh"',
  "scripts/build.sh": '"$here/slot.sh" -- make',
  "scripts/tests/build.test.sh": 'echo > "$tmp/src/lib.rs"; bash "$here/../build.sh"',
  "scripts/tests/notary.test.sh": "echo notary",
  "scripts/tests/ci.test.sh": `for t in ${SHELL_TESTS}; do echo $t; done`,
  "relay/src/room.ts": "export const room = 1;",
  "relay/test/room.test.ts": 'import { room } from "../src/room"; import { gate } from "../../hosting/gate";',
  "hosting/gate.ts": "export const gate = 1;",
  "src/shortcuts.json": "{}",
  "docs/guide.md": "# Guide",
  "src-tauri/src/lib.rs": 'mod chat;\nmod store;\n#[cfg(feature = "voice")]\nmod speech;\nfn run() { chat::send(); store::read(); team::list(); speech::say(); }\n#[cfg(test)] mod tests {\n #[test]\n fn opens() {}\n #[tokio::test]\n #[ignore]\n async fn every_command_is_listed() {}\n}',
  "src-tauri/src/store.rs": "pub fn read() {}",
  "src-tauri/src/chat.rs": "mod activity;\nuse crate::{store::read, seal};",
  "src-tauri/src/chat/activity.rs": "use super::super::team::list;",
  "src-tauri/src/team.rs": "// chat::send is another module's\npub fn list() {}",
  "src-tauri/src/rooms.rs": "fn join() { crate::chat::send() }",
  "src-tauri/src/links.rs": "fn open() { rooms::join() }\n#[cfg(test)]\nmod tests {\n use crate::team;\n const RULES: &str = include_str!(\"../../docs/guide.md\");\n}",
  "src-tauri/src/pinned.rs": "fn pin() { links::open() }",
  "src-tauri/src/seal.rs": 'const KEYS: &str = include_str!("../../src/shortcuts.json");',
  "src-tauri/src/speech.rs": "use crate::store;",
  "src-tauri/src/bin/probe.rs": "fn main() {}",
  "src-tauri-ios/src/store.rs": "use crate::chat;",
  "src-tauri-ios/src/lib.rs": '// #[path = "../../src-tauri/src/team.rs"]\n#[path = "../../src-tauri/src/seal.rs"]\nmod seal;\nmod store;',
};
const read = (f: string) => REPO[f] ?? "";
const picked = (...changed: string[]) => pick([...new Set([...Object.keys(REPO), ...changed])].sort(), read, changed);
/** The UI tests picked besides the one that reads folders, which always is. */
const ui = (...changed: string[]) => (picked(...changed).ui as string[]).filter((f) => f !== "src/colors.test.ts");

// What Vitest 3.2 prints when its worker's call to a busy main process times out, on stderr and then stdout.
const WORKER_TIMEOUT = `⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

Vitest caught 1 unhandled error during the test run.
This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.

⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯
Error: [vitest-worker]: Timeout calling "snapshotSaved"
 ❯ Object.onTimeoutError node_modules/vitest/dist/chunks/rpc.-pEldfrD.js:53:10
`;
const vitestSummary = (tests: string, errors: number) => `\n Test Files  ${tests.replace(/\d+/g, "1")}\n      Tests  ${tests}\n${errors ? `     Errors  ${errors} error${errors > 1 ? "s" : ""}\n` : ""}   Start at  04:35:58\n`;

it("knows a run where only Vitest's worker timed out", () => {
  const passed = vitestSummary("4285 passed | 1 skipped (4286)", 1);
  expect(onlyWorkerTimedOut(WORKER_TIMEOUT + passed)).toBe(true);
  expect(onlyWorkerTimedOut((WORKER_TIMEOUT + passed).replace("     Errors  1 error", "\x1b[2m     Errors \x1b[22m \x1b[1m\x1b[31m1 error\x1b[39m\x1b[22m"))).toBe(true);
  expect(onlyWorkerTimedOut(WORKER_TIMEOUT + vitestSummary("1 failed | 4284 passed (4285)", 1))).toBe(false);
  expect(onlyWorkerTimedOut(`${WORKER_TIMEOUT}\nTypeError: x is not a function\n${vitestSummary("2 passed (2)", 2)}`)).toBe(false);
  expect(onlyWorkerTimedOut(vitestSummary("2 passed (2)", 0))).toBe(false);
  expect(onlyWorkerTimedOut("npm error Missing script: test")).toBe(false);
});

it("finds the errors Vitest caught outside any test, but not its worker's timeouts", () => {
  const caught = `${WORKER_TIMEOUT}\n\x1b[31m⎯⎯⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯⎯⎯\x1b[39m\n\x1b[31mTypeError: x is not a function\x1b[39m\n ❯ src/a.ts:1:1\n⎯⎯⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯⎯⎯⎯\nError: gone\n`;
  expect(unhandledErrors(caught)).toEqual(["TypeError: x is not a function", "Error: gone"]);
  expect(unhandledErrors(vitestSummary("2 passed (2)", 0))).toEqual([]);
});

describe("the UI tests a change can break", () => {
  it("are the changed one, and those up to two uses away", () => {
    expect(ui("src/cart.test.ts")).toEqual(["src/cart.test.ts"]);
    expect(ui("src/cart.ts")).toEqual(["src/cart.test.ts", "src/shop.test.ts"]);
    expect(ui("src/price.ts")).toEqual(["src/cart.test.ts", "src/price.test.ts"]);
  });
  it("follow styles, raw text and imports made while running", () => {
    expect(ui("src/pill.css")).toEqual(["src/pill.test.ts"]);
    expect(ui("src-tauri/agent-names.txt")).toEqual(["src/names.test.ts"]);
  });
  it("follow the files that tests and scripts name", () => {
    expect(ui("scripts/clean.py")).toEqual(["scripts/clean.test.ts"]);
    expect(ui("src-tauri/src/lib.rs")).toEqual(["src/commands.test.ts"]);
  });
  it("include those that read folders, whatever changed", () => {
    expect(picked("docs/guide.md").ui).toEqual(["src/colors.test.ts"]);
  });
  it("are all of them when a package or the test setup changed", () => {
    for (const f of ["package.json", "package-lock.json", "vite.config.ts", "tsconfig.json", ".nvmrc", "scripts/vitest-slot.mjs"]) expect(picked(f).ui, f).toBe("all");
  });
  it("still include the users of a deleted file", () => {
    const { "src/cart.ts": _, ...left } = REPO;
    expect(pick([...Object.keys(left), "src/cart.ts"], (f: string) => left[f as keyof typeof left] ?? "", ["src/cart.ts"]).ui).toContain("src/shop.test.ts");
  });
});

describe("the Rust modules a change can break", () => {
  it("are the changed ones and those that name them, however they write it, up to two away", () => {
    expect(picked("src-tauri/src/store.rs").rust).toEqual(["chat", "lib", "rooms", "store"]);
    expect(picked("src-tauri/src/team.rs").rust).toEqual(["chat", "lib", "links", "rooms", "team"]);
    expect(picked("src-tauri/src/chat/activity.rs").rust).toEqual(["chat", "lib", "links", "rooms"]);
  });
  it("don't come through the crate's root, which names every module", () => {
    expect(picked("src-tauri/src/lib.rs").rust).toEqual(["lib"]);
    expect(ui("src-tauri/src/team.rs")).toEqual([]);
  });
  it("count an embedded file as part of its module", () => {
    expect(picked("src/shortcuts.json").rust).toEqual(picked("src-tauri/src/seal.rs").rust);
    expect(picked("src/shortcuts.json").rust).toEqual(["chat", "lib", "rooms", "seal"]);
  });
  it("stop at a module whose tests alone use the change", () => {
    expect(picked("src-tauri/src/links.rs").rust).toEqual(["links", "pinned"]);
    expect(picked("src-tauri/src/team.rs").rust).not.toContain("pinned");
    expect(picked("docs/guide.md").rust).toEqual(["links"]);
  });
  it("are none for a change that no Rust uses, and all for a build setting", () => {
    expect(picked("src/price.ts").rust).toEqual([]);
    for (const f of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/build.rs", "src-tauri/tauri.conf.json", "src-tauri/capabilities/main.json", ".cargo/config.toml"]) expect(picked(f).rust, f).toBe("all");
  });
  it("keep the ones that need the voice build apart: run when changed, else named as left to CI", () => {
    expect(picked("src-tauri/src/speech.rs")).toMatchObject({ rust: ["lib"], voice: ["speech"], voiceLeftToCi: [] });
    expect(picked("src-tauri/src/store.rs")).toMatchObject({ voice: [], voiceLeftToCi: ["speech"] });
  });
  it("become name filters, with the crate root's own tests by name and the source scans always", () => {
    expect(rustFilters(["chat", "lib"], read)).toEqual(["chat::", "tests::opens", "every_"]);
    expect(rustFilters(["chat"], read)).toEqual(["chat::", "every_"]);
  });
});

it("picks the shell tests that read the folder, or name a changed script from the repository's root or their own folder", () => {
  expect(picked("scripts/slot.sh").shell).toEqual(["scripts/tests/build.test.sh", "scripts/tests/ci.test.sh", "scripts/tests/slot.test.sh"]);
  // build.test.sh writes a lib.rs too, but in a folder of its own.
  expect(picked("src-tauri/src/lib.rs").shell).toEqual(["scripts/tests/ci.test.sh"]);
});

it("picks the script tests that go through every workflow or action when one changes", () => {
  const files: Record<string, string> = {
    ".github/workflows/ci.yml": "", ".github/workflows/new.yml": "", ".github/workflows/README.md": "",
    ".github/actions/deps/action.yml": "", ".github/actions/other/action.yml": "",
    "scripts/tests/pins.test.sh": "for f in .github/workflows/*.yml; do cat $f; done",
    "scripts/tests/actions.test.sh": "for file in .github/workflows/*.yml .github/actions/*/action.yml; do cat $file; done",
    "scripts/tests/gate.test.sh": "grep gate .github/workflows/ci.yml",
    "scripts/tests/other.test.sh": "echo hi",
  };
  const on = (f: string) => { const { shell, untested } = pick(Object.keys(files), (g: string) => files[g] ?? "", [f]); return { shell, untested }; };
  expect(on(".github/workflows/new.yml")).toEqual({ shell: ["scripts/tests/pins.test.sh", "scripts/tests/actions.test.sh"], untested: [] });
  expect(on(".github/workflows/ci.yml")).toEqual({ shell: ["scripts/tests/pins.test.sh", "scripts/tests/actions.test.sh", "scripts/tests/gate.test.sh"], untested: [] });
  expect(on(".github/actions/deps/action.yml")).toEqual({ shell: ["scripts/tests/actions.test.sh"], untested: [] });
  expect(on(".github/workflows/README.md")).toEqual({ shell: [], untested: [".github/workflows/README.md"] });
});

it("picks a changed integration test by itself, but not a file in a folder beside it", () => {
  expect(picked("src-tauri/tests/node.rs", "src-tauri/tests/common/mod.rs", "src-tauri/tests/fixtures/sums")).toMatchObject({
    rust: [], integration: ["src-tauri/tests/node.rs"], untested: ["src-tauri/tests/common/mod.rs", "src-tauri/tests/fixtures/sums"],
  });
});

it("tells apart the relay, the binaries and the phone", () => {
  expect(picked("relay/src/room.ts")).toMatchObject({ ui: ["src/colors.test.ts"], rust: [], relay: true, binaries: false, phone: false });
  expect(picked("hosting/gate.ts")).toMatchObject({ relay: true, untested: [] });
  expect(picked("src-tauri/src/bin/probe.rs")).toMatchObject({ rust: [], relay: false, binaries: true });
  expect(picked("src-tauri-ios/src/store.rs")).toMatchObject({ rust: [], phone: true });
  // The phone's crate compiles this file of the Mac's too.
  expect(picked("src-tauri/src/seal.rs")).toMatchObject({ rust: ["chat", "lib", "rooms", "seal"], phone: true });
  expect(picked("src-tauri/src/team.rs").phone).toBe(false);
});

it("names the changed files it found no test for", () => {
  expect(picked("README.md", "docs/guide.md", "src/cart.ts", "package.json", "src-tauri/src/bin/probe.rs", "relay/src/room.ts", "src-tauri-ios/src/store.rs").untested).toEqual(["README.md"]);
});

it("checks the self-hosted package when text rules or relay client scripts change", () => {
  for (const f of ["relay/wrangler.toml", "relay/src/new-client.js", "relay/src/nested/client.js", "relay/scripts/package-selfhost.mjs", "relay/scripts/selfhost-local.mjs", "relay/selfhost/front.mjs"])
    expect(picked(f).selfhost, f).toBe(true);
  for (const f of ["relay/src/room.ts", "relay/test/room.test.ts", "src/cart.ts"])
    expect(picked(f).selfhost, f).toBe(false);
});

describe("the browser checks a change may break", () => {
  const opens = "await page.goto(process.env.YOKE_MOCK_URL);";
  const checks: Record<string, string> = {
    "dev/menu.mjs": "export const openMenu = 1;",
    "dev/badge.check.mjs": `${opens} page.locator('.share-badge').click(); page.locator('.row').first();`,
    "dev/leave.check.mjs": `${opens} page.locator('nav.side'); page.getByRole('navigation', { name: 'Projects' }); page.locator(\`.row-\${item.id}\`);`,
    "dev/menu.check.mjs": "import { openMenu } from './menu.mjs'; // dev/menu.mjs, '/src/noted.ts'\nopen('http://a.test/'); import('/src/app.ts'); import('../relay/src/room.ts'); say('AGENTS.md');",
    "dev/pressed.check.mjs": `${opens} // '.share-badge' is gone\nrow.getAttribute('aria-pressed');`,
    ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`dev/row${n}.check.mjs`, `${opens} page.locator('.row');`])),
  };
  const found = (diff: string, ...changed: string[]) => pick([...new Set([...Object.keys(checks), ...changed])], (f: string) => checks[f] ?? "", changed, diff).checks;
  const diffOf = (file: string, ...changedLines: string[]) => `diff --git ${file} ${file}\n--- ${file}\n+++ ${file}\n@@ -1 +1 @@\n${changedLines.join("\n")}\n`;

  it("are those that name a class or label on a changed line, but not one that most checks name", () => {
    expect(found(diffOf("src/side.ts", '-  button(text, open, "share-badge"), h("nav", { class: "side row", "aria-label": "Projects" })'))).toEqual([
      { check: "dev/leave.check.mjs", why: [".side", "Projects"] },
      { check: "dev/badge.check.mjs", why: [".share-badge"] },
    ]);
    expect(found(diffOf("src/side.css", "-.share-badge { color: red; }"))).toEqual([{ check: "dev/badge.check.mjs", why: [".share-badge"] }]);
  });
  it("don't come from code, comments or attributes", () => {
    expect(found(diffOf("src/side.ts", '+  // "share-badge" and "Projects"', "+  `${row.id}`;", '+  el.toggleAttribute("aria-pressed");'))).toEqual([]);
  });
  it("include those that use a changed file, and leave out those the branch changed", () => {
    expect(found("", "dev/menu.mjs", "dev/menu.check.mjs")).toEqual([]);
    expect(found("", "src/app.ts", "dev/menu.mjs", "relay/src/room.ts")).toEqual([{ check: "dev/menu.check.mjs", why: ["dev/menu.mjs", "src/app.ts", "relay/src/room.ts"] }]);
  });
  it("don't use a file they name only in a comment or a label, or one with the same name in another folder", () => {
    for (const f of ["src/noted.ts", "AGENTS.md", "src/room.ts", "web/app.ts"]) expect(found("", f), f).toEqual([]);
  });
  it("include one that finds a control on a changed line by a pattern", () => {
    checks["dev/pattern.check.mjs"] = `${opens} page.getByRole('button', { name: /^Open the box/ });`;
    expect(found(diffOf("src/side.ts", '-  button("Open the box…")', '+  ready ? button("Open the box…") : null'))).toEqual([{ check: "dev/pattern.check.mjs", why: ["/^Open the box/"] }]);
  });
  it("that still name a label or class the change took out of src/ are told apart, whatever way they name it", () => {
    const pressing: Record<string, string> = {
      "src/side.ts": 'button("Zap", open, "zap-row"); button("Undo the box"); const drawer = 1; say("Open the drawer"); // drawer\nel.classList.add("sheet"); h("i", { class: `row ${on ? "lit" : ""}` });',
      "src/side.css": ".drawer { color: red }",
      "src/side.test.ts": 'getByText("Zip it all"); // zip-row',
      "dev/whole.check.mjs": "page.getByText('Zip it all');",
      "dev/part.check.mjs": "page.getByRole('button', { name: 'Zip it' });",
      "dev/pattern.check.mjs": "page.getByRole('button', { name: /^zip/i });",
      "dev/kept.check.mjs": "page.getByText('Zap'); page.getByText('Undo the box'); page.getByText(/the box/); page.getByText('Undo'); page.locator('.sheet .lit'); // Zip it all",
      "dev/odd.check.mjs": "page.getByText(/[^/]+ it all$/); page.getByText(/(?<bad/); page.locator('.drawer');",
      "scripts/check-first-run.mjs": "page.locator('.zip-row');",
      "scripts/check-web-build.test.mjs": "page.locator('.zip-row');",
      "scripts/screenshots/release-scenes.mjs": "page.getByLabel('Zip it all');",
      ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`dev/many${n}.check.mjs`, "page.getByText('Zip it all');"])),
    };
    const diff = diffOf("src/side.ts", '-button("Zip it all", open, "zip-row"); button("Undo the box"); button("Open the box"); h("i", { class: "drawer sheet lit" });', '+button("Zap", open, "zap-row"); button("Undo the box");');
    const named = left(pressing, diff, ["src/side.ts", "dev/whole.check.mjs"]);
    expect(named.filter(({ check }) => !check.startsWith("dev/many"))).toEqual([
      { check: "dev/whole.check.mjs", why: ["Zip it all"] },
      { check: "dev/part.check.mjs", why: ["Zip it"] },
      { check: "dev/pattern.check.mjs", why: ["/^zip/i"] },
      { check: "dev/odd.check.mjs", why: [".drawer", "/[^/]+ it all$/"] },
      { check: "scripts/check-first-run.mjs", why: [".zip-row"] },
      { check: "scripts/screenshots/release-scenes.mjs", why: ["Zip it all"] },
    ]);
    expect(named).toHaveLength(14);
  });
  const left = (texts: Record<string, string>, diff: string, changed: string[] = [], sinceFork = diff) => pick(Object.keys(texts), (f: string) => texts[f] ?? "", changed, diff, sinceFork).leftBehind;
  it("are found by a label inside a selector", () => {
    const by = ['.box button:has-text("Send it")', 'button:text-is("Send it")', "text=Send it", ".box >> text=Send it", '[title="Send it"]', '[placeholder^="Send"]', '[aria-label$="end it"]'];
    const texts = { "src/side.ts": 'button("Post"); button("Keep it");', "dev/kept.check.mjs": `page.locator('button:has-text("Keep it")');`, ...Object.fromEntries(by.map((selector, n) => [`dev/by${n}.check.mjs`, `page.locator('${selector}');`])) };
    const why = ["Send it", "Send it", "Send it", "Send it", "Send it", "Send", "end it"].map((label, n) => ({ check: `dev/by${n}.check.mjs`, why: [label] }));
    expect(left(texts, diffOf("src/side.ts", '-button("Send it"); button("Keep it");', '+button("Post"); button("Keep it");'))).toEqual(why);
  });
  it("aren't those of a class whose style alone was edited, or that the code builds from a value", () => {
    const texts = { "src/side.ts": 'h("i", { class: `count count-${color}` });', "src/side.css": ".html-only { color: blue }", "dev/a.check.mjs": "page.locator('.count-red'); page.locator('.html-only'); page.locator('.really-gone');" };
    expect(left(texts, diffOf("src/side.css", "-.count-red { color: red }", "-.html-only { color: red }", "+.html-only { color: blue }", "-.really-gone { color: red }"))).toEqual([{ check: "dev/a.check.mjs", why: [".really-gone"] }]);
  });
  it("include a changed one that names what the branch took away, though main had only just added it", () => {
    const texts = { "src/side.ts": 'button("Post");', "dev/a.check.mjs": "page.getByText('Send it');" };
    expect(left(texts, diffOf("src/side.ts", '-button("Send it");', '+button("Post");'), ["dev/a.check.mjs"], "")).toEqual([{ check: "dev/a.check.mjs", why: ["Send it"] }]);
  });
  it("include one whose class the code wrote out in full, though it builds something else that starts the same", () => {
    const texts = { "src/side.ts": 'h("nav", { class: "trail", "data-key": `page-${name}` });', "dev/a.check.mjs": "page.locator('.page-breadcrumb');" };
    expect(left(texts, diffOf("src/side.ts", '-h("nav", { class: "page-breadcrumb" });'))).toEqual([{ check: "dev/a.check.mjs", why: [".page-breadcrumb"] }]);
  });
  it("read a label whole, with the apostrophe or bracket in it", () => {
    const texts = { "src/side.ts": 'button("What else");', "dev/a.check.mjs": `page.locator('[aria-label="What\\'s new (all)"]');` };
    expect(left(texts, diffOf("src/side.ts", '-button("What\'s new (all)");'))).toEqual([{ check: "dev/a.check.mjs", why: ["What's new (all)"] }]);
  });
  it("include one whose label was removed between the ends of two longer texts", () => {
    const texts = { "src/side.ts": "", "dev/a.check.mjs": "page.getByText('Send it');" };
    expect(left(texts, diffOf("src/side.ts", "-end of one`);", '-button("Send it");', "-say(`start of another"))).toEqual([{ check: "dev/a.check.mjs", why: ["Send it"] }]);
  });
  it("aren't those whose label is still there after an odd quote, or in text over two lines", () => {
    const texts = { "src/side.ts": 'say(`Two\nlines`);\nconst odd = /`/;\nbutton("Send it", open, "send-row");\nsay(`done`);', "dev/a.check.mjs": "page.getByText('Send it'); page.locator('.send-row'); page.getByText(/^Two/);" };
    expect(left(texts, diffOf("src/side.ts", '-if (old) button("Send it", open, "send-row"); say("Two lines");', '+button("Send it", open, "send-row");'))).toEqual([]);
  });
  it("leave out scripts that open no browser", () => {
    expect(left({ "src/side.ts": "", "scripts/check-web-build.mjs": "say('Send it');" }, diffOf("src/side.ts", '-button("Send it");'))).toEqual([]);
  });
  it("come with the command that runs each", () => {
    expect(checkCommand("scripts/screenshots/release-scenes.mjs", "export const SCENES = {};")).toBe('python3 scripts/check-ui.py --timeout 900 -- node scripts/screenshots/release-features.mjs --all --out "$(mktemp -d)"');
    expect(checkCommand("dev/a.check.mjs", opens)).toBe("python3 scripts/check-ui.py -- node dev/a.check.mjs");
    expect(checkCommand("dev/a.check.mjs", `// python3 scripts/check-ui.py --timeout 300 -- node dev/a.check.mjs OUT\n${opens} process.argv[2]`)).toBe('python3 scripts/check-ui.py --timeout 300 -- node dev/a.check.mjs "$(mktemp -d)"');
    expect(checkCommand("dev/a.check.mjs", `${opens} page.screenshot({ path: process.argv[2] })`)).toBe('python3 scripts/check-ui.py -- node dev/a.check.mjs "$(mktemp -d)/shot.png"');
    const ci = "run: python3 scripts/check-ui.py --timeout 300 -- node dev/a.check.mjs\nrun: python3 scripts/check-ui.py --timeout 900 -- node dev/b.check.mjs";
    expect(checkCommand("dev/a.check.mjs", opens, ci)).toBe("python3 scripts/check-ui.py --timeout 300 -- node dev/a.check.mjs");
    expect(checkCommand("dev/a.check.mjs", `// python3 scripts/check-ui.py --timeout 400 -- node dev/a.check.mjs\n${opens}`, ci)).toContain("--timeout 400 ");
    // Its first argument isn't a folder, so it gets none.
    for (const takes of ["[ID...]", "[chromium|webkit]"]) expect(checkCommand("dev/a.check.mjs", `// python3 scripts/check-ui.py -- node dev/a.check.mjs ${takes}\n${opens} process.argv[2]`)).toBe("python3 scripts/check-ui.py -- node dev/a.check.mjs");
    for (const takes of ["OUT_DIR [chromium|webkit]", "[OUT_DIR] [chromium|webkit]"]) expect(checkCommand("dev/a.check.mjs", `// python3 scripts/check-ui.py -- node dev/a.check.mjs ${takes}\n${opens} process.argv[2]`)).toBe('python3 scripts/check-ui.py -- node dev/a.check.mjs "$(mktemp -d)"');
    for (const setup of ["// npm run build:web &&", "// PAGE_FIXTURE=...", "const out = process.env.VOICE_SHOTS; //"]) expect(checkCommand("dev/a.check.mjs", `${setup} check-ui.py\n${opens}`)).toBe("see the top of dev/a.check.mjs for how to run it");
  });
});

describe("on a real checkout", () => {
  const made: string[] = [];
  afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const git = (dir: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitFixtureEnv() });
  const write = (dir: string, files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text, { mode: f.endsWith(".sh") ? 0o755 : 0o644 });
    }
  };
  function checkout(more: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "affected-"));
    made.push(dir);
    git(dir, "init", "-q", "-b", "main");
    write(dir, { ...REPO, ...more });
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "start");
    git(dir, "switch", "-q", "-c", "work");
    return dir;
  }
  const script = fileURLToPath(new URL("./test-affected.mjs", import.meta.url));
  const list = (dir: string, base = "main") => spawnSync("node", [script, "--list", "--base", base], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });

  it("fails affected checks when the self-hosted package fails, and leaves it out under --ui", () => {
    const dir = checkout({
      "package.json": '{"scripts":{"test":"echo ui:"}}',
      "relay/package.json": '{"scripts":{"test":"echo relay:","test:selfhost":"echo package-refused; exit 7"}}',
      "relay/wrangler.toml": '[[rules]]\ntype = "Text"\nglobs = ["**/*.html"]\n',
      "scripts/slot.sh": '#!/bin/sh\nshift\nexec "$@"\n',
    });
    for (const folder of ["node_modules", "relay/node_modules"]) mkdirSync(join(dir, folder));
    write(dir, { "relay/wrangler.toml": '[[rules]]\ntype = "Text"\nglobs = ["**/*.html", "**/new-client.js"]\n' });
    const run = (...args: string[]) => spawnSync("node", [script, "--base", "main", ...args], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });
    const bad = run();
    expect(bad.stdout).toContain("package-refused");
    expect(bad.stdout).toContain("Failed: self-hosted server");
    expect(bad.status).toBe(1);
    const onlyUi = run("--ui");
    expect(onlyUi.stdout).not.toContain("package-refused");
    expect(onlyUi.status).toBe(0);
    write(dir, { "relay/package.json": '{"scripts":{"test":"echo relay:","test:selfhost":"echo package-ok"}}' });
    const good = run();
    expect(good.stdout).toContain("package-ok");
    expect(good.stdout).toContain("Everything picked passed");
    expect(good.status).toBe(0);
  }, 60_000);

  it("counts committed, staged, unstaged, new and deleted files, and not what main changed since", () => {
    const dir = checkout();
    expect(list(dir).stdout).toContain("Nothing changed since main");
    write(dir, { "src/shop.ts": "export const shop = 2;" });
    git(dir, "commit", "-q", "-am", "shop");
    git(dir, "switch", "-q", "main");
    write(dir, { "src/pill.ts": "export const pill = 2;" });
    git(dir, "commit", "-q", "-am", "main moves on");
    git(dir, "switch", "-q", "work");
    write(dir, { "src/new.test.ts": "", "scripts/slot.sh": "echo waiting", "src/price.ts": "export const price = 2;" });
    git(dir, "add", "scripts/slot.sh");
    git(dir, "rm", "-q", "src/cart.test.ts", "src/pill.css");
    const { stdout, status } = list(dir);
    expect(status).toBe(0);
    expect(stdout).toContain("6 files changed since main");
    expect(stdout).toMatch(/UI test files: 5 of \d+: src\/colors\.test\.ts src\/new\.test\.ts src\/pill\.test\.ts src\/price\.test\.ts src\/shop\.test\.ts$/m);
    expect(stdout).toMatch(/Script tests: 3 of 4: /);
    expect(stdout).toContain("Rust modules: 0 of");
  });

  it("counts a merge of main that isn't committed yet as main's, not the branch's", () => {
    const dir = checkout();
    write(dir, { "src/shop.ts": "export const shop = 2;" });
    git(dir, "commit", "-q", "-am", "shop");
    git(dir, "switch", "-q", "main");
    write(dir, { "src/pill.ts": "export const pill = 2;" });
    git(dir, "commit", "-q", "-am", "main moves on");
    git(dir, "switch", "-q", "work");
    git(dir, "merge", "-q", "--no-commit", "--no-ff", "main");
    const { stdout, status } = list(dir);
    expect(status).toBe(0);
    expect(stdout).toContain("1 file changed since main");
    expect(stdout).toMatch(/UI test files: 2 of \d+: src\/colors\.test\.ts src\/shop\.test\.ts$/m);
  });

  it("leaves out what merging main brought, on a branch stacked on another", () => {
    // Two change each of these, at either end: this branch and main names.ts, its parent and main team.rs.
    const ends = (file: string) => (top: string, end: string) => ({ [file]: `// ${top}\n\n\n\n\n// ${end}\n` });
    const names = ends("src/names.ts"), team = ends("src-tauri/src/team.rs");
    const dir = checkout({ ...names("top", "end"), ...team("top", "end") });
    const commit = (message: string, files: Record<string, string>) => { write(dir, files); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", message); };
    git(dir, "switch", "-q", "-c", "parent");
    commit("parent", { "src/pill.ts": 'import "./pill.css"; export const pill = 2;', "docs/guide.md": "# Parent's guide", "src/pill.css": ".pill { color: red }", ...team("parent's", "end") });
    git(dir, "switch", "-q", "-C", "work");
    // guide.md goes back to main's words, which is this branch's work and not main's.
    commit("own", { "docs/guide.md": REPO["docs/guide.md"], "src/shop.ts": "export const shop = 2;", ...names("own", "end") });
    git(dir, "switch", "-q", "main");
    commit("main moves on", { "src/price.ts": "export const price = 2;", "src-tauri/src/store.rs": "pub fn read() { }", ...names("top", "main's"), "src/pill.css": ".pill { color: blue }", ...team("top", "main's") });
    git(dir, "update-ref", "refs/remotes/origin/main", "main");
    git(dir, "switch", "-q", "work");
    const before = list(dir, "parent").stdout;
    expect(before).toContain("3 files changed since parent");
    expect(before).not.toContain("Left out");
    const picks = (stdout: string) => {
      // One more than before: this branch settled the clash between its parent's pill.css and main's.
      expect(stdout).toContain("4 files changed since parent");
      expect(stdout).toContain("Left out 3 files that only changed by merging main in since this branch left parent.");
      expect(stdout).toMatch(/UI test files: 4 of \d+: src\/colors\.test\.ts src\/names\.test\.ts src\/pill\.test\.ts src\/shop\.test\.ts$/m);
      expect(stdout).toMatch(/Rust modules: 1 of \d+: links$/m);
    };
    // Before the merge is committed, and after.
    expect(() => git(dir, "merge", "-q", "--no-commit", "--no-ff", "main")).toThrow();
    write(dir, { "src/pill.css": ".pill { color: purple }" });
    git(dir, "add", "src/pill.css");
    picks(list(dir, "parent").stdout);
    git(dir, "commit", "-q", "--no-edit");
    picks(list(dir, "parent").stdout);
    // An older commit of main's own is no parent branch: all that main changed since counts.
    git(dir, "switch", "-q", "--detach", "main");
    expect(list(dir, "main~1").stdout).toContain("5 files changed since main~1");
  });

  it("counts a file its parent deleted and main changed, whichever way the branch settled it", () => {
    for (const kept of [true, false]) {
      const dir = checkout();
      git(dir, "switch", "-q", "-c", "parent");
      git(dir, "rm", "-q", "src/price.ts");
      git(dir, "commit", "-q", "-m", "parent");
      git(dir, "switch", "-q", "main");
      write(dir, { "src/price.ts": "export const price = 2;", "src/pill.css": ".pill { color: blue }" });
      git(dir, "commit", "-q", "-am", "main moves on");
      git(dir, "update-ref", "refs/remotes/origin/main", "main");
      git(dir, "switch", "-q", "-C", "work", "parent");
      expect(() => git(dir, "merge", "-q", "main")).toThrow();
      git(dir, ...(kept ? ["add"] : ["rm", "-q"]), "src/price.ts");
      git(dir, "commit", "-q", "--no-edit");
      const { stdout } = list(dir, "parent");
      expect(stdout).toContain("1 file changed since parent");
      expect(stdout).toContain("Left out 1 file that only changed by merging main in since this branch left parent.");
      expect(stdout).toMatch(/UI test files: 3 of \d+: src\/cart\.test\.ts src\/colors\.test\.ts src\/price\.test\.ts$/m);
    }
  });

  it("runs what it picked, and fails by name when a part fails or can't run", () => {
    const dir = checkout({ "package.json": '{"scripts":{"test":"echo ui:"}}', "scripts/cargo-slot.sh": '#!/bin/sh\necho "cargo: $*"\nexit "${CARGO_STATUS:-0}"\n' });
    const run = (env = {}) => spawnSync("node", [script, "--base", "main"], { cwd: dir, encoding: "utf8", env: gitFixtureEnv(env) });
    write(dir, { "src/price.ts": "export const price = 3;", "src-tauri/src/links.rs": "fn open() {}", "src-tauri/src/speech.rs": "fn say() {}" });
    mkdirSync(join(dir, "node_modules"));
    const good = run();
    expect(good.stdout).toContain("\nui: src/cart.test.ts src/colors.test.ts src/price.test.ts\n");
    expect(good.stdout).toContain("\nscripts/tests/ci.test.sh\n");
    expect(good.stdout).toContain("\ncargo: test --lib --features dev-tools,update-e2e -- --quiet links:: pinned:: tests::opens every_\n");
    expect(good.stdout).toContain("\ncargo: test --lib --features voice,dev-tools -- --quiet speech:: every_\n");
    expect(good.stdout).toContain("\nEverything picked passed.\n");
    expect(good.status).toBe(0);
    write(dir, { "relay/src/room.ts": "export const room = 2;", "scripts/tests/notary.test.sh": "exit 3" });
    const bad = run({ CARGO_STATUS: "101" });
    expect(bad.stdout).toContain("run `npm ci` in relay/");
    expect(bad.stdout).toContain("\nFailed: scripts/tests/notary.test.sh, relay tests, Rust tests, voice build's tests\n");
    expect(bad.status).toBe(1);
  }, 60_000);

  it("tells a UI run whose worker timed out from one with a failed test, and runs only the UI tests with --ui", () => {
    const dir = checkout({ "package.json": '{"scripts":{"test":"cat ui.txt; cat ui.err >&2; exit 1 #"}}', "scripts/cargo-slot.sh": '#!/bin/sh\necho "cargo: $*"\n' });
    const run = (...args: string[]) => spawnSync("node", [script, "--base", "main", ...args], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });
    write(dir, { "src/price.ts": "export const price = 3;", "src-tauri/src/links.rs": "fn open() {}", "ui.txt": vitestSummary("2 passed (2)", 1), "ui.err": WORKER_TIMEOUT });
    mkdirSync(join(dir, "node_modules"));
    const slow = run();
    expect(slow.status).toBe(1);
    expect(slow.stdout).toContain("\nFailed: UI tests (every test passed, but Vitest's worker timed out)\n");
    expect(slow.stdout).toContain("npm run test:affected -- --ui --base main\n");
    expect(slow.stdout).toContain("\ncargo: test");
    write(dir, { "ui.txt": vitestSummary("1 failed | 1 passed (2)", 1) });
    const bad = run("--ui");
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("\nFailed: UI tests\n");
    expect(bad.stdout).not.toContain("cargo: test");
    expect(bad.stdout).not.toContain("outside any test");
    write(dir, { "ui.err": WORKER_TIMEOUT.replace('[vitest-worker]: Timeout calling "snapshotSaved"', "letIn is defined twice") });
    expect(run("--ui").stdout).toMatch(/\nFailed: UI tests\nThe UI run also failed on an error outside any test \(Vitest's Unhandled Errors\):\n  Error: letIn is defined twice\n$/);
    write(dir, { "package.json": '{"scripts":{"test":"echo ui:"}}' });
    const good = run("--ui");
    expect(good.status).toBe(0);
    expect(good.stdout).toContain("\nThe UI tests picked passed; --ui runs no others");
    expect(good.stdout).not.toContain("Rust modules:");
  }, 60_000);

  it("runs only the Rust tests with --rust, only the script tests with --scripts, and both with both", () => {
    const dir = checkout({ "package.json": '{"scripts":{"test":"echo ui:"}}', "scripts/cargo-slot.sh": '#!/bin/sh\necho "cargo: $*"\nexit "${CARGO_STATUS:-0}"\n', "scripts/slot.sh": '#!/bin/sh\necho "slot: $*"\n', "src-tauri/tests/node.rs": "" });
    const run = (args: string[], env = {}) => spawnSync("node", [script, "--base", "main", ...args], { cwd: dir, encoding: "utf8", env: gitFixtureEnv(env) });
    write(dir, { "src/price.ts": "export const price = 3;", "src-tauri/src/links.rs": "fn open() {}", "src-tauri/src/speech.rs": "fn say() {}", "src-tauri/src/main.rs": "fn main() { }", "src-tauri/tests/node.rs": "// new", "relay/src/room.ts": "export const room = 2;", "scripts/tests/notary.test.sh": "echo notary: ran" });
    /** What a run started: the kinds of test, by what each one's stand-in prints. */
    const ran = (stdout: string) => ["ui:", "cargo:", "slot:", "notary:"].filter((name) => stdout.includes(`\n${name} `));
    // Neither needs the UI's or the relay's packages, which aren't installed here.
    const rust = run(["--rust"]);
    expect(ran(rust.stdout)).toEqual(["cargo:"]);
    expect(rust.stdout.match(/^cargo: test --\S+/gm)).toEqual(["cargo: test --lib", "cargo: test --bins", "cargo: test --features", "cargo: test --lib"]);
    expect(rust.stdout).toContain("\nOnly the Rust tests (--rust): the UI, script and relay tests that use them aren't looked at.\n");
    expect(rust.stdout).not.toMatch(/UI test files:|Script tests:|Relay:/);
    expect(rust.stdout).toContain("\nThe Rust tests picked passed; --rust runs no others");
    expect(rust.status).toBe(0);
    const broken = run(["--rust"], { CARGO_STATUS: "101" });
    expect(broken.stdout).toContain("\nFailed: Rust tests, Rust binaries' tests, Rust integration tests, voice build's tests\n");
    expect(broken.status).toBe(1);

    const scripts = run(["--scripts"]);
    expect(ran(scripts.stdout)).toEqual(["notary:"]);
    expect(scripts.stdout).toContain("\nOnly the script tests (--scripts): the UI, Rust and relay tests that use them aren't looked at.\n");
    expect(scripts.stdout).not.toMatch(/UI test files:|Rust modules|Rust integration|Relay:/);
    expect(scripts.stdout).toContain("\nThe script tests picked passed; --scripts runs no others");
    expect(scripts.status).toBe(0);

    const both = run(["--rust", "--scripts"]);
    expect(ran(both.stdout)).toEqual(["cargo:", "notary:"]);
    expect(both.stdout).toContain("\nOnly the Rust and script tests (--rust --scripts): the UI and relay tests that use them aren't looked at.\n");
    expect(both.stdout).toContain("\nThe Rust and script tests picked passed; --rust --scripts run no others");
    // The command it gives to go on without the UI tests keeps to the parts asked for.
    expect(run(["--ui", "--rust"]).stdout).toContain("npm run test:affected -- --ui --rust --anyway --base main\n");
  }, 60_000);

  it("names the slow tests of the changed files after a run that passed, without failing it", () => {
    const dir = checkout({ "package.json": '{"scripts":{"test":"cp slow.json $YOKE_SLOW_TESTS; exit ${UI_STATUS:-0} #"}}' });
    const run = (env = {}) => spawnSync("node", [script, "--base", "main", "--ui"], { cwd: dir, encoding: "utf8", env: gitFixtureEnv(env) });
    const slow = [{ file: "src/price.test.ts", name: "price > waits", ms: 8240 }, { file: "src/cart.test.ts", name: "cart", ms: 7000 }];
    write(dir, { "src/price.test.ts": 'import { price } from "./price"; //', "slow.json": JSON.stringify(slow) });
    mkdirSync(join(dir, "node_modules"));
    const good = run();
    expect(good.stdout).toContain("\n  src/price.test.ts: price > waits (8.2 s)\n    npx vitest run src/price.test.ts --testTimeout=5000\n");
    expect(good.stdout.indexOf("8.2 s")).toBeGreaterThan(good.stdout.indexOf("The UI tests picked passed"));
    expect(good.stdout).not.toContain("--testTimeout=5000\n  src/cart");
    expect(good.stdout).not.toContain("(7.0 s)");
    expect(good.status).toBe(0);
    const bad = run({ UI_STATUS: "1" });
    expect(bad.status).toBe(1);
    expect(bad.stdout).not.toContain("8.2 s");
  }, 60_000);

  it("doesn't take a node_modules link to a file for installed packages", () => {
    const dir = checkout({ "package.json": '{"scripts":{"test":"echo ui:"}}', "helper/node-modules": "#!/bin/sh\n" });
    symlinkSync(join(dir, "helper/node-modules"), join(dir, "node_modules"));
    symlinkSync(join(dir, "helper/node-modules"), join(dir, "relay/node_modules"));
    write(dir, { "src/price.ts": "export const price = 3;", "relay/src/room.ts": "export const room = 2;" });
    const { stdout, status } = spawnSync("node", [script, "--base", "main", "--anyway"], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });
    expect(stdout).not.toContain("ui:");
    const helper = realpathSync(join(dir, "helper/node-modules"));
    expect(stdout).toContain(`\nnode_modules is there but isn't a folder of packages (it leads to ${helper}), so the UI tests can't load. Remove it (rm node_modules)`);
    expect(stdout).toContain(`relay/node_modules is there but isn't a folder of packages (it leads to ${helper}), so the relay tests can't load. Remove it (rm relay/node_modules)`);
    expect(stdout).toContain("Failed: UI tests, relay tests");
    expect(status).toBe(1);
  }, 60_000);

  it("runs the relay tests, and when they fail without the target that builds redact.wasm, says how to get it", () => {
    const dir = checkout({ "package.json": '{"scripts":{"test":"echo ui:"}}', "scripts/slot.sh": '#!/bin/sh\necho "slot: $*"\nexit "${SLOT_STATUS:-0}"\n' });
    // Rust only where rustup puts it, which this shell doesn't have on its PATH.
    const home = `${dir}-home`, bin = join(home, ".cargo/bin"), node = join(home, "node"), other = join(home, "other");
    made.push(home);
    write(bin, { rustc: '#!/bin/sh\necho "$*" > "$(dirname "$0")/asked"\necho "$(dirname "$0")/wasm-libs"\n' });
    write(other, { rustc: '#!/bin/sh\necho "$(dirname "$0")"\n' });
    for (const at of [bin, other]) chmodSync(join(at, "rustc"), 0o755);
    mkdirSync(node);
    for (const tool of ["node", "npm"]) symlinkSync(realpathSync(join(dirname(process.execPath), tool)), join(node, tool));
    for (const folder of ["node_modules", "relay/node_modules"]) mkdirSync(join(dir, folder));
    write(dir, { "relay/src/room.ts": "export const room = 2;" });
    /** What the run says under its verdict. The relay tests run each time. */
    const verdict = (env = {}) => {
      const { stdout, status } = spawnSync("node", [script, "--base", "main"], { cwd: dir, encoding: "utf8", env: gitFixtureEnv({ HOME: home, PATH: `${node}:/usr/bin:/bin`, RUSTC: "", CARGO_BUILD_RUSTC: "", ...env }) });
      expect(stdout).toContain("\nslot: -- npm test\n");
      return { status, said: stdout.slice(Math.max(stdout.lastIndexOf("\nFailed:"), stdout.lastIndexOf("\nEverything picked"))) };
    };
    const fails = { SLOT_STATUS: "1" }, plain = { status: 1, said: "\nFailed: relay tests\n" };
    const without = verdict(fails);
    expect(readFileSync(join(bin, "asked"), "utf8")).toContain("--target wasm32-unknown-unknown");
    expect(without.said).toContain("\nFailed: relay tests\n");
    expect(without.said).toContain("`rustup target add wasm32-unknown-unknown`");
    expect(without.status).toBe(1);

    // Cargo is set to use a Rust that has the target, though the usual one doesn't: the tests can pass.
    write(home, { ".cargo/config.toml": `[build]\nrustc = "${join(other, "rustc")}"\n` });
    expect(verdict()).toEqual({ status: 0, said: "\nEverything picked passed.\n" });

    // Tests that fail for another reason get no advice about the target.
    expect(verdict({ ...fails, RUSTC: join(other, "rustc"), CARGO_BUILD_RUSTC: join(bin, "rustc") })).toEqual(plain);
    expect(verdict({ ...fails, CARGO_BUILD_RUSTC: join(other, "rustc") })).toEqual(plain);
    mkdirSync(join(bin, "wasm-libs"));
    expect(verdict(fails)).toEqual(plain);
    write(bin, { rustc: "#!/bin/sh\nexit 1\n" });
    expect(verdict(fails)).toEqual(plain);
  }, 60_000);

  it("names this repository's integration tests with the features each needs, those that share a build together", () => {
    const dir = checkout({ "src-tauri/Cargo.toml": readFileSync(fileURLToPath(new URL("../src-tauri/Cargo.toml", import.meta.url)), "utf8") });
    const named = (...tests: string[]) => {
      write(dir, Object.fromEntries(tests.map((t) => [`src-tauri/tests/${t}.rs`, ""])));
      const { stdout } = list(dir);
      rmSync(join(dir, "src-tauri/tests"), { recursive: true });
      return stdout.match(/(?<=^Rust integration tests: ).*/gm);
    };
    expect(named("node_e2e")).toEqual(["--features dev-tools,update-e2e --test node_e2e"]);
    expect(named("speech_render")).toEqual(["--features voice,dev-tools --test speech_render"]);
    expect(named("yoke_session")).toEqual(["--features dev-tools,update-e2e --test yoke_session"]);
    expect(named("node_e2e", "speech_render", "yoke_session")).toEqual(["--features dev-tools,update-e2e --test node_e2e --test yoke_session", "--features voice,dev-tools --test speech_render"]);
  });

  it("runs a changed or new integration test but not a deleted one, and says at the end what it found no test for", () => {
    const manifest = '[[test]]\nname = "talk"\nharness = false\nrequired-features = ["voice"]\n\n[[bin]]\nname = "probe"\n';
    const dir = checkout({ "scripts/cargo-slot.sh": '#!/bin/sh\necho "cargo: $*"\n', "src/colors.test.ts": "", "src-tauri/Cargo.toml": manifest, "src-tauri/tests/node.rs": "", "src-tauri/tests/old.rs": "" });
    const run = () => spawnSync("node", [script, "--base", "main"], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });
    write(dir, { "src-tauri/tests/node.rs": "// new", "src-tauri/tests/talk.rs": "" });
    git(dir, "rm", "-q", "src-tauri/tests/old.rs");
    const node = "--features dev-tools,update-e2e --test node", talk = "--features voice,dev-tools --test talk";
    expect(list(dir).stdout).toContain(`\nRust integration tests: ${node}\nRust integration tests: ${talk}\n`);
    const { stdout } = run();
    expect(stdout.match(/^cargo: .*/gm)).toEqual([`cargo: test ${node} -- --quiet`, `cargo: test ${talk} -- --quiet`]);
    expect(stdout).toContain("\nEverything picked passed.\n");
    // All of the usual build's tests include node, but not the one that needs the voice build.
    write(dir, { "src-tauri/Cargo.toml": `${manifest}\n`, "README.md": "# Shop" });
    const all = run();
    expect(all.stdout.match(/^cargo: .*/gm)).toEqual(["cargo: test --features dev-tools,update-e2e -- --quiet", `cargo: test ${talk} -- --quiet`]);
    expect(all.stdout).toContain("\nEverything picked passed, but no test was found for: README.md\n");
    expect(all.status).toBe(0);
  }, 60_000);

  it("says to link a twin worktree's relay packages, by the folder a link there leads to", () => {
    const lock = '{"lockfileVersion":3}';
    const dir = checkout({ "package.json": '{"scripts":{"test":"echo ui:"}}', "relay/package-lock.json": lock });
    mkdirSync(join(dir, "node_modules"));
    const run = () => spawnSync("node", [script, "--base", "main"], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });
    write(dir, { "relay/src/room.ts": "export const room = 2;" });
    const twin = `${dir}-twin`, dangling = `${dir}-dangling`, shared = `${dir}-shared`;
    made.push(twin, dangling, shared);
    git(dir, "worktree", "add", "-q", "--detach", dangling, "main");
    symlinkSync(`${dir}-gone`, join(dangling, "relay/node_modules"));
    const bare = run();
    expect(bare.stdout).toContain("run `npm ci` in relay/, then this again");
    expect(bare.stdout).not.toContain("ln -s");
    // A twin whose relay/node_modules is a link to a file has no packages to share.
    const filed = `${dir}-filed`;
    made.push(filed);
    git(dir, "worktree", "add", "-q", "--detach", filed, "main");
    symlinkSync(join(filed, "package.json"), join(filed, "relay/node_modules"));
    expect(run().stdout).not.toContain("ln -s");

    git(dir, "worktree", "add", "-q", "--detach", twin, "main");
    mkdirSync(shared);
    symlinkSync(shared, join(twin, "relay/node_modules"));
    const linked = run();
    expect(linked.stdout).toContain(`ln -s '${realpathSync(shared)}' relay/node_modules`);
    expect(linked.stdout).toContain("\nFailed: relay tests\n");
    expect(linked.stdout.slice(linked.stdout.lastIndexOf("\nFailed:"))).toContain(`ln -s '${realpathSync(shared)}' relay/node_modules`);
    expect(linked.status).toBe(1);

    // With a node_modules of its own that is a link to a file, the twin link comes after removing it.
    symlinkSync(join(dir, "package.json"), join(dir, "relay/node_modules"));
    const filedHere = run();
    expect(filedHere.stdout).toContain(`Remove it (rm relay/node_modules), then run \`npm ci\` in relay/ and this again. Or, once it's removed, link the packages of a worktree with the same package-lock.json, and remove the link before you commit: ln -s '${realpathSync(shared)}' relay/node_modules`);
  }, 60_000);

  it("says to install the packages, or link a twin worktree's, instead of running UI tests without them", () => {
    const lock = '{"lockfileVersion":3}';
    const dir = checkout({ "package.json": '{"scripts":{"test":"echo ui:"}}', "package-lock.json": lock });
    const run = () => spawnSync("node", [script, "--base", "main"], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });
    write(dir, { "src/price.ts": "export const price = 3;" });
    const bare = run();
    expect(bare.stdout).not.toContain("\nui:");
    expect(bare.stdout).toContain("run `npm ci` here, then this again");
    expect(bare.stdout).not.toContain("ln -s");
    expect(bare.stdout).toContain("\nNo tests were run.");
    expect(bare.status).toBe(1);

    const twin = `${dir}-twin`, other = `${dir}-other`;
    made.push(twin, other);
    git(dir, "worktree", "add", "-q", "--detach", other, "main");
    write(other, { "package-lock.json": '{"lockfileVersion":2}', "node_modules/vitest/package.json": "{}" });
    git(dir, "worktree", "add", "-q", "--detach", twin, "main");
    write(twin, { "node_modules/vitest/package.json": "{}" });
    const linked = run();
    expect(linked.stdout).toContain(`ln -s '${realpathSync(twin)}/node_modules' node_modules`);
    expect(linked.stdout).not.toContain(realpathSync(other));
    expect(linked.status).toBe(1);

    mkdirSync(join(dir, "node_modules"));
    const installed = run();
    expect(installed.stdout).toContain("\nui: src/cart.test.ts src/colors.test.ts src/price.test.ts\n");
    expect(installed.status).toBe(0);
  }, 60_000);

  it("runs nothing when the UI tests are due and can't run, unless told to run the rest anyway", () => {
    const dir = checkout({ "package.json": '{"scripts":{"test":"echo ui:"}}', "scripts/cargo-slot.sh": '#!/bin/sh\necho "cargo: $*"\n' });
    const run = (...args: string[]) => spawnSync("node", [script, "--base", "main", ...args], { cwd: dir, encoding: "utf8", env: gitFixtureEnv() });
    write(dir, { "src/price.ts": "export const price = 3;", "src-tauri/src/links.rs": "fn open() {}" });
    const stopped = run();
    expect(stopped.stdout).toContain("run `npm ci` here, then this again");
    expect(stopped.stdout).toContain("\nNo tests were run. To run all but the UI tests as things are: npm run test:affected -- --anyway --base main\n");
    expect(stopped.stdout).not.toContain("\n$ ");
    expect(stopped.status).toBe(1);
    expect(run("--ui").stdout).toContain("\nNo tests were run.\n");
    expect(run("--list").status).toBe(0);

    const rest = run("--anyway");
    expect(rest.stdout).toContain("\ncargo: test --lib");
    // Said again under the verdict, since Rust tests' output can push the first telling out of sight.
    expect(rest.stdout.slice(rest.stdout.lastIndexOf("\nFailed: UI tests\n"))).toContain("run `npm ci` here, then this again");
    expect(rest.status).toBe(1);

    // Both folders' missing packages are told at once. The relay's tests alone aren't something --anyway can run.
    git(dir, "rm", "-q", "-r", "scripts/tests");
    git(dir, "commit", "-q", "-m", "no script tests");
    git(dir, "branch", "-f", "main");
    write(dir, { "src-tauri/src/links.rs": REPO["src-tauri/src/links.rs"], "relay/src/room.ts": "export const room = 2;" });
    const both = run();
    expect(both.stdout).toContain("run `npm ci` here, then this again");
    expect(both.stdout).toContain("run `npm ci` in relay/, then this again");
    expect(both.stdout).toMatch(/\nNo tests were run\.\n$/);
    mkdirSync(join(dir, "relay/node_modules"));
    const relay = run();
    expect(relay.stdout).not.toContain("in relay/");
    expect(relay.stdout).toContain("\nNo tests were run. To run all but the UI tests");

    // A package's change makes every UI test due.
    write(dir, { "relay/src/room.ts": REPO["relay/src/room.ts"], "src-tauri/src/links.rs": "fn open() {}" });
    write(dir, { "package.json": '{"scripts":{"test":"echo ui: all"}}' });
    expect(run().stdout).not.toContain("\n$ ");
    // With no UI test due, missing packages stop nothing.
    git(dir, "checkout", "-q", "--", "package.json", "src/price.ts");
    git(dir, "rm", "-q", "src/colors.test.ts");
    git(dir, "commit", "-q", "-m", "no folder readers");
    git(dir, "branch", "-f", "main");
    const rust = run();
    expect(rust.stdout).toContain("UI test files: 0 of ");
    expect(rust.stdout).toContain("\ncargo: test --lib");
    expect(rust.status).toBe(0);
  }, 60_000);

  it("names at most six browser checks, and how many more there are", () => {
    const dir = checkout({ "src/side.ts": 'button("share-badge");\n', ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`dev/side${n}.check.mjs`, "process.env.YOKE_MOCK_URL; page.locator('.share-badge');"])) });
    expect(list(dir).stdout).not.toContain("Browser checks");
    write(dir, { "src/side.ts": 'button("share-badge", open);\n' });
    const { stdout } = list(dir);
    expect(stdout.match(/^  \.share-badge: python3 scripts\/check-ui\.py -- node dev\/side\d\.check\.mjs$/gm)).toHaveLength(6);
    expect(stdout).toContain("(1 more share less with it: side7)");
    write(dir, { ".github/workflows/ci.yml": "run: node dev/side7.check.mjs" });
    expect(list(dir).stdout).toContain("-- node dev/side7.check.mjs  (CI runs it)");
  });
  it("names every check that presses a button the branch took away, with the command, and none twice", () => {
    const presses = (name: string) => `process.env.YOKE_MOCK_URL; page.getByRole('button', { name: '${name}' }).click();`;
    const numbers = [1, 2, 3, 4, 5, 6, 7];
    const dir = checkout({ "src/side.ts": 'button("Zap it all");\n', "src/assets/notes.json": '{ "alt": "Old notes" }', "dev/notes.check.mjs": presses("Old notes"), "scripts/check-first-run.mjs": presses("Zap it all"), ...Object.fromEntries(numbers.map((n) => [`dev/zap${n}.check.mjs`, presses("Zap it all")])) });
    write(dir, { "src/side.ts": 'button("Begin");\n', "src/assets/notes.json": '{ "alt": "New notes" }' });
    const { stdout } = list(dir);
    expect(stdout).toContain("  scripts/check-first-run.mjs names Zap it all: python3 scripts/check-ui.py -- node scripts/check-first-run.mjs\n");
    for (const n of numbers) expect(stdout.split(`node dev/zap${n}.check.mjs`)).toHaveLength(2);
    expect(stdout).not.toContain("that use or name what you did");
    expect(stdout).not.toContain("dev/notes.check.mjs");
  });
  it("after merging main, names the branch's own check that presses a button main took away", () => {
    const dir = checkout({ "src/side.ts": 'button("Zap it all");\n' });
    const commit = (message: string, files: Record<string, string>) => { write(dir, files); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", message); };
    commit("own", { "dev/zap.check.mjs": "process.env.YOKE_MOCK_URL; page.getByText('Zap it all');" });
    git(dir, "switch", "-q", "main");
    commit("main moves on", { "src/side.ts": 'button("Begin");\n', "dev/old.check.mjs": "page.getByText('Zap it all');" });
    git(dir, "switch", "-q", "work");
    expect(list(dir).stdout).not.toContain("no longer has");
    git(dir, "merge", "-q", "--no-commit", "--no-ff", "main");
    expect(list(dir).stdout).toContain("dev/zap.check.mjs names Zap it all:");
    git(dir, "commit", "-q", "--no-edit");
    expect(list(dir).stdout).toContain("dev/zap.check.mjs names Zap it all:");
    expect(list(dir).stdout).not.toContain("dev/old.check.mjs");
  });

  it("stops, and says what to do, when there is nothing to compare with", () => {
    const { stderr, status } = list(checkout(), "origin/main");
    expect(status).toBe(2);
    expect(stderr).toContain("pass --base REF");
  });
});

describe("a Rust test that fails", () => {
  // As `cargo test -- --quiet` prints it.
  const QUIET = [
    "running 3 tests",
    "m::flaky --- FAILED",
    "m::broken --- FAILED",
    ".",
    "failures:",
    "",
    "---- m::flaky stdout ----",
    "thread 'm::flaky' panicked at src/m.rs:4:5:",
    "",
    "---- m::broken stdout ----",
    "",
    "failures:",
    "    m::flaky",
    "    m::broken",
    "",
    "test result: FAILED. 1 passed; 2 failed",
  ].join("\n");

  it("is named with its bead when the known-flaky list has it, and not otherwise", () => {
    const list = "# a comment\n\nm::flaky yoke-abc12\nm::passes yoke-def34\nm::broken\n";
    expect(knownFlakes(QUIET, list)).toEqual(["m::flaky is a known flake: yoke-abc12 tracks it."]);
    expect(knownFlakes("test result: ok. 3 passed", list)).toEqual([]);
  });

  it("is looked up in a list whose every line names a test in src-tauri and a bead", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const lines = readFileSync(join(root, "scripts/known-flaky.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const [test, bead, ...rest] = line.trim().split(/\s+/);
      expect(bead, line).toMatch(/^yoke-[a-z0-9]+(\.[0-9]+)*$/);
      expect(rest, line).toEqual([]);
      // `a::b::tests::name` is in src/a/b.rs, src/a/b/mod.rs, or its own src/a/b/tests.rs.
      const parts = test.split("::");
      const fn = parts.pop()!;
      const mod = (parts.at(-1) === "tests" ? parts.slice(0, -1) : parts).join("/");
      const files = [`${mod}.rs`, `${mod}/mod.rs`, `${mod}/tests.rs`].map((f) => join(root, "src-tauri/src", f)).filter((f) => existsSync(f));
      expect(files.some((f) => readFileSync(f, "utf8").includes(`fn ${fn}(`)), test).toBe(true);
    }
  });
});
