// python3 scripts/check-ui.py -- node dev/taskDiscussion.check.mjs OUT_DIR
// A task's panel has the same discussion as an epic's, in place of a Comments list: its comments
// and the chat's messages about it in one list, a post there goes to the project chat about the
// task, and the audit log stays its own section.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : "";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?filed&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
  const drawer = page.locator(".drawer");
  const section = drawer.locator(".card-discussion");
  await section.waitFor();
  await section.locator(".discussion-line.card-comment").first().waitFor();
  assert.equal(await drawer.locator('[data-task-section="comments"], .mentions-toggle, .mentions-none').count(), 0, "no Comments list or mentions beside it");
  assert.equal(await drawer.locator(".task-audit").count(), 1, "the audit log stays");
  assert.match(await section.locator(".discussion-line.card-comment .text").first().textContent(), /Filed from the Yoke chat/);
  assert.ok(await section.locator(".discussion-line:not(.card-comment) .msg-pill").count() >= 1, "the chat's message about it is there with its pill");
  await section.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/task-discussion${tag}.png` });

  const before = await section.locator(".discussion-line").count();
  const box = section.locator(".discussion-box textarea");
  assert.equal(await box.getAttribute("placeholder"), "Message about this task…");
  await box.fill("Is the mock data ready for review?");
  await section.locator(".discussion-box button.post").click();
  await section.locator(".discussion-line").nth(before).waitFor({ timeout: 30_000 });
  assert.equal(await box.inputValue(), "");
  assert.match(await section.locator(".discussion-line").nth(before).locator(".text").textContent(), /mock data ready/);
  await section.locator(".discussion-line.reply").last().waitFor({ timeout: 30_000 });
  console.log(await section.locator("h3").textContent(), await section.locator(".discussion-line .who b").allTextContents());
  await section.scrollIntoViewIfNeeded();
  await drawer.screenshot({ path: `${out}/task-discussion-posted${tag}.png` });

  await page.locator('.view-toggle button[aria-label="Discuss"]').click();
  const sentMsg = page.locator(".msg.me").filter({ hasText: "mock data ready" }).last();
  await sentMsg.waitFor();
  assert.match(await sentMsg.textContent(), /re: task-7k2\.7/);
  await sentMsg.screenshot({ path: `${out}/task-discussion-chat${tag}.png` });

  // An epic's panel looks the same.
  await page.locator('.view-toggle button[aria-label^="Build"]').click();
  await page.locator('.epic-card[data-epic="yoke-7k2"]').click();
  await drawer.locator(".card-discussion.epic-discussion").waitFor();
  // The epic's panel may be redrawn while scrollIntoViewIfNeeded or its own screenshot waits for it to hold still.
  await drawer.locator(".card-discussion").evaluate((el) => el.scrollIntoView({ block: "nearest" }));
  await page.screenshot({ path: `${out}/epic-discussion${tag}.png`, clip: await drawer.boundingBox() });
  assert.deepEqual(errors, []);
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
