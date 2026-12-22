// Run: python3 scripts/check-ui.py -- node dev/channelPlace.check.mjs
// Each channel keeps where the reader left it: General read mid-history, launch read elsewhere, and
// back in General the same message sits at the same height. A first visit opens at the end, and a
// reader at the end of a channel finds its end again. In Chromium and WebKit, scrolled by wheel steps.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const project = '01SEEDLOCAL';
const now = Date.now();
const said = (id, i, text) => ({ type: 'sent', id, at: now - (200 - i) * 60_000, to: project, label: 'AD', text });
const seeded = [
  ...Array.from({ length: 80 }, (_, i) => said(`01GEN${String(i).padStart(3, '0')}`, i, `General note ${i}: ${'words to make a line wrap now and then '.repeat(1 + (i % 3))}`)),
  ...Array.from({ length: 80 }, (_, i) => said(`01LCH${String(i).padStart(3, '0')}`, i, `Launch note ${i}: ${'a launch line '.repeat(1 + (i % 4))}`)),
];

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.addInitScript(([key, events]) => { if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(events)); }, [`yoke-mock-thread-${project}`, seeded]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&silent&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate((p) => { for (let i = 0; i < 80; i++) window.__placeInChannel(p, `01LCH${String(i).padStart(3, '0')}`, 'c-launch'); }, project);
    const panel = page.getByRole('navigation', { name: 'Channels' });
    const open = async (channel) => {
      await panel.locator('.channel-row', { hasText: channel }).first().click();
      await page.locator(`.thread .msg[data-msg^="${channel === 'General' ? '01GEN' : '01LCH'}"]`).first().waitFor();
      await settled();
    };
    // The scroll position has held for half a second.
    const settled = async () => {
      let last = -1, same = 0;
      for (let i = 0; i < 100 && same < 5; i++) {
        const top = await page.locator('.thread').evaluate((t) => t.scrollTop);
        same = Math.abs(top - last) < 0.5 ? same + 1 : 0;
        last = top;
        await page.waitForTimeout(100);
      }
    };
    // The message at the top of the view, and how far below the thread's top it starts.
    const place = () => page.locator('.thread').evaluate((t) => {
      const top = t.getBoundingClientRect().top;
      const m = [...t.querySelectorAll('.msg[data-msg]')].find((e) => e.getBoundingClientRect().bottom > top + 1);
      return { key: m?.dataset.msg, offset: Math.round(m.getBoundingClientRect().top - top), end: t.scrollHeight - t.clientHeight - t.scrollTop < 2 };
    });
    const wheelUp = async (px) => {
      const box = await page.locator('.thread').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < px / 100; i++) { await page.mouse.wheel(0, -100); await page.waitForTimeout(16); }
      await settled();
    };

    await open('launch');
    await open('General');
    assert.ok((await place()).end, `${name}: General opens at its end`);
    await wheelUp(1500);
    const general = await place();
    assert.ok(!general.end && general.key.startsWith('01GEN'), `${name}: General is read mid-history (${JSON.stringify(general)})`);

    await open('launch');
    const firstLaunch = await place();
    assert.ok(firstLaunch.end, `${name}: launch, opened again, is at its end where it was left (${JSON.stringify(firstLaunch)})`);
    await wheelUp(700);
    const launch = await place();
    assert.ok(!launch.end && launch.key.startsWith('01LCH'), `${name}: launch is read mid-history (${JSON.stringify(launch)})`);

    await open('General');
    assert.deepEqual(await place(), general, `${name}: General keeps where it was read`);
    await open('launch');
    assert.deepEqual(await place(), launch, `${name}: launch keeps where it was read`);

    // A jump to a message in another channel keeps where General was read.
    await open('General');
    await wheelUp(400);
    const before = await place();
    assert.notDeepEqual(before, general, `${name}: General is read somewhere new before the jump`);
    await page.evaluate(async (p) => (await import('/src/components/chatView.ts')).showInChat(p, '01LCH030'), project);
    await page.locator('.thread .msg[data-msg^="01LCH030"]').first().waitFor();
    await settled();
    await open('General');
    assert.deepEqual(await place(), before, `${name}: General keeps where it was read through a jump to launch`);

    // Left at its very top, above its first message, a channel is found at its top again.
    await page.locator('.thread').evaluate((t) => t.scrollBy({ top: -t.scrollHeight }));
    await settled();
    const top = await place();
    await open('launch');
    await open('General');
    assert.deepEqual({ ...(await place()), atTop: await page.locator('.thread').evaluate((t) => t.scrollTop < 2) }, { ...top, atTop: true }, `${name}: General, left at its top, opens at its top`);

    // Back at its end, a channel is found at its end again.
    await open('launch');
    await page.locator('.thread').evaluate((t) => t.scrollBy({ top: t.scrollHeight }));
    await settled();
    await open('General');
    await open('launch');
    assert.ok((await place()).end, `${name}: launch, left at its end, opens at its end`);
    console.log(`${name}: ok`, { general, launch });
  } finally {
    await browser.close();
  }
}
