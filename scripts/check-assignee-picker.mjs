// Headless check of the task drawer's assignee picker in the dev mock.
// Usage: python3 scripts/check-ui.py -- node scripts/check-assignee-picker.mjs OUT_DIR
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
if (!process.env.YOKE_MOCK_URL || !process.argv[2]) throw Error("Set YOKE_MOCK_URL and pass a screenshot folder");
const out = process.argv[2];
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?relay=up&signedin=1&silent=1&update=none`);
  await page.locator('.build-views button[aria-label^="Board"]').click();
  await page.locator(".board .card", { hasText: "Mock data for the board" }).first().click();
  const drawer = page.locator(".drawer");
  const pick = drawer.getByRole("combobox", { name: "Responsible", exact: true });
  const suggestions = drawer.getByRole("listbox", { name: "Responsible suggestions" });
  const invite = suggestions.getByRole("option", { name: "+ Invite people", exact: true });
  await drawer.locator(".accountable-label").waitFor({ timeout: 15000 });
  // The task's agent shows as a pill: its x unassigns it and brings back the box.
  await drawer.locator(".assignee-label .arci-remove").click();
  await page.getByText("No one is assigned now.").waitFor();
  await pick.click();
  await invite.waitFor({ timeout: 15000 });
  const options = await suggestions.getByRole("option").locator(".task-people-name").allTextContents();
  console.log(JSON.stringify({ options }));
  assert.ok(options.includes("+ Invite people"), "one person: the picker offers + Invite people");
  await drawer.screenshot({ path: `${out}/1-assignee-choices.png` });
  await invite.click();
  const share = page.locator('[role="dialog"][aria-label^="Share the "]');
  await share.waitFor();
  const assignee = drawer.locator(".assignee-label:not(.accountable-label) .task-people-picker .arci-person");
  assert.equal(await assignee.count(), 0, "the invite leaves the task unassigned");
  await page.screenshot({ path: `${out}/2-invite.png` });
  await page.keyboard.press("Escape");
  await share.waitFor({ state: "detached" });
  await pick.click();
  await suggestions.getByRole("option", { name: "Me", exact: true }).click();
  await page.getByText("Assigned to Me.").waitFor();
  assert.equal(await assignee.textContent(), "Me");
  // Once someone has it, the box goes until their x removes them.
  assert.equal(await pick.count(), 0);
  await page.screenshot({ path: `${out}/3-assigned.png` });
} finally {
  await browser.close();
}
