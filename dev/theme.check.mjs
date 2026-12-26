// Headless check of the theme: Settings → Appearance offers System, Light and Dark; System follows
// the browser's setting live, a choice overrides it and survives a reload. Saves the main screens
// in both themes, and reports text too faint to read (contrast under 3.6:1) on the dark ones.
//   python3 scripts/check-ui.py -- node dev/theme.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { openSettings } from './settings.mjs';
import { openReplies } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const shown = (page) => page.evaluate(() => document.documentElement.dataset.theme);
const ready = (page) => page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

/** Text on screen whose colour is under 3.6:1 against the nearest solid background behind it. */
const faint = (page) => page.evaluate(() => {
  const rgb = (c) => { const m = c.match(/[\d.]+/g)?.map(Number); return m && { c: m.slice(0, 3), a: m[3] ?? 1 }; };
  const lum = (c) => c.map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const seen = new Map();
  for (const el of document.querySelectorAll('#app *, dialog *')) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.matches(':disabled, :disabled *') || el.closest('svg, .excalidraw, .visually-hidden')) continue;
    const layers = [];
    let art = false;
    for (let at = el; at; at = at.parentElement) {
      const s = getComputedStyle(at);
      if (s.backgroundImage !== 'none') art = true;
      const b = rgb(s.backgroundColor);
      if (b?.a) { layers.push(b); if (b.a === 1) break; }
    }
    if (art || layers.at(-1)?.a !== 1) continue;
    const bg = layers.reverse().reduce((under, l) => l.c.map((v, i) => v * l.a + (under?.[i] ?? 0) * (1 - l.a)), null);
    const ink = rgb(getComputedStyle(el).color);
    const fg = ink.c.map((v, i) => v * ink.a + bg[i] * (1 - ink.a));
    const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    const name = `${el.parentElement?.className || ''} > ${el.tagName.toLowerCase()}.${el.className}`.slice(0, 110);
    if (ratio < 3.6 && !seen.has(name)) seen.set(name, `${ratio.toFixed(1)} ${name} "${el.textContent.trim().slice(0, 30)}" on ${bg.map(Math.round)}`);
  }
  return [...seen.values()];
});

