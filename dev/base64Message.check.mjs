// Synthetic 3,000-event channel; draw back to the picture so it stays in the drawn window.
// python3 scripts/check-ui.py --timeout 900 -- node dev/base64Message.check.mjs OUT [--sent] [--measure-only]
// --measure-only records the unfixed baseline without requiring image rendering or a speed ratio.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const out = process.argv[2];
assert.ok(out, "an output directory is required");
mkdirSync(out, { recursive: true });
const measureOnly = process.argv.includes("--measure-only");
const sent = process.argv.includes("--sent");
const tag = `${process.env.SHOT_TAG ?? "after"}${sent ? "-sent" : ""}`;
const P = "01SEEDLOCAL";
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  const results = {};
  try {
    for (const large of [false, true]) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(120_000);
      // A real PNG with trailing bytes: both engines must decode it before it is used.
      const tiny = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        canvas.getContext("2d").fillRect(0, 0, 1, 1);
        return canvas.toDataURL("image/png");
      });
      const bytes = Buffer.alloc(2 * 1024 * 1024 / 4 * 3);
      Buffer.from(tiny.split(",")[1], "base64").copy(bytes);
      const picture = `data:image/png;base64,${bytes.toString("base64")}`;
      assert.equal(picture.length, 2 * 1024 * 1024 + "data:image/png;base64,".length);
      const events = [];
      const now = Date.now() - 6 * 86400_000;
      for (let n = 0; n < 1000; n++) {
        const at = now + n * 1000;
        events.push({ type: "sent", id: `s${n}`, at, to: P, label: "Concierge", text: n === 650 && large && sent ? picture : `Question ${n}: what changed?` });
        events.push({ type: "reply", id: `s${n}`, at: at + 1, file: `a${n}.md`, seq: null, is_final: true, text: `**Answer ${n}**\n\nThe change is ready for review.` });
        events.push({ type: "posted", id: `p${n}`, at: at + 2, file: `p${n}.md`, text: n === 650 && large && !sent ? picture : `**Post ${n}**\n\nChecked the change and kept the earlier behavior.` });
      }
      const source = JSON.stringify(events);
      await page.addInitScript(({ key, source, imageRow, reactionRow }) => {
        window.fixtureImage = imageRow;
        window.fixtureReaction = reactionRow;
        let value = source;
        const get = Storage.prototype.getItem, set = Storage.prototype.setItem;
        Storage.prototype.getItem = function (k) { return k === key ? value : get.call(this, k); };
        Storage.prototype.setItem = function (k, v) { if (k === key) value = v; else set.call(this, k, v); };
      }, { key: `yoke-mock-thread-${P}`, source, imageRow: sent ? "s650" : "p650#0", reactionRow: sent ? "p700#0" : "p650#0" });
      await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent&update=none`);
      await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      await page.locator(".thread .msg").first().waitFor({ state: "attached" });
      const imageRow = page.locator(`.thread [data-msg="${sent ? "s650" : "p650#0"}"]`);
      for (let n = 0; !(await imageRow.count()) && n < 40; n++) {
        const before = await page.locator(".thread .msg").count();
        const earlier = page.getByRole("button", { name: /^Show \d+ earlier/ }).first();
        assert.ok(await earlier.count(), "older rows can be drawn");
        await earlier.click();
        await page.waitForFunction((count) => document.querySelectorAll(".thread .msg").length > count, before);
      }
      await imageRow.waitFor({ state: "attached" });
      const drawn = await page.locator(".thread .msg").count();
      assert.ok(drawn > 500, `cache-pressure fixture actually drawn: ${drawn}`);
      const actual = await page.evaluate(async (id) => (await import("/src/chat.ts")).chat.threads.get("01SEEDLOCAL").find(e => e.id === id).text.length, sent ? "s650" : "p650");
      assert.equal(actual, large ? picture.length : events.find(e => e.id === (sent ? "s650" : "p650")).text.length);
      if (large && !measureOnly) {
        const img = imageRow.locator(".message-image img");
        await img.waitFor({ state: "attached" });
        await imageRow.scrollIntoViewIfNeeded();
        await page.waitForFunction(() => {
          const img = document.querySelector(`.thread [data-msg="${window.fixtureImage}"] .message-image img`);
          return img?.complete && img.naturalWidth === 1;
        });
        assert.ok((await imageRow.innerText()).length < 500, "no image bytes in the visible words");
      }
      await page.evaluate(() => {
        window.timeAction = async (run, done) => {
          const start = performance.now();
          run();
          while (!done()) await new Promise(r => setTimeout(r, 0));
          void document.body.offsetHeight;
          await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
          return performance.now() - start;
        };
      });
      const react = async (n) => page.evaluate(async (n) => {
        const row = () => document.querySelector(`.thread [data-msg="${window.fixtureReaction}"]`);
        const menu = row().querySelector(".reaction-add");
        if (!menu.open) menu.querySelector("summary").click();
        while (!menu.querySelector(".reaction-pick")) await new Promise(r => setTimeout(r, 0));
        const picks = menu.querySelectorAll(".reaction-pick");
        if (!picks.length) throw new Error("reaction choices were drawn");
        const before = row().querySelectorAll(".reaction-chip").length;
        return window.timeAction(() => picks[n % picks.length].click(), () => row().querySelectorAll(".reaction-chip").length !== before);
      }, n);
      const thread = async () => {
        // The saved-send case opens the picture's own thread, including its second rendering.
        const ms = await page.evaluate((root) => {
          const button = document.querySelector(`[data-focus-key="thread:01SEEDLOCAL|${root}"]`);
          if (!button) throw new Error("answered thread opener was drawn");
          return window.timeAction(() => button.click(), () => !!document.querySelector(".thread-panel [data-msg]"));
        }, sent ? "s650" : "s700");
        await page.locator('.thread-panel .side-panel-close, .thread-panel button[aria-label^="Close"]').first().click();
        await page.locator(".thread-panel").waitFor({ state: "detached" });
        return ms;
      };
      await react(0);
      await thread();
      const reactions = [], threads = [];
      for (let n = 0; n < 5; n++) {
        reactions.push(await react(n));
        threads.push(await thread());
      }
      results[large ? "large" : "plain"] = { events: events.length, drawn, textBytes: actual, threadRoot: sent ? "s650" : "s700", reaction: median(reactions), thread: median(threads), reactions, threads };
      console.log(`CASE ${tag} ${engine.name()} ${large ? "large" : "plain"} ${JSON.stringify(results[large ? "large" : "plain"])}`);
      if (large && !measureOnly) {
        await imageRow.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${out}/${tag}-${engine.name()}.png` });
        await page.evaluate(async () => {
          const { chat } = await import("/src/chat.ts");
          const app = await import("/src/app.ts");
          chat.threads.set("01SEEDLOCAL", [...chat.threads.get("01SEEDLOCAL"), { type: "posted", id: "bad-image", at: Date.now(), file: "bad-image.md", text: `data:image/png;base64,${"!".repeat(2 * 1024 * 1024)}` }]);
          app.render();
        });
        const bad = page.locator('.thread [data-msg="bad-image#0"] .reply-body');
        await bad.waitFor({ state: "attached" });
        assert.equal(await bad.innerText(), "This image can't be shown.");
      }
      await page.close();
    }
    results.ratios = { reaction: results.large.reaction / results.plain.reaction, thread: results.large.thread / results.plain.thread };
    writeFileSync(`${out}/${tag}-${engine.name()}.json`, JSON.stringify(results, null, 2));
    console.log(`RESULT ${tag} ${engine.name()} ${JSON.stringify(results)}`);
    if (!measureOnly) {
      assert.ok(results.ratios.reaction <= 2, `reaction ratio ${results.ratios.reaction}`);
      assert.ok(results.ratios.thread <= 2, `thread-open ratio ${results.ratios.thread}`);
    }
  } finally {
    await browser.close();
  }
}
