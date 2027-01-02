// Headless check that a picture of known size that fails to load leaves its message as tall as it
// was, so the words being read under it stay where they are, and still says it can't be shown.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/missingPicture.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
import { ID } from './threadFixture.mjs';

const out = process.argv[2] ?? '.', tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });
const SIZES = { wide: [1600, 900], medium: [300, 160], icon: [16, 16] };
/** Seeds one message for each size, whose PNG has its header, so its size is known, and nothing after it. */
const seed = ([id, sizes]) => {
  const events = Object.entries(sizes).map(([name, [width, height]], i) => {
    const c = Object.assign(document.createElement('canvas'), { width, height });
    c.getContext('2d').fillRect(0, 0, width, height);
    const broken = `data:image/png;base64,${btoa(atob(c.toDataURL('image/png').split(',')[1]).slice(0, 33))}`;
    // Questions, since plain news from an agent folds under one line.
    return { type: 'posted', id: name, at: 1_001 + i * 10, file: `${name}.md`, text: `Size: ${name}?\n\n![Picture ${name}](${broken})\n\nThe words under it.` };
  });
  localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events));
};
/** Each message's height, where its last words are in it, and its picture's state. */
const read = () => Object.fromEntries([...document.querySelectorAll('.thread .message-media')].map((m) => {
  const msg = m.closest('[data-msg]'), top = msg.getBoundingClientRect().top;
  const words = [...msg.querySelectorAll('p')].at(-1).getBoundingClientRect(), box = m.querySelector('.message-image'), at = box.getBoundingClientRect();
  const note = m.querySelector('.media-missing'), n = note?.getBoundingClientRect();
  return [m.querySelector('.media-caption').textContent.replace('Picture ', ''), {
    height: msg.getBoundingClientRect().height, words: words.top - top, state: ['loading', 'missing'].find((c) => box.classList.contains(c)) ?? 'loaded',
    says: note?.textContent ?? null, over: !!n && n.height > 0 && n.top >= at.top && n.bottom <= at.bottom && n.left >= at.left,
  }];
}));

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript(seed, [ID, SIZES]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&slowimages=2500`);
    await page.waitForFunction((n) => document.querySelectorAll('.thread .message-image.loading.sized').length === n, 3);
    await page.evaluate(() => document.fonts.ready);
    const before = await page.evaluate(read);
    await page.waitForFunction((n) => document.querySelectorAll('.thread .message-image.missing').length === n, 3, { timeout: 20_000 });
    const after = await page.evaluate(read);
    console.log(engine.name(), JSON.stringify({ before, after }));
    for (const name of Object.keys(SIZES)) await page.locator('.thread [data-msg]', { hasText: `Size: ${name}` }).screenshot({ path: `${out}/missing-picture-${name}-${engine.name()}-${tag}.png` });
    for (const name of Object.keys(SIZES)) {
      assert.equal(before[name].state, 'loading');
      assert.deepEqual([after[name].height, after[name].words], [before[name].height, before[name].words], `${engine.name()}: the ${name} picture's message kept its height`);
      assert.deepEqual([after[name].state, after[name].says, after[name].over], ['missing', "This image can't be shown.", true], `${engine.name()}: the ${name} picture says why it is blank`);
    }
  } finally {
    await browser.close();
  }
}
console.log('ok missing picture');
