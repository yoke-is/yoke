// Headless check, in Chromium and WebKit: one click on Help in the sidebar opens its greeting's own thread, with the
// greeting's buttons on screen, from another channel, a thread open there, the Board, Settings, and further up a long
// General; so does typing @help in another channel. What was being written there stays, and what is written in
// Help's thread stays in it and goes to Help.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/helpGreeting.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const ID = '01SEEDLOCAL';
const at = Date.now() - 3 * 3_600_000;
const long = 'A long paragraph of the message. '.repeat(14);
const quote = `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id: 'l0', source: 'message|l0', from: 'You', text: 'x' })}\n[End quoted Yoke message]`;
const sent = (id, n, text, more = {}) => ({ type: 'sent', id, at: at + n * 10_000, to: ID, label: 'Concierge', text, ...more });
const events = [
  ...Array.from({ length: 60 }, (_, i) => sent(`g${i}`, i, `Message ${i}. ${long}`)),
  ...Array.from({ length: 6 }, (_, i) => sent(`l${i}`, 100 + i, `Launch ${i}. ${long}`)),
  sent('r0', 120, 'An answer in the thread.', { context: quote }),
];

const failed = [];
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    /** The chat with messages in General and in #launch, which is on screen. */
    const open = async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      page.on('pageerror', (e) => { if (!/access control/.test(e.message)) failed.push(`${engine.name()}: ${e.message}`); });
      await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.evaluate(async (id) => {
        const app = await import('/src/app.ts');
        const help = await import('/src/help.ts');
        for (const key of ['dm', 'ticket', 'logs']) help.provideHelpOffer(key, () => {});
        app.select(id);
        app.setView('chat');
        const channels = await import('/src/components/channelsPanel.ts');
        await app.call('channel_add', { id, name: 'launch' });
        (await import('/@id/@tauri-apps/api/event')).emit?.('channels-changed', id);
        for (const end = Date.now() + 5_000; Date.now() < end && channels.channelsOf(id).channels.length < 2;) await new Promise((r) => setTimeout(r, 50));
        const launch = channels.channelsOf(id).channels.find((c) => c.name === 'launch').id;
        for (const m of ['l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'r0']) channels.placeSent(id, m, launch);
        channels.showChannel(id, launch);
      }, ID);
      await page.locator('.thread [data-msg="l5"]').waitFor();
      return page;
    };
    const click = (page) => page.locator('nav.side').getByRole('button', { name: 'Help', exact: true }).click();
    const box = (page) => page.locator('.composer-wrap .vc-text').first();
    const cases = {
      'another channel': click,
      'a thread open there': async (page) => {
        await page.locator('.thread .thread-bar[data-thread="l0"]').click();
        await page.locator('.thread-panel').waitFor();
        await click(page);
      },
      'the Board': async (page) => {
        await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
        await page.locator('main.board .card').first().waitFor();
        await click(page);
      },
      Settings: async (page) => {
        await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'settings' }));
        await page.locator('main .settings').waitFor();
        await click(page);
      },
      'further up General': async (page) => {
        await page.locator('.channels .channel-row', { hasText: 'General' }).click();
        await page.locator('.thread [data-msg="g59"]').waitFor();
        await page.waitForTimeout(500);
        await page.mouse.move(600, 300);
        for (let i = 0; i < 10; i++) await page.mouse.wheel(0, -300);
        await page.waitForTimeout(500);
        await click(page);
      },
      'words being written': async (page) => {
        await box(page).fill('Half a thought');
        await click(page);
      },
      'typing @help': async (page) => {
        await box(page).fill('@help');
        await page.keyboard.press('Escape');
        await page.locator('.composer-wrap').getByRole('button', { name: 'Send', exact: true }).last().click();
      },
    };
    for (const [name, go] of Object.entries(cases)) {
      const page = await open();
      await go(page);
      // Under the chat's 4 s poll.
      await page.waitForTimeout(2_000);
      const seen = await page.evaluate(() => {
        const view = document.querySelector('.thread-panel .thread-list')?.getBoundingClientRect();
        const whole = (el) => { const r = el?.getBoundingClientRect(); return !!r && !!view && r.height > 0 && r.top >= view.top - 1 && r.bottom <= view.bottom + 1; };
        const offers = [...document.querySelectorAll('.thread-panel .help-offers')].at(-1);
        return {
          greeting: whole([...document.querySelectorAll('.thread-panel .msg')].findLast((m) => m.textContent.includes('How can I help?'))),
          buttons: [...(offers?.querySelectorAll('button') ?? [])].filter(whole).length,
          inChannel: document.querySelectorAll('.thread .help-offers').length,
          bar: [...document.querySelectorAll('.thread .thread-bar')].at(-1)?.textContent.includes('1 reply') ?? false,
        };
      });
      await page.screenshot({ path: `${out}/help-from-${name.replace(/\W+/g, '-').toLowerCase()}-${engine.name()}${tag}.png` });
      const ok = seen.greeting && seen.buttons === 3 && !seen.inChannel && seen.bar;
      console.log(`${engine.name()}: from ${name}: ${ok ? 'ok' : `FAILED ${JSON.stringify(seen)}`}`);
      if (!ok) failed.push(`${engine.name()}: from ${name}`);
      if (name === 'another channel') {
        await page.locator('.thread-panel .vc-text').fill('Where are my settings?');
        await page.locator('.thread-panel').getByRole('button', { name: 'Send', exact: true }).last().click();
        await page.locator('.thread-panel .msg', { hasText: 'Where are my settings?' }).waitFor({ timeout: 5_000 });
        const told = await page.evaluate(async (id) => (await import('/src/chat.ts')).chat.threads.get(id).at(-1).text, ID);
        const spilled = await page.locator('.thread .msg', { hasText: 'Where are my settings?' }).count();
        if (!told.startsWith('@help Where are my settings?') || spilled) failed.push(`${engine.name()}: a follow-up in Help's thread: ${JSON.stringify({ told, spilled })}`);
        await page.screenshot({ path: `${out}/help-follow-up-${engine.name()}${tag}.png` });
      }
      if (name === 'words being written') {
        await page.locator('.channels .channel-row', { hasText: 'launch' }).click();
        if (!(await box(page).innerText()).includes('Half a thought')) failed.push(`${engine.name()}: the words written in #launch`);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
assert.deepEqual(failed, []);
