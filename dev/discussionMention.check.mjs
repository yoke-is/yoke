// python3 scripts/check-ui.py -- node dev/discussionMention.check.mjs OUT_DIR
// @ in a task's discussion, in Chromium and in WebKit (the Mac app's engine): typing it offers the
// project's people and agents, a pick is a pill in the box and stays one once sent, the message goes
// to that agent alone though another has the task, says who has it, and the answer shows under it.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const AGENT = "reviewer";
const check = async (name, engine) => {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?filed&members=3&update=none`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await page.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
    const drawer = page.locator(".drawer");
    const box = drawer.locator(".task-compose .vc-text");
    const shot = (step) => drawer.screenshot({ path: `${out}/${name}-${step}.png` });

    await box.click();
    await page.keyboard.type("Could @");
    const menu = drawer.locator(".mentions");
    await menu.waitFor();
    const groups = await menu.locator(".mention-group-title").allTextContents();
    assert.deepEqual(groups.slice(0, 2), ["People", "Agents"]);
    await shot("1-menu");
    const over = await menu.evaluate((m) => {
      const r = m.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + 12);
      return m.contains(at);
    });
    assert.ok(over, "the menu is drawn over the chat, not cut off by it");

    await page.keyboard.type(AGENT.slice(0, 4));
    await menu.locator('.mention-row[data-kind="agents"]', { hasText: `@${AGENT}` }).waitFor();
    await page.keyboard.press("Enter");
    assert.ok(await menu.isHidden());
    assert.equal(await box.evaluate((b) => b.value), `Could @${AGENT} `, "Enter picked the name and sent nothing");
    await page.keyboard.type("check this?");
    assert.equal(await box.locator(".vc-mark.agent-mention").textContent(), `@${AGENT}`);
    await shot("2-pill-in-box");

    await page.evaluate(() => { window.__yokeTickets.length = 0; });
    await page.keyboard.press("Enter");
    const sent = drawer.locator(".discussion-line.mine", { hasText: "check this?" });
    await sent.locator(".text .agent-pill").waitFor();
    await sent.locator(".discussion-status", { hasText: `Sent to ${AGENT}` }).waitFor();
    await sent.locator(".working", { hasText: `Waiting for ${AGENT}` }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__yokeTickets.map((t) => t.cook)), [AGENT], "to that agent alone, not the one that has the task");
    await shot("3-sent");
    await sent.locator(".discussion-status", { hasText: `Picked up by ${AGENT}` }).waitFor({ timeout: 15_000 });
    await shot("4-picked-up");
    await sent.locator(".discussion-status", { hasText: `Answered by ${AGENT}` }).waitFor({ timeout: 15_000 });
    assert.equal(await sent.locator(".working").count(), 0);
    const answer = sent.locator("xpath=following-sibling::li[1]");
    assert.ok(await answer.evaluate((li) => li.classList.contains("reply")));
    assert.equal(await answer.locator(".who b").textContent(), AGENT);
    assert.equal(await sent.locator(".text .agent-pill").count(), 1, "still a pill after the redraws");
    const seen = await answer.evaluate((li) => {
      const chat = li.closest(".task-chat").getBoundingClientRect();
      const r = li.getBoundingClientRect();
      return r.bottom <= chat.bottom + 1 && r.bottom > chat.top;
    });
    assert.ok(seen, "the answer is in view without scrolling");
    await shot("5-answered");

    // An invited Collaborator's pick keeps its agent when words are put ahead of it.
    const guest = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    guest.on("pageerror", (error) => errors.push(error.message));
    await guest.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&filed&silent=1&update=none`);
    await guest.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await guest.locator('.view-toggle button[aria-label^="Build"]').click();
    await guest.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
    const guestBox = guest.locator(".drawer .task-compose .vc-text");
    await guestBox.click();
    await guest.keyboard.type(`@${AGENT.slice(0, 4)}`);
    await guest.locator('.drawer .mention-row[data-kind="agents"]', { hasText: `@${AGENT}` }).waitFor();
    await guest.keyboard.press("Enter");
    await guest.keyboard.type("look?");
    await guestBox.evaluate((b) => b.setSelectionRange(0, 0));
    await guest.keyboard.type("Could ");
    assert.equal(await guestBox.evaluate((b) => b.value), `Could @${AGENT} look?`);
    await guest.evaluate(() => { window.__yokeTickets.length = 0; });
    await guest.keyboard.press("Enter");
    await guest.locator(".drawer .discussion-line.mine", { hasText: "look?" }).locator(".discussion-status", { hasText: `Sent to ${AGENT}` }).waitFor();
    assert.deepEqual(await guest.evaluate(() => window.__yokeTickets.map((t) => t.cook)), [AGENT]);
    await guest.locator(".drawer").screenshot({ path: `${out}/${name}-6-guest.png` });
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
};
await Promise.all([check("chromium", chromium), check("webkit", webkit)]);
console.log(`Screenshots in ${out}`);
