// The Inbox with a request from an invited person waiting for Approve, and Share's held rows.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
const base = process.env.YOKE_MOCK_URL;
const out = process.env.SHOTS ?? ".";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await page.goto(`${base}?members=3&held=1&relay=up`);
  await page.waitForSelector("html[data-mock-ready]");
  await page.locator(".side button", { hasText: "Inbox" }).first().click();
  const section = page.getByRole("region", { name: "Requests to your agents" });
  await section.waitFor();
  const rows = section.locator(".inbox-request");
  await rows.first().waitFor();
  await page.evaluate(async () => {
    const app = await import('/src/app.ts');
    const { heldRequests } = await import('/src/room.ts');
    const first = heldRequests(app.state.projects)[0];
    first.held.context = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'earlier', source: 'message|earlier', from: 'AD', text: 'Earlier discussion.\n'.repeat(150), thread: true })}\n[End quoted Yoke message]`;
    app.render();
  });
  const context = rows.first().locator('.thread-context');
  await context.waitFor();
  assert.match(await context.innerText(), /Approving also gives the agent earlier messages/);
  assert.ok(!await context.innerText().then(s => s.includes('"thread"')));
  const size = await context.evaluate(el => ({ height: el.clientHeight, all: el.scrollHeight, max: parseFloat(getComputedStyle(el).fontSize) * 12 }));
  assert.ok(size.all > size.height && size.height <= size.max + 1, 'the quote scrolls without burying Approve');
  console.log("rows:", await rows.allInnerTexts());
  await page.screenshot({ path: `${out}/inbox-requests.png` });
  await rows.first().getByRole("button", { name: "Approve" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".inbox-request").length === 1);
  console.log("after Approve:", await section.locator(".inbox-request").allInnerTexts());
  await page.screenshot({ path: `${out}/inbox-requests-after.png` });
} finally {
  await browser.close();
}
