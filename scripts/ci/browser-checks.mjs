// The headless browser checks CI never runs on a PR or in the merge queue: which they are, and running
// them, a share at a time, for the nightly run (.github/workflows/browser-checks.yml).
//   node scripts/ci/browser-checks.mjs list
//   node scripts/ci/browser-checks.mjs run DIR SHARE     SHARE is N/OF, or "mac" for those only a Mac passes
//   node scripts/ci/browser-checks.mjs report DIR        every share's results as Markdown; exits 1 on a failure
// A run's results, and the output of each check that failed, go in DIR.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Checks that can't run by themselves, and why. */
export const NOT_ALONE = {
  "dev/guestPreviewDeploy.check.mjs": "it needs answers recorded by the Mac app's Rust tests",
  "dev/itemShareNative.check.mjs": "the Mac publisher's Rust test starts it",
  "dev/itemShareStaging.check.mjs": "the Mac publisher's staging test starts it",
  "dev/itemShareStagingLinks.check.mjs": "the Mac publisher's staging test starts it",
  "dev/previewWrapper.check.mjs": "dev/previewChecks.sh runs it, with the Mac app's Rust tests",
  "dev/visualWork.check.mjs": "dev/previewChecks.sh runs it, with the Mac app's Rust tests",
};
/** Checks that pass only on a Mac, whatever the app does, and why. */
export const ON_MAC = {
  "dev/caretReturn.check.mjs": "it runs in the WebKit the Mac app uses",
  "dev/channelPills.check.mjs": "it measures words in the Mac's system font",
  "dev/composerEmoji.check.mjs": "it presses \u2318Z, which undoes only on a Mac",
  "dev/joinBrowser.check.mjs": "it reads what Chromium says on a Mac when no app opens a link",
  "dev/replyTimes.check.mjs": "it measures words in the Mac's system font",
  "dev/viewerPan.check.mjs": "it runs in the WebKit the Mac app uses",
};
/** Checks that talk to a local relay, which this script starts for them. */
const RELAY = "relay/scripts/shared-item-local.mjs";
const WITH_RELAY = ["dev/sharePreview.check.mjs", "dev/sharedItem.check.mjs", "dev/sharedVideo.check.mjs"];
/** What each run of a check is given, when that isn't one folder for its pictures. */
const ARGS = {
  "dev/focusAfterPress.check.mjs": () => [[], ["webkit"]],
  "dev/pollScenes.check.mjs": () => [[]],
  "scripts/check-epic-pill-layout.mjs": (out) => [[join(out, "epic-pills.png")]],
};

const nameOf = (file) => file.replace(/^.*\/(check-)?/, "").replace(/(\.check)?\.mjs$/, "");

/** The checks a workflow's steps run: comments that name one don't count. */
export function ranBy(workflow) {
  const steps = workflow.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  return new Set(steps.match(/\b(?:dev\/\w+\.check|scripts\/check-[\w-]+)\.mjs\b/g) ?? []);
}

