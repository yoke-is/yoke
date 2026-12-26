// python3 scripts/check-ui.py -- node dev/auditCreated.check.mjs OUT_DIR
// An epic's audit log opens with how it was made and the message that asked for it, then a later change.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&silent=1`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
  const drawer = page.locator(".drawer");
  await drawer.locator(".title-edit").waitFor();
  // The x on who is Accountable opens the box to pick another.
  await drawer.locator(".accountable-label .arci-remove").click();
  const pick = drawer.locator("input.accountable-pick");
  await pick.click();
  await drawer.locator('.task-people-picker [role="option"]').first().click();
  const audit = drawer.locator("details.task-audit");
  await audit.locator("summary").click();
  const rows = audit.locator(".audit-list li");
  await rows.nth(1).waitFor();
  const texts = await rows.locator(".text").allTextContents();
  console.log(texts);
  assert.equal(texts[0], "Epic created from msg-BGMYF47");
  assert.equal(await rows.first().locator(".who b").textContent(), "sous");
  assert.equal(await rows.first().locator(".msg-pill").count(), 1);
  assert.match(texts[1], /Accountable/);
  await page.getByText("is Accountable now.").waitFor({ state: "hidden", timeout: 30_000 });
  await audit.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/audit-created.png` });
  assert.deepEqual(errors, []);
  console.log(`Screenshot: ${out}/audit-created.png`);
} finally {
  await browser.close();
}
