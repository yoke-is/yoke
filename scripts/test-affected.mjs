// Runs the tests that use what you changed, instead of every test:
//
//   npm run test:affected                  for what changed since origin/main, committed or not
//   npm run test:affected -- --list        name the tests without running them
//   npm run test:affected -- --base REF    compare with REF instead of origin/main
//   npm run test:affected -- --ui          only the UI tests among them, to rerun that part after a fix
//   npm run test:affected -- --rust        only the Rust tests, likewise
//   npm run test:affected -- --scripts     only the script tests (scripts/tests/), likewise
//   npm run test:affected -- --anyway      run the rest even if the UI tests can't run; it still fails
//
// A test is picked when it changed, when it uses a changed file, or when it uses a file that uses
// one. A file uses what it imports; a test or script also uses the files it names; a Rust module
// uses the modules it names and the files it embeds. Tests that read whole folders are always
// picked. So are Rust's `every_` tests, some of which read the whole source, whenever any Rust test
// is. A change to a package, a build setting or the test setup picks everything. The rest is left
// to CI. The browser checks (in dev/, scripts/check-* and the release scenes), few of which CI runs, are
// named with their commands, not run: first every one that still names a label or class src/ no longer has.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix as path } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";

/** How many uses away from the change a test may be. */
const STEPS = 2;
/** A name more browser checks than COMMON share doesn't tell which one a change is about. SHOWN are listed, and any that CI runs. */
const COMMON = 8, SHOWN = 6;
const RUST = "src-tauri/src/";
/** The features CI's Rust tests are built with, except in the voice build. */
const USUAL = ["dev-tools", "update-e2e"];
/** The parts that can be run alone, each with an option of its name, and what a person calls each. */
const PARTS = { ui: "UI", rust: "Rust", scripts: "script" };

const isUiTest = (f) => /\.test\.(ts|tsx|mjs|js)$/.test(f) && !f.startsWith("relay/");
const isShellTest = (f) => /^scripts\/tests\/[^/]+\.test\.sh$/.test(f);
const isCheck = (f) => /^(dev\/[^/]+\.check|scripts\/check-(?!web-build\.)[^/.]+|scripts\/screenshots\/(capture|release-[^/.]+))\.mjs$/.test(f);
const isBinary = (f) => f === `${RUST}main.rs` || f.startsWith(`${RUST}bin/`);
const isRelay = (f) => f.startsWith("relay/");
const inPhone = (f) => f.startsWith("src-tauri-ios/");
const readsFolders = (text) => /readdirSync|import\.meta\.glob|ls-files|grep -r.* src-tauri |scripts\/tests\/\*/.test(text);
const runsAllUi = (f) => /^(package(-lock)?\.json|\.nvmrc|tsconfig[^/]*\.json|vite[^/]*\.config\.ts|scripts\/vitest-slot\.mjs)$/.test(f);
const runsAllRust = (f) => /^(src-tauri\/(Cargo\.(toml|lock)|build\.rs|tauri[^/]*\.json|capabilities\/.+)|\.cargo\/.+|rust-toolchain(\.toml)?)$/.test(f);

/** The name cargo gives a file of integration tests. One in a folder under tests/ isn't a test by itself. */
const integrationTest = (f) => f.match(/^src-tauri\/tests\/([^/]+)\.rs$/)?.[1];

/** A Rust file's top-level module, which its tests' names start with. */
const moduleOf = (f) => (f.startsWith(RUST) && f.endsWith(".rs") && !isBinary(f) ? `rust:${f.slice(RUST.length).split("/")[0].replace(/\.rs$/, "")}` : undefined);

/** `users`: for each file and Rust module, the files and modules that use it. `modules`: for each
 *  file, the modules it is compiled into. A module's tests count apart from it ("rust:chat tests"),
 *  since what only they use can't break the modules that use this one. `read` gives a file's text. */
