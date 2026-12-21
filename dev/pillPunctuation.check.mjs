// Headless check: punctuation right after an agent's pill sits against it in a sent message, as it
// does in the composer.
//   python3 scripts/check-ui.py -- node dev/pillPunctuation.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
/** How far the character after each pill in `root` starts from the end of the pill's name, in CSS
 *  pixels: the room a reader sees between the name and the punctuation that follows it. */
const gaps = (root, pill) => root.locator(pill).evaluateAll((els) => els.map((el) => {
  const name = el.querySelector('.agent-name') ?? el;
  const nameEnd = document.createRange();
  nameEnd.selectNodeContents(name);
  let next = el.nextSibling;
  while (next && next.nodeType !== Node.TEXT_NODE) next = next.firstChild ?? next.nextSibling;
  const r = document.createRange();
  r.setStart(next, 0);
  r.setEnd(next, 1);
  return { after: next.data[0], gap: Math.round((r.getBoundingClientRect().left - nameEnd.getBoundingClientRect().right) * 10) / 10 };
}));
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  const box = page.locator('.vc-text');
  await box.waitFor();
  const words = 'ask @app, then @mock. Also @app; done';
  await box.click();
  await page.keyboard.type(words);
  await page.keyboard.press('Escape');
  const drafted = await gaps(page, '.vc-text .vc-mark.agent-mention');
  console.log({ drafted });
  await page.locator('.composer-wrap').screenshot({ path: `${out}/pill-punctuation-composer${tag}.png` });
  await page.keyboard.press('Enter');
  const bubble = page.locator('.msg.me .bubble').filter({ hasText: 'done' }).last();
  await bubble.waitFor();
  await page.waitForTimeout(500);
  const sent = await gaps(bubble, '.agent-pill');
  console.log({ sent });
  await bubble.screenshot({ path: `${out}/pill-punctuation-sent${tag}.png` });
  assert.deepEqual(sent.map((s) => s.after), [',', '.', ';']);
  // In the composer the punctuation touches the name; its shade spills 2px over it.
  assert.deepEqual(drafted.map((d) => d.after), [',', '.', ';']);
  for (const d of drafted) assert.ok(d.gap <= 1, `drafted ${d.after} sits ${d.gap}px after its pill's name`);
  // A sent pill's rim sits 3px past the name: about the composer's 2px shade, never the old 7px.
  for (const s of sent) assert.ok(s.gap <= 4, `sent ${s.after} sits ${s.gap}px after its pill's name; the composer's: ${drafted.map((d) => d.gap).join(', ')}px`);
  assert.deepEqual(errors, []);
  console.log('ok', { out });
} finally {
  await browser.close();
}
