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
  const drawer = page.locator(".drawer");
  const pick = drawer.getByRole("combobox", { name: "Responsible", exact: true });
  const suggestions = drawer.getByRole("listbox", { name: "Responsible suggestions" });
  const invite = suggestions.getByRole("option", { name: "+ Invite people", exact: true });
  await drawer.locator(".accountable-label").waitFor({ timeout: 15000 });
  await pick.click();
  await invite.waitFor({ timeout: 15000 });
  const options = await suggestions.getByRole("option").allTextContents();
  console.log(JSON.stringify({ options }));
  assert.ok(options.includes("+ Invite people"), "one person: the picker offers + Invite people");
  await drawer.screenshot({ path: `${out}/1-assignee-choices.png` });
  await suggestions.getByRole("option", { name: "Me", exact: true }).click();
  await page.getByText("Assigned to Me.").waitFor();
  await page.screenshot({ path: `${out}/2-assigned.png` });
  await pick.click();
  await invite.click();
  await page.locator('[role="dialog"][aria-label^="Share the "]').waitFor();
  const assignee = drawer.locator(".assignee-label:not(.accountable-label) .task-people-picker .arci-person");
  assert.equal(await assignee.textContent(), "Me", "the invite leaves the assignee as it was");
  await page.screenshot({ path: `${out}/3-invite.png` });
} finally {
  await browser.close();
}
