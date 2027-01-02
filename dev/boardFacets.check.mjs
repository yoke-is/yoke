import assert from 'node:assert/strict';
// Run: python3 scripts/check-ui.py -- node dev/boardFacets.check.mjs
// Risk is one purple pill with the level's name on a card, in the task panel and on the Risk filter
// button. On a task it also says whether agents go ahead or ask first, and a ? in the panel opens what
// every level means, for an invited person too. And the Size, Priority and Risk filters beside the Board tab narrow the lanes.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
const out = process.env.BOARD_SHOTS ?? mkdtempSync(join(tmpdir(), 'board-facets-'));
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const card = page.locator('.card[data-bead="yoke-7k2.6"]');
  await card.waitFor();
  // These find an element, then read it in a second step. One a redraw replaced in between is heard as
  // nothing, has no box and can't be shot, so it's found and read again.
  const locators = Object.getPrototypeOf(card);
  for (const name of ['ariaSnapshot', 'boundingBox', 'screenshot']) {
    const once = locators[name];
    locators[name] = async function (...args) {
      for (const until = Date.now() + 20_000; Date.now() < until;) {
        const got = await once.apply(this, args).catch((e) => {
          if (!/not attached to the DOM|not visible or not an HTMLElement/.test(e.message)) throw e;
        });
        if (got) return got;
      }
      throw new Error(`${name} found nothing to read in ${this}`);
    };
  }
  // Found and read in one step in the page: a redraw between the two leaves a replaced element, whose
  // computed style is empty.
  const look = async (sel) => (await page.waitForFunction((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const c = getComputedStyle(el);
    return { text: el.textContent, border: c.borderTopColor, background: c.backgroundColor };
  }, sel)).jsonValue();
  // The words come once the risk line is read, just after the tasks.
  await page.locator('.card[data-bead="yoke-7k2.6"] .risk-pill', { hasText: '·' }).waitFor();
  const onCard = await look('.card[data-bead="yoke-7k2.6"] .risk-pill');
  console.log({ onCard });
  assert.equal(onCard.text, 'Medium · Asks first');
  assert.equal(onCard.border, 'rgb(124, 58, 237)');
  // A screen reader hears the pill as a risk, not a bare "Medium" after the priority's own "Medium".
  const heard = await card.ariaSnapshot();
  console.log(heard);
  assert.match(heard, /Medium risk, asks first/, 'a screen reader hears the card\'s risk as "Medium risk, asks first"');
  await card.screenshot({ path: `${out}/card-${tag}.png` });

  const all = await page.locator('.lanes .card[data-bead]').count();
  const choose = async (name, value) => {
    await page.locator(`.board-filters button[name="filter-${name}"]`).click();
    await page.locator(`.board-filter-menu .filter-item[data-value="${value}"]`).click();
  };
  assert.equal(await page.evaluate(() => document.querySelector('.board-view .board-main').previousElementSibling?.className ?? null), null, 'no filter row over the lanes');
  await choose('risk', 'medium');
  const kept = await page.locator('.lanes .card[data-bead]').count();
  const inFilter = await look('.filter-menu-wrap[data-filter="risk"] .risk-pill');
  console.log({ all, kept, inFilter });
  assert(kept < all, 'the risk filter narrows the lanes');
  assert.deepEqual(inFilter, { ...onCard, text: 'Medium' }, 'the Risk filter shows the same pill, with the level alone');
  assert.match(await page.locator('.board-filters button[name="filter-risk"]').ariaSnapshot(), /Medium risk/, 'the Risk filter\'s pill is heard as a risk too');
  await choose('size', 'M');
  await page.screenshot({ path: `${out}/board-filter-${tag}.png` });
  await page.locator('.board-filters button[name="filter-priority"]').click();
  await page.screenshot({ path: `${out}/board-filter-menu-${tag}.png` });
  await page.keyboard.press('Escape');
  await page.locator('.board-filters').screenshot({ path: `${out}/filters-${tag}.png` });

  await page.locator('.board-filters button.clear').click();
  await card.locator('button.t').click();
  const drawer = page.locator('.drawer');
  await drawer.locator('.risk-pill').waitFor();
  const inPanel = await look('.drawer .risk-pill');
  console.log({ inPanel });
  assert.deepEqual(inPanel, onCard, 'the task panel shows the same pill as the card');
  await drawer.screenshot({ path: `${out}/task-panel-${tag}.png` });
  // Every level's meaning, by keyboard too, inside the panel at any width.
  const meanings = async (p, asks, shot) => {
    const panel = p.locator('.drawer');
    const help = panel.getByRole('button', { name: 'What is a risk level?' });
    // On the pill's own line, clear of it, however long the level's name.
    const [pillBox, helpBox] = await Promise.all([panel.locator('.task-labels .risk-pill'), help].map((l) => l.boundingBox()));
    assert(Math.abs(pillBox.y + pillBox.height / 2 - helpBox.y - helpBox.height / 2) < 3, 'the ? is on the risk\'s line');
    assert(helpBox.x + helpBox.width <= pillBox.x || pillBox.x + pillBox.width <= helpBox.x, 'the ? is clear of the pill');
    await help.focus();
    await p.keyboard.press('Enter');
    const levels = panel.locator('.risk-levels');
    await levels.waitFor();
    const said = await levels.innerText();
    console.log(said);
    assert.match(said, new RegExp(`below Medium, and ${asks} first from Medium up. They always ask before a deployment, whatever its risk`));
    for (const line of [/Low · Safe to try Docs/, /Medium · Asks first Changes/, /High · Asks first Auth/, /Very high · Asks first Irreversible/]) assert.match(said, line);
    assert(await levels.evaluate((el) => el.scrollWidth <= el.clientWidth), 'the meanings fit the panel');
    await panel.screenshot({ path: `${out}/${shot}-${tag}.png` });
  };
  await meanings(page, 'ask you', 'risk-levels');
  // The host's new level reaches the open board at its next look.
  await page.evaluate(() => localStorage.setItem('yoke-mock-risk-levels', JSON.stringify({ low: 'a', medium: 'b', high: 'c', very_high: 'd', autonomy: 'senior', ask_before_merging_at: 'high' })));
  await page.locator('.card[data-bead="yoke-7k2.6"] .risk-pill', { hasText: 'Medium · Safe to try' }).waitFor();

  const context = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const guest = await context.newPage();
  await guest.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&relay=up&update=none`);
  await guest.locator('html[data-mock-ready]').waitFor();
  await guest.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  const theirs = guest.locator('.card[data-bead="yoke-7k2.6"]');
  await theirs.locator('.risk-pill', { hasText: 'Medium · Asks first' }).waitFor();
  assert(await theirs.evaluate((el) => el.scrollWidth <= el.clientWidth), 'the words fit a narrow card');
  await theirs.screenshot({ path: `${out}/guest-card-${tag}.png` });
  await theirs.locator('button.t').click();
  await meanings(guest, 'ask the project owner', 'guest-risk-levels');
  console.log(`shots in ${out}`);
} finally { await browser.close(); }
