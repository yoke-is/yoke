// python3 scripts/check-ui.py -- node dev/auditLabels.check.mjs OUT_DIR
// A task's audit log lists a claim and label changes, each with who made it and when.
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
  // The mock agent claimed its task and added needs-you with its own bd calls. Moving the task
  // back to Backlog takes needs-you off, as the Board does with bd update --remove-label.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("bead_write", { id: "p", bead: "yoke-7k2.7", write: { kind: "status", status: "open" } }));
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator('[data-bead="yoke-7k2.7"]').first().click();
  const drawer = page.locator(".drawer");
  await drawer.locator(".title-edit").waitFor();
  const audit = drawer.locator("details.task-audit");
  await audit.locator("summary").click();
  await audit.getByText("Label needs-you removed").waitFor();
  const rows = audit.locator(".audit-list li");
  const texts = await rows.locator(".text").allTextContents();
  const who = await rows.locator(".who").allTextContents();
  console.log(texts.map((t, i) => `${who[i]} | ${t}`));
  const claim = texts.indexOf("Claimed by mock: In progress");
  const added = texts.indexOf("Label needs-you added");
  const removed = texts.indexOf("Label needs-you removed");
  assert.ok(claim >= 0 && added > claim && removed > added, "the claim, the label added, then taken off");
  for (const i of [claim, added]) assert.match(who[i], /^mock \S/, "the agent, then when");
  assert.match(who[removed], /^Me \S/, "the person, then when");
  await audit.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/audit-labels.png` });
  assert.deepEqual(errors, []);
  console.log(`Screenshot: ${out}/audit-labels.png`);
} finally {
  await browser.close();
}
