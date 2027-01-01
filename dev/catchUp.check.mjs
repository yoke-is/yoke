// python3 scripts/check-ui.py -- node dev/catchUp.check.mjs [OUT_DIR]
// Catch up, in Chromium and WebKit: it lists what waits on the person, what they wait for and what is
// new; a row opens the exact message; and Back returns to the same row at the same height, also when
// something new came in above it meanwhile. For the Owner, an invited person and a narrow window.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const ago = (minutes) => Date.now() - minutes * 60_000;

async function run(engine, who) {
  const name = `${who}-${engine.name()}`;
  const guest = who === 'guest';
  const author = guest ? { id: 'user_sam', name: 'Sam', role: 'guest' } : undefined;
  const sent = (id, minutes, text) => ({ type: 'sent', id, at: ago(minutes), to: ID, label: 'AD', text, author });
  const answer = (id, minutes, text) => ({ type: 'reply', id, at: ago(minutes), file: `${id}-${minutes}.md`, seq: null, is_final: true, text });
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: who === 'narrow' ? 760 : 1280, height: 620 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    const events = [
      ...Array.from({ length: 40 }, (_, i) => [sent(`f${i}`, 400 - i, `Question ${i}`), answer(`f${i}`, 300 - i, `Answer ${i}`)]).flat(),
      sent('w', 50, 'Draft the launch announcement'),
      sent('d', 45, 'Which plan do we start on?'), answer('d', 44, 'Unblocked task-7k2.6: I decided to start on the small plan.'),
      sent('q', 40, 'Is the pricing page ready?'), answer('q', 35, '<!-- yoke:needs-answer -->\nYes. Shall I publish it on Monday?'),
    ];
    await page.addInitScript(([id, events]) => {
      if (!localStorage.getItem(`yoke.threads-read.${id}`)) localStorage.setItem(`yoke.threads-read.${id}`, JSON.stringify({ since: 0, at: {} }));
      if (!localStorage.getItem(`yoke-mock-thread-${id}`)) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events));
    }, [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm&silent&update=none&relay=up&${guest ? 'mode=guest' : 'members=3'}`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('main.chat').waitFor();
    const record = (event) => page.evaluate(async ([id, event]) => { await (await import('/src/app.ts')).call('chat_record', { id, event }); }, [ID, event]);

    // An invited person's narrow window keeps the sidebar behind Projects.
    await page.getByRole('button', { name: 'Catch up', exact: true }).click({ timeout: 10_000 });
    const list = (title) => page.getByRole('region', { name: title, exact: true });
    const row = (title, text) => list(title).getByRole('button', { name: text });
    const ask = row('Your turn', 'Shall I publish it on Monday?');
    await ask.waitFor();
    await row('Waiting on others', 'Draft the launch announcement').waitFor();
    await row('Decisions and updates', 'I decided to start on the small plan').waitFor();
    assert.match(await ask.innerText(), /New/);
    if (out) await page.screenshot({ path: `${out}/${name}.png` });
    if (out && who === 'owner') {
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.screenshot({ path: `${out}/${name}-dark.png` });
      await page.emulateMedia({ colorScheme: 'light' });
    }

    const back = page.getByRole('button', { name: 'Catch up', exact: true }).and(page.locator('.catch-up-back'));
    const inView = async (msg) => {
      const el = page.locator(`:is(.thread-panel, main.chat) [data-msg="${msg}"]`).last();
      await el.waitFor();
      await page.waitForFunction((el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }, await el.elementHandle(), { timeout: 5_000 });
    };
    // The question itself; read on the way back, and still waiting.
    await ask.click();
    await inView('q#0');
    if (out) await page.screenshot({ path: `${out}/${name}-opened.png` });
    await back.click();
    await ask.waitFor();
    assert.doesNotMatch(await ask.innerText(), /New/, 'opening the thread marks it read');

    // Far down the page, and with a newer answer listed above meanwhile.
    await list('Decisions and updates').getByRole('button', { name: 'Show 10 more' }).click();
    const far = row('Decisions and updates', 'Answer 25');
    await far.scrollIntoViewIfNeeded();
    const top = async () => Math.round((await far.boundingBox()).y);
    const was = await top();
    assert.ok(await page.locator('main.catch-up').evaluate((m) => m.scrollTop) > 200, 'the page is scrolled');
    await far.click();
    await inView('f25#0');
    await record(answer('w', 0, 'The announcement is drafted.'));
    await page.evaluate(async () => { window.checkChat = (await import('/src/chat.ts')).chat; });
    await page.waitForFunction((id) => window.checkChat.threads.get(id)?.some((e) => e.text === 'The announcement is drafted.'), ID, { timeout: 15_000 });
    await back.click();
    await far.waitFor();
    await row('Decisions and updates', 'The announcement is drafted.').waitFor();
    assert.ok(Math.abs(await top() - was) <= 1, `the row is where it was: ${was}, now ${await top()}`);
    assert.ok(await far.evaluate((el) => el === document.activeElement), 'the keyboard is back on it');
    assert.equal(await list('Waiting on others').count(), 0, 'what was answered waits no more');
    if (out) await page.screenshot({ path: `${out}/${name}-back.png` });

    // From the sidebar it opens at its top.
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    await page.locator('nav.side').getByRole('button', { name: 'Catch up', exact: true }).click();
    await ask.waitFor();
    assert.equal(await page.locator('main.catch-up').evaluate((m) => m.scrollTop), 0);
    // News drawn while the page is still scrolling doesn't stop it.
    const scroll = () => page.evaluate(async () => {
      const main = document.querySelector('main.catch-up');
      const { render } = await import('/src/app.ts');
      const tops = [], redrawn = [];
      main.scrollTop = 0;
      await new Promise(requestAnimationFrame);
      main.scrollBy({ top: 500, behavior: 'smooth' });
      for (let i = 0; i < 90; i++) {
        await new Promise(requestAnimationFrame);
        tops.push(main.scrollTop);
        if (redrawn.length < 2 && main.scrollTop > 0 && main.scrollTop < 499) { redrawn.push(main.scrollTop); render(); }
      }
      return { room: main.scrollHeight - main.clientHeight, redrawn, tops };
    });
    // A browser scrolls by the clock, so one that draws few frames can be done before two redraws.
    let ran = await scroll();
    for (let tries = 1; ran.redrawn.length < 2 && tries < 10; tries++) ran = await scroll();
    assert.ok(ran.room >= 500 && ran.redrawn.length === 2, `both redraws came mid-scroll: ${ran.redrawn} of ${ran.room}`);
    assert.ok(Math.abs(ran.tops.at(-1) - 500) <= 1, `the scroll ran its full length: ${ran.tops.at(-1)}`);
    assert.ok(ran.tops.every((t, i) => !i || t >= ran.tops[i - 1] - 1), 'and never jumped back');
    assert.deepEqual(errors, []);
    console.log(`${name}: ok`);
  } finally { await browser.close(); }
}

for (const engine of [chromium, webkit]) for (const who of ['owner', 'guest', 'narrow']) await run(engine, who);
