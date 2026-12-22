// Headless check, in Chromium and WebKit, that a picture the browser can't draw says so in the chat,
// once it comes near the view, and that pictures it can draw don't. The broken one is a real PNG
// with its image data taken out: it has a right header and end, so only drawing it shows the fault.
//   python3 scripts/check-ui.py -- node dev/brokenPicture.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const out = process.argv[2] ?? '.';
const seed = () => {
  const c = Object.assign(document.createElement('canvas'), { width: 300, height: 160 });
  c.getContext('2d').fillStyle = '#ffb000';
  c.getContext('2d').fillRect(0, 0, 300, 160);
  const good = c.toDataURL('image/png');
  const bytes = atob(good.split(',')[1]);
  const broken = `data:image/png;base64,${btoa(bytes.slice(0, bytes.indexOf('IDAT') - 4) + bytes.slice(bytes.indexOf('IEND') - 4))}`;
  const reply = (id, at, text) => [{ type: 'sent', id, at, to: '01SEEDLOCAL', label: 'Concierge', text: `Question ${id}` },
    { type: 'reply', id, at: at + 1, file: `${id}.md`, seq: null, is_final: true, text }];
  const filler = Array.from({ length: 20 }, (_, i) => reply(`f${i}`, 2_000 + i * 10, `Answer ${i}.\n\n![Filler ${i}](${good})`)).flat();
  localStorage.setItem('yoke-mock-thread-01SEEDLOCAL', JSON.stringify([
    ...reply('far', 1_000, `![Far (actual)](${broken})`), ...filler,
    ...reply('near', 3_000, `![Before (actual)](${good})\n\nThen:\n\n![After (actual)](${broken})`)]));
};
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const name = engine.name(), page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.addInitScript(seed);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    const picture = (label) => page.locator('.thread .message-media', { has: page.locator(`button[aria-label="Enlarge ${label}"]`) });
    const said = (label) => picture(label).locator('.media-caption').textContent();
    await picture('After (actual)').locator('.message-image.missing').waitFor({ timeout: 5000 });
    assert.equal(await said('After (actual)'), "After (actual) (couldn't load)", `${name}: the broken picture says so`);
    assert.equal(await picture('After (actual)').locator('.message-image').isDisabled(), true, `${name}: there is nothing to enlarge`);
    await page.waitForFunction(() => [...document.querySelectorAll('.thread .message-image img')].at(-2).naturalWidth === 300);
    assert.equal(await said('Before (actual)'), 'Before (actual)', `${name}: a picture that draws isn't flagged`);
    assert.equal(await said('Far (actual)'), 'Far (actual)', `${name}: one far out of view isn't read yet`);
    await page.screenshot({ path: join(out, `broken-picture-${name}.png`) });
    await picture('Far (actual)').scrollIntoViewIfNeeded();
    await picture('Far (actual)').locator('.message-image.missing').waitFor({ timeout: 5000 });
    assert.equal(await said('Far (actual)'), "Far (actual) (couldn't load)", `${name}: scrolled to, it is flagged`);
    assert.equal(await page.locator('.thread .message-image.missing').count(), 2, `${name}: only the two broken pictures are flagged`);
    console.log(`${name}: broken pictures flagged, near and once scrolled to`);
  } finally { await browser.close(); }
}
console.log('broken picture check passed');
