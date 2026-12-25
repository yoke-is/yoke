// Headless check of the space around the message box in an open thread, in Chromium and WebKit: 10 px
// below the messages and from each edge of the panel, with Yoke's own list still reaching its last
// message, at rest, listening and with a sketch open, in the host's and an invited person's window.
// The channel's message box is measured too, to compare with the base.
//   python3 scripts/check-ui.py --timeout 400 --base origin/main -- node dev/threadBoxSpace.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
import { ID, openReplies } from './threadFixture.mjs';

const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'now';
const now = Date.now() - 3_600_000;
const events = [
  { type: 'sent', id: 'a', at: now, to: ID, label: 'Concierge', text: 'What is left before the pricing page can ship?' },
  ...Array.from({ length: 14 }, (_, i) => ({ type: 'reply', id: 'a', at: now + (i + 1) * 60_000, file: `a-${i}.md`, seq: null, is_final: i === 13, text: i === 13 ? Array.from({ length: 30 }, (_, n) => `Item ${n + 1}: check the wording with Sam.`).join('\n\n') : `Step ${i + 1} is done. The next one takes a few minutes.` })),
];
const SETUPS = [['host', 1280, 860], ['host', 1700, 1000], ['host', 760, 860], ['guest', 1280, 860], ['guest', 560, 860]];
const wrong = [];

async function run(engine) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const [view, width, height] of SETUPS) {
      const page = await browser.newPage({ viewport: { width, height } });
      page.setDefaultTimeout(30_000);
      await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&voice=1${view === 'guest' ? '&members=3&mode=guest' : ''}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const channel = await page.locator('main .composer-wrap > .col').evaluate((e) => { const r = e.getBoundingClientRect(); return [r.left, r.right, r.bottom].map(Math.round); });
      const panel = await openReplies(page, 'pricing page');
      const measure = async (state) => {
        const name = `${engine.name()}-${view}-${width}-${state}`;
        await page.waitForTimeout(400);
        const got = await panel.evaluate((panel) => {
          const list = panel.querySelector('.thread-list');
          list.scrollTop = list.scrollHeight;
          const [p, l, c] = [panel, list, panel.querySelector('.composer-wrap > .col')].map((e) => e.getBoundingClientRect());
          const last = [...list.querySelectorAll('[data-msg]')].at(-1).getBoundingClientRect();
          const round = (x) => Math.round(x * 10) / 10;
          return { above: round(c.top - l.bottom), left: round(c.left - p.left - panel.clientLeft), right: round(p.right - c.right), below: round(p.bottom - c.bottom), scrolls: list.scrollHeight > list.clientHeight, lastShown: last.bottom <= l.bottom + 0.5, sideways: panel.scrollWidth > panel.clientWidth };
        });
        console.log(`${tag} ${name} ${JSON.stringify(got)}`);
        if (out) await page.screenshot({ path: `${out}/thread-box-${name}-${tag}.png` });
        if (JSON.stringify(got) !== JSON.stringify({ above: 10, left: 10, right: 10, below: 10, scrolls: true, lastShown: true, sideways: false })) wrong.push(name);
      };
      console.log(`${tag} ${engine.name()}-${view}-${width} channel box ${channel}`);
      await measure('rest');
      const speak = panel.locator('.vc-modes').getByText('Speak', { exact: true });
      await speak.click();
      await panel.locator('.vc-listen').waitFor();
      await measure('listening');
      await panel.locator('.vc-modes').getByText('Send', { exact: true }).click();
      await panel.locator('[aria-label="Draw on a canvas"]').click();
      await panel.locator('.inline-sketch .excalidraw').waitFor();
      await measure('sketch');
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
await Promise.all([chromium, webkit].map(run));
assert.deepEqual(wrong, [], 'not 10 px on every side');
console.log('ok');
