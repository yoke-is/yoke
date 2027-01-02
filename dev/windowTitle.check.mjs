// Headless check that the window's title names the project on screen: with its subtitle, without one,
// after a switch, a rename and a new subtitle, in front of Settings, and
// on the first-run screen. The mock shows the title
// Yoke asks the Mac for as the page's title, with the badge's count before it. With OUT_DIR it draws
// that title in a stand-in for the Mac's title bar over the page: no app window is opened.
//   python3 scripts/check-ui.py --base origin/main -- node dev/windowTitle.check.mjs [OUT_DIR]
// SHOT_TAG=before skips the asserts and only takes the picture.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? null;
const tag = process.env.SHOT_TAG ?? 'now';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 620 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(20_000);
  await page.goto(`${process.env.YOKE_MOCK_URL}?update=none&silent&signedin=1`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const title = async () => (await page.title()).replace(/^\(\d+\) /, '');
  const is = async (want) => {
    if (tag === 'before') return;
    await page.waitForFunction((t) => document.title.replace(/^\(\d+\) /, '') === t, want, { timeout: 5_000 }).catch(() => {});
    assert.equal(await title(), want);
    console.log(`ok: ${want}`);
  };
  const app = (fn, arg) => page.evaluate(`(async (arg) => { const app = await import('/src/app.ts'); return (${fn})(app, arg); })(${JSON.stringify(arg)})`);
  const [first, second] = await app((a) => a.state.projects.map(({ id, name }) => ({ id, name })));
  await app((a, id) => a.select(id), first.id);
  await app((a, p) => a.renameProject(p.id, p.name, 'Building Yoke'), first);
  await is(`${first.name}: Building Yoke`);
  if (out) {
    // Drawn from the title the app asked for; a real title bar also has the Mac's own font and spacing.
    const text = tag === 'before' ? 'Yoke' : await title();
    await page.evaluate((t) => {
      const bar = document.createElement('div');
      bar.textContent = t;
      bar.style.cssText = 'height:28px;line-height:28px;text-align:center;background:#ececec;border-bottom:1px solid #cfcfcf;color:#333;font:600 13px/28px -apple-system,sans-serif;position:relative';
      const lights = document.createElement('span');
      lights.style.cssText = 'position:absolute;left:12px;top:8px;width:12px;height:12px;border-radius:50%;background:#ff5f57;box-shadow:20px 0 #febc2e,40px 0 #28c840';
      bar.append(lights);
      document.body.prepend(bar);
    }, text);
    await page.screenshot({ path: `${out}/window-title-${tag}.png`, clip: { x: 0, y: 0, width: 1100, height: 260 } });
  }
  await app((a) => a.setMode({ kind: 'settings' }));
  await is(`${first.name}: Building Yoke`);
  await app((a, p) => { a.select(p.id); return a.renameProject(p.id, p.name, ''); }, second);
  await is(second.name);
  await app((a, p) => a.renameProject(p.id, 'New name', ''), second);
  await is('New name');
  await app((a, id) => a.select(id), first.id);
  await is(`${first.name}: Building Yoke`);
  // On the first-run screen no project is on screen, though one may be selected.
  await app((a) => { a.state.role = 'fresh'; a.setMode({ kind: 'view' }); a.render(); });
  await is('Yoke');
  // Nor on the setup checklist.
  await app((a, id) => { a.state.role = 'host'; a.select(id); a.render(); }, first.id);
  await is(`${first.name}: Building Yoke`);
  await app((a) => { a.state.setup = true; a.render(); });
  await is('Yoke');
  console.log('window title check passed');
} finally {
  await browser.close();
}
