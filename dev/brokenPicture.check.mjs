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
    // A redraw makes the picture again: it is flagged from the start, not once it has failed again.
    const redrawn = await page.evaluate(async () => {
      const last = () => [...document.querySelectorAll('.thread .message-media')].at(-1);
      const { messageImage } = await import('/src/components/messageImage.ts');
      const { parseMarkdown } = await import('/src/markdown.ts');
      const events = JSON.parse(localStorage.getItem('yoke-mock-thread-01SEEDLOCAL'));
      const src = window.__broken = parseMarkdown(events.at(-1).text).findLast((b) => b.kind === 'image').src;
      const draw = () => { const el = messageImage(src, 'After (actual)', null); last().after(el); const said = el.querySelector('.media-caption').textContent; return { el, said }; };
      const first = draw();
      await new Promise((ok) => setTimeout(ok, 500));
      const failed = first.el.querySelector('.media-caption').textContent;
      first.el.remove();
      const again = draw();
      again.el.remove();
      return [first.said, failed, again.said];
    });
    assert.deepEqual(redrawn, ['After (actual)', "After (actual) (couldn't load)", "After (actual) (couldn't load)"], `${name}: a redraw stays flagged`);
    // Among small pictures it takes a small picture's room.
    const sizes = await page.evaluate(async () => {
      const { messageImage } = await import('/src/components/messageImage.ts');
      return ['task-media-grid', 'mention-media'].map((cls) => {
        const box = Object.assign(document.createElement('div'), { className: cls });
        const board = Object.assign(document.createElement('div'), { className: 'board-view' });
        board.append(box); document.body.append(board);
        box.append(messageImage(window.__broken, 'Small', null));
        const height = box.querySelector('img').getBoundingClientRect().height;
        board.remove();
        return height;
      });
    });
    assert.deepEqual(sizes, [90, 60], `${name}: a broken thumbnail keeps the others' height`);
    await page.screenshot({ path: join(out, `broken-picture-${name}.png`) });
    await picture('Far (actual)').scrollIntoViewIfNeeded();
    await picture('Far (actual)').locator('.message-image.missing').waitFor({ timeout: 5000 });
    assert.equal(await said('Far (actual)'), "Far (actual) (couldn't load)", `${name}: scrolled to, it is flagged`);
    assert.equal(await page.locator('.thread .message-image.missing').count(), 2, `${name}: only the two broken pictures are flagged`);
    console.log(`${name}: broken pictures flagged, near and once scrolled to`);
  } finally { await browser.close(); }
}
console.log('broken picture check passed');
