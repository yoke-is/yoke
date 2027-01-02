// Headless check of a long paste in the mock: pill in the box, its dialog, sent as a pill, shown as text.
//   python3 scripts/check-ui.py -- node dev/pastePill.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const NOTES = [
  'Call notes, product review',
  '',
  'We walked through the onboarding flow end to end. The first screen asks for too much at once:',
  'people want to see the board before they connect anything. Two of the five testers stopped at',
  'the sign-in step and asked whether they could look around first.',
  '',
  'What worked:',
  '- The agents panel made it obvious who was doing what.',
  '- Pasting a screenshot into the chat felt natural.',
  '- Everyone found the Stop button without being told.',
  '',
  'What to change:',
  '- Let people browse a sample project before signing in.',
  '- Shorten the first message the Concierge sends; it reads like a manual.',
  '- Show progress on long tasks as a single line, not a stream of notes.',
  '',
  'Next steps: draft the sample project, rewrite the greeting, and test again on Friday.',
].join('\n');

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(process.env.YOKE_MOCK_URL);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.composer-wrap .vc-text');
  await box.waitFor();
  await box.click();
  await box.fill('Can you turn these into tasks?');
  const paste = (text) => box.evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
  await paste(NOTES);
  const pill = page.locator('.composer-wrap .paste-pill');
  await pill.waitFor();
  assert.equal(await box.evaluate((el) => el.value), 'Can you turn these into tasks?', 'the paste stays out of the words');
  await page.locator('.composer-wrap').screenshot({ path: `${out}/1-composer-pill.png` });
  await page.screenshot({ path: `${out}/1b-composer-pill-window.png` });

  await pill.locator('.paste-open').click();
  const dialog = page.getByRole('dialog', { name: 'Pasted text #1' });
  await dialog.waitFor();
  assert.equal(await dialog.locator('.paste-body').textContent(), NOTES);
  await page.screenshot({ path: `${out}/2-dialog.png` });
  // Tab goes round the dialog's four stops and back, and never leaves it.
  const focused = () => page.evaluate(() => document.activeElement?.closest('.paste-dialog') ? (document.activeElement.getAttribute('aria-label') || document.activeElement.textContent.trim().slice(0, 20)) : 'outside');
  const round = [];
  for (let i = 0; i < 5; i++) { round.push(await focused()); await page.keyboard.press('Tab'); }
  assert.deepEqual(round, ['Show as regular text', 'Copy', 'Pasted text #1, 17 lines', 'Close', 'Show as regular text'], 'Tab stays in the dialog');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.equal(await pill.locator('.paste-open').evaluate((el) => el === document.activeElement), true, 'Escape gives focus back to the pill');

  await page.locator('.vc-send').click();
  const sent = page.locator('.msg.me').filter({ hasText: 'Can you turn these into tasks?' }).last();
  await sent.locator('.paste-pill').waitFor();
  assert.equal(await sent.locator('.code-block').count(), 0, 'no raw fence in the thread');
  await sent.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/3-sent-pill.png` });

  await sent.locator('.paste-open').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Show as regular text' }).click();
  const plain = page.locator('.msg.me').filter({ hasText: 'Can you turn these into tasks?' }).last().locator('.paste-plain');
  await plain.waitFor();
  assert.equal(await plain.textContent(), NOTES);
  await plain.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/4-sent-as-text.png` });
  assert.deepEqual(errors, []);

  // A paste whose first line is long stays inside the message box and the sent bubble, down
  // to the narrowest window the app bar supports. At 760px the box is narrower than the pill's
  // 320px limit; 1000px keeps the wide case.
  const LONG = `${'A first line long enough to need truncating in the pill, '.repeat(4)}\n${NOTES}`;
  for (const width of [760, 1000]) {
    const narrow = await browser.newPage({ viewport: { width, height: 860 }, deviceScaleFactor: 2 });
    try {
      await narrow.goto(process.env.YOKE_MOCK_URL);
      await narrow.locator('html[data-mock-ready]').waitFor();
      const field = narrow.locator('.composer-wrap .vc-text');
      await field.waitFor();
      await field.click();
      await field.evaluate((el, text) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, LONG);
      const inBox = narrow.locator('.composer-wrap .paste-pill');
      await inBox.waitFor();
      const within = async (inner, outer, what) => {
        const [a, b] = [await inner.boundingBox(), await outer.boundingBox()];
        assert.ok(a && b && a.x >= b.x - 0.5 && a.x + a.width <= b.x + b.width + 0.5, `${width}px: ${what} ${JSON.stringify(a)} inside ${JSON.stringify(b)}`);
      };
      await narrow.locator('.composer-wrap').screenshot({ path: `${out}/5-composer-pill-${width}.png` });
      await within(inBox, narrow.locator('.composer-wrap'), 'pill');
      await within(inBox.locator('.attach-x'), narrow.locator('.composer-wrap'), 'its remove button');
      await narrow.locator('.vc-send').click();
      const bubble = narrow.locator('.msg.me').last();
      const pillSent = bubble.locator('.paste-pill');
      await pillSent.waitFor();
      await pillSent.scrollIntoViewIfNeeded();
      await bubble.screenshot({ path: `${out}/6-sent-pill-${width}.png` });
      await within(pillSent, bubble.locator('.bubble'), 'sent pill');
      // Its text, not only its box: a line that can't wrap is cut off with an ellipsis instead.
      for (const part of ['.paste-title', '.paste-start']) {
        const [wide, room, cut] = await pillSent.locator(part).evaluate((el) => {
          const css = getComputedStyle(el);
          return [el.scrollWidth, el.clientWidth, css.overflow === 'hidden' && css.textOverflow === 'ellipsis'];
        });
        assert.ok(wide <= room + 1 || cut, `${width}px: sent pill's ${part} text is ${wide}px in ${room}px, not cut off with an ellipsis`);
        // The long first line can't fit in the narrow window: it is the case being checked.
        if (part === '.paste-start' && width < 1000) assert.ok(wide > room + 1, `${width}px: the first line was meant to be cut, ${wide}px in ${room}px`);
      }
    } finally {
      await narrow.close().catch(() => {});
    }
  }

  // Words picked in the dialog can be asked about, with the button and the Ask window over it: in a
  // project of this Mac's, and in one it joined.
  for (const [kind, id, query] of [['own', '01SEEDLOCAL', ''], ['joined', 'a'.repeat(32), '&joined']]) {
    const asking = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, permissions: ['clipboard-write'] });
    asking.on('pageerror', (e) => errors.push(e.message));
    await asking.addInitScript(([to, notes]) => {
      localStorage.setItem(`yoke-mock-thread-${to}`, JSON.stringify([
        { type: 'sent', id: '01MSGPASTE', at: Date.now() - 600_000, to, label: 'Concierge', author: { name: 'You', role: 'host' }, text: `From the call\n\n\`\`\`pasted\n${notes}\n\`\`\`` },
      ]));
    }, [id, NOTES]);
    await asking.goto(`${process.env.YOKE_MOCK_URL}?calm&update=none${query}`);
    await asking.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await asking.evaluate(async (project) => (await import('/src/app.ts')).select(project), id);
    await asking.locator('.msg[data-msg="01MSGPASTE"] .paste-open').click();
    const askButton = asking.locator('.yk-copy-ask');
    const pick = async () => {
      const words = await asking.locator('.paste-body').evaluate((el) => {
        const line = document.createRange();
        line.setStart(el.firstChild, 0);
        line.setEnd(el.firstChild, 'Call notes, product review'.length);
        const b = line.getBoundingClientRect();
        return { left: b.left, right: b.right, y: b.top + b.height / 2 };
      });
      await asking.mouse.move(words.left + 1, words.y);
      await asking.mouse.down();
      await asking.mouse.move(words.right - 1, words.y, { steps: 8 });
      await asking.mouse.up();
      await askButton.waitFor();
    };
    await pick();
    await asking.screenshot({ path: `${out}/7-${kind}-selected-${process.env.SHOT_TAG ?? 'after'}.png` });
    assert.equal(await askButton.isEnabled(), true, `${kind}: words in a paste can be asked about`);
    await askButton.click({ timeout: 5000 });
    const window = asking.locator('.yk-pop');
    await window.locator('.vc-text').click({ timeout: 5000 });
    await asking.screenshot({ path: `${out}/8-${kind}-ask-${process.env.SHOT_TAG ?? 'after'}.png` });
    await asking.keyboard.press('Escape');
    await window.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await asking.locator('.paste-dialog').count(), 1, `${kind}: Escape closes the Ask window and leaves the paste open`);
    // As a notification does, with the paste still open.
    await asking.evaluate(async (from) => {
      const { select, state } = await import('/src/app.ts');
      select(state.projects.find((p) => p.id !== from && p.id !== 'a'.repeat(32)).id);
    }, id);
    await pick();
    assert.equal(await askButton.isEnabled(), false, `${kind}: its words can't go to another project`);
    await asking.close();
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
