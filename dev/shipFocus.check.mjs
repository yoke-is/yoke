// Headless check: in the Ship tab, a redraw leaves keyboard focus on the control that had it. It
// focuses each control the tab shows, in every state the mock reaches, draws the window again and
// looks where focus is. In Chromium and WebKit, a selection made backwards in the note also keeps
// growing and shrinking from its start.
//   python3 scripts/check-ui.py -- node dev/shipFocus.check.mjs
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const SEL = '.deploy-view :is(button, a[href], input, select, textarea, summary, [tabindex="0"])';
const browser = await chromium.launch({ headless: true });
const safari = await webkit.launch({ headless: true });
const lost = [];
const seen = new Set();

/** Try each control on screen that can take focus. */
async function sweep(page, state) {
  const tried = await page.evaluate(async (sel) => {
    const { render } = await import('/src/app.ts');
    const all = () => [...document.querySelectorAll(sel)];
    const out = [];
    for (let i = 0; i < all().length; i++) {
      const el = all()[i];
      el.focus();
      if (document.activeElement !== el) continue; // disabled, or folded away
      render();
      await new Promise((r) => setTimeout(r, 40));
      out.push({ name: `${el.className || el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent).trim()}"`, replaced: !el.isConnected, kept: document.activeElement === all()[i] });
    }
    return out;
  }, SEL);
  assert.ok(tried.some((t) => t.replaced), `${state}: the redraw replaced the controls`);
  for (const t of tried) {
    seen.add(t.name.split(' "')[0]);
    if (!t.kept) lost.push(`${state}: ${t.name}`);
  }
  return tried.map((t) => t.name).join('\n');
}

async function open(query, engine = browser) {
  const page = await (await engine.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&${query}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => { localStorage.setItem('yoke.ship', 'deploys'); (await import('/src/app.ts')).setView('deploy'); });
  await page.locator('.deploy-refresh', { hasText: 'Refresh' }).waitFor();
  await page.locator('.deploy-site:not(:disabled)').first().waitFor();
  return page;
}

try {
  await Promise.all([
    ...['site=several', 'site=unlisted'].map(async (q) => sweep(await open(q), q)),
    ...[browser, safari].map(async (engine) => {
      const page = await open('shipping=unknown', engine);
      await page.locator('.deploy-note-write summary').click();
      const box = page.locator('.deploy-note-text');
      await box.fill('It ships by hand.');
      await box.evaluate((el) => el.setSelectionRange(8, 8));
      for (let i = 0; i < 5; i++) await page.keyboard.press('Shift+ArrowLeft');
      await page.evaluate(async () => (await import('/src/app.ts')).render());
      await page.keyboard.press('Shift+ArrowRight');
      assert.deepEqual(await box.evaluate((el) => [el.selectionStart, el.selectionEnd]), [4, 8], `${engine.browserType().name()}: Shift+Right shrinks a selection made backwards`);
    }),
    (async () => {
      const page = await open('site=live&kwsetup');
      await page.locator('.ci-add').click();
      await sweep(page, 'CI asked for');
      await page.locator('.ci-open').click();
      await page.locator('.ci-close:not(:disabled)').waitFor();
      await sweep(page, 'CI pull request open');
    })(),
    (async () => {
      const page = await open('shipping=unknown');
      await page.locator('.deploy-note-write summary').click();
      const box = page.locator('.deploy-note-text');
      await box.focus();
      await page.waitForTimeout(100); // the form's toggle event has been heard
      await page.evaluate(async () => (await import('/src/app.ts')).render());
      assert.equal(await box.evaluate((el) => document.activeElement === el), true, 'the empty form stays open, with focus in it');
      await box.fill('It ships by hand.');
      await sweep(page, 'writing a note');
      await page.locator('.deploy-note-save').click();
      await page.locator('.deploy-note-edit:not(:disabled)').click();
      await sweep(page, 'editing the note');
      await box.fill('It ships by hand: [steps](https://example.com/steps) and [checks](https://example.com/checks), as in PR #131.\n\n```\nmake ship\n```');
      await page.locator('.deploy-note-save').click();
      await page.locator('.deploy-note-undo:not(:disabled)').waitFor();
      assert.ok(await page.locator('.deploy-note-body a').count() === 2, 'the note shows its links');
      await page.locator('.deploy-note-body .pr-pill:not(:disabled)').waitFor();
      assert.match(await sweep(page, 'note saved'), /a "steps"\na "checks"\n.*pr-pill "PR #131[^\n]*\n.*code-copy "/, 'the links, pill and copy button in the note were tried');
    })(),
  ]);
  assert.deepEqual(lost, [], 'controls that lose focus on a redraw');
  // Each kind of control was on screen in some state, so a pass isn't an empty tab's.
  for (const c of ['deploy-refresh', 'deploy-document', 'deploy-site', 'deploy-roll-back', 'deploy-take-down', 'ci-add', 'ci-open', 'ci-cancel', 'ci-close',
    'deploy-kw-review', 'deploy-kw-install', 'deploy-note-text', 'deploy-note-save', 'deploy-note-edit', 'deploy-note-clear', 'deploy-note-cancel', 'deploy-note-undo']) {
    assert.ok(seen.has(c), `${c} was tried`);
  }
  console.log(`ok: a redraw leaves focus on each of ${seen.size} kinds of control in the Ship tab`);
} finally {
  await Promise.all([browser.close(), safari.close()]);
}
