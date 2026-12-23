// python3 scripts/check-ui.py -- node dev/epicDiscussion.check.mjs OUT_DIR
// An epic's panel has its own discussion: a post there goes to the project chat about the epic,
// shows in the panel with its reply, and shows in the chat with the epic's pill.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
  const drawer = page.locator(".drawer");
  const section = drawer.locator(".epic-discussion");
  await section.waitFor();
  const before = await section.locator(".discussion-line").count();
  const box = section.locator(".discussion-box textarea");
  await box.fill("What should we build first for the voice composer?");
  await section.locator(".discussion-box button.post").click();
  await section.locator(".discussion-line").nth(before).waitFor({ timeout: 30_000 });
  assert.equal(await box.inputValue(), "");
  const mine = section.locator(".discussion-line").nth(before);
  assert.match(await mine.locator(".text").textContent(), /What should we build first/);
  // The mock Concierge answers; its reply joins the discussion under the message.
  await section.locator(".discussion-line.reply").last().waitFor({ timeout: 30_000 });
  const heading = await section.locator("h3").textContent();
  console.log(heading, await section.locator(".discussion-line .who b").allTextContents());
  await section.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/epic-discussion.png` });
  // In the project chat, the post carries the epic's pill.
  await page.locator('.view-toggle button[aria-label="Discuss"]').click();
  const sentMsg = page.locator(".msg.me").filter({ hasText: "What should we build first" }).last();
  await sentMsg.waitFor();
  assert.match(await sentMsg.textContent(), /re: epic-7k2/);
  assert.ok((await sentMsg.locator(".bead-chip, .task-id-pill, [data-bead]").count()) >= 1);
  await sentMsg.screenshot({ path: `${out}/epic-discussion-chat.png` });
  assert.deepEqual(errors, []);
  console.log(`Screenshot: ${out}/epic-discussion.png`);
} finally {
  await browser.close();
}
