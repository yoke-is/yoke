// python3 scripts/check-ui.py --timeout 240 -- node dev/clampTall.check.mjs [OUT_DIR]
// A tall message in the channel shows about eight lines, a fade and Read more, which opens the whole
// message in its thread. Short ones, one picture and an open question show whole. Chromium and WebKit.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
const tag = process.env.SHOT_TAG ?? 'after';
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const now = Date.now() - 3_600_000;
const lines = (n, what) => Array.from({ length: n }, (_, i) => `${what} ${i + 1}.`).join('\n');
const svgPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const post = (id, min, text) => ({ type: 'posted', id, at: now + min * 60_000, file: `${id}.md`, text });
const ask = (id, min, text, more = {}) => ({ type: 'sent', id, at: now + min * 60_000, to: ID, label: 'Concierge', text, ...more });
const sam = { role: 'guest', id: 'm1', name: 'Sam Lee' };
const events = [
  post('eight', 0, lines(7, 'A short update, line')),
  post('long', 1, `${lines(20, 'What changed in the release, point')}\n\nThe very last words.`),
  post('code', 2, `Here is the script:\n\n\`\`\`\n${lines(24, 'echo step')}\n\`\`\``),
  post('stub', 2.5, 'Run this:\n\n```sh\necho one\n```'),
  post('picture', 3, `Here is the chart:\n\n![A chart](${svgPng})`),
  post('mixed', 4, `${lines(4, 'Before the picture')}\n\n![A chart](${svgPng})\n\n${lines(4, 'After the picture')}`),
  post('question', 5, `<!-- yoke:needs-answer -->\n${lines(14, 'Some background')}\n\nShould I ship it?`),
  ask('mine', 6, lines(14, 'My long message')),
  ask('theirs', 7, lines(14, 'Their long message'), { author: sam }),
  ask('filed', 8, 'Look at this, please.\n\nAttached:\n- /tmp/yoke/shot.png'),
  ask('pasted', 8.5, `Look:\n\n\`\`\`\`pasted\n${lines(30, 'Pasted')}\n\`\`\`\``),
  ask('last', 9, 'Thanks!'),
];
const TALL = ['long#0', 'code#0', 'mixed#0', 'mine', 'theirs'];
const WHOLE = ['stub#0', 'eight#0', 'picture#0', 'question#0', 'filed', 'last'];

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, events, png]) => {
      // A picture 600 x 400, as a screenshot is, drawn here to keep the fixture small.
      const c = document.createElement('canvas');
      c.width = 600; c.height = 400;
      const g = c.getContext('2d');
      g.fillStyle = '#3b82f6'; g.fillRect(0, 0, 600, 400);
      g.fillStyle = '#fbbf24'; g.fillRect(60, 60, 200, 280);
      localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events).replaceAll(png, c.toDataURL('image/png')));
    }, [ID, events, svgPng]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (id) => { const app = await import('/src/app.ts'); app.select(id); await app.setView('chat'); }, ID);
    const channel = page.locator('.thread');
    const msg = (key) => channel.locator(`[data-msg="${key}"]`);
    const more = (key) => msg(key).getByRole('button', { name: 'Read more' });
    await msg('last').waitFor();
    // The posts are a run of plain news, which folds into one line.
    for (const fold of await channel.locator('.chat-fold:not([open]) > summary').elementHandles()) await fold.click();
    const shot = async (n) => { if (out) await page.screenshot({ path: `${out}/${n}-${name}-${tag}.png` }); };
    await shot('end');
    await msg('eight#0').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await shot('top');
    await msg('mixed#0').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await shot('middle');

    for (const key of TALL) {
      assert.equal(await more(key).count(), 1, `${name}: ${key} offers Read more`);
      const box = await msg(key).locator('.clamp').evaluate((el) => ({ shown: el.clientHeight - parseFloat(getComputedStyle(el).paddingTop), all: el.querySelector('.clamp-words').offsetHeight }));
      assert.equal(box.shown, 176, `${name}: ${key} shows about eight lines`);
      assert.ok(box.all > 176, `${name}: ${key} is taller`);
    }
    for (const key of WHOLE) assert.equal(await more(key).count(), 0, `${name}: ${key} has no Read more`);
    const fits = (key) => msg(key).evaluate((el) => {
      const words = el.querySelector('.clamp-words');
      return !words || words.offsetHeight <= 176;
    });
    for (const key of WHOLE) assert.ok(await fits(key), `${name}: ${key} shows whole`);
    // The end of the thread is its last message, not words cut off above it.
    const spare = await channel.evaluate((el) => el.scrollHeight - Math.max(...[...el.querySelectorAll('.col > *')].map((n) => n.getBoundingClientRect().bottom)) + el.getBoundingClientRect().top - el.scrollTop);
    assert.ok(spare < 80, `${name}: ${spare}px below the last message`);

    const under = await msg('theirs').evaluate((el) => el.getBoundingClientRect().bottom - el.querySelector('.bubble').getBoundingClientRect().bottom);
    assert.equal(await msg('filed').locator('.clamp .attach-strip').count(), 0, `${name}: attached files are never cut off`);
    assert.ok(under < 12, `${name}: ${under}px left empty under a cut message`);
    // Reached by the keyboard, or read aloud, the words show whole, so none is reached unseen.
    const shown = (key) => msg(key).locator('.clamp').evaluate((el) => el.offsetHeight >= el.querySelector('.clamp-words').offsetHeight);
    assert.equal(await shown('code#0'), false);
    // Where macOS's keyboard navigation is off, WebKit's Tab passes buttons by and Option-Tab stops at them.
    const tab = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.id = 'tab-probe';
      probe.innerHTML = '<button>1</button><button>2</button>';
      document.body.append(probe);
      probe.firstChild.focus();
    }).then(() => page.keyboard.press('Tab')).then(() => page.evaluate(() => {
      const plain = document.activeElement === document.querySelector('#tab-probe').lastChild;
      document.querySelector('#tab-probe').remove();
      return plain ? 'Tab' : 'Alt+Tab';
    }));
    // From the message before, through the block's own controls, to Read more, and on.
    await more('long#0').focus();
    const stops = [];
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press(tab);
      await page.waitForTimeout(50);
      const stop = await page.evaluate(() => {
        const el = document.activeElement;
        const at = el.getBoundingClientRect();
        const view = document.querySelector('.thread').getBoundingClientRect();
        const clamp = el.closest('.clamp');
        return {
          msg: el.closest('[data-msg]')?.dataset.msg, words: !!el.closest('.clamp-words'), text: el.textContent, seen: at.height > 0 && at.top >= view.top && at.bottom <= view.bottom && el.contains(document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)),
          whole: !!clamp && clamp.offsetHeight >= clamp.querySelector('.clamp-words').offsetHeight,
        };
      });
      if (stop.msg !== 'code#0') break;
      stops.push(stop);
    }
    const inWords = stops.filter((s) => s.words);
    assert.equal(inWords.length, 2, `${name}: ${tab} stops at the block's Copy and Run (${JSON.stringify(stops)})`);
    assert.ok(inWords.every((s) => s.whole), `${name}: the block shows whole meanwhile`);
    assert.deepEqual([stops.at(-1)?.text, stops.at(-1)?.words, stops.at(-1)?.seen], ['Read more', false, true], `${name}: then at Read more, on screen (${JSON.stringify(stops)})`);
    await page.keyboard.press(`Shift+${tab}`);
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => document.activeElement.closest('[data-msg]')?.dataset.msg), 'code#0', `${name}: and back to it from the next message`);
    await page.keyboard.press('Enter');
    await page.locator('.thread-panel [data-msg="code#0"]').waitFor();
    assert.equal(await more('code#0').evaluate((el) => el === document.activeElement), true, `${name}: Enter leaves the keyboard on Read more, as a thread bar does`);
    await page.keyboard.press('Escape');
    await page.locator('.thread-panel').waitFor({ state: 'detached' });
    assert.equal(await more('code#0').evaluate((el) => el === document.activeElement), true, `${name}: and Escape back to Read more`);
    // While the block has the keyboard, Read more is just under its last words; a short message has none.
    await msg('code#0').locator('.code-copy').first().focus();
    await page.keyboard.press(tab);
    assert.equal(await shown('code#0'), true, `${name}: a control in the words has the keyboard`);
    const gap = await msg('code#0').evaluate((el) => el.querySelector('.clamp-more > button').getBoundingClientRect().top - el.querySelector('.clamp-words').getBoundingClientRect().bottom);
    assert.ok(gap >= 0 && gap < 8, `${name}: Read more is ${gap}px under the last words`);
    await shot('keyboard');
    // Pressed with the mouse there, it opens the thread, though the words had the keyboard.
    await more('code#0').click();
    await page.locator('.thread-panel [data-msg="code#0"]').waitFor({ timeout: 3000 });
    await page.keyboard.press('Escape');
    await page.locator('.thread-panel').waitFor({ state: 'detached' });
    await msg('stub#0').locator('.code-copy').first().focus();
    await page.keyboard.press(tab);
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('.clamp-words')), true, `${name}: a short block has the keyboard`);
    assert.equal(await more('stub#0').count(), 0, `${name}: and still no Read more`);
    await page.evaluate(() => document.activeElement.blur());
    assert.equal(await shown('code#0'), false, `${name}: cut again once it leaves`);
    await msg('long#0').locator('.listen-button').evaluate((el) => el.classList.add('on'));
    assert.equal(await shown('long#0'), true, `${name}: whole while it is read aloud`);
    await msg('long#0').locator('.listen-button').evaluate((el) => el.classList.remove('on'));
    // A paste asked for as text, by mouse, shows all of it.
    await msg('pasted').locator('.paste-open').click();
    await page.getByRole('button', { name: /as (regular )?text/i }).click();
    await msg('pasted').locator('.paste-plain').waitFor();
    assert.equal(await shown('pasted'), true, `${name}: a paste shown as text`);
    // A jump shows its message whole, and it stays so.
    await page.evaluate(async (id) => { const { showInChat } = await import('/src/components/chatView.ts'); showInChat(id, 'mixed#0'); }, ID);
    await msg('mixed#0').locator('.clamp').waitFor({ state: 'detached' });
    await page.waitForTimeout(5000);
    assert.equal(await msg('mixed#0').locator('.clamp').count(), 0, `${name}: whole while it is read`);
    await more('long#0').click();
    const panel = page.locator('.thread-panel');
    const whole = panel.locator('[data-msg="long#0"]');
    await whole.waitFor();
    assert.equal(await whole.getByRole('button', { name: 'Read more' }).count(), 0, `${name}: the thread shows it whole`);
    await page.waitForTimeout(300);
    await shot('thread');
    const at = await whole.evaluate((el) => {
      const list = el.closest('.thread-list').getBoundingClientRect();
      const words = [...el.querySelectorAll('p')].at(-1).getBoundingClientRect();
      return { top: el.getBoundingClientRect().top - list.top, last: list.bottom - words.bottom };
    });
    assert.ok(at.top >= -1, `${name}: opened at its start (${at.top})`);
    assert.ok(at.last >= 0, `${name}: its last words are on screen (${at.last})`);
    assert.equal(await more('long#0').count(), 1, `${name}: the channel still cuts it`);
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    await more('mine').click();
    await panel.locator('[data-msg="mine"]').waitFor();
    assert.match(await panel.locator('[data-msg="mine"]').innerText(), /My long message 14\./);
    // By keyboard: Enter on Read more, and closing gives the focus back to it.
    await panel.getByRole('button', { name: 'Close' }).first().click();
    await panel.waitFor({ state: 'detached' });
    await more('theirs').focus();
    await page.keyboard.press('Enter');
    await panel.locator('[data-msg="theirs"]').waitFor();
    await panel.getByRole('button', { name: 'Close' }).first().click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(await more('theirs').evaluate((el) => el === document.activeElement), true, `${name}: closing goes back to Read more`);
    assert.deepEqual(errors, []);

    // A mention of the viewer at the end of a long message is on screen before it counts as read.
    await page.goto(`${process.env.YOKE_MOCK_URL}?people&mentioned&relay=up&signedin=1&silent=1&update=none`);
    await page.locator('.msg', { hasText: 'the launch date moved' }).first().waitFor();
    await page.evaluate((text) => window.__mentionNow(text), `${lines(14, 'Background')}\n\n@Ana thoughts on this?`);
    const told = page.locator('.thread .msg', { hasText: 'thoughts on this?' });
    await told.waitFor();
    assert.equal(await told.getByRole('button', { name: 'Read more' }).count(), 0, `${name}: one that mentions the viewer shows whole`);
    assert.ok(await told.evaluate((el) => el.offsetHeight > 300), `${name}: all its lines`);
    await page.evaluate(async ([id, text]) => {
      const { call } = await import('/src/app.ts');
      await call('chat_record', { id, event: { type: 'posted', id: 'post-names-me', at: Date.now(), file: 'n.md', text } });
    }, [ID, `${lines(14, 'Status')}\n\n@Ana please look at this one.`]);
    const post = page.locator('.thread [data-msg="post-names-me#0"]');
    await post.waitFor();
    assert.equal(await post.getByRole('button', { name: 'Read more' }).count(), 0, `${name}: nor is an agent's post that does`);
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
for (const engine of [chromium, webkit]) await run(engine);
