// Headless check: closing a toolbar dialog gives keyboard focus back to the control that opened it.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/dialogFocus.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?relay=up&signedin=1&silent=1&update=none, whose Yoke project opens on its empty chat (the start block).
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const tag = process.env.SHOT_TAG ?? 'after';
const engine = kind === 'webkit' ? webkit : chromium;
const mod = 'Meta';

/** Where focus is: the focused element's role-ish description. */
const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return 'body';
  return `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).trim().split(/\s+/).join('.')}` : ''} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}"`;
});

const scenes = [
  // [name, how it opens, the dialog's name, how it closes, where focus should be after]
  ['toolbar-invite', (p) => p.locator('.bar-acts button', { hasText: 'Invite people' }).click(), /^Share the .+ project$/, 'Escape', '.bar-acts button:has-text("Invite people")'],
  ['toolbar-add-agent', (p) => p.locator('.bar-acts button', { hasText: 'Add agents' }).click(), /^Add agents to Yoke$/, 'close', '.bar-acts button:has-text("Add agents")'],
  ['start-invite', (p) => p.locator('.chat-start button', { hasText: 'Invite people' }).click(), /^Share the .+ project$/, 'Escape', '.chat-start button:has-text("Invite people")'],
  ['start-add-agent', (p) => p.locator('.chat-start button', { hasText: 'Add agents' }).click(), /^Add agents to Yoke$/, 'scrim', '.chat-start button:has-text("Add agents")'],
  ['keyboard-composer', async (p) => { await p.locator('.composer-wrap .vc-text').first().focus(); await p.locator('.bar-acts button', { hasText: 'Add agents' }).focus(); await p.keyboard.press('Enter'); }, /^Add agents to Yoke$/, 'Escape', '.bar-acts button:has-text("Add agents")'],
  ['shortcut-composer', async (p) => { await p.locator('.composer-wrap .vc-text').first().focus(); await p.keyboard.press(`${mod}+Shift+KeyI`); }, /^Share the .+ project$/, 'Escape', '.composer-wrap .vc-text'],
  ['board-responsible', async (p) => {
    await p.evaluate(async () => (await import('/src/app.ts')).setView('board'));
    await p.locator('.board-view [data-bead="yoke-7k2.6"]').click();
    const pick = p.locator('.drawer .assignee-pick');
    if (tag === 'before' && await pick.evaluate((el) => el instanceof HTMLSelectElement)) {
      await pick.focus();
      await pick.selectOption({ label: '+ Invite people' });
    } else {
      await pick.click();
      await p.locator('.drawer').getByRole('option', { name: '+ Invite people', exact: true }).click();
    }
  }, /^Share the .+ project$/, 'Escape', '.drawer .assignee-pick'],
  ['palette-invite', async (p) => {
    await p.locator('.composer-wrap .vc-text').first().focus();
    await p.keyboard.press(`${mod}+k`);
    const input = p.locator('.command-palette [role="combobox"]');
    await input.waitFor();
    await input.fill('Invite people');
    await p.keyboard.press('Enter');
  }, /^Share the .+ project$/, 'Escape', '.composer-wrap .vc-text'],
];

const browser = await engine.launch({ headless: true });
const results = [];
try {
  for (const [name, openIt, title, closeBy, back] of scenes) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of Object.entries({ relay: 'up', signedin: '1', silent: '1', update: 'none' })) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.composer-wrap .vc-text').first().waitFor();
    await openIt(page);
    const dialog = page.getByRole('dialog', { name: title });
    await dialog.waitFor();
    // A poll's redraw while the dialog is up replaces the controls behind it.
    await page.waitForTimeout(1500);
    if (closeBy === 'Escape') await page.keyboard.press('Escape');
    else if (closeBy === 'close') await dialog.getByRole('button', { name: 'Close' }).click();
    else await page.mouse.click(8, 850);
    await dialog.waitFor({ state: 'detached' });
    await page.waitForTimeout(300);
    const now = await focused(page);
    const ok = await page.locator(back).first().evaluate((el) => el === document.activeElement);
    results.push(`${kind} ${name} (${closeBy}): focus on ${now} ${ok ? 'OK' : `WANTED ${back}`}`);
    console.log(results.at(-1));
    await page.screenshot({ path: `${out}/${kind}-${tag}-${name}.png` });
    if (tag === 'after') assert.ok(ok, `${name}: focus goes back to ${back}, not ${now}`);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`${kind}: ok`);
} finally {
  await browser.close();
}