function usesIn(files, read) {
  const all = new Set(files), byName = new Map(), users = new Map(), modules = new Map();
  const add = (map, key, value) => map.set(key, (map.get(key) ?? new Set()).add(value));
  for (const f of files) add(byName, path.basename(f), f);
  const ciFiles = files.filter((f) => f.startsWith(".github/"));
  for (const f of files) {
    if (!/\.(ts|tsx|mjs|js|css|py|sh|rs)$/.test(f)) continue;
    const text = read(f), beside = (spec) => path.join(path.dirname(f), spec);
    if (f.endsWith(".rs")) {
      const module = moduleOf(f);
      if (!module) continue;
      add(modules, f, module);
      const [code, ...tests] = text.split(/#\[cfg\((?:all\()?test\b[^\]]*\]\s*(?=(?:pub(?:\(\w+\))? )?mod \w+ \{)/);
      for (const [part, user] of [[code, module], [tests.join(""), `${module} tests`]]) {
        for (const m of part.matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"/g)) add(modules, beside(m[1]), user);
        const said = part.replace(/\/\/[^\n]*/g, "");
        for (const m of said.matchAll(/(?:(?:crate|super)::)+(\w+)|(?<![\w:])(\w+)::/g)) add(users, `rust:${m[1] ?? m[2]}`, user);
        for (const m of said.matchAll(/(?:crate|super)::\{([^;]*?)\};/g)) for (const [name] of m[1].matchAll(/\w+/g)) add(users, `rust:${name}`, user);
      }
      continue;
    }
    for (const m of text.matchAll(/(?:from|import|import\()\s*["'`](\.{1,2}\/[^"'`]+)["'`]|@import\s+["']([^"']+)["']/g)) {
      const at = beside((m[1] ?? m[2]).replace(/\?.*$/, ""));
      const found = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts"].map((end) => at + end).find((g) => all.has(g));
      if (found) add(users, found, f);
    }
    if (!isUiTest(f) && !/^(scripts|dev)\//.test(f)) continue;
    // A script test that goes through every workflow or action can fail on any of them, a new one included.
    if (isShellTest(f)) for (const [glob] of text.matchAll(/\.github\/[\w./-]*\*[\w.*/-]*/g)) {
      const fits = new RegExp(`^${glob.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}$`);
      for (const g of ciFiles) if (fits.test(g)) add(users, g, f);
    }
    // Any word with an extension. One that starts with a slash comes after a variable, which can hold
    // the repository's root or this file's folder. Any other can be just the end of a path.
    for (const [word] of text.replace(/\$\w+/g, " ").matchAll(/[\w@./-]*[\w-]\.[A-Za-z]\w*/g)) {
      const name = path.normalize(word).replace(/^(\.{0,2}\/)+/, "");
      const named = word.startsWith("/") ? [name, beside(`.${word}`)].filter((g) => all.has(g)) : [...(byName.get(path.basename(name)) ?? [])].filter((g) => g === name || g.endsWith(`/${name}`));
      for (const g of named) add(users, g, f);
    }
  }
  return { users, modules };
}

const STRINGS = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
const withoutComments = (text) => text.replace(/(^[-+]?\s*(\/\/|\*|\/\*)|\s\/\/).*$/gm, "");
/** The paths a check's code names, each read from the root and from dev/. A bare file name can be a label. */
const pathsIn = (text) => new Set([...withoutComments(text).matchAll(/["'`}]([\w@./-]*\/[\w.-]+)/g)].flatMap(([, p]) => [path.join("/", p).slice(1), path.join("dev", p)]));
/** What a change and a browser check can both name: the classes and the labels in the strings of `text`. */
function controlsIn(text) {
  const code = withoutComments(text).replace(/\$\{[^}]*\}/g, " ");
  const found = new Set([...code.matchAll(/class(?:Name)?\s*[:=]\s*["'`]([^"'`]*)/g)].flatMap((m) => m[1].split(/\s+/)).filter((w) => /^[a-z][\w-]*$/.test(w)).map((w) => `.${w}`));
  for (const [, a, b, c] of code.matchAll(STRINGS)) {
    const said = (a ?? b ?? c).replace(/\\(["'`])/g, "$1");
    for (const [name] of said.matchAll(/(?<!\/)\.[a-z][\w-]*/g)) found.add(name);
    for (const m of said.matchAll(/(?:(?:aria-label|title|placeholder|alt)[*^$]?=|:(?:has-)?text(?:-is)?\(|(?:^|>>\s*)text=)(?:(["'])(.*?)\1|([^"'\])>]+))/g)) if ((m[2] ?? m[3]).trim()) found.add((m[2] ?? m[3]).trim());
    if (/^(?!aria-|data-)[a-z]+(-[a-z]+)+$/.test(said)) found.add(`.${said}`);
    if (/^[A-Z][^.<>]{2,}$/.test(said)) found.add(said);
  }
  return found;
}

/** The patterns a check finds controls by, each with whether it matches a label. */
const patternsIn = (text) => [...withoutComments(text).matchAll(/(?:(?:name|hasText):\s*|getBy\w+\()\/((?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+)\/([a-z]*)/g)].flatMap(([, source, flags]) => {
  let pattern;
  try { pattern = new RegExp(source, flags.replace(/[gy]/g, "")); } catch { return []; }
  return [{ said: `/${source}/${flags}`, finds: (label) => !label.startsWith(".") && pattern.test(label) }];
});

/** The changed lines of a diff, those that start with one of `signs`, file by file. */
const linesOf = (diff, signs) => diff.split(/^diff --git /m).map((part) => ({ css: /^\S+\.css /.test(part), lines: part.split("\n").filter((l) => signs.includes(l[0]) && !/^(---|\+\+\+) /.test(l)).join("\n") }));
/** `text` whole, for strings that run over lines, and line by line, as one odd quote shifts every string after it. */
const bothWays = (text) => [text, ...text.split("\n")];
const classesIn = (style) => style.match(/\.[a-z][\w-]*/g) ?? [];
const namesOn = (diff, signs) => new Set(linesOf(diff, signs).flatMap(({ css, lines }) => (css ? classesIn(lines) : bothWays(lines).flatMap((l) => [...controlsIn(l)]))));

/** The browser checks that still name a class or label the change took out of src/, with those names.
 *  Playwright finds a control by part of its label or by a pattern too, so a check's words count when a
 *  removed label holds them and no label left does. A check the branch changed is also held to
 *  `sinceFork`, which has what main removed since the branch began: the branch may have written it for the old name. */
function checksLeftBehind(files, read, changed, diff, sinceFork) {
  if (!namesOn(diff + sinceFork, "-").size) return [];
  const src = files.filter((f) => f.startsWith("src/") && !isUiTest(f)).flatMap((f) => bothWays(read(f)));
  // A class is still there when a string in the code can set it. A style left behind for it can't, nor can a sentence.
  const strings = files.filter((f) => /^src\/.*\.(ts|tsx|js|mjs)$/.test(f) && !isUiTest(f)).flatMap((f) => bothWays(read(f))).flatMap((text) => [...withoutComments(text).matchAll(STRINGS)].map(([, a, b, c]) => a ?? b ?? c));
  const words = new Set(strings.filter((said) => !/^[A-Z].*\s/.test(said)).flatMap((said) => said.match(/[a-z][\w-]*/g) ?? [])), left = [...new Set(src.flatMap((text) => [...controlsIn(text)]))].filter((n) => !n.startsWith("."));
  // The start of a class the code finishes with a value: `count-${color}`.
  const starts = [...new Set(strings.flatMap((said) => [...said.matchAll(/([a-z][\w-]*-)\$\{/g)].map((m) => m[1])))];
  const labelsLeft = new Set(left), styled = new Set(files.filter((f) => /^src\/.*\.css$/.test(f)).flatMap((f) => classesIn(read(f))));
  // An edited style takes its class off no element: one found only there is gone when no style has it and no code builds it.
  const goneIn = (d) => [...new Set(linesOf(d, "-").flatMap(({ css, lines }) => (css
    ? classesIn(lines).filter((n) => !styled.has(n) && !starts.some((start) => n.startsWith(`.${start}`)))
    : bothWays(lines).flatMap((l) => [...controlsIn(l)]))))].filter((n) => (n.startsWith(".") ? !words.has(n.slice(1)) : !labelsLeft.has(n)));
  const gone = goneIn(diff), goneToChanged = [...new Set([...gone, ...goneIn(sinceFork)])];
  return files.filter(isCheck).map((check) => {
    const from = changed.includes(check) ? goneToChanged : gone, labels = from.filter((n) => !n.startsWith("."));
    const only = (hit) => labels.some(hit) && !left.some(hit);
    const why = [
      ...[...controlsIn(read(check))].filter((n) => from.includes(n) || (!n.startsWith(".") && only((label) => label.toLowerCase().includes(n.toLowerCase())))),
      ...patternsIn(read(check)).filter(({ finds }) => only(finds)).map(({ said }) => said),
    ];
    return { check, why: [...new Set(why)] };
  }).filter(({ why }) => why.length);
}

/** The browser checks a change may break, less those it changed. `why` is the changed files each one
 *  uses and the controls it names that the changed lines in `diff` name too. The rarest come first. */
function checksFor(files, read, changed, diff) {
  const touched = namesOn(diff, "-+");
  const shares = files.filter(isCheck).map((check) => ({ check, why: [...[...pathsIn(read(check))].filter((f) => changed.includes(f)), ...[...controlsIn(read(check))].filter((name) => touched.has(name)), ...new Set(patternsIn(read(check)).filter(({ finds }) => [...touched].some(finds)).map(({ said }) => said))] }));
  const count = new Map();
  for (const { why } of shares) for (const w of why) count.set(w, (count.get(w) ?? 0) + 1);
  const weigh = (why) => why.reduce((sum, w) => sum + 1 / count.get(w), 0);
  return shares.filter(({ check }) => !changed.includes(check))
    .map(({ check, why }) => ({ check, why: why.filter((w) => count.get(w) <= COMMON).sort((a, b) => count.get(a) - count.get(b)) }))
    .filter(({ why }) => why.length).sort((a, b) => weigh(b.why) - weigh(a.why));
}

/** The command that runs a browser check, or where to read it when check-ui.py alone isn't enough. It
 *  allows the longer of the times the check's own text and `ci`, CI's workflow, give it. */
export function checkCommand(check, text, ci = "") {
  if (/\/release-[^/]+$/.test(check)) return 'python3 scripts/check-ui.py --timeout 900 -- node scripts/screenshots/release-features.mjs --all --out "$(mktemp -d)"';
  if (!/YOKE_MOCK_URL|check-ui\.py/.test(text) || /build:web|_FIXTURE=|env\.VOICE_SHOTS;/.test(text)) return `see the top of ${check} for how to run it`;
  const inCi = ci.split("\n").filter((l) => l.includes(check)).join("\n");
  const timeout = Math.max(0, ...[text, inCi].map((t) => Number(t.match(/check-ui\.py.* --timeout (\d+)/)?.[1] ?? 0)));
  // Its Run line says that its first argument is something else: the scenes to run, or the browser.
  const takesOther = /\.check\.mjs \[(ID\.\.\.|chromium\|webkit)\]/.test(text);
  const folder = /path:\s*process\.argv\[2\]/.test(text) ? ' "$(mktemp -d)/shot.png"' : ' "$(mktemp -d)"';
  return `python3 scripts/check-ui.py ${timeout ? `--timeout ${timeout} ` : ""}-- node ${check}${text.includes("process.argv") && !takesOther ? folder : ""}`;
}

/** The tests that use the files in `changed` or, for browser checks, share names with `diff`, and the changed files no test was found for. */
export function pick(files, read, changed, diff = "", sinceFork = diff) {
  const { users, modules } = usesIn(files, read);
  const reach = (from) => {
    const reached = new Set(from.flatMap((f) => [f, ...(modules.get(f) ?? [])]));
    let edge = [...reached];
    for (let step = 0; step < STEPS; step++) {
      edge = [...new Set(edge.flatMap((u) => [...(users.get(u) ?? [])]))].filter((u) => !reached.has(u));
      for (const u of edge) reached.add(u);
    }
    return reached;
  };
  const reached = reach(changed), exists = new Set(files.map(moduleOf));
  const tests = (is) => files.filter((f) => is(f) && (reached.has(f) || readsFolders(read(f))));
  const rust = [...new Set([...reached].map((u) => u.replace(/ tests$/, "")))].filter((u) => exists.has(u)).map((u) => u.slice("rust:".length)).sort();
  // These are compiled only into the voice build, so the usual one would pass without testing them.
  const voice = new Set([...read(`${RUST}lib.rs`).matchAll(/#\[cfg\(feature = "voice"\)\]\s*(?:pub )?mod (\w+);/g)].map((m) => m[1]));
  const changedHere = new Set(changed.map(moduleOf));
  // The phone's crate also compiles files of the Mac's, which it names by path.
  const phoneShares = new Set(files.filter((f) => inPhone(f) && f.endsWith(".rs"))
    .flatMap((f) => [...read(f).matchAll(/^\s*#\[path\s*=\s*"([^"]+)"\]/gm)].map((m) => path.join(path.dirname(f), m[1]))));
  const isPhone = (f) => inPhone(f) || phoneShares.has(f);
  const isTested = (f) => [...reach([f])].some((u) => isUiTest(u) || isShellTest(u) || isRelay(u) || integrationTest(u) || u.startsWith("rust:"));
  return {
    ui: changed.some(runsAllUi) ? "all" : tests(isUiTest),
    shell: tests(isShellTest),
    rust: changed.some(runsAllRust) ? "all" : rust.filter((m) => !voice.has(m)),
    voice: rust.filter((m) => voice.has(m) && changedHere.has(`rust:${m}`)),
    voiceLeftToCi: rust.filter((m) => voice.has(m) && !changedHere.has(`rust:${m}`)),
    integration: changed.filter(integrationTest),
    binaries: changed.some(isBinary),
    relay: [...reached].some(isRelay),
    selfhost: changed.some((f) => f.startsWith("relay/selfhost/") || /^relay\/(?:wrangler\.toml|src\/.+\.js|scripts\/(?:package-selfhost|selfhost-local)\.mjs)$/.test(f)),
    phone: changed.some(isPhone),
    checks: checksFor(files, read, changed, diff),
    leftBehind: checksLeftBehind(files, read, changed, diff, sinceFork),
    untested: changed.filter((f) => ![runsAllUi, runsAllRust, isBinary, isRelay, isPhone, isTested].some((is) => is(f))),
  };
}

/** The cargo arguments that run the integration tests in `files`, one list for each build they need: the
 *  usual one, or one with the features a test's entry in Cargo.toml requires. The usual features are
 *  always on, since a file can switch itself off without them and would then pass with no tests run. */
function integrationArgs(files, read) {
  const entries = read("src-tauri/Cargo.toml").split(/^(?=\[)/m).filter((t) => t.startsWith("[[test]]"));
  const builds = new Map();
  for (const name of files.map(integrationTest)) {
    const entry = entries.find((t) => t.match(/^name\s*=\s*"([^"]+)"/m)?.[1] === name) ?? "";
    const needs = [...(entry.match(/^required-features\s*=\s*\[([^\]]*)\]/m)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const features = needs.every((n) => USUAL.includes(n)) ? USUAL : [...new Set([...needs, "dev-tools"])];
    builds.set(features.join(), [...(builds.get(features.join()) ?? []), "--test", name]);
  }
  return [...builds].map(([features, tests]) => ["--features", features, ...tests]);
}

/** The filters that make cargo run the tests of `modules`: it runs each test whose name contains
 *  one. The crate root's own tests have no module in their names, so each is named in full. */
export function rustFilters(modules, read) {
  const root = modules.includes("lib") ? read(`${RUST}lib.rs`) : "";
  const own = [...root.matchAll(/#\[(?:tokio::)?test[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*(?:async )?fn (\w+)/g)].map((m) => `tests::${m[1]}`);
  return [...modules.filter((m) => m !== "lib").map((m) => `${m}::`), ...own.filter((name) => !name.startsWith("tests::every_")), "every_"];
}

/** For each test that failed in `output` (cargo's: each failure's own header, quiet or not) that `list` (scripts/known-flaky.txt) names:
 *  a line giving its bead, so a known flake isn't proved again against main. */
export function knownFlakes(output, list) {
  const lines = list.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const beads = new Map(lines.map((l) => l.split(/\s+/)).filter((w) => w.length >= 2).map(([test, bead]) => [test, bead]));
  const failed = new Set([...output.matchAll(/^---- (\S+) stdout ----$/gm)].map((m) => m[1]));
  return [...failed].filter((t) => beads.has(t)).map((t) => `${t} is a known flake: ${beads.get(t)} tracks it.`);
}

/** Whether a Vitest run failed only because its worker gave up waiting for the main process, as on a
 *  busy Mac: every test passed, and every error it caught is that timeout, whichever call it names. */
export function onlyWorkerTimedOut(output) {
  const text = stripVTControlCharacters(output);
  const errors = Number(text.match(/^ +Errors +(\d+) errors?$/m)?.[1] ?? 0);
  const timeouts = text.match(/^Error: \[vitest-worker\]: Timeout calling "/gm)?.length ?? 0;
  return errors > 0 && timeouts === errors && /^ +Tests +\d+ passed/m.test(text) && !/^ +(Test Files|Tests) .*failed/m.test(text);
}

/** The first line of each error Vitest caught outside any test, but for its worker's timeouts: they fail the run, and no
 *  failed test names them. */
export function unhandledErrors(output) {
  const text = stripVTControlCharacters(output);
  return [...text.matchAll(/^⎯+ (?:Unhandled (?:Error|Rejection)|Uncaught Exception) ⎯+\n+(.+)$/gm)].map((m) => m[1].trim()).filter((l) => !l.startsWith('Error: [vitest-worker]: Timeout calling "'));
}

/** What to say about the tests in changed files that passed here but may take longer than CI allows (`slowTests`
 *  in scripts/vitest-slot.mjs lists them), or null. A hint, since this Mac's load alone can slow a test. */
export function slowAdvice(slow, changed) {
  const seen = slow.filter((t) => changed.includes(t.file));
  if (!seen.length) return null;
  const lines = [...new Set(seen.map((t) => t.file))].flatMap((file) => [
    ...seen.filter((t) => t.file === file).map((t) => `  ${file}: ${t.name} (${(t.ms / 1000).toFixed(1)} s)`),
    `    npx vitest run ${file} --testTimeout=5000`,
  ]);
  return `\nThese passed here but took over 5 s, setup and teardown included, and CI stops a test at 5 s. This Mac's load may be all that slowed them; the command under each file runs it with CI's limit:\n${lines.join("\n")}`;
}

/** The files that differ from where this branch left `base`, including uncommitted and deleted
 *  ones, and every file here. Null when `base` isn't a commit in this checkout. During a merge that
 *  isn't committed yet, "where it left" counts the commit being merged in, as the merge commit will:
 *  otherwise a merge of main lists everything main changed since the old fork point. `leftOut` counts
 *  the files left out because, on a branch stacked on `base`, they only changed by merging main in. */
function changedSince(root, base) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
  const names = (...args) => git(...args).split("\0").filter(Boolean);
  let from;
  let merging = [];
  try { merging = [git("rev-parse", "-q", "--verify", "MERGE_HEAD").trim()]; } catch {}
  try { from = git("merge-base", base, "HEAD", ...merging).trim(); } catch { return null; }
  const differ = (since) => names("diff", "--name-only", "--no-renames", "-z", since);
  // The main merged in last. When it doesn't hold `from`, `base` is a branch of its own, and this one
  // is compared with the two merged, or merging main would count as its work. A file they conflict
  // in counts as changed whatever became of it, since this branch had to settle it.
  let start = from, conflicts = [];
  try {
    const main = git("merge-base", "origin/main", "HEAD", ...merging).trim();
    if (git("merge-base", from, main).trim() !== from) ({ tree: start, conflicts } = mergedTree(root, from, main));
  } catch { /* No origin/main here, or a git too old to merge without a checkout: compare with `from`. */ }
  const own = [...new Set([...differ(start), ...conflicts])], counted = new Set(own);
  const leftOut = start === from ? 0 : differ(from).filter((f) => !counted.has(f)).length;
  const changed = [...own, ...names("ls-files", "-o", "--exclude-standard", "-z")];
  // src/assets holds data and pictures, such as each release's notes, which the next release replaces whole.
  const srcSince = (since) => git("diff", "-U0", "--no-renames", "--no-prefix", "--no-ext-diff", "--no-color", since, "--", "src", ":!*.test.ts", ":!src/assets");
  // Merging main moves `from` up to it. The branch's own first commit still follows where it began.
  const first = git("rev-list", "--first-parent", "HEAD", "--not", base).trim().split("\n").at(-1);
  let began = from;
  if (first) try { began = git("rev-parse", "-q", "--verify", `${first}^`).trim(); } catch { /* It has no parent. */ }
  return { from, changed, leftOut, diff: srcSince(start), sinceFork: srcSince(began), files: [...new Set([...names("ls-files", "-co", "--exclude-standard", "-z"), ...changed])].sort() };
}

/** The tree git gets by merging two commits, and the files they conflict in. */
function mergedTree(root, ours, theirs) {
  const { stdout, status } = spawnSync("git", ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", ours, theirs], { cwd: root, encoding: "utf8" });
  if (status !== 0 && status !== 1) throw new Error("git merge-tree failed");
  const [tree, ...conflicts] = stdout.split("\0").filter(Boolean);
  return { tree, conflicts };
}

/** Whether DIR/node_modules is a folder of packages. A link to a file isn't (say, to the script that
 *  makes the link), though existsSync says it exists and the tests then fail with 'vitest: command not found'. */
function hasPackages(dir) {
  try { return statSync(join(dir, "node_modules")).isDirectory(); } catch { return false; }
}

/** What to do when `folder` ("" or "relay/") has no packages installed: `npm ci`, or, as that installs
 *  software, a link to the packages of another worktree whose lockfile is byte for byte the same.
 *  Where those are a link too, it names the folder they lead to, which outlasts that worktree.
 *  A node_modules that is there but isn't a folder is named, to be removed first. */
function installAdvice(root, folder = "") {
  const lockOf = (dir) => (existsSync(join(dir, "package-lock.json")) ? readFileSync(join(dir, "package-lock.json")) : null);
  const own = lockOf(join(root, folder));
  let twin;
  if (own) {
    let listed = "";
    try { listed = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch {}
    twin = listed.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length))
      .filter((dir) => dir !== root).map((dir) => join(dir, folder))
      .find((dir) => hasPackages(dir) && lockOf(dir)?.equals(own));
  }
  const link = (lead) => (twin ? ` ${lead} the packages of a worktree with the same package-lock.json, and remove the link before you commit: ln -s '${realpathSync(join(twin, "node_modules"))}' ${folder}node_modules` : "");
  const where = folder ? `in ${folder}` : "here";
  const nm = join(root, folder, "node_modules");
  if (existsSync(nm)) {
    const to = lstatSync(nm).isSymbolicLink() ? ` (it leads to ${realpathSync(nm)})` : "";
    return `\n${folder}node_modules is there but isn't a folder of packages${to}, so the ${folder ? "relay" : "UI"} tests can't load. Remove it (rm ${folder}node_modules), then run \`npm ci\` ${where} and this again.${link("Or, once it's removed, link")}`;
  }
  const missing = folder ? "The relay has packages of its own, which aren't installed" : "This checkout has no node_modules, so the UI tests can't load";
  return `\n${missing}: run \`npm ci\` ${where}, then this again.${link("Or link")}`;
}

/** Whether Rust here seems unable to build the relay's redactor, which `npm test` in relay/ does first.
 *  It may ask another compiler than Cargo will use, one set in a Cargo config file, so it only explains
 *  relay tests that failed and never stops them. rustc is looked for where scripts/cargo-slot.sh looks. */
function lacksWasmTarget(root) {
  const env = { ...process.env, PATH: `${process.env.PATH}:${join(process.env.HOME ?? "", ".cargo/bin")}` };
  const r = spawnSync(process.env.RUSTC || process.env.CARGO_BUILD_RUSTC || "rustc", ["--print", "target-libdir", "--target", "wasm32-unknown-unknown"], { cwd: join(root, "relay"), encoding: "utf8", env });
  return r.status === 0 && !existsSync(r.stdout.trim());
}

const WASM_ADVICE = "\nThe relay tests need relay/src/redact.wasm, and Rust's wasm32-unknown-unknown target, which builds it, doesn't seem to be installed. If that is what failed, whoever looks after this computer runs `rustup target add wasm32-unknown-unknown` once; then run this again, which builds the file itself. Until then, CI's relay job runs these tests.";

function main() {
  const { values } = parseArgs({ options: { base: { type: "string", default: "origin/main" }, list: { type: "boolean", default: false }, ui: { type: "boolean", default: false }, rust: { type: "boolean", default: false }, scripts: { type: "boolean", default: false }, anyway: { type: "boolean", default: false } } });
  const asked = Object.keys(PARTS).filter((part) => values[part]), flags = asked.map((part) => `--${part}`).join(" ");
  const runs = (part) => !asked.length || asked.includes(part);
  const inWords = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);
  const askedFor = inWords(asked.map((part) => PARTS[part]));
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const since = changedSince(root, values.base);
  if (!since) {
    console.error(`${values.base} isn't a commit in this checkout, so there is nothing to compare with. Fetch it, or pass --base REF.`);
    return 2;
  }
  const { from, changed, leftOut, diff, sinceFork, files } = since;
  if (leftOut) console.log(`Left out ${leftOut} ${leftOut === 1 ? "file" : "files"} that only changed by merging main in since this branch left ${values.base}.`);
  if (!changed.length) {
    console.log(`Nothing changed since ${values.base} (${from.slice(0, 8)}), so there is nothing to test.`);
    return 0;
  }
  const texts = new Map();
  const read = (f) => {
    if (!texts.has(f)) texts.set(f, existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : "");
    return texts.get(f);
  };
  const picked = pick(files, read, changed, diff, sinceFork);
  if (!runs("ui")) picked.ui = [];
  if (!runs("rust")) Object.assign(picked, { integration: [], rust: [], voice: [], voiceLeftToCi: [], binaries: false, phone: false });
  if (!runs("scripts")) picked.shell = [];
  if (asked.length) picked.relay = false;
  // A deleted file counts as changed, but there is nothing left of it to run.
  const here = (tests) => (tests === "all" ? tests : tests.filter((f) => existsSync(join(root, f))));
  const ui = here(picked.ui), shell = here(picked.shell), integration = integrationArgs(here(picked.integration), read);

  const say = (name, tests, total) => console.log(`${name}: ${tests === "all" ? `all ${total}` : `${tests.length} of ${total}${values.list && tests.length ? `: ${tests.join(" ")}` : ""}`}`);
  console.log(`${changed.length} ${changed.length === 1 ? "file" : "files"} changed since ${values.base} (${from.slice(0, 8)}). Tests that use ${changed.length === 1 ? "it" : "them"}, directly or through one other file:`);
  if (runs("ui")) say("UI test files", ui, here(files.filter(isUiTest)).length);
  if (runs("rust")) say("Rust modules", picked.rust, new Set(files.map(moduleOf).filter(Boolean)).size);
  if (runs("scripts")) say("Script tests", shell, here(files.filter(isShellTest)).length);
  if (asked.length) {
    const others = [...Object.keys(PARTS).filter((part) => !runs(part)).map((part) => PARTS[part]), "relay"];
    console.log(`Only the ${askedFor} tests (${flags}): the ${inWords(others)} tests that use ${changed.length === 1 ? "it" : "them"} aren't looked at.`);
  }
  if (picked.voice.length) console.log(`Rust modules in the voice build: ${picked.voice.join(" ")}`);
  for (const args of integration) console.log(`Rust integration tests: ${args.join(" ")}`);
  if (picked.relay) console.log("Relay: all of its tests");
  if (picked.relay && picked.selfhost) console.log("Self-hosted server: package and end-to-end tests");
  const left = [...picked.voiceLeftToCi.map((m) => `${m} (needs the voice build)`), ...(picked.phone ? ["src-tauri-ios (needs the phone page built)"] : [])];
  if (left.length) console.log(`Also use ${changed.length === 1 ? "it" : "them"}, but left to CI: ${left.join(", ")}`);
  if (picked.untested.length) console.log(`No test found for: ${picked.untested.join(" ")}`);
  console.log("The rest is left to CI.");
  // CI runs the scenes through the script that captures them.
  const ci = read(".github/workflows/ci.yml"), inCi = (check) => ci.includes(check.replace("release-scenes", "release-features"));
  const line = ({ check, why }) => `  ${why.slice(0, 3).join(", ")}: ${checkCommand(check, read(check), ci)}${inCi(check) ? "  (CI runs it)" : ""}`;
  const leftBehind = picked.leftBehind.filter((c) => existsSync(join(root, c.check)));
  if (leftBehind.length) {
    console.log("\nBrowser checks that still name something src/ no longer has, so they may fail now. Look at each, fix the name if it's yours, and run it:");
    for (const c of leftBehind) console.log(line(c).replace(/^  /, `  ${c.check} names `));
  }
  const checks = picked.checks.filter((c) => existsSync(join(root, c.check)) && !leftBehind.some((l) => l.check === c.check));
  if (checks.length) {
    console.log("\nBrowser checks you didn't change that use or name what you did, likeliest first. They aren't run here, and CI runs only the ones marked:");
    const shown = checks.filter((c, i) => i < SHOWN || inCi(c.check)), rest = checks.filter((c) => !shown.includes(c));
    for (const c of shown) console.log(line(c));
    if (rest.length) console.log(`  (${rest.length} more share less with it: ${rest.map((c) => path.basename(c.check).replace(/(\.check)?\.mjs$/, "")).join(" ")})`);
    console.log("One can already fail on main: --base origin/main before the -- runs it there too.");
  }
  if (values.list) return 0;

  // Said before the Rust tests, which can take many minutes, rather than after them.
  const uiCantRun = ui.length > 0 && !hasPackages(root);
  if (uiCantRun && !values.anyway) {
    console.log(installAdvice(root));
    const relayCantRun = picked.relay && !hasPackages(join(root, "relay"));
    if (relayCantRun) console.log(installAdvice(root, "relay/"));
    const others = shell.length || integration.length || picked.rust.length || picked.voice.length || picked.binaries || (picked.relay && !relayCantRun);
    console.log(`\nNo tests were run.${others ? ` To run all but the UI tests as things are: npm run test:affected -- ${asked.length ? `${flags} ` : ""}--anyway${values.base === "origin/main" ? "" : ` --base ${values.base}`}` : ""}`);
    return 1;
  }

  const failed = [], advice = [], flakes = [];
  const cantRun = (name, text) => { console.log(text); advice.push(text); failed.push(name); };
  // `keep` takes the command's output, printed when it ends, instead of letting it through as it comes.
  const run = (name, cwd, command, args, keep) => {
    console.log(`\n$ ${[command, ...args.slice(0, 9), ...(args.length > 9 ? [`… ${args.length - 9} more`] : [])].join(" ")}`);
    const r = spawnSync(command, args, { cwd: join(root, cwd), stdio: keep ? ["inherit", "pipe", "inherit"] : "inherit", encoding: "utf8", maxBuffer: 1 << 28 });
    if (keep) { process.stdout.write(r.stdout ?? ""); keep(r.stdout ?? ""); }
    if (r.status !== 0) failed.push(name);
  };
  // Quiet about the tests that pass, of which there can be a thousand. One that fails still says why,
  // and one that scripts/known-flaky.txt names gets its bead beside it. The build's progress (stderr)
  // still shows as it goes; the tests' own output, kept to read the failures, prints when they end.
  const cargo = (name, args, filters = []) =>
    run(name, "src-tauri", "../scripts/cargo-slot.sh", ["test", ...args, "--", "--quiet", ...filters], (out) => flakes.push(...knownFlakes(out, read("scripts/known-flaky.txt"))));
  // Its output shows as it comes, and a copy is kept to tell a failed test from a worker that timed out.
  const uiTests = (args) => {
    const kept = mkdtempSync(join(tmpdir(), "test-affected-"));
    const command = ["npm", "--silent", "test", ...args];
    console.log(`\n$ ${[...command.slice(0, 10), ...(command.length > 10 ? [`… ${command.length - 10} more`] : [])].join(" ")}`);
    const r = spawnSync("bash", ["-c", 'set -o pipefail; log=$1; shift; "$@" 2>&1 | tee "$log"', "-", join(kept, "log"), ...command], { cwd: root, stdio: "inherit", env: { ...(process.stdout.isTTY && !process.env.NO_COLOR ? { FORCE_COLOR: "1" } : {}), ...process.env, YOKE_SLOW_TESTS: join(kept, "slow") } });
    const out = r.status !== 0 && existsSync(join(kept, "log")) ? readFileSync(join(kept, "log"), "utf8") : "";
    const timedOut = onlyWorkerTimedOut(out);
    const caught = unhandledErrors(out);
    if (caught.length) advice.push(`The UI run also failed on ${caught.length === 1 ? "an error" : `${caught.length} errors`} outside any test (Vitest's Unhandled Errors):\n${[...new Set(caught)].slice(0, 5).map((l) => `  ${l.slice(0, 300)}`).join("\n")}`);
    const slow = r.status === 0 && existsSync(join(kept, "slow")) && slowAdvice(JSON.parse(readFileSync(join(kept, "slow"), "utf8")), changed);
    if (slow) advice.push(slow);
    rmSync(kept, { recursive: true, force: true });
    if (!timedOut) return void (r.status !== 0 && failed.push("UI tests"));
    failed.push("UI tests (every test passed, but Vitest's worker timed out)");
    advice.push(`No UI test failed: this Mac was too busy to answer Vitest's worker in time. That isn't a clean run yet. Run the UI tests again by themselves: npm run test:affected -- --ui${values.base === "origin/main" ? "" : ` --base ${values.base}`}`);
  };
  const usual = ["--features", USUAL.join()];
  if (uiCantRun) cantRun("UI tests", installAdvice(root));
  else if (ui === "all") uiTests([]);
  else if (ui.length) uiTests(["--", ...ui]);
  for (const f of shell) run(f, "", "bash", [f]);
  if (picked.relay && !hasPackages(join(root, "relay"))) cantRun("relay tests", installAdvice(root, "relay/"));
  else if (picked.relay) {
    run("relay tests", "relay", "../scripts/slot.sh", ["--", "npm", "test"]);
    if (picked.selfhost) run("self-hosted server", "relay", "../scripts/slot.sh", ["--", "npm", "run", "test:selfhost"]);
    if (failed.includes("relay tests") && lacksWasmTarget(root)) advice.push(WASM_ADVICE);
  }
  if (picked.rust === "all") cargo("Rust tests", usual);
  else {
    if (picked.rust.length) cargo("Rust tests", ["--lib", ...usual], rustFilters(picked.rust, read));
    if (picked.binaries) cargo("Rust binaries' tests", ["--bins", ...usual]);
  }
  // Every Rust test in the usual build includes its integration tests.
  for (const args of integration) if (picked.rust !== "all" || args[1] !== usual[1]) cargo("Rust integration tests", args);
  if (picked.voice.length) cargo("voice build's tests", ["--lib", "--features", "voice,dev-tools"], rustFilters(picked.voice, read));
  console.log(failed.length ? `\nFailed: ${failed.join(", ")}` : `\n${asked.length ? `The ${askedFor} tests picked passed; ${flags} ${asked.length > 1 ? "run" : "runs"} no others` : "Everything picked passed"}${picked.untested.length ? `, but no test was found for: ${picked.untested.join(" ")}` : "."}`);
  // Said again here: the Rust tests' output may have pushed it out of sight.
  for (const text of [...new Set(flakes), ...advice]) console.log(text);
  return failed.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
