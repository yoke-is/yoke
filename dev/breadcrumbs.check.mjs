// python3 scripts/check-ui.py -- node dev/breadcrumbs.check.mjs OUT_DIR
// Opens every top-level screen, as the host and as an invited Owner, and checks its app bar:
// Chat and Board carry the project bar with the project's name and Discuss or Build pressed; Ship
// and Use the project bar with a "Project › Ship" (or "› Use") breadcrumb and their tab
// pressed; a project's People, Library and Memory a "Project › Page" breadcrumb; every other screen
// "Yoke › Page", except the Inbox, which names whose it is. Every crumb is a button. The host's checks open Site, so the project's name and
// Yoke's own can't be confused. Search (⌘K), Hands and Agent conversations open over a screen rather
// than replace it, and an invited person's sidebar has no Inbox or People. Memory is an Owner's too
// (src/roleFeaturesLogic.ts): an invited Collaborator or Viewer who lands on it gets the chat.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });

// What each bar reads as: its breadcrumb or the project's name (P stands for the project open),
// then the project bar's pressed tab.
const chat = 'P, Discuss pressed';
const screens = {
  host: [
    ['chat', chat, { view: 'chat' }],
    ['board', 'P, Build pressed', { view: 'board' }],
    ['deploy', 'P › Ship, Ship pressed', { view: 'deploy' }],
    ['shipped', 'P › Use, Use pressed', { view: 'shipped' }],
    ['library', 'P › Library', { view: 'library' }],
    ['memory', 'P › Memory', { view: 'memory' }],
    ['inbox', "Ana Lee's Inbox", { mode: 'inbox' }],
    ['people', 'P › People', { mode: 'people' }],
    ['settings', 'Yoke › Settings', { mode: 'settings' }],
    ['add-project', 'Yoke › Add project', { mode: 'add' }],
  ],
  owner: [
    ['chat', chat, { view: 'chat' }],
    ['deploy', 'P › Ship, Ship pressed', { view: 'deploy' }],
    ['shipped', 'P › Use, Use pressed', { view: 'shipped' }],
    ['library', 'P › Library', { view: 'library' }],
    ['memory', 'P › Memory', { view: 'memory' }],
    ['settings', 'Yoke › Settings', { mode: 'settings' }],
    ['add-project', 'Yoke › Add project', { mode: 'add' }],
  ],
  collaborator: [['memory', chat, { view: 'memory' }], ['deploy', 'P › Ship, Ship pressed', { view: 'deploy' }]],
  viewer: [['memory', chat, { view: 'memory' }], ['deploy', 'P › Ship, Ship pressed', { view: 'deploy' }]],
};

function readBar() {
  const bar = document.querySelector('header.app-bar');
  if (!bar) return 'no app bar';
  const crumb = bar.querySelector('.page-breadcrumb');
  if (crumb) {
    const parts = [...crumb.children].filter((c) => c.getAttribute('aria-hidden') !== 'true');
    if (parts.some((c) => !(c.matches('button') || c.querySelector(':scope > button')))) return `a crumb that isn't a button: ${crumb.textContent}`;
    if (crumb.querySelector('[aria-current="page"]') !== [...crumb.querySelectorAll('button')].at(-1)) return 'the last crumb is not the current page';
  }
  const named = crumb?.textContent ?? bar.querySelector('h1')?.textContent;
  if (!named) return `no breadcrumb or name: ${bar.textContent.trim().slice(0, 40)}`;
  const pressed = bar.querySelector('.view-toggle button[aria-pressed="true"]');
  return pressed ? `${named}, ${pressed.getAttribute('aria-label')} pressed` : named;
}

