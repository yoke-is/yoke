// Headless check, in WebKit as Yoke's window is, of What's new: each item's demo is as wide as the
// notes, above its words, and larger still once clicked; a demo with step cards goes through them
// once when it scrolls into view, and stops for good when the person takes over. A release that
// bundles no pictures has only the drawn demo checked, and the check says so.
//   python3 scripts/check-ui.py -- node dev/whatsNewDemos.check.mjs [OUT_DIR]
import { webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2];
const { version, images } = JSON.parse(readFileSync('src/assets/whats-new/release/captures.json', 'utf8'));
const released = readFileSync(`docs/releases/v${version}.md`, 'utf8').split(/^## What's new\s*$/m)[1].trim();
const filler = Array.from({ length: 14 }, (_, i) => `- A smaller change, number ${i + 1}.`).join('\n');
// The release's own notes, then its first demo again far below, and one drawn with the app's own CSS.
const demos = [...released.matchAll(/<!--\s*demo:\s*([a-z0-9][a-z0-9-]*)\s*-->/g)].map((m) => m[1]);
/** The release's first demo, which has a picture; undefined when the release has no demos and no pictures. */
const id = demos[0];
assert.ok(id || !images.length, 'captures.json has pictures, but the notes name no demo');
assert.ok(!id || images.some((i) => i.id === id), `the first demo in the notes, ${id}, has no picture in captures.json`);
/** Which item is that copy, below however many demos the release has, and which is the drawn one: the last. */
const [copy, drawn] = [demos.length, -1];
const again = id ? `\n- **The same demo:** out of view at first. <!-- demo:${id} -->` : '';
const notes = `${released}\n\n### Further down\n${filler}${again}\n- **Agent rows:** one line each. <!-- demo:agent-row -->`;

const browser = await webkit.launch({ headless: true });
try {
  const open = async (options = {}, text = notes) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, ...options });
    page.on('pageerror', (e) => { throw e; });
    await page.route('**/dev/whatsNewReleaseFixture.json*', (route) => route.fulfill({ contentType: 'text/javascript', body: `export default ${JSON.stringify({ version, notes: text })};` }));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&release=${version}`);
    await page.locator(`.release-notes .demo-shot${id ? ' img' : ''}`).first().waitFor();
    const item = (n) => page.locator('.release-notes .has-demo').nth(n);
    return { page, item, at: (n) => item(n).locator('.demo-step-count').textContent() };
  };
  const shot = (page, name) => out && page.screenshot({ path: join(out, `${name}.png`) });
  /** Every note count item `n` shows until it has kept one for 6 s. */
  const seen = async (at, n) => {
    const all = [await at(n)];
    for (let still = 0; still < 60; still++) {
      await new Promise((done) => setTimeout(done, 100));
      const now = await at(n);
      if (now !== all.at(-1)) { all.push(now); still = 0; }
    }
    return all;
  };

  const { page, item, at } = await open();
  await shot(page, 'whats-new');
  assert.equal(await page.locator('.release-notes img:not(.demo-capture img), .release-notes .section-banner').count(), 0, 'no drawings');
  const sizes = await page.evaluate(() => ['.release-notes h2', '.notes-section h3', '.demo-words'].map((s) => parseFloat(getComputedStyle(document.querySelector(s)).fontSize)));
  assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2], `the headings step down to the text: ${sizes}`);
  const box = async (l) => l.boundingBox();
  for (const n of id ? [0, copy, drawn] : [drawn]) {
    const [li, demo, words] = await Promise.all([box(item(n)), box(item(n).locator('.demo-stage')), box(item(n).locator('.demo-words'))]);
    assert.ok(Math.abs(demo.width - li.width) < 1 && demo.width > 500, `demo ${n} is as wide as the notes: ${demo.width} of ${li.width}`);
    assert.ok(words.y >= demo.y + demo.height, `demo ${n} is above its words`);
  }

  const total = await item(0).locator('.demo-step-size').count();
  const round = [...Array.from({ length: total }, (_, i) => `${i + 1} of ${total}`), `1 of ${total}`];
  if (id) {
    // The one in view plays while the one below waits for the reader.
    const top = (await box(item(0).locator('.demo-words'))).y;
    assert.deepEqual(await seen(at, 0), round, 'the demo in view goes through its notes once');
    assert.equal((await box(item(0).locator('.demo-words'))).y, top, 'nothing under it moves');
    assert.equal(await at(copy), `1 of ${total}`, 'the one further down has not started');
    // A fifth of it at the bottom of the notes is not yet the reader getting to it.
    await item(copy).locator('.demo-picture').evaluate((el) => {
      const notes = el.closest('.notes'), picture = el.getBoundingClientRect();
      notes.scrollTop += picture.top + picture.height / 5 - notes.getBoundingClientRect().bottom;
    });
    assert.deepEqual(await seen(at, copy), [`1 of ${total}`], 'nor does it start with a fifth of it in view');
    await item(copy).locator('.demo-picture').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    assert.deepEqual(await seen(at, copy), round, 'it plays once the reader gets to it');
    await item(0).locator('.demo-picture').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    assert.deepEqual(await seen(at, 0), [`1 of ${total}`], 'and the first never plays again');
  }

  // A scene drawn with the app's own CSS fills its picture, in the notes and enlarged.
  const fills = async (stage) => {
    const [outer, inner] = await Promise.all([box(stage), box(stage.locator('.demo-scene'))]);
    assert.ok(Math.abs(inner.width - outer.width) < 4 && Math.abs(inner.height - outer.height) < 4, `the scene fills its picture: ${JSON.stringify([outer, inner])}`);
    return outer.width;
  };
  await item(drawn).locator('.demo-stage').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await shot(page, 'whats-new-drawn-demo');
  const small = await fills(item(drawn).locator('.demo-stage'));
  await item(drawn).locator('.demo-open').click();
  assert.ok(await fills(page.locator('.demo-zoom .demo-stage')) > small * 1.5, 'a click makes it larger');
  await page.keyboard.press('Escape');

  if (id) {
    // The card's buttons work where it sits; the rest of the picture enlarges it, on the same note.
    await item(0).locator('.demo-picture').evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await item(0).getByRole('button', { name: 'Next, next step' }).click();
    assert.equal(await at(0), `2 of ${total}`);
    assert.equal(await page.locator('.demo-zoom').count(), 0, 'Next does not enlarge');
    const inline = await box(item(0).locator('.demo-picture'));
    await page.mouse.click(inline.x + 30, inline.y + inline.height / 2);
    const zoom = page.locator('.demo-zoom');
    await zoom.locator('img').waitFor();
    assert.equal(await zoom.locator('.demo-step-count').textContent(), `2 of ${total}`);
    const large = await box(zoom);
    assert.ok((await box(zoom.locator('.demo-picture'))).width > inline.width * 1.5, 'the enlarged picture is much larger');
    assert.ok(large.y >= 0 && large.y + large.height <= 860 && large.x >= 0 && large.x + large.width <= 1280, `it fits the window: ${JSON.stringify(large)}`);
    assert.ok(await zoom.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), 'without scrolling');
    await page.waitForTimeout(200);
    await shot(page, 'whats-new-enlarged');
  }
  await page.close();

  const narrow = await open({ viewport: { width: 480, height: 700 } });
  await narrow.page.waitForTimeout(300);
  await shot(narrow.page, 'whats-new-narrow');
  // The notes scroll by themselves inside the dialog, so neither box shows the other's overflow.
  for (const part of ['.release-notes', '.release-notes .notes']) {
    assert.ok(await narrow.page.locator(part).evaluate((el) => el.scrollWidth <= el.clientWidth), `nothing is cut off in a narrow window: ${part}`);
  }
  await narrow.page.close();

  if (id) {
    // Taken over halfway, it stays where the person put it.
    const taken = await open();
    while (await taken.at(0) !== `2 of ${total}`) await taken.page.waitForTimeout(50);
    await taken.page.waitForTimeout(200);
    await shot(taken.page, 'whats-new-playing');
    await taken.item(0).getByRole('button', { name: 'Back, previous step' }).click();
    assert.deepEqual(await seen(taken.at, 0), [`1 of ${total}`], 'Back stops it');
    await taken.page.close();

    const still = await open({ reducedMotion: 'reduce' });
    assert.deepEqual(await seen(still.at, 0), [`1 of ${total}`], 'it stays still with less motion asked for');
    await still.page.close();

    // The captures are light screenshots in both themes, so what is drawn on them stays dark.
    const dark = await open({ colorScheme: 'dark' });
    assert.equal(await dark.page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await shot(dark.page, 'whats-new-dark');
    const marks = await dark.item(0).locator('.demo-stage').evaluate((el) => [getComputedStyle(el.querySelector('.demo-step-line path:last-child')).stroke, getComputedStyle(el.querySelector('.demo-target')).borderTopColor]);
    assert.deepEqual(marks, ['rgb(21, 20, 15)', 'rgb(21, 20, 15)'], 'the line and ring show on a light picture in the dark theme');
    await dark.page.close();

    // In a narrow window the card is under the picture, and the line crosses the dark dialog to it.
    const tight = await open({ colorScheme: 'dark', viewport: { width: 400, height: 760 } });
    const tour = tight.item(0).locator('.demo-stage.card-below');
    await tour.waitFor();
    await tour.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await tight.page.waitForTimeout(300);
    await shot(tight.page, 'whats-new-dark-narrow');
    const [picture, card] = [await box(tour.locator('.demo-picture')), await box(tour.locator('.demo-step-card'))];
    const gap = await tight.page.screenshot({ clip: { x: picture.x, y: picture.y + picture.height + 6, width: picture.width, height: card.y - picture.y - picture.height - 12 } });
    const brightest = await tight.page.evaluate(async (png) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const c = new OffscreenCanvas(image.width, image.height).getContext('2d');
      c.drawImage(image, 0, 0);
      // The dimmest row's brightest pixel: the line has to show all the way across.
      const { data } = c.getImageData(0, 0, image.width, image.height);
      return Math.min(...Array.from({ length: image.height }, (_, y) => Math.max(...Array.from({ length: image.width }, (_, x) => data[(y * image.width + x) * 4]))));
    }, gap.toString('base64'));
    assert.ok(brightest > 140, `the line shows between a narrow picture and its card: ${brightest}`);
  }
  console.log(`What's new: demos above their items, ${small}px wide; ${id ? `step cards play once in view (${round.join(', ')})` : `skipped the picture steps, as release ${version} bundles no pictures`}`);
} finally {
  await browser.close();
}
