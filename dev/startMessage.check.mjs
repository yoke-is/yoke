// Someone new starts a message in a channel: one click on its name puts the caret in the message
// box, which says where the words go, also when a thread was open. Adding a channel says so in words.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const out = process.argv[2];
const ID = "01SEEDLOCAL";
const at = Date.now() - 600_000;
const root = { type: "sent", id: "a", at, to: ID, label: "AD", text: "Which logo should we use?" };
const answer = { type: "reply", id: "a", at: at + 60_000, file: "a.md", seq: null, is_final: true, text: "The yellow one: it reads well on both themes." };
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const [size, viewport] of [["wide", { width: 1280, height: 800 }], ["narrow", { width: 820, height: 700 }]]) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, [root, answer]]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    const panel = page.getByRole("navigation", { name: "Channels" });
    const box = page.locator(".composer-wrap .vc-text");
    const says = () => box.evaluate((e) => e.placeholder);
    await panel.locator(".channel-row").first().waitFor();
    if (out) await page.screenshot({ path: `${out}/start-message-${size}.png` });

    const add = panel.getByRole("button", { name: "New channel", exact: true });
    assert.equal((await add.innerText()).replace(/\s+/g, " ").trim(), "+ New channel", "the + says what it adds");
    // Measured in one step: a redraw replaces the column.
    assert.ok(await page.evaluate(() => { const b = document.querySelector(".channel-add"); return b.scrollWidth <= b.clientWidth && b.getBoundingClientRect().right <= b.closest(".channels").getBoundingClientRect().right; }), "its words fit the column");

    // A thread open beside the chat has the message box; a click on General takes it back.
    await page.locator(".thread .thread-bar").first().click();
    await page.locator(".thread-panel").waitFor();
    await page.waitForFunction(() => / in this thread…/.test(document.querySelector(".composer-wrap .vc-text")?.placeholder ?? ""));
    if (out) await page.screenshot({ path: `${out}/start-message-thread-${size}.png` });
    await panel.locator(".channel-row", { hasText: "General" }).click();
    await page.locator(".thread-panel").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement === document.querySelector(".composer-wrap .vc-text"));
    assert.match(await says(), /^Message .+ in #General — /);
    if (out) await page.screenshot({ path: `${out}/start-message-clicked-${size}.png` });

    const words = "Where do I find the launch plan?";
    await page.keyboard.type(words);
    await page.keyboard.press("Enter");
    await page.locator(".thread .msg", { hasText: words }).first().waitFor();
    if (size === "narrow") {
      // With the terminal open the column is one line, where the button is only as wide as its words.
      await page.locator(".composer-wrap").getByRole("button", { name: /terminal/i }).first().click();
      await page.locator("main.chat.narrow > .term-drawer").waitFor();
      const { width } = await add.boundingBox();
      assert.ok(width < 150, `New channel takes ${width}px of the line`);
      await add.click();
      await panel.getByRole("textbox", { name: "Channel name" }).waitFor();
      if (out) await page.screenshot({ path: `${out}/start-message-terminal.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log("ok start a message");
