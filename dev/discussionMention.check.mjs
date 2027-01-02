// python3 scripts/check-ui.py -- node dev/discussionMention.check.mjs OUT_DIR
// @ in a task's discussion, in Chromium and in WebKit (the Mac app's engine): typing it offers the
// project's people and agents, a pick is a pill in the box and stays one once sent, the message goes
// to that agent alone though another has the task, says who has it, and the answer shows under it. A
// person's whole name there is the person, and never goes to an agent with their first name.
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

    await page.evaluate(() => { window.__yokeTickets.length = 0; window.__yokeHoldAnswers = true; });
    await page.keyboard.press("Enter");
    const sent = drawer.locator(".discussion-line.mine", { hasText: "check this?" });
    await sent.locator(".text .agent-pill").waitFor();
    await sent.locator(".discussion-status", { hasText: `Sent to ${AGENT}` }).waitFor();
    await sent.locator(".working", { hasText: `Waiting for ${AGENT}` }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__yokeTickets.map((t) => t.cook)), [AGENT], "to that agent alone, not the one that has the task");
    await shot("3-sent");
    await sent.locator(".discussion-status", { hasText: `Picked up by ${AGENT}` }).waitFor({ timeout: 15_000 });
    await shot("4-picked-up");
    await page.evaluate(() => { window.__yokeHoldAnswers = false; });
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

    // An Owner's own agent, on a task another agent has: it alone is asked, or the words stay in the
    // box with what to do. Never the agent that has the task.
    for (const [who, query] of [["host", "members=3&owneragent=1"], ["guest", "mode=guest&access=collaborator&guestowneragent=1"]]) {
      const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      p.on("pageerror", (error) => errors.push(error.message));
      await p.goto(`${process.env.YOKE_MOCK_URL}?${query}&relay=up&filed&silent=1&update=none`);
      await p.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      await p.locator('.view-toggle button[aria-label^="Build"]').click();
      await p.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
      const words = p.locator(".drawer .task-compose .vc-text");
      // WebKit types a space at the end of the box as a no-break one.
      const asked = () => p.evaluate(() => window.mockOwnerAgentCalls.map((c) => [c[0], c[2], c[3].replace(/task-\S+/, "task").replaceAll("\u00a0", " ")]));
      await p.evaluate(() => { window.__yokeTickets.length = 0; });
      await words.click();
      await p.keyboard.type("@fin");
      await p.locator(".drawer .mention-row", { hasText: "@finch" }).waitFor();
      await p.keyboard.press("Enter");
      await p.keyboard.type("check this?");
      await p.keyboard.press("Enter");
      await p.waitForFunction(() => window.mockOwnerAgentCalls.length === 1);
      assert.deepEqual(await asked(), [["ask", "finch", "re: task @finch check this?"]]);
      await words.click();
      await p.keyboard.type("Could @finch check this?");
      assert.equal(await words.locator(".vc-mark.agent-mention").textContent(), "@finch");
      await p.keyboard.press("Enter");
      if (who === "host") {
        await p.waitForFunction(() => window.mockOwnerAgentCalls.length === 2);
        assert.deepEqual((await asked())[1], ["ask", "finch", "re: task Could @finch check this?"]);
      } else {
        await p.locator(".drawer").getByText("To ask @finch, start your message with its name.").first().waitFor();
        assert.equal(await words.evaluate((b) => b.value.replaceAll("\u00a0", " ")), "Could @finch check this?");
        assert.equal((await asked()).length, 1);
      }
      assert.deepEqual(await p.evaluate(() => window.__yokeTickets.map((t) => t.cook)), [], "nothing to the agent that has the task");
      await p.locator(".drawer").screenshot({ path: `${out}/${name}-7-owner-agent-${who}.png` });
      await p.close();
    }

    // A person called Reviewer Lee: their whole name is one pill and reaches no reviewer. Words that open
    // with it are for them; further in, the agent that has the task still has the message.
    const lee = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 })).newPage();
    lee.on("pageerror", (error) => errors.push(error.message));
    await lee.goto(`${process.env.YOKE_MOCK_URL}?members=3&person=Reviewer+Lee&relay=up&filed&silent=1&update=none`);
    await lee.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await lee.locator('.view-toggle button[aria-label^="Build"]').click();
    await lee.locator(".board .card:not(.epic-card)", { hasText: "Mock data for the board" }).first().click();
    const leeBox = lee.locator(".drawer .task-compose .vc-text");
    for (const [words, to] of [["@Reviewer Lee can you look?", null], ["Could @Reviewer Lee look?", "mock"]]) {
      await leeBox.click();
      await lee.keyboard.type(words);
      await lee.evaluate(() => { window.__yokeTickets.length = 0; });
      assert.deepEqual((await leeBox.locator(".vc-mark").allTextContents()).map((t) => t.replaceAll("\u00a0", " ")), ["@Reviewer Lee"]);
      assert.equal(await leeBox.locator(".vc-mark.agent-mention").count(), 0);
      if (!to) await lee.locator(".drawer").screenshot({ path: `${out}/${name}-8-whole-name-draft.png` });
      await lee.keyboard.press("Enter");
      const line = lee.locator(".drawer .discussion-line.mine", { has: lee.locator(".person-mention", { hasText: "Reviewer Lee" }) }).last();
      await line.locator(".discussion-status", { hasText: `Sent to ${to ?? "AD"}` }).waitFor();
      assert.deepEqual(await lee.evaluate(() => window.__yokeTickets.map((t) => t.cook ?? null)), [to]);
    }
    await lee.locator(".drawer").screenshot({ path: `${out}/${name}-9-whole-name-sent.png` });
    await lee.close();
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
};
await Promise.all([check("chromium", chromium), check("webkit", webkit)]);
console.log(`Screenshots in ${out}`);
