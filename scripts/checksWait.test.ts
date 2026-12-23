import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

/** Playwright's waitForFunction takes an async predicate's promise as true and returns at once. */
const NEVER_WAITS = /\bwaitForFunction\(\s*async\b/;

/** Not fixed here: its waits are being rewritten in a change of their own. Delete this once they are. */
const KNOWN = [join("dev", "projectSwitch.check.mjs")];

const files = ["dev", "scripts"].flatMap((dir) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.[cm]?[jt]s$/.test(f) && !f.includes("node_modules")).map((f) => join(dir, f)));

it("finds an async predicate on the call's line or the next", () => {
  expect("await page.waitForFunction(" + "async () => true)").toMatch(NEVER_WAITS);
  expect("await page.waitForFunction(\n  " + "async (id) => true, id)").toMatch(NEVER_WAITS);
  expect("await page.waitForFunction(() => window.__app.loaded)").not.toMatch(NEVER_WAITS);
});

it("no browser check waits on an async function: import the module in page.evaluate, keep it on window, and wait on that", () => {
  expect(files).toContain(join("dev", "dm.check.mjs"));
  expect(files).toContain(join("scripts", "check-back-nav.mjs"));
  expect(files.filter((f) => !KNOWN.includes(f) && NEVER_WAITS.test(readFileSync(f, "utf8")))).toEqual([]);
});
