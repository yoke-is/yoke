// Headless check of the sidebar's two lists, projects and agent conversations, at the default and the
// smallest window: counts stay inside the sidebar, and agent conversations leave the projects their room.
//   python3 scripts/check-ui.py -- node dev/sidebarSections.check.mjs OUT_DIR
// With --base 6658cce6 it also takes before shots, from when each list kept its own height; that run fails.
import { chromium } from 'playwright-core';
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
  const edge = box(side), list = box(side.querySelector('.side-lists, .projects')), projects = box(side.querySelector('.projects'));
  const inView = (el) => box(el).top >= list.top - 1 && box(el).bottom <= list.bottom + 1;
  const badges = [...side.querySelectorAll('.unread-badge')], talk = [...side.querySelectorAll('.agent-talk button')];
  return {
    outside: [...talk, ...badges].filter((el) => box(el).left < edge.left || box(el).right > edge.right).map((el) => el.textContent),
    cut: badges.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
    projectsInView: [...side.querySelectorAll('.projects > li')].filter(inView).length,
    projectsRoom: Math.round(Math.min(list.bottom, projects.bottom) - Math.max(list.top, projects.top)),
    accountInView: box(side.querySelector('.account')).bottom <= innerHeight,
    lastAgentsInView: inView(talk.at(-1)),
    underProjects: document.elementFromPoint(list.left + 60, list.top + 12)?.closest('.proj, .agent-talk button, .side-head')?.className,
    marked: ['.proj[aria-current]', '.agent-talk [aria-current]'].map((row) => side.querySelector(row)).map((el) => el && getComputedStyle(el).backgroundColor),
    // A project's name, wrapped or not, never runs under its share badge.
    nameOverBadge: [...side.querySelectorAll('.projects > li')].flatMap((li) => {
      const badge = li.querySelector(':scope > .alloc-badge'), name = li.querySelector('.proj .name');
      if (!badge || !name || !box(badge).width) return [];
      const b = box(badge);
      return lines(name).some((r) => r.right > b.left && r.left < b.right && r.bottom > b.top && r.top < b.bottom) ? [nameText(name)] : [];
    }),
    // Each name stays on one line, never broken inside a word.
    nameWrapped: [...side.querySelectorAll('.proj .name')].filter((name) => new Set(lines(name).map((r) => Math.round(r.top))).size > 1).map(nameText),
    // A name cut short still shows in full in its row's tooltip.
    cutWithoutTooltip: [...side.querySelectorAll('.proj .name-text')]
      .filter((name) => name.scrollWidth > name.clientWidth && !name.closest('.proj').title.startsWith(name.textContent))
      .map((name) => name.textContent),
  };
};

const browser = await chromium.launch({ headless: true });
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
    const talk = page.locator('.agent-talk button');
    await talk.locator('.unread-badge').nth(names.length - 1).waitFor({ state: 'attached' });
    await page.screenshot({ path: `${out}/${tag}-${width}-lists.png` });
    const first = await page.evaluate(measure);
    const hidden = await page.addStyleTag({ content: '.side-group { display: none; }' });
    const alone = await page.evaluate(measure);
    await hidden.evaluate((style) => style.remove());

    // Open the longest name's agents, scroll to the last row, and let the window redraw.
    await talk.nth(1).click();
    await talk.last().scrollIntoViewIfNeeded();
    await page.mouse.move(width - 30, height / 2);
    await page.evaluate(async () => (await import('/src/app.ts')).render());
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${tag}-${width}-scrolled.png` });
    const scrolled = await page.evaluate(measure);
    console.log(tag, `${width}x${height}`, JSON.stringify({ first, alone: alone.projectsRoom, scrolled }));

    for (const at of [first, scrolled]) {
      assert.deepEqual(at.outside, [], 'every row and count stays inside the sidebar');
      assert.deepEqual(at.cut, [], 'every count shows whole');
      assert.deepEqual(at.nameOverBadge, [], 'no project name runs under its share badge');
      assert.deepEqual(at.nameWrapped, [], 'every project name stays on one line');
      assert.deepEqual(at.cutWithoutTooltip, [], 'a name cut short shows in full in its tooltip');
      assert(at.accountInView, 'the rows below the lists stay on screen');
    }
    assert.equal(first.projectsRoom, alone.projectsRoom, 'projects keep the room they have without agent conversations');
    assert(first.projectsInView > 0, 'at least one whole project shows');
    assert(scrolled.lastAgentsInView, 'a redraw keeps the reading position');
    assert.notEqual(scrolled.underProjects, 'add', 'agent rows are under their own heading, never under Projects');
    const [project, agents] = scrolled.marked;
    assert.equal(agents, project, 'the open conversation is marked like the selected project');
    await talk.last().focus();
    for (let up = 1; up < names.length; up++) {
      await page.keyboard.press('Shift+Tab');
      const shown = await page.evaluate(() => {
        const el = document.activeElement, { left, top } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(left + 60, top + 4));
      });
      assert(shown, 'keyboard focus never stops on a row under the heading');
    }

    // Put the selected row across the lower edge of the scrollport, directly above People.
    await talk.first().click();
    await talk.first().evaluate((row) => {
      const list = row.closest('.side-lists');
      list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().bottom + 16;
    });
    const boundary = await talk.first().evaluate((row) => {
      const list = row.closest('.side-lists').getBoundingClientRect();
      const { top, bottom } = row.getBoundingClientRect();
      return { top, bottom, clip: list.bottom, width: row.closest('.side').clientWidth };
    });
    await page.screenshot({ path: `${out}/${tag}-${width}-sidebar-people.png`, clip: {
      x: 0, y: Math.floor(boundary.clip) - 90, width: boundary.width, height: 150,
    } });
    assert(boundary.top < boundary.clip && boundary.clip < boundary.bottom, 'the selected row straddles the bottom of the scrollport');
    const people = await page.getByRole('button', { name: /^People\b/ }).boundingBox();
    assert(boundary.clip < people.y, `the scrollport ends at ${boundary.clip} and People starts at ${people.y}`);
    await page.close();
  } catch (e) {
    failures.push(`${width}x${height}: ${e.message}`);
  }
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
}