/** Every browser check in the repo at `root`, split into those CI runs, those left out, and the rest. */
export function checksIn(root = ".") {
  const files = [
    ...readdirSync(join(root, "dev")).filter((f) => f.endsWith(".check.mjs")).map((f) => `dev/${f}`),
    // scripts/check-web-build.mjs reads files and opens no browser.
    ...readdirSync(join(root, "scripts")).filter((f) => /^check-.*(?<!\.test)\.mjs$/.test(f)).map((f) => `scripts/${f}`)
      .filter((f) => readFileSync(join(root, f), "utf8").includes("playwright-core")),
  ].sort();
  const inCi = ranBy(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"));
  return {
    ci: files.filter((f) => inCi.has(f)),
    left: files.filter((f) => !inCi.has(f) && f in NOT_ALONE),
    nightly: files.filter((f) => !inCi.has(f) && !(f in NOT_ALONE)),
    mac: files.filter((f) => !inCi.has(f) && f in ON_MAC),
  };
}

/** The commands that run `file`, whose words are `source`, with its pictures in `out`. */
export function commandsFor(file, source, out) {
  if (WITH_RELAY.includes(file)) return [["node", RELAY, nameOf(file)]];
  // The time the check's own usage line asks for, and never less than CI's usual five minutes.
  const asked = [...source.matchAll(/check-ui\.py[^\n]*?--timeout (\d+)/g)].map((m) => Number(m[1]));
  const timeout = String(Math.max(300, ...asked));
  // Some take the browser as a second argument and run only Chromium without it.
  const engines = /process\.argv\[3\] \?\? ['"]chromium['"]/.test(source) ? [[out], [out, "webkit"]] : [[out]];
  return (ARGS[file]?.(out) ?? engines).map((args) => ["python3", "scripts/check-ui.py", "--timeout", timeout, "--", "node", file, ...args]);
}

/** The checks in `share`: "mac", or N/OF of the rest. Takes every OFth file, so checks of one feature, which take about as long, are spread out. */
export function shareOf({ nightly, mac }, share) {
  if (share === "mac") return mac;
  const [n, of] = share.split("/").map(Number);
  if (!(n >= 1 && n <= of)) throw new Error(`share ${share} is neither "mac" nor N/OF`);
  return nightly.filter((f) => !mac.includes(f)).filter((_, i) => i % of === n - 1);
}

const shown = (command) => command.map((word) => (/^[\w./:=-]+$/.test(word) ? word : `'${word}'`)).join(" ");

/** Past any check's own limit (900 s): it stops one that has none, as those with a relay. */
const LONGEST_MS = 20 * 60_000;

/** Runs each of `files`, a failed one once more, so a slow moment on the runner isn't taken for a broken check.
 *  `save` gets the results so far after each, so a run that is cut short keeps them. */
export function runAll(files, dir, run, save = () => {}) {
  const results = [];
  for (const file of files) {
    const out = resolve(dir, "pictures", nameOf(file));
    mkdirSync(out, { recursive: true });
    const started = Date.now();
    const commands = commandsFor(file, readFileSync(file, "utf8"), out);
    const attempt = () => {
      for (const command of commands) {
        const { status, output } = run(command, out);
        if (status !== 0) return { command: shown(command), status, output };
      }
    };
    const failures = [attempt()].filter(Boolean);
    const again = failures.length ? attempt() : undefined;
    if (again) failures.push(again);
    results.push({ file, result: ["passed", "flaky", "failed"][failures.length], seconds: Math.round((Date.now() - started) / 1000) });
    if (failures.length) writeFileSync(join(dir, `${nameOf(file)}.log`), failures.map((f) => `$ ${f.command}\n${f.output}\nexit ${f.status}\n`).join("\n"));
    save(results);
    console.log(`${results.at(-1).result} ${file} (${results.at(-1).seconds}s)`);
  }
  return results;
}

/** What the shares found, as Markdown, and whether everything ran and passed. */
export function report(shares, expected, left = NOT_ALONE) {
  const all = shares.flat();
  const failed = all.filter((r) => r.result === "failed");
  const flaky = all.filter((r) => r.result === "flaky");
  const missing = expected.filter((f) => !all.some((r) => r.file === f));
  const list = (title, rows) => (rows.length ? [`### ${title}`, "", ...rows, ""] : []);
  const text = [
    `${all.length - failed.length} of ${expected.length} browser checks passed.`, "",
    ...list("Failed twice", failed.map((r) => `- \`${r.file}\``)),
    ...list("Never finished", missing.map((f) => `- \`${f}\``)),
    ...list("Failed once, then passed", flaky.map((r) => `- \`${r.file}\``)),
    ...list("Not run here", Object.entries(left).map(([f, why]) => `- \`${f}\`: ${why}`)),
  ].join("\n");
  return { text, failed: failed.map((r) => r.file), missing, ok: !failed.length && !missing.length };
}

function main([mode, dir, share]) {
  const checks = checksIn();
  if (mode === "list") {
    console.log(`${checks.nightly.length} browser checks CI never runs:\n${checks.nightly.map((f) => (f in ON_MAC ? `${f} (on a Mac: ${ON_MAC[f]})` : f)).join("\n")}`);
    console.log(`\n${checks.left.length} more it can't run by themselves:\n${checks.left.map((f) => `${f} (${NOT_ALONE[f]})`).join("\n")}`);
    console.log(`\n${checks.ci.length} CI runs:\n${checks.ci.join("\n")}`);
    return 0;
  }
  if (mode === "run" && dir && share) {
    mkdirSync(dir, { recursive: true });
    // The voice checks take their picture folder from VOICE_SHOTS, and some stop without it.
    const run = ([bin, ...args], out) => {
      const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 64 << 20, timeout: LONGEST_MS, env: { ...process.env, FORCE_COLOR: "0", VOICE_SHOTS: out } });
      return { status: r.status ?? r.signal ?? 1, output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ?? ""}` };
    };
    const file = join(dir, `results-${share.split("/")[0]}.json`);
    runAll(shareOf(checks, share), dir, run, (results) => writeFileSync(file, JSON.stringify(results, null, 1)));
    // The report job decides, once it has every share.
    return 0;
  }
  if (mode === "report" && dir) {
    // No folder at all when every share died before it had results.
    mkdirSync(dir, { recursive: true });
    const shares = readdirSync(dir).filter((f) => /^results-\w+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
    const { text, failed, missing, ok } = report(shares, checks.nightly);
    console.log(text);
    writeFileSync(join(dir, "report.md"), text);
    writeFileSync(join(dir, "failed.json"), JSON.stringify({ failed, missing }));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    return ok ? 0 : 1;
  }
  console.error("usage: browser-checks.mjs list | run DIR N/OF|mac | report DIR");
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main(process.argv.slice(2));
