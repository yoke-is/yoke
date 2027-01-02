// The first screens (the welcome, and setup) at a small, the usual and a large window, in
// both themes: everything fits or scrolls, the keyboard reaches every control, and setup keeps its
// place and the keyboard's while parts are added.
//   python3 scripts/check-ui.py --base origin/main -- node dev/firstRun.check.mjs OUT_DIR [chromium|webkit]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const tag = process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : '';
await mkdir(out, { recursive: true });
const browser = await (kind === 'webkit' ? webkit : chromium).launch({ headless: true });
const SIZES = { small: [760, 520], usual: [1280, 820], large: [1920, 1200] };
const errors = [];
const open = async (size, colorScheme, relay = 'up') => {
  const [width, height] = SIZES[size];
  const page = await browser.newPage({ viewport: { width, height }, colorScheme });
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=fresh&update=none${relay ? `&relay=${relay}` : ''}`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  if (relay) await page.locator('main textarea[name=link]').waitFor();
  return page;
};
const setUp = async (page) => {
  // By key: WebKit gives a clicked button no focus to hand on.
  await page.getByRole('button', { name: 'Start a project', exact: true }).press('Enter');
  await page.getByRole('button', { name: "Install what's missing", exact: true }).and(page.locator(':enabled')).waitFor();
};
/** Every control and line of words stays inside its card, and nothing is wider than the window. */
const fits = (page, where) => page.evaluate(() => {
  const bad = [];
  const area = document.querySelector('.first-run-scroll');
  if (area.scrollWidth > area.clientWidth) bad.push(`sideways scroll: ${area.scrollWidth} > ${area.clientWidth}`);
  const cards = [...area.querySelectorAll('.first-run-card')];
  for (const card of cards) {
    const c = card.getBoundingClientRect();
    for (const el of card.querySelectorAll('*')) {
      // What a closed fold holds is laid out but not drawn.
      if (!el.checkVisibility()) continue;
      const r = el.getBoundingClientRect();
      if (r.width && (r.left < c.left || r.right > c.right || r.top < c.top || r.bottom > c.bottom)) bad.push(`${el.tagName}.${el.className?.baseVal ?? el.className} leaves its card`);
    }
  }
  const [a, b] = cards.map((x) => x.getBoundingClientRect());
  if (a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom) bad.push('the cards overlap');
  // The last card can be scrolled to.
  area.scrollTop = area.scrollHeight;
  if (cards.at(-1).getBoundingClientRect().bottom > innerHeight) bad.push('the end of the last card is out of reach');
  area.scrollTop = 0;
  return bad;
}).then((bad) => assert.deepEqual(bad, [], where));
/** WebKit on a Mac passes over buttons and links unless Option is held, as Safari does. */
const TAB = kind === 'webkit' ? 'Alt+Tab' : 'Tab';
/** What Tab goes through, by accessible name, each with a focus ring and in view. */
const tabbed = async (page, last) => {
  const names = [];
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press(TAB);
    const at = await page.evaluate(() => {
      const el = document.activeElement;
      const r = el.getBoundingClientRect();
      const label = el.getAttribute('aria-label') ?? el.labels?.[0]?.textContent ?? el.querySelector('b')?.textContent ?? el.textContent;
      return { label, ring: getComputedStyle(el).outlineStyle, seen: r.top >= 0 && r.bottom <= innerHeight };
    });
    assert.equal(at.ring, 'solid', `${at.label} shows focus`);
    assert.ok(at.seen, `${at.label} scrolls into view`);
    names.push(at.label);
    if (at.label === last) return names;
  }
  throw new Error(`Tab never reached ${last}: ${names.join(', ')}`);
};

try {
  for (const theme of ['light', 'dark']) for (const size of Object.keys(SIZES)) {
    const page = await open(size, theme);
    const shot = (name) => page.screenshot({ path: `${out}/${tag}${kind}-${theme}-${size}-${name}.png` });
    await shot('1-welcome');
    const where = `${kind} ${theme} ${size}`;
    // The screens before this change have none of the parts below: their pictures are all they give.
    const after = await page.locator('.first-run').count() > 0;
    if (after) await fits(page, `${where} welcome`);
    await setUp(page);
    await shot('2-setup');
    if (after) await fits(page, `${where} setup`);
    await page.close();
  }

  // The keyboard alone, in the smallest window.
  const page = await open('small', 'light');
  // Option brings WebKit to links on a Mac only.
  const links = kind === 'webkit' && process.platform !== 'darwin' ? [] : ['The Operating Handbook', 'Docs'];
  assert.deepEqual(await tabbed(page, links.at(-1) ?? 'Join'), ['Start a project', 'Log in', 'Have an invite link?', 'Join', ...links]);
  await setUp(page);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Make a project without agents', 'setup starts on its first button');
  assert.equal(await page.locator('.first-run-parts li').count(), 5);
  for (const name of ['Install Claude Code', 'Install Swarm engine', 'Install bd (beads)', "Use Yoke's tmux", 'Sign in…']) await page.getByRole('button', { name, exact: true }).waitFor();

  // Adding one part leaves the page where it was and the keyboard on the next thing to press.
  const area = page.locator('.first-run-scroll');
  const tmux = page.getByRole('button', { name: "Use Yoke's tmux", exact: true });
  await tmux.focus();
  await area.evaluate((el) => (el.scrollTop = 120));
  const top = await area.evaluate((el) => el.scrollTop);
  assert.ok(top > 0, 'this window is small enough to scroll');
  await page.keyboard.press('Enter');
  await page.locator('li', { hasText: 'A place to work' }).getByText('Ready', { exact: true }).waitFor();
  await page.getByRole('button', { name: "Install what's missing", exact: true }).and(page.locator(':enabled')).waitFor();
  assert.equal(await area.evaluate((el) => el.scrollTop), top, 'the page stays where it was');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Install what's missing");
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Sign in…', exact: true }).and(page.locator(':enabled')).waitFor();
  await page.getByText('Four are already on this Mac.').waitFor();
  await page.getByRole('button', { name: 'Sign in…', exact: true }).click();
  await page.getByRole('button', { name: 'Choose a folder and open its lead agent…', exact: true }).waitFor();
  await page.getByText('All of them are ready.').waitFor();
  await fits(page, `${kind} small ready`);
  await page.screenshot({ path: `${out}/${tag}${kind}-light-small-3-ready.png` });
  await page.setViewportSize({ width: 1280, height: 820 });
  await fits(page, `${kind} usual ready`);
  await page.screenshot({ path: `${out}/${tag}${kind}-light-usual-3-ready.png` });
  const go = await page.getByRole('button', { name: /Choose a folder/ }).boundingBox();
  assert.ok(go.y + go.height < 820, 'the button that opens a folder shows without scrolling');
  await page.close();

  // With no way to reach Yoke's server there is nothing to join.
  const alone = await open('usual', 'light', '');
  assert.equal(await alone.locator('form').count(), 0);
  await fits(alone, `${kind} without the relay`);
  await alone.screenshot({ path: `${out}/${tag}${kind}-light-usual-4-no-relay.png` });
  await alone.close();
  assert.deepEqual(errors, []);
  console.log(`${kind}: both first screens fit at three sizes in both themes, by keyboard too`);
} finally {
  await browser.close();
}
