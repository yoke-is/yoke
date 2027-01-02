// Headless check of the sidebar's projects list at the default and the smallest window: counts stay
// inside the sidebar, names stay whole, the list ends above People, and agent conversations are not in
// it (they open from the agents panel).
//   python3 scripts/check-ui.py -- node dev/sidebarSections.check.mjs OUT_DIR [chromium|webkit]
import * as browsers from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
mkdirSync(out, { recursive: true });

// Every project has 2 new lines in its chat; its agents have said more than the 99 a count shows.
const names = ['Yoke', 'Customer onboarding', 'Relay', 'Docs', 'Billing', 'Mobile', 'Voice', 'Support', 'Analytics', 'Brand', 'Hiring', 'Finance'];
const projects = names.map((name, i) => ({ id: `01SIDE${i}`, name, folder: `/Users/me/code/p${i}`, kitchen: { host: 'local', name: `p${i}` } }));
const at = Date.now() - 60 * 60_000;
const thread = (id) => [
  { type: 'sent', id: 'ask', at, text: 'What is left?', to: id, label: 'AD' },
  ...[1, 2].map((n) => ({ type: 'posted', id: `post${n}`, at: at + n, file: `${n}.md`, text: `Update ${n}` })),
  ...Array.from({ length: 120 }, (_, n) => ({ type: 'agent_chat', id: `talk${n}`, at: at + 10 + n, from: { name: 'fern', project: id }, to: { name: 'AD', project: id }, text: `Line ${n + 1}` })),
];
const start = { k: 'sent|ask', n: 0 };
const read = Object.fromEntries(projects.flatMap(({ id }) => [[id, start], [`${id}#agents`, start]]));

const measure = () => {
  // The name's text (in .name-text, or the first text of .name) as drawn: line boxes, clipped where an ellipsis hides the rest.
  const nameNode = (name) => name.querySelector('.name-text') ?? name.firstChild;
  const nameText = (name) => nameNode(name).textContent;
  const lines = (name) => {
    const node = nameNode(name), text = document.createRange();
    text.selectNodeContents(node);
    const clip = node.nodeType === 1 && getComputedStyle(node).overflowX === 'hidden' ? node.getBoundingClientRect() : null;
    return [...text.getClientRects()].map((r) => clip ? new DOMRect(r.left, r.top, Math.max(0, Math.min(r.right, clip.right) - r.left), r.height) : r).filter((r) => r.width > 0);
  };
  const side = document.querySelector('nav.side'), box = (el) => el.getBoundingClientRect();
  const edge = box(side), menu = side.querySelector('.project-menu'), list = box(menu);
  const inView = (el) => box(el).top >= list.top - 1 && box(el).bottom <= list.bottom + 1;
  const badges = [...side.querySelectorAll('.unread-badge')];
  return {
    talk: side.querySelectorAll('.agent-talk, [aria-label="Agent conversations"]').length,
    outside: badges.filter((el) => box(el).left < edge.left || box(el).right > edge.right).map((el) => el.textContent),
    cut: badges.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
    projectsInView: [...side.querySelectorAll('.projects > li')].filter(inView).length,
    accountInView: box(side.querySelector('.account')).bottom <= innerHeight,
    menuInView: list.bottom <= innerHeight,
    // No project is given a share of the agents.
    shares: [...side.querySelectorAll('.projects > li')].map((li) => li.textContent).filter((t) => /\d%/.test(t)),
    // Each name stays on one line, never broken inside a word.
    nameWrapped: [...side.querySelectorAll('.proj .name')].filter((name) => new Set(lines(name).map((r) => Math.round(r.top))).size > 1).map(nameText),
    // A name cut short still shows in full in its row's tooltip.
    cutWithoutTooltip: [...side.querySelectorAll('.proj .name-text')]
      .filter((name) => name.scrollWidth > name.clientWidth && !name.closest('.proj').title.startsWith(name.textContent))
      .map((name) => name.textContent),
  };
};

const engine = process.argv[3] ?? 'chromium';
const browser = await browsers[engine].launch({ headless: true });
const failures = [];
try {
  for (const [width, height] of [[1280, 820], [760, 520]]) try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
    await page.addInitScript(({ projects, threads, read }) => {
      if (localStorage.getItem('yoke.inbox.read')) return;
      localStorage.setItem('yoke-mock-projects', JSON.stringify(projects));
      for (const [id, events] of Object.entries(threads)) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events));
      localStorage.setItem('yoke.inbox.read', JSON.stringify({ host: read }));
    }, { projects, threads: Object.fromEntries(projects.map(({ id }) => [id, thread(id)])), read });
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // The projects are in the dropdown under the current one: open it.
    await page.locator('nav.side .project-switch').click();
    const rows = page.locator('nav.side .project-menu .proj');
    // The open project's chat is read on screen: every other project has a count.
    await rows.locator('.unread-badge').nth(names.length - 2).waitFor({ state: 'attached' });
    await page.screenshot({ path: `${out}/${tag}-${width}-lists.png` });
    const first = await page.evaluate(measure);
    console.log(tag, engine, `${width}x${height}`, JSON.stringify(first));
    assert.equal(first.talk, 0, 'agent conversations are not listed in the sidebar');
    assert.deepEqual(first.outside, [], 'every count stays inside the sidebar');
    assert.deepEqual(first.cut, [], 'every count shows whole');
    assert.deepEqual(first.shares, [], 'no project shows a percentage of the agents');
    assert.deepEqual(first.nameWrapped, [], 'every project name stays on one line');
    assert.deepEqual(first.cutWithoutTooltip, [], 'a name cut short shows in full in its tooltip');
    assert(first.accountInView, 'the rows below the list stay on screen');
    assert(first.menuInView, 'the open dropdown ends on screen');
    assert(first.projectsInView > 0, 'at least one whole project shows');

    // A redraw, as when a message comes in another project, builds the list anew and leaves it where it was scrolled.
    const places = await page.evaluate(async () => {
      const { render } = await import('/src/app.ts');
      const menu = () => document.querySelector('nav.side .project-menu');
      const was = menu();
      was.scrollTop = was.scrollHeight;
      const before = was.scrollTop;
      render();
      while (was.isConnected) await new Promise(requestAnimationFrame);
      return { before, after: menu().scrollTop };
    });
    assert(places.before > 0, 'the list is long enough to scroll');
    assert.equal(places.after, places.before, 'a redraw leaves the list where it was scrolled');

    // The last project scrolls into view inside the dropdown, and picking it switches to it.
    const last = rows.last();
    const lastName = await last.locator('.name-text').innerText();
    await last.scrollIntoViewIfNeeded();
    const fits = await last.evaluate((row) => {
      const menu = row.closest('.project-menu').getBoundingClientRect(), r = row.getBoundingClientRect();
      return r.top >= menu.top - 1 && r.bottom <= menu.bottom + 1;
    });
    await page.screenshot({ path: `${out}/${tag}-${width}-menu-end.png` });
    assert(fits, 'the last project scrolls whole into the dropdown');
    await last.click();
    await page.locator('nav.side .project-menu').waitFor({ state: 'detached' });
    assert.equal(await page.locator('nav.side .project-switch .name-text').innerText(), lastName, 'picking it switches to it');
    await page.close();
  } catch (e) {
    failures.push(e);
    console.log(`${width}x${height} FAILED: ${e.message}`);
  }
  if (failures.length) throw failures[0];
} finally {
  await browser.close();
}
