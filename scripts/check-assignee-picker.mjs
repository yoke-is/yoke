// Headless check of the task drawer's assignee picker in the dev mock.
// Usage: python3 scripts/check-ui.py -- node scripts/check-assignee-picker.mjs OUT_DIR
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error("Set YOKE_MOCK_URL and pass a screenshot folder");
const out = process.argv[2];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&silent=1&update=none`);
  await page.locator('.build-views button[aria-label^="Board"]').click();
  await page.locator(".board .card", { hasText: "Mock data for the board" }).first().click();
  const pick = page.locator(".drawer select.assignee-pick");
  await pick.waitFor({ timeout: 15000 });
  await page.waitForFunction(() => [...document.querySelectorAll(".drawer select.assignee-pick option")].some((o) => o.textContent === "+ Invite people"), null, { timeout: 15000 });
  const options = await pick.locator("option").allTextContents();
  console.log(JSON.stringify({ options }));
  assert.ok(options.includes("+ Invite people"), "one person: the picker offers + Invite people");
  // Draw the options as a list so the screenshot shows them (a closed select shows one).
  await pick.evaluate((s) => { s.size = s.options.length; });
  await page.locator(".drawer .task-assignee").screenshot({ path: `${out}/1-assignee-choices.png` });
  await pick.evaluate((s) => { s.size = 0; });
  await pick.selectOption({ label: "Me" });
  await page.getByText("Assigned to Me.").waitFor();
  await page.screenshot({ path: `${out}/2-assigned.png` });
  await pick.selectOption({ label: "+ Invite people" });
  await page.locator('[role="dialog"][aria-label="Share this Project"]').waitFor();
  assert.equal(await pick.inputValue(), "Me", "the invite leaves the assignee as it was");
  await page.screenshot({ path: `${out}/3-invite.png` });
} finally {
  await browser.close();
}
