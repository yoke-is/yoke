// Headless check of the Library's follow-ups in the mock: writing one, its links both ways, and what
// they say once the earlier item is taken out.
//   python3 scripts/check-ui.py -- node dev/libraryFollowUps.check.mjs OUT_DIR
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?library=demo`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('nav.side').getByRole('button', { name: 'Library', exact: true }).click();
    const library = page.locator('main.library');
    const item = (title) => library.locator('.lib-item').filter({ has: page.locator('.lib-name', { hasText: title }) });
    const add = async (from, title, words) => {
      await item(from).getByRole('button', { name: `Write a follow-up to ${from}` }).click();
      assert.equal(await page.evaluate(() => document.activeElement?.className), 'lib-paste', 'the box has the focus');
      await page.keyboard.type(words);
      await library.locator('.lib-follow-panel').getByRole('textbox', { name: 'Title' }).fill(title);
      await page.screenshot({ path: `${out}/${name}-write.png` });
      await library.getByRole('button', { name: 'Add follow-up' }).click();
      await item(title).waitFor();
    };
    await item('Launch checklist').waitFor();
    await library.getByRole('button', { name: 'Normal', exact: true }).click();
    assert.equal(await item('Launch checklist').locator('.lib-actions button').count(), 6, 'the title keeps the room it had beside its actions');
    await add('Launch checklist', 'The next day', 'I woke up no longer worried about the launch.');
    await add('Launch checklist', 'A week later, once everyone had tried it and written back with their thoughts', 'It went well.');
    await add('The next day', 'Why it helped', 'Writing the list down was enough.');

    for (const [view, width] of [['Normal', 1280], ['Expanded', 1280], ['Compact', 1280], ['Compact', 760], ['Normal', 760]]) {
      await page.setViewportSize({ width, height: 860 });
      await library.getByRole('button', { name: view, exact: true }).click();
      const thread = await item('Launch checklist').locator('.lib-thread').innerText();
      assert.match(thread, /^2 follow-ups:\s+The next day[^]*A week later/, view);
      assert.match(await item('The next day').locator('.lib-thread').innerText(), /^Follows up\s+Launch checklist[^]*Follow-up:\s+Why it helped/, view);
      await page.screenshot({ path: `${out}/${name}-${view.toLowerCase()}-${width}.png` });
      const spill = await library.locator('.lib-thread').evaluateAll((all) => all.filter((t) => [...t.querySelectorAll('*')].some((x) => x.getBoundingClientRect().right > t.closest('.lib-item').getBoundingClientRect().right)).length);
      assert.equal(spill, 0, `${view} at ${width}: no link runs out of its card`);
    }

    await page.setViewportSize({ width: 1280, height: 860 });
    await library.getByRole('searchbox').fill('helped');
    await item('Why it helped').getByRole('button', { name: 'The next day' }).click();
    await library.locator('.lib-focus').filter({ hasText: 'The next day' }).waitFor();
    assert.equal(await library.getByRole('searchbox').inputValue(), '', 'a search that hid it is cleared');

    await item('Launch checklist').getByRole('button', { name: 'Remove Launch checklist' }).click();
    await item('The next day').getByText('an item that is no longer in the Library').waitFor();
    await library.locator('.lib-undo').click();
    await item('The next day').getByRole('button', { name: 'Launch checklist', exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
console.log('library follow-ups: ok');
