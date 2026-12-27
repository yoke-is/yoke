// python3 scripts/check-ui.py -- node dev/auditFields.check.mjs OUT_DIR
// A task's audit log lists a status change and a priority change, each with who made it and when.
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
  // An agent moves the task back to To do, as `bd update --status` would.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("bead_write", { id: "p", bead: "yoke-7k2.4", write: { kind: "status", status: "open" } }));
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator('[data-bead="yoke-7k2.4"]').first().click();
  const drawer = page.locator(".drawer");
  await drawer.locator(".title-edit").waitFor();
  // The person changes its priority on the task page.
  await drawer.getByRole("button", { name: /^Priority .*change$/ }).click();
  const menu = page.locator(".prio-menu");
  await menu.locator('button[aria-checked="false"]').first().click();
  await menu.waitFor({ state: "hidden" });
  const audit = drawer.locator("details.task-audit");
  await audit.locator("summary").click();
  const rows = audit.locator(".audit-list li");
  await audit.getByText(/^Priority set to P\d/).waitFor();
  const texts = await rows.locator(".text").allTextContents();
  const who = await rows.locator(".who").allTextContents();
  console.log(texts.map((t, i) => `${who[i]} | ${t}`));
  const status = texts.indexOf("Status set to Backlog (was In progress)");
  const priority = texts.findIndex((t) => /^Priority set to P\d( \(was P\d\))?$/.test(t));
  assert.ok(status >= 0 && priority > status, "the status change, then the priority change");
  for (const i of [status, priority]) assert.match(who[i], /^Me \S/, "who made it, then when");
  await audit.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/audit-fields.png` });
  assert.deepEqual(errors, []);
  console.log(`Screenshot: ${out}/audit-fields.png`);
} finally {
  await browser.close();
}
