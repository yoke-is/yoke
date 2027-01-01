// python3 scripts/check-ui.py -- node dev/usage.check.mjs SCREENSHOTS
// Anonymous usage: the one-time note, the switch in Settings, and what the window tells the Mac.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit } from "playwright-core";
import { openSettings } from "./settings.mjs";

const [output] = process.argv.slice(2);
assert.ok(output && process.env.YOKE_MOCK_URL);
await mkdir(output, { recursive: true });

for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const open = async (usage, width = 1180, first) => {
      const page = await (await browser.newContext({ viewport: { width, height: 820 } })).newPage();
      page.on("pageerror", (e) => assert.fail(e.message));
      if (first) await page.addInitScript(first);
      const url = new URL(process.env.YOKE_MOCK_URL);
      url.search = `silent=1&update=none&kwmode=off${usage ? `&usage=${usage}` : ""}`;
      await page.goto(url.href);
      await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      return page;
    };
    const told = (page, cmd) => page.evaluate((c) => globalThis.__usageCalls.filter((x) => x.cmd === c), cmd);
    for (const width of [1180, 760]) {
      const page = await open("ask", width);
      const note = page.getByRole("dialog", { name: "Anonymous usage" });
      await note.waitFor();
      await page.screenshot({ path: join(output, `${name}-note-${width}.png`) });
      const box = await note.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.y + box.height <= 820, "the whole note is on screen");
      await page.waitForFunction(() => globalThis.__usageCalls.some((c) => c.cmd === "usage_noted"));
      const [off, ok] = [await note.getByRole("button", { name: "Turn off" }).boundingBox(), await note.getByRole("button", { name: "OK" }).boundingBox()];
      assert.ok(off.height === ok.height && off.y === ok.y, "Turn off is as easy to press as OK");
      await note.getByRole("button", { name: "OK" }).click();
      await note.waitFor({ state: "detached" });
      await openSettings(page);
      const section = page.locator("section.usage-settings");
      await section.scrollIntoViewIfNeeded();
      assert.equal(await section.getByRole("checkbox").isChecked(), true);
      assert.deepEqual((await told(page, "usage_count")).map((c) => c.feature), ["chat", "settings"]);
      await section.getByRole("checkbox").focus();
      await page.keyboard.press("Space");
      await section.getByText("Saved. Yoke stopped, and deleted everything not sent yet.").waitFor();
      assert.ok(await section.getByRole("checkbox").evaluate((e) => e === document.activeElement), "the keyboard stays on the switch");
      await section.screenshot({ path: join(output, `${name}-settings-${width}.png`) });
    }
    // Right after an update, one notice at a time: What's new, the autonomy card, then this note.
    const updated = await open("ask&updated=slow");
    const cards = updated.locator(".autonomy-review, .usage-note");
    await updated.locator(".whats-new").waitFor();
    const quiet = async (when) => assert.deepEqual([await told(updated, "usage_noted"), await told(updated, "usage_day"), await told(updated, "usage_count")], [[], [], []], `the note was never up ${when}`);
    await quiet("before What's new");
    await updated.locator(".whats-new .dialog-x").click();
    await updated.locator(".autonomy-review").waitFor();
    assert.equal(await cards.count(), 1, "the note waits for the autonomy card");
    await quiet("before the autonomy card");
    await updated.locator(".autonomy-review .dialog-x").click();
    await updated.locator(".usage-note").waitFor();
    assert.equal(await cards.count(), 1);
    // Drawn under a dialog, or with a card over a single line of it, the note isn't seen until that is gone.
    const dialog = () => addEventListener("DOMContentLoaded", () => {
      const d = document.createElement("dialog");
      d.id = "over";
      document.body.append(d);
      d.showModal();
    });
    // Placed as soon as the note is drawn, a quarter of the way down its longest paragraph.
    const card = () => addEventListener("DOMContentLoaded", () => new MutationObserver((_, seen) => {
      const boxes = [...document.querySelectorAll(".usage-note p")].map((p) => p.getBoundingClientRect());
      if (!boxes.length) return;
      seen.disconnect();
      const box = boxes.reduce((a, b) => (b.height > a.height ? b : a));
      const d = document.createElement("div");
      d.id = "over";
      d.style.cssText = `position:fixed;left:${box.left + 60}px;width:60px;height:14px;top:${box.top + box.height / 4}px;z-index:50;background:#fff`;
      document.body.append(d);
    }).observe(document.body, { childList: true, subtree: true }));
    // Presses go through a toast, so it isn't what the page says is there.
    const toast = () => addEventListener("DOMContentLoaded", () => {
      const d = document.createElement("div");
      d.id = "over";
      d.className = "toast";
      d.style.cssText = "left:auto;right:0;transform:none;top:120px";
      d.textContent = "Copied.";
      document.body.append(d);
    });
    for (const [what, over] of Object.entries({ dialog, card, toast })) {
      const under = await open("ask", 1180, over);
      await under.locator(".usage-note").waitFor();
      await under.locator("#over").waitFor({ state: "attached" });
      await under.waitForTimeout(2500);
      assert.deepEqual(await told(under, "usage_noted"), [], `a note under a ${what} isn't seen`);
      await under.evaluate(() => document.getElementById("over").remove());
      await under.waitForFunction(() => globalThis.__usageCalls.some((c) => c.cmd === "usage_noted"));
    }
    // A "Turn off" that couldn't be saved stays on screen with its reason.
    const stuck = await open("stuck");
    const turnOff = stuck.locator(".usage-note").getByRole("button", { name: "Turn off" });
    await turnOff.focus();
    await stuck.keyboard.press("Enter");
    await stuck.locator('.usage-note [role="alert"]').waitFor();
    assert.ok(await turnOff.evaluate((e) => e === document.activeElement), "the keyboard stays on Turn off");
    await stuck.screenshot({ path: join(output, `${name}-note-stuck.png`) });
    await stuck.locator(".usage-note .dialog-x").click();
    await stuck.locator(".usage-note").waitFor({ state: "detached" });
    assert.deepEqual((await told(stuck, "usage_set")).map((c) => c.on), [false]);
    // A Mac that only joined someone else's project has no Settings: its switch is in the person menu.
    const focused = (page) => page.evaluate(() => document.activeElement?.getAttribute("name"));
    for (const width of [1180, 760]) {
      const guest = await open("ask&mode=guest", width);
      await guest.locator(".usage-note").getByText("in the menu at the bottom of the sidebar, under Anonymous usage").waitFor();
      await guest.locator(".usage-note").getByRole("button", { name: "OK" }).click();
      const more = guest.locator(".account button.account-row, .account .account-more").first();
      await more.click();
      await guest.getByRole("menuitem", { name: "Anonymous usage" }).click();
      const dialog = guest.getByRole("dialog", { name: "Anonymous usage" });
      assert.equal(await dialog.getByRole("checkbox").isChecked(), true);
      await guest.screenshot({ path: join(output, `${name}-guest-${width}.png`) });
      await guest.waitForTimeout(300);
      assert.equal(await focused(guest), "anonymous_usage", "the keyboard is on the switch");
      await guest.keyboard.press("Space");
      await dialog.getByText("Saved. Yoke stopped").waitFor();
      // Even with the keyboard on nothing, Escape closes this and not the page behind it.
      await guest.evaluate(async () => (await import("/src/app.ts")).setMode({ kind: "add" }));
      await guest.evaluate(() => document.activeElement?.blur());
      await guest.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.equal(await guest.evaluate(async () => (await import("/src/app.ts")).state.mode.kind), "add", "the page behind stays");
      assert.deepEqual((await told(guest, "usage_set")).map((c) => c.on), [true, false]);
      // Closed after the window drew again, the keyboard is on the account row as it is now.
      const account = ".account button.account-row, .account .account-more";
      await guest.locator(account).first().focus();
      await guest.keyboard.press("Enter");
      await guest.getByRole("menuitem", { name: "Anonymous usage" }).focus();
      await guest.keyboard.press("Enter");
      await dialog.waitFor();
      for (let i = 0; i < 4; i++) {
        await guest.keyboard.press("Tab");
        assert.ok(await guest.evaluate(() => !!document.activeElement?.closest("dialog.usage-dialog")), "Tab stays in the dialog");
      }
      await guest.evaluate((at) => (document.querySelector(at).dataset.before = "1"), account);
      await guest.evaluate(async () => (await import("/src/app.ts")).render());
      assert.equal(await guest.locator(account).first().getAttribute("data-before"), null, "the redraw replaced the row");
      await dialog.locator(".dialog-x").focus();
      await guest.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      assert.ok(await guest.locator(account).first().evaluate((e) => e === document.activeElement), "the keyboard is on the account row");
      await guest.screenshot({ path: join(output, `${name}-guest-closed-${width}.png`) });
    }
    const none = await open("");
    await openSettings(none);
    await none.getByRole("heading", { name: "What leaves the Mac" }).waitFor();
    assert.equal(await none.locator("section.usage-settings, .usage-note").count(), 0);
  } finally {
    await browser.close();
  }
}
console.log("usage: OK");
