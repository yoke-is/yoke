import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checksIn, commandsFor, NOT_ALONE, ON_MAC, ranBy, report, runAll, shareOf } from "./browser-checks.mjs";

it("splits every browser check into those CI runs, those left out and those run nightly", () => {
  const { ci, left, nightly, mac } = checksIn();
  expect(ci).toContain("dev/replyThreads.check.mjs");
  expect(ci).toContain("scripts/check-app-bar-fit.mjs");
  expect(nightly).toContain("dev/threadPush.check.mjs");
  expect(nightly).toContain("scripts/check-back-nav.mjs");
  expect([...ci, ...nightly]).not.toContain("scripts/check-web-build.mjs");
  // A name left here after its check is gone, or CI runs it, is out of date.
  expect(left).toEqual(Object.keys(NOT_ALONE).sort());
  expect(mac).toEqual(Object.keys(ON_MAC).sort());
});

it("doesn't count a check a workflow only mentions in a comment", () => {
  expect([...ranBy("      # as dev/a.check.mjs does\n        run: node dev/b.check.mjs OUT")]).toEqual(["dev/b.check.mjs"]);
});

it("gives every check to one share, and those only a Mac passes to the Mac", () => {
  const nightly = Array.from({ length: 11 }, (_, i) => `dev/${i}`);
  const mac = ["dev/4"];
  const shares = ["1/3", "2/3", "3/3", "mac"].map((share) => shareOf({ nightly, mac }, share));
  expect(shares.flat().sort()).toEqual([...nightly].sort());
  expect(shares.map((s) => s.length)).toEqual([4, 3, 3, 1]);
  expect(() => shareOf({ nightly, mac }, "4/3")).toThrow("neither");
});

it("gives a check the time its usage line asks for, and both browsers when it takes one", () => {
  const one = commandsFor("dev/a.check.mjs", "//   python3 scripts/check-ui.py --timeout 900 -- node dev/a.check.mjs", "OUT");
  expect(one).toEqual([["python3", "scripts/check-ui.py", "--timeout", "900", "--", "node", "dev/a.check.mjs", "OUT"]]);
  const both = commandsFor("dev/a.check.mjs", "const kind = process.argv[3] ?? 'chromium';", "OUT");
  expect(both.map((c) => c.slice(3))).toEqual([["300", "--", "node", "dev/a.check.mjs", "OUT"], ["300", "--", "node", "dev/a.check.mjs", "OUT", "webkit"]]);
  expect(commandsFor("dev/sharedItem.check.mjs", "", "OUT")).toEqual([["node", "relay/scripts/shared-item-local.mjs", "sharedItem"]]);
});

it("runs a failed check once more, and keeps what a failure printed", () => {
  const dir = mkdtempSync(join(tmpdir(), "browser-checks-"));
  const statuses = { "dev/library.check.mjs": [0], "dev/threadPush.check.mjs": [1, 0], "dev/chatInsets.check.mjs": [1, 1] };
  const run = (command) => ({ status: statuses[command[6]].shift(), output: "the poll brings it" });
  const saved = [];
  const results = runAll(Object.keys(statuses), dir, run, (soFar) => saved.push(soFar.length));
  expect(saved).toEqual([1, 2, 3]);
  expect(results.map((r) => r.result)).toEqual(["passed", "flaky", "failed"]);
  expect(readFileSync(join(dir, "chatInsets.log"), "utf8").match(/the poll brings it\nexit 1/g)).toHaveLength(2);
});

it("is red for a check that failed or never finished, and not for one that passed when run again", () => {
  const passed = { file: "dev/a.check.mjs", result: "passed" };
  const flaky = { file: "dev/b.check.mjs", result: "flaky" };
  const failed = { file: "dev/c.check.mjs", result: "failed" };
  expect(report([[passed], [flaky]], [passed.file, flaky.file]).ok).toBe(true);
  const red = report([[passed], [failed]], [passed.file, failed.file]);
  expect(red).toMatchObject({ ok: false, failed: [failed.file], missing: [] });
  expect(red.text).toContain("1 of 2 browser checks passed.");
  // A share that died leaves no results: its checks aren't taken for passing.
  expect(report([[passed]], [passed.file, failed.file])).toMatchObject({ ok: false, missing: [failed.file] });
});
