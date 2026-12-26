// python3 scripts/check-ui.py --timeout 300 -- node dev/threadBeside.check.mjs [OUT_DIR]
// A click on a message's own area opens its thread beside the chat, which stays readable, for a host
// and an invited person, in Chromium and WebKit. What a message holds that is pressed itself, a
// drag and selected words open nothing. In a narrow window the thread is laid over the chat.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const ID = '01SEEDLOCAL';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const at = Date.now() - 3_600_000;
const filler = Array.from({ length: 24 }, (_, i) => ({ type: 'posted', id: `f${i}`, at: at + i * 1000, file: `f${i}.md`, text: `Update ${i}. The nightly run finished and every check passed, so the build that went out this morning is the one people have now.` }));
const events = [
  ...filler,
  { type: 'posted', id: 'links', at: at + 100_000, file: 'l.md', text: `Read [the notes](https://example.com/notes) first.\n\n![A chart](data:image/png;base64,${PNG})` },
  { type: 'sent', id: 'ask', at: at + 110_000, to: ID, label: 'Concierge', text: 'Can we ship the new pricing page this week, and is there anything left to write for it?' },
  { type: 'reply', id: 'ask', at: at + 120_000, file: 'a.md', seq: null, is_final: true, text: 'Yes. The FAQ is left.' },
  ...filler.slice(0, 4).map((e, i) => ({ ...e, id: `g${i}`, at: at + 200_000 + i * 1000 })),
];

async function run(engine, who) {
  const name = `${who}-${engine.name()}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none${who === 'guest' ? '&mode=guest' : ''}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    const feed = page.locator('.thread');
    const panel = page.locator('.thread-panel');
    const msg = feed.locator('[data-msg="ask"]');
    const words = msg.locator('.bubble');
    await words.waitFor();
    await page.waitForTimeout(500);
    const shot = (n) => out ? page.screenshot({ path: `${out}/${tag}-${n}-${name}.png` }) : null;
    const close = async () => { await page.keyboard.press('Escape'); await panel.waitFor({ state: 'detached' }); };
    const stays = async (why) => { await page.waitForTimeout(700); assert.equal(await panel.count(), 0, why); };
    await shot('closed');

    // Pressing what a message holds, dragging and selecting open nothing.
    await words.dblclick({ position: { x: 20, y: 10 } });
    await stays('a double click selects a word');
    assert.match(await page.evaluate(() => String(getSelection())), /^\w+\s?$/);
    await page.mouse.click(5, 850);
    await page.evaluate(() => getSelection().removeAllRanges());
    const b = await words.boundingBox();
    await page.mouse.move(b.x + 4, b.y + 10);
    await page.mouse.down();
    await page.mouse.move(b.x + 160, b.y + 10, { steps: 6 });
    await page.mouse.up();
    await stays('dragging over words selects them');
    assert.ok((await page.evaluate(() => String(getSelection()))).length > 5);
    await page.evaluate(() => getSelection().removeAllRanges());
    const links = feed.locator('[data-msg="links#0"]');
    await links.locator('a', { hasText: 'the notes' }).click();
    await stays('a link is only followed');
    await links.hover();
    await links.locator('.msg-menu > summary').click();
    await stays('the menu only opens');
    await page.keyboard.press('Escape');
    await links.locator('img').first().click();
    await stays('a picture only opens large');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // A click on the message opens its thread; the chat stays beside it, where the reader was.
    await msg.scrollIntoViewIfNeeded();
    const before = await words.boundingBox();
    await words.click({ position: { x: 20, y: 10 } });
    await panel.locator('[data-msg="ask#0"]').waitFor({ timeout: 5000 });
    await page.waitForTimeout(600);
    await shot('open');
    const [m, t, now] = [await page.locator('main').boundingBox(), await panel.boundingBox(), await words.boundingBox()];
    assert.ok(m.x + m.width <= t.x + 1, `the chat ends where its thread starts (${JSON.stringify({ m, t })})`);
    assert.ok(m.width >= 360 && t.width >= 380, `both can be read (${m.width}, ${t.width})`);
    assert.ok(now.x + now.width <= t.x, 'no words under the thread');
    assert.ok(Math.abs(t.x + t.width - 1280) <= 1);
    assert.ok(Math.abs(now.y - before.y) < 120, `the message stays by the pointer (${before.y} to ${now.y})`);

    // The other messages are still there to press.
    await feed.locator('[data-msg="g3#0"] p').first().click();
    await panel.locator('[data-msg="g3#0"]').waitFor();
    await close();
    if (who === 'host') assert.ok(await page.locator('.window > aside.panel').isVisible(), 'the agents panel is back');

    // A press that only closes a message's menu opens nothing.
    await msg.hover();
    await msg.locator('.msg-menu > summary').click();
    await feed.locator('[data-msg="g2#0"] p').first().click();
    await stays('the press only closed the menu');
    assert.equal(await feed.locator('.msg-menu[open]').count(), 0);

    // The keyboard: each message's Reply in thread button.
    await msg.locator('.message-reply').focus();
    await page.keyboard.press('Enter');
    await panel.locator('[data-msg="ask#0"]').waitFor();

    // A task opened from beside the thread shows its details over both.
    if (who === 'host') {
      await page.evaluate(async (id) => {
        const { openChatTask } = await import('/src/components/chatTaskPanel.ts');
        openChatTask(id, 'yoke-1', null);
        (await import('/src/app.ts')).render();
      }, ID);
      const task = page.locator('.window > .task-panel');
      await task.locator('.drawer, .board-state').first().waitFor();
      await shot('task');
      const d = await task.boundingBox();
      assert.ok(d.width > 900 && await task.evaluate((el) => getComputedStyle(el).position) === 'absolute', `laid over the chat (${JSON.stringify(d)})`);
      await page.evaluate(async () => {
        (await import('/src/components/chatTaskPanel.ts')).clearChatTask();
        (await import('/src/app.ts')).render();
      });
      await task.waitFor({ state: 'detached' });
    }

    // It gives way as the window narrows.
    for (const width of [1100, 980]) {
      await page.setViewportSize({ width, height: 860 });
      await page.waitForTimeout(300);
      const [m, t] = [await page.locator('main').boundingBox(), await panel.boundingBox()];
      assert.ok(m.x + m.width <= t.x + 1 && m.width >= 359 && t.width >= 379, `beside at ${width} (${JSON.stringify({ m, t })})`);
      await shot(`at-${width}`);
    }
    for (const width of [920, 800, 600]) {
      await page.setViewportSize({ width, height: 860 });
      await page.waitForTimeout(300);
      const t = await panel.boundingBox();
      // It leaves at least 64px of the chat showing, which at 600 makes it a little narrower. An
      // invited person's window that narrow shows it on its own.
      const chat = t.x - (await page.locator('main').boundingBox()).x;
      assert.ok((who === 'guest' && width === 600 ? t.width === 600 : chat >= 63) && t.width >= (width === 600 ? 370 : 380) && Math.abs(t.x + t.width - width) <= 1, `readable at ${width} (${JSON.stringify({ t, chat })})`);
      assert.ok(await panel.locator('.composer-wrap').isVisible());
      await shot(`at-${width}`);
    }
    await close();
    await words.click({ position: { x: 20, y: 10 } });
    await panel.locator('[data-msg="ask#0"]').waitFor();
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
const results = await Promise.allSettled([chromium, webkit].flatMap((e) => ['host', 'guest'].map((who) => run(e, who).catch((err) => { console.error(`${who}-${e.name()}: ${err.message}`); throw err; }))));
if (results.some((r) => r.status === 'rejected')) process.exit(1);