const browser = await chromium.launch({ headless: true });
const results = [];
const errors = [];
try {
  for (const [who, list] of Object.entries(screens)) {
    const role = who === 'host' ? 'host' : 'guest';
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    // The mock's first read of the local beads file is refused by the page's own access rules; the
    // board falls back to its fixture, as other checks also allow.
    page.on('pageerror', (error) => { if (!/beads\.local\.json.*access control/.test(error.message)) errors.push(`${who}: ${error.message}`); });
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = role === 'host' ? '?signedin=1&silent=1&update=none' : `?signedin=1&silent=1&update=none&mode=guest&access=${who}`;
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const actual = await page.evaluate(async () => (await import('/src/app.ts')).state.role);
    assert.equal(actual, role, `The mock opened as ${actual}, not ${role}`);
    const projectName = await page.evaluate(async (host) => {
      const app = await import('/src/app.ts');
      if (host) app.select('01SEEDREMOTEREPO');
      return app.selectedProject().name;
    }, role === 'host');
    if (role === 'host') assert.equal(projectName, 'Site');
    for (const [name, pattern, go] of list) {
      const expected = pattern.replace(/^P\b/, () => projectName);
      await page.evaluate(async (go) => {
        const app = await import('/src/app.ts');
        app.setMode({ kind: 'view' });
        if (go.view) app.setView(go.view);
        if (go.mode) app.setMode({ kind: go.mode });
      }, go);
      // Redraws are coalesced, so wait for this screen's bar rather than a fixed time.
      await page.waitForFunction(({ expected, read }) => new Function(`return (${read})()`)() === expected,
        { expected, read: readBar.toString() }, { timeout: 5000 }).catch(() => {});
      const seen = await page.evaluate((read) => new Function(`return (${read})()`)(), readBar.toString());
      await page.screenshot({ path: join(output, `${who}-${name}.png`) });
      results.push({ role: who, screen: name, expected, seen });
    }
    if (role === 'host') {
      // Clicking crumbs for real: what the bar shows after each press.
      const read = () => page.evaluate((r) => new Function(`return (${r})()`)(), readBar.toString());
      const press = async (from, label, expected) => {
        await page.evaluate(async (from) => {
          const app = await import('/src/app.ts');
          app.setMode({ kind: 'view' });
          app.setView(from.view ?? 'chat');
          if (from.mode) app.setMode(from.mode);
        }, from);
        await page.locator('.page-breadcrumb button', { hasText: label }).first().click();
        await page.waitForFunction(({ expected, r }) => new Function(`return (${r})()`)() === expected,
          { expected, r: readBar.toString() }, { timeout: 5000 }).catch(() => {});
        results.push({ role, screen: `click ${label} from ${JSON.stringify(from)}`, expected, seen: await read() });
      };
      await press({ mode: { kind: 'people' } }, projectName, `${projectName}, Discuss pressed`);
      await press({ mode: { kind: 'people', person: 'you' } }, projectName, `${projectName}, Discuss pressed`);
      await press({ mode: { kind: 'people', person: 'you' } }, 'People', `${projectName} › People`);
      await press({ view: 'library' }, projectName, `${projectName}, Discuss pressed`);
      await press({ view: 'deploy' }, projectName, `${projectName}, Discuss pressed`);
      await press({ view: 'shipped' }, 'Use', `${projectName} › Use, Use pressed`);
      await press({ mode: { kind: 'settings' } }, 'Yoke', `${projectName}, Discuss pressed`);

      // The narrowest window, a long project name and a long person: the section keeps its word,
      // and Here/Away and Stop stay inside the window.
      await page.setViewportSize({ width: 760, height: 600 });
      for (const [screen, go] of [['narrow deploy', { view: 'deploy' }], ['narrow person', { mode: { kind: 'people', person: 'you' } }]]) {
        const fit = await page.evaluate(async (go) => {
          const app = await import('/src/app.ts');
          app.selectedProject().name = 'A project name long enough to fill the bar on its own';
          app.setMode({ kind: 'view' });
          app.setView(go.view ?? 'chat');
          if (go.mode) app.setMode(go.mode);
          await new Promise((r) => setTimeout(r, 300));
          const bar = document.querySelector('header.app-bar');
          // The layout under test is CSS alone, so a long person's name is written straight in.
          const long = 'Maximiliana Featherstonehaugh-Abernathy of the Very Long Surname';
          const current = bar.querySelector('.page-breadcrumb button[aria-current="page"]');
          // The app's own tooltip: each crumb's title is its whole label, read before the text is swapped.
          const titled = [...bar.querySelectorAll('.page-breadcrumb button')].every((b) => b.title === b.textContent);
          if (go.mode?.person) current.textContent = long;
          const end = bar.lastElementChild.getBoundingClientRect();
          const crumbs = [...bar.querySelectorAll('.page-breadcrumb button')];
          // Only the project's name, and a long person's, may be cut: never a crumb between them.
          const cut = crumbs.filter((b) => !b.classList.contains('crumb-lead') && b !== current && b.scrollWidth > b.clientWidth).map((b) => b.textContent);
          if (!go.mode?.person && current.scrollWidth > current.clientWidth) cut.push(current.textContent);
          const longCut = !go.mode?.person || current.scrollWidth > current.clientWidth;
          const lead = bar.querySelector('.crumb-lead').getBoundingClientRect().width;
          return { endIn: end.right <= innerWidth && end.width > 0, overflow: bar.scrollWidth > bar.clientWidth, cut, leadShows: lead >= 30, longCut, titled };
        }, go);
        await page.screenshot({ path: join(output, `host-${screen.replace(' ', '-')}.png`), clip: { x: 0, y: 0, width: 760, height: 60 } });
        results.push({ role, screen, expected: 'fits', seen: fit.endIn && !fit.overflow && fit.cut.length === 0 && fit.leadShows && fit.longCut && fit.titled ? 'fits' : JSON.stringify(fit) });
      }
    }
    await page.close();
  }
} finally {
  await browser.close();
  for (const r of results) console.log(`${r.seen === r.expected ? 'PASS' : 'FAIL'} ${r.role} ${r.screen}: ${r.seen}${r.seen === r.expected ? '' : ` (expected ${r.expected})`}`);
}
assert.deepEqual(errors, [], 'Page errors');
assert.ok(results.every((r) => r.seen === r.expected), 'Some screens lack their bar.');
console.log(`${results.length} screens checked.`);
