// Headless check, in Chromium and WebKit, that a pointer's press on each emoji in a thread's reaction
// picker saves it. WebKit moves focus to the thread's list on that press, which once closed the picker.
//   python3 scripts/check-ui.py -- node dev/reactionPicker.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
await Promise.all(Object.entries({ chromium, webkit }).map(async ([name, engine]) => {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const open = async (thread) => {
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.locator(`.thread .thread-bar[data-thread="${thread}"]`).click();
    };
    const chips = (msg, want) => page.waitForFunction(([id, w]) => [...document.querySelectorAll(`.thread-panel [data-msg="${id}"] .reaction-chip[aria-pressed="true"]`)].map((c) => c.textContent).join() === w, [msg, want], { timeout: 5000 })
      .catch(() => assert.fail(`${name}: ${msg} never showed "${want}" as yours`));
    const pick = async (msg, label) => {
      const m = page.locator(`.thread-panel [data-msg="${msg}"]`);
      await m.hover();
      await m.locator('.reaction-add > summary').click();
      await m.getByRole('button', { name: label, exact: true }).click();
    };
    // Priya, invited, asked; an agent answered.
    await page.goto(`${process.env.YOKE_MOCK_URL}?personpanel&reactions&update=none`);
    await open('01MSGPANEL1');
    let shown = '';
    for (const emoji of ['👍', '👎', '✅', '👀', '❤️', '🎉']) {
      await pick('01MSGPANEL1', `React ${emoji}`);
      await chips('01MSGPANEL1', (shown += `${shown && ','}${emoji}1`));
    }
    await pick('01MSGPANEL1', 'Take back 👎');
    await chips('01MSGPANEL1', '👍1,✅1,👀1,❤️1,🎉1');
    // Approve and Reject carry 👍 and 👎 under an agent's response.
    await pick('01MSGPANEL1#0', 'React ❤️');
    await chips('01MSGPANEL1#0', '❤️1');
    await page.screenshot({ path: `${out}/${name}.png` });
    await page.reload();
    await open('01MSGPANEL1');
    await chips('01MSGPANEL1', '👍1,✅1,👀1,❤️1,🎉1');
    await chips('01MSGPANEL1#0', '❤️1');
    // Your own message has no picker: its chip adds yours.
    await page.reload();
    await open('01REACT');
    await page.locator('.thread-panel [data-msg="01REACT"] .reaction-chip').click();
    await chips('01REACT', '✅2');
    console.log(`${name} ok`);
  } finally {
    await browser.close();
  }
}));
