// The iPhone app's real page (mobile.html) with a stand-in for its Rust core: the note about anonymous
// usage, its answers, the switch in Settings, and what the core is told.
// python3 scripts/check-ui.py -- node dev/phoneUsage.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

/** In the page: answers `invoke` as src-tauri-ios does. */
function core({ link, view }) {
  const batch = { at: '2026-12-28T10:20:00Z', batch: { v: 1, source: 'ios', id: '5e0c1f9a-6a55-4b0e-9d3c-2f1f6a7f3b11', app: '0.1.0', os: '26', chip: 'arm64', events: [{ event: 'app_launched', at: '2026-12-28T10:00:00Z' }] } };
  const on = {};
  const callbacks = [];
  window.core = {
    calls: [],
    emit: (event, payload) => (on[event] ?? []).forEach((id) => callbacks[id]({ event, id: 0, payload })),
  };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person: { sub: 'u1', name: 'Sam', email: 'sam@example.com' } }),
    link_state: () => link,
    control_state: () => ({ version: 1, projects: [{ id: 'p1', name: 'Garden plan', agents: [{}, {}] }], boards: {}, threads: {}, asks: [] }),
    usage_view: () => ({ ...view }),
    usage_set: ({ on: to }) => void Object.assign(view, { on: to, ask: false, sent: true }),
    usage_sent: () => ({ lines: [JSON.stringify({ at: batch.at, taken: true }), JSON.stringify(batch)], more: false }),
    'plugin:barcode-scanner|check_permissions': () => ({ camera: 'granted' }),
    'plugin:barcode-scanner|scan': () => new Promise((_, no) => { window.core.cancel = no; }),
    'plugin:barcode-scanner|cancel': () => window.core.cancel('cancelled'),
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': ({ event, handler }) => ((on[event] ??= []).push(handler), handler),
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (f) => callbacks.push(f) - 1,
    invoke: async (cmd, args) => {
      window.core.calls.push([cmd, args]);
      return answers[cmd]?.(args) ?? null;
    },
  };
}

const PAIRED = { kind: 'connected', mac: 'studio' };
const ASKS = { available: true, on: true, ask: true, sent: false };

