// Run with: python3 scripts/check-ui.py -- node dev/shareDialogLayers.check.mjs OUT_DIR
// The Share dialog: the note behind Hide sensitive data's ?, no empty headers row, no line about the
// pasted card; and a box dragged over it, its viewer and its Ask window all in front, in both engines.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
const out = process.argv[2];
assert.ok(out, 'Pass a directory for the screenshots.');
await mkdir(out, { recursive: true });
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const mock = new URL(process.env.YOKE_MOCK_URL);
mock.search = new URLSearchParams({ signedin: '1', silent: '1', update: 'none' });

async function run(name, engine) {
  const browser = await engine.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === mock.origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(mock.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // Kept on window: waitForFunction takes an async predicate's promise as true, and never waits.
    await page.evaluate(async () => { window.__app = (await import('/src/app.ts')).state; });
    await page.waitForFunction(() => window.__app.loaded);
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      app.setView('chat');
      const { observeStop } = await import('/src/stopSignal.ts');
      observeStop(false);
      const { openSecretShare } = await import('/src/components/secretShare.ts');
      const link = async (visibility, hide) => ({ url: 'https://yoke.is/shared/layers', visibility, hide });
      window.openShare = () => openSecretShare({
        title: 'Message', textBlock: 'Ship the release notes before the demo.', headers: '',
        link: { url: 'https://yoke.is/shared/layers', visibility: 'anyone', hide: true },
      }, { createLink: link, setVisibility: (_l, v, h) => link(v, h), revokeLink: async () => {} });
      window.openShare();
    });
    const dialog = page.getByRole('dialog', { name: 'Share a secret link', exact: true });
    await dialog.waitFor();
    const shot = (what) => page.screenshot({ path: join(out, `share-${what}-${name}${tag}.png`), animations: 'disabled' });
    await shot('1-dialog');

    if (process.env.SHOT_TAG !== 'before') {
      assert.equal(await dialog.getByText('Copy all headers').count(), 0, 'no headers row for a message without headers');
      assert.equal(await dialog.getByText('encrypted', { exact: false }).count(), 0, 'nothing about the card');
      const note = dialog.getByText('It can miss some.', { exact: false });
      assert.equal(await note.isVisible(), false, 'the note waits behind the ?');
      const why = dialog.getByRole('button', { name: 'What Hide sensitive data hides', exact: true });
      const height = await dialog.evaluate((el) => el.offsetHeight);
      await why.click();
      await note.waitFor();
      assert.equal(await dialog.evaluate((el) => el.offsetHeight), height, 'the popover moves nothing');
      const onTop = await note.evaluate((el) => {
        const b = el.getBoundingClientRect();
        return [[b.left + 4, b.top + 4], [b.right - 4, b.bottom - 4]].every(([x, y]) => el.contains(document.elementFromPoint(x, y)));
      });
      assert.ok(onTop, 'the whole note is in front');
      await shot('2-note');
      await page.keyboard.press('Escape');
      await note.waitFor({ state: 'hidden' });
      assert.ok(await dialog.isVisible(), 'Escape closes the note alone');
    }

    // Drag from the header's empty right side, down over the visibility row.
    const { x, y, width } = await dialog.boundingBox();
    await page.mouse.move(x + width - 14, y + 14);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 190, { steps: 6 });
    const box = page.locator('.yk-box');
    await box.waitFor();
    await shot('3-drag');
    const front = await box.evaluate((el) => {
      el.style.pointerEvents = 'auto';
      const b = el.getBoundingClientRect();
      const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
      el.style.pointerEvents = '';
      return hit === el;
    });
    assert.ok(front, 'the drag box is in front of the dialog');
    await page.mouse.up();
    const viewer = page.getByRole('dialog', { name: 'Selection', exact: true });
    await viewer.waitFor();
    await shot('4-viewer');
    await viewer.getByRole('button', { name: 'Chat', exact: true }).click();
    const pop = page.locator('.yk-pop');
    await pop.locator('.vc-text').waitFor();
    await shot('5-ask');
    await pop.locator('.vc-text').click();
    await page.keyboard.press('Escape');
    await pop.waitFor({ state: 'detached' });
    assert.ok(await dialog.isVisible(), 'Escape closes the Ask window alone');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    // Drawn inside a dialog, an Ask window or a picture keeps its own look, not the dialog's.
    const restyled = await page.evaluate(async () => {
      await Promise.all(['confirmDialog', 'projectRegistry', 'secretShare'].map((f) => import(`/src/components/${f}.css`)));
      const props = ['color', 'fontSize', 'fontWeight', 'marginTop', 'marginRight', 'marginBottom', 'paddingTop', 'borderTopWidth', 'opacity', 'cursor', 'display'];
      const look = (dialogClass, layer) => {
        const dialog = Object.assign(document.createElement(dialogClass ? 'dialog' : 'div'), { className: dialogClass });
        // The dialog's own inherited text is not under test: the same for both.
        dialog.style.cssText = 'color: rgb(1, 2, 3); font: 400 14px/1.4 sans-serif';
        dialog.innerHTML = `<div class="${layer}"><h2>T</h2><p>w</p><p></p><textarea></textarea><select></select><details><summary>s</summary></details><button class="btn" disabled>b</button></div>`;
        document.body.append(dialog);
        if (dialogClass) dialog.showModal();
        const out = [...dialog.querySelectorAll('h2, p, textarea, select, summary, button')].map((el) => {
          const s = getComputedStyle(el);
          return `${el.tagName} ${props.map((p) => `${p}=${s[p]}`).join(' ')}`;
        });
        dialog.remove();
        return out;
      };
      const wrong = [];
      for (const layer of ['yk-pop', 'image-scrim']) {
        const own = look('', layer);
        for (const d of ['confirm-dialog', 'join-name', 'project-registry', 'secret-share-dialog']) {
          look(d, layer).forEach((l, i) => { if (l !== own[i]) wrong.push(`${layer} in ${d}: ${l} | alone: ${own[i]}`); });
        }
      }
      return wrong;
    });
    assert.deepEqual(restyled, [], 'the dialog restyles what is drawn over it');
    assert.deepEqual(errors, []);
    console.log(`share dialog layers passed (${name})`);
  } finally {
    await browser.close();
  }
}

await Promise.all([run('chromium', chromium), run('webkit', webkit)]);
