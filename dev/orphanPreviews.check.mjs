// python3 scripts/check-ui.py -- node dev/orphanPreviews.check.mjs
// Settings lists a preview a removed project left up, only after Check, and Take down removes it.
import { chromium } from "playwright-core";
import { mkdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = process.env.YOKE_SCREENSHOTS ?? join(tmpdir(), "yoke-orphan-previews");
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  await page.goto(process.env.YOKE_MOCK_URL + "?orphans=1");
  await page.waitForSelector("html[data-mock-ready]");
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Settings opens from the account's "Settings and updates" menu.
  await page.getByRole("button", { name: "Settings and updates" }).click();
  await page.getByRole("menuitem", { name: /^Settings/ }).first().click();
  const section = page.locator(".orphan-previews");
  await section.waitFor();
  assert.equal(await section.locator("li").count(), 0, "nothing is read before Check");
  await section.getByRole("button", { name: "Check" }).click();
  await section.locator("li").waitFor();
  await section.scrollIntoViewIfNeeded();
  await section.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-orphans.png` });
  await section.getByRole("button", { name: /^Take down / }).click();
  await section.locator("li").waitFor({ state: "detached" });
  await section.getByRole("button", { name: "Check again" }).click();
  await section.getByText("None: every preview this Mac deployed that is up belongs to a project in Yoke.").waitFor();
  await section.screenshot({ path: `${out}/${process.env.SHOT_TAG ?? "after"}-orphans-none.png` });
  assert.deepEqual(errors, []);
  console.log("orphan previews check passed:", out);
} finally { await browser.close(); }