const view = (name) => (page) => page.evaluate(async (v) => (await import('/src/app.ts')).setView(v), name);
const deploys = (page) => page.evaluate(async () => { localStorage.setItem('yoke.ship', 'deploys'); (await import('/src/app.ts')).setView('deploy'); });
const SCREENS = {
  chat: ['', view('chat')],
  board: ['', view('board')],
  task: ['', async (page) => { await view('board')(page); await page.locator('.board-view .card').first().click(); await page.locator('.board-view .drawer').waitFor(); }],
  thread: ['bigthread=40&people&relay=up&signedin', async (page) => { await view('chat')(page); await openReplies(page, 'answer 9'); }],
  library: ['library=demo', view('library')],
  memory: ['', view('memory')],
  ship: ['', async (page) => { await view('deploy')(page); await page.locator('.ship-pr').first().waitFor(); }],
  deploy: ['', deploys],
  shipped: ['', view('shipped')],
  settings: ['signedin', openSettings],
  appearance: ['signedin', async (page) => { await openSettings(page); await page.getByRole('radiogroup', { name: 'Theme' }).evaluate((el) => el.scrollIntoView({ block: 'center' })); }],
  dialog: ['', (page) => page.evaluate(async () => { const [{ openDialog }, { state }] = await Promise.all([import('/src/components/dialogs.ts'), import('/src/app.ts')]); openDialog('bots', state.selected); })],
  guest: ['mode=guest', async (page) => { await page.locator('.account [aria-haspopup="menu"]').click(); await page.locator('.menu-theme').waitFor(); }],
  busy: ['bigthread=40&people&relay=up&signedin&waiting=chat:2', view('chat')],
  canvas: ['', async (page) => { await view('board')(page); await page.locator('.board-view .card').first().click(); await page.getByRole('button', { name: 'Canvas', exact: true }).first().click(); await page.locator('.excalidraw').first().waitFor(); }],
  terminal: ['', async (page) => { await view('chat')(page); await page.getByRole('button', { name: /terminal/i }).first().click(); await page.locator('.xterm').waitFor(); }],
  sketch: ['', async (page) => { await view('chat')(page); await page.getByRole('button', { name: 'Draw on a canvas', exact: true }).click(); await page.locator('.inline-sketch .excalidraw').waitFor(); }],
  urgent: ['', async (page) => { await view('board')(page); await page.locator('.board-view .card').first().waitFor(); await page.evaluate(() => { for (const b of document.querySelectorAll('.board-view .prio')) b.style.setProperty('--pc', 'var(--bad, #a61b1b)'); }); }],
  // Words on surfaces that stay white: a card's canvases (a guest's, and one still loading) and an expanded live page.
  sheets: ['', (page) => page.evaluate(() => {
    const add = (className, html) => {
      const el = document.createElement('dialog');
      el.className = className;
      el.innerHTML = html;
      document.body.append(el);
      el.showModal();
    };
    add('page-live-layer', '<p class="page-status">The page stopped.</p><div class="page-live-surface">Page</div>');
    add('page-deploy-dialog', '<div class="board-view"><div class="drawer"><div class="canvas-thumbs"><button class="canvas-thumb">Canvas 1</button><button class="canvas-thumb"><span class="muted">Loading…</span></button></div></div></div>');
  })],
  stopping: ['', (page) => page.evaluate(async () => (await import('/src/components/emergencyStop.ts')).confirmEmergencyStop(() => {}))],
  whatsnew: ['updated=1', (page) => page.locator('.whats-new').waitFor()],
  stopped: ['stopped=key', view('chat')],
  // The project square in each status colour, on the switcher and in its menu, whatever the mock's agents are doing.
  squares: ['', async (page) => {
    await view('chat')(page);
    await page.locator('.project-switch').click();
    await page.locator('.project-menu .proj .mono').first().waitFor();
    await page.evaluate(() => {
      for (const all of ['.project-switch', '.project-menu li:has(.proj)']) {
        const one = document.querySelector(all);
        for (const color of ['green', 'gray', 'red', 'amber']) {
          const copy = one.cloneNode(true);
          copy.querySelector('.mono').className = `mono ${color}`;
          one.parentElement.append(copy);
        }
      }
    });
  }],
};

async function screens(scheme) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 }, colorScheme: scheme });
  context.setDefaultTimeout(10_000);
  const found = [];
  await Promise.all(Object.entries(SCREENS).map(async ([name, [query, open]]) => {
    const page = await context.newPage();
    try {
      await page.goto(`${process.env.YOKE_MOCK_URL}?${query}`);
      await ready(page);
      await open(page);
      await page.waitForTimeout(1200);
      await page.screenshot({ path: `${out}/${scheme}-${name}.png`, animations: 'disabled' });
      assert.equal(await shown(page), scheme, name);
      if (scheme === 'dark') found.push(...(await faint(page)).map((f) => `${name}: ${f}`));
    } catch (e) {
      throw new Error(`${scheme} ${name}: ${e.message}`);
    } finally {
      await page.close();
    }
  }));
  await context.close();
  return found;
}

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
  await page.goto(process.env.YOKE_MOCK_URL);
  await ready(page);
  assert.equal(await shown(page), 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await openSettings(page);
  await page.getByRole('radio', { name: 'Light' }).click();
  assert.equal(await shown(page), 'light', 'a choice overrides the system');
  const fills = await page.getByRole('radiogroup', { name: 'Theme' }).getByRole('radio').evaluateAll((all) => all.map((b) => getComputedStyle(b).backgroundColor));
  assert.deepEqual(fills, ['rgba(0, 0, 0, 0)', 'rgb(255, 255, 255)', 'rgba(0, 0, 0, 0)'], 'only the chosen one is filled');
  await page.reload();
  await ready(page);
  assert.equal(await shown(page), 'light', 'and survives a reload');
  await openSettings(page);
  await page.getByRole('radio', { name: 'System' }).click();
  assert.equal(await shown(page), 'dark');
  await page.close();
  await screens('light');
  const found = await screens('dark');
  console.log(found.length ? `Too faint on dark:\n${found.join('\n')}` : 'ok');
  assert.equal(found.length, 0, 'text too faint on dark');
} finally {
  await browser.close();
}