for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  const open = async (link, view, height = 844) => {
    const page = await browser.newPage({ viewport: { width: height < 700 ? 375 : 390, height }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => { throw e; });
    await page.addInitScript(core, { link, view });
    await page.goto(url);
    await page.getByRole('heading', { name: 'Projects' }).waitFor();
    return page;
  };
  const shot = async (page, name) => out && page.screenshot({ path: `${out}/${engine}-${name}.png` });
  const told = (page) => page.evaluate(() => window.core.calls.filter(([c]) => c.startsWith('usage_') && c !== 'usage_view'));
  const tab = (page, name) => page.getByRole('navigation').getByRole('button', { name }).click();

  // The smallest iPhone that runs Yoke, and a common one.
  for (const [name, link, height] of [['paired', PAIRED, 844], ['unpaired-small', { kind: 'unpaired' }, 667]]) {
    const page = await open(link, ASKS, height);
    const note = page.getByRole('region', { name: 'Anonymous usage' });
    await note.waitFor();
    const [off, ok] = await Promise.all(['Turn off', 'OK'].map((n) => note.getByRole('button', { name: n }).boundingBox()));
    assert.deepEqual([off.width, off.height], [ok.width, ok.height], 'both answers are the same size');
    assert.ok(off.height >= 44, 'and big enough to press');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'fits the width');
    const main = await page.locator('.phone-page').boundingBox();
    assert.ok(main.height > 150, `leaves room for the page: ${main.height}`);
    await shot(page, `note-${name}`);
    await page.waitForFunction(() => window.core.calls.some(([c]) => c === 'usage_count'));
    assert.deepEqual(await told(page), [['usage_noted', { readable: false }], ['usage_opened', { signedIn: true }], ['usage_count', { feature: 'projects' }]]);
    if (link.kind === 'unpaired') {
      const scan = await page.getByRole('button', { name: 'Scan the code' }).boundingBox();
      assert.ok(scan.y + scan.height <= main.y + main.height, 'pairing is still on screen');
      await page.getByRole('button', { name: 'Try a demo' }).click();
      assert.equal(await note.count(), 0, 'not in the demo');
      await page.close();
      continue;
    }
    await page.getByRole('button', { name: 'Garden plan' }).click();
    await page.getByRole('textbox', { name: 'Message' }).waitFor();
    assert.equal(await note.count(), 0, 'not over the chat');
    await page.getByRole('button', { name: 'Speak' }).click();
    await page.getByText('Listening. Pause to send.').waitFor();
    assert.deepEqual((await told(page)).slice(3), [['usage_count', { feature: 'voice_used' }]], 'voice counts, by its name alone');
    await page.close();
  }

  const page = await open(PAIRED, ASKS);
  const note = page.getByRole('region', { name: 'Anonymous usage' });
  await note.getByRole('button', { name: 'OK' }).click();
  await note.waitFor({ state: 'detached' });
  await tab(page, 'Settings');
  const box = page.getByRole('checkbox', { name: 'Share anonymous usage with the Yoke team' });
  assert.equal(await box.isChecked(), true);
  const [version, heading] = await Promise.all([page.locator('.version'), page.getByRole('heading', { name: 'Anonymous usage' })].map((l) => l.boundingBox()));
  assert.ok(heading.y - (version.y + version.height) >= 28, 'as far from what is above it as the other sections');
  await box.scrollIntoViewIfNeeded();
  await shot(page, 'settings');
  await page.locator('.phone-page').evaluate((el) => (el.scrollTop = el.scrollHeight));
  const at = await page.locator('.phone-page').evaluate((el) => el.scrollTop);
  assert.ok(at > 0, 'Settings is longer than the screen');
  await page.evaluate(() => window.core.emit('link', { kind: 'connected', mac: 'imac' }));
  await page.getByText('Connected to imac').first().waitFor();
  assert.equal(await page.locator('.phone-page').evaluate((el) => el.scrollTop), at, 'news from the Mac leaves the page where it was');
  await shot(page, 'settings-end');
  await page.getByRole('button', { name: 'Show what was sent' }).click();
  const record = page.getByRole('dialog', { name: 'What was sent' });
  await record.getByText('"app_launched"').waitFor();
  assert.ok(await record.evaluate((el) => el.scrollWidth <= el.clientWidth), 'the record fits the phone');
  await shot(page, 'record');
  await record.getByRole('button', { name: 'Done' }).click();
  await box.click();
  await page.getByText('Saved. Yoke stopped').waitFor();
  assert.equal(await box.isChecked(), false);
  const before = (await told(page)).length;
  await tab(page, 'Waiting');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.equal((await told(page)).length, before, 'nothing is told while it is off');

  const scans = await open({ kind: 'unpaired' }, { ...ASKS, ask: false }, 667);
  await tab(scans, 'Settings');
  await scans.locator('.phone-page').evaluate((el) => (el.scrollTop = 40));
  await scans.getByRole('button', { name: 'Scan the code' }).click();
  await scans.waitForFunction(() => window.core.cancel, null, { timeout: 5000 });
  assert.equal(await scans.getByText('Anonymous usage').count(), 0, 'nothing over the camera');
  await scans.getByRole('button', { name: 'Cancel' }).click();
  await scans.getByRole('heading', { name: 'Settings' }).waitFor({ timeout: 5000 });

  const none = await open(PAIRED, { available: false, on: false, ask: false, sent: false });
  await tab(none, 'Settings');
  assert.equal(await none.getByText('Anonymous usage').count(), 0, 'no switch in a build that shares nothing');
  await browser.close();
  console.log(`${engine}: ok`);
}
