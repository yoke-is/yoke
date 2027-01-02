// Headless check of Share's blog drafts in the mock: a connected blog in the Share panel, the
// rich-text editor once it is ticked, a saved draft with Undo, and Settings → Blogs.
//   python3 scripts/check-ui.py -- node dev/blogShare.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?blogs`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  // A real PNG, drawn here, stands in for a screenshot.
  await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 640; c.height = 400;
    const g = c.getContext('2d');
    g.fillStyle = '#e8eef7'; g.fillRect(0, 0, 640, 400);
    g.fillStyle = '#2b4a7a'; g.font = '32px sans-serif'; g.fillText('A Yoke screenshot', 160, 210);
    const { openViewer } = await import('/src/components/attachmentViewer.ts');
    openViewer({ name: 'Screenshot.png', picture: c.toDataURL('image/png') });
  });
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await page.getByRole('button', { name: 'Blog', exact: true }).click();
  const pick = page.getByLabel('Draft on Team blog');
  await pick.waitFor();
  await page.locator('.viewer-share-caption textarea').fill('Our board, from today.\n\nMore soon.');
  await page.screenshot({ path: `${out}/1-share-with-blog.png` });
  await pick.check();
  await page.getByLabel('Post title').fill('What the swarm shipped today');
  const editor = page.locator('.blog-editor');
  assert.equal(await editor.innerHTML(), '<p>Our board, from today.</p><p>More soon.</p>');
  await editor.click();
  // Put the caret at the end of the post, wherever the click landed.
  await editor.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await page.keyboard.type(' ');
  await page.locator('.blog-format-bar').getByRole('button', { name: 'Bold' }).click();
  await page.keyboard.type('Bold words.');
  assert.match(await editor.innerHTML(), /<b>Bold words\.<\/b>|<strong>Bold words\.<\/strong>/);
  await page.screenshot({ path: `${out}/2-rich-editor.png` });
  await page.getByRole('button', { name: 'Save draft' }).click();
  await page.locator('.blog-result').getByRole('button', { name: 'Undo' }).waitFor();
  assert.equal(await page.locator('.viewer-note').textContent(), "Draft saved on Team blog. It isn't published.");
  await page.screenshot({ path: `${out}/3-draft-saved.png` });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Settings and updates' }).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).first().click();
  const blogs = page.locator('section.blogs');
  await blogs.waitFor();
  await blogs.scrollIntoViewIfNeeded();
  assert.match(await blogs.textContent(), /Team blog/);
  await blogs.screenshot({ path: `${out}/4-settings-blogs.png` });
  assert.deepEqual(errors, []);
  console.log('blog share check passed');
} finally {
  await browser.close();
}
