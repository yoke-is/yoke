// The README's app pictures (docs/readme/*.webp): the real UI in dev/mock.html, headless, showing
// an invented team building an invented hiking app. Needs cwebp.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/readmeShots.mjs [OUT_DIR]
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const url = new URL(process.env.YOKE_MOCK_URL);
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use the local dev mock');
const out = resolve(process.argv[2] ?? 'docs/readme');
const csp = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8')).app.security.csp;

const NOW = Date.UTC(2026, 5, 9, 10, 42);
const PROJECT = '01README';
const ago = (minutes) => NOW - minutes * 60_000;
const iso = (minutes) => new Date(ago(minutes)).toISOString();

const projects = [
  { id: PROJECT, name: 'Trailhead', folder: '/Users/me/code/trailhead', kitchen: { host: 'local', name: 'trailhead' }, chief: 'Atlas' },
  { id: '01README2', name: 'Trailhead site', folder: '/Users/me/code/trailhead-site', kitchen: { host: 'local', name: 'trailhead-site' }, chief: 'Sage' },
];

const task = (n, title, status, rest = {}) => ({ id: `trail-${n}`, title, status, issue_type: 'task', created_at: iso(300), updated_at: iso(10), ...rest });
const beads = [
  { id: 'trail-10', title: 'Offline maps', status: 'open', issue_type: 'epic', priority: 1, rank: 1 },
  { id: 'trail-20', title: 'Share a hike', status: 'open', issue_type: 'epic', priority: 2, rank: 2 },
  { id: 'trail-30', title: 'Trail conditions', status: 'open', issue_type: 'epic', priority: 2, rank: 3 },
  task(11, 'Save map tiles for a whole trail', 'in_progress', { parent: 'trail-10', assignee: 'Ana Lee', priority: 1 }),
  task(12, 'Download button you can hit in gloves', 'in_progress', { parent: 'trail-10', assignee: 'Marcus Webb', priority: 1 }),
  task(13, 'Test the map in airplane mode', 'in_progress', { parent: 'trail-10', assignee: 'Ana Lee' }),
  task(14, 'Show how much space a map needs', 'open', { parent: 'trail-10' }),
  task(15, 'Cap each map at 200 MB', 'closed', { parent: 'trail-10', assignee: 'Ana Lee', closed_at: iso(40) }),
  task(21, 'Share a hike with one link', 'in_progress', { parent: 'trail-20', assignee: 'Marcus Webb' }),
  task(22, 'Pick a cover photo', 'open', { parent: 'trail-20' }),
  task(23, 'Choose the share-page headline', 'open', { parent: 'trail-20', labels: ['needs-you'] }),
  task(24, 'Draw the route on the share page', 'closed', { parent: 'trail-20', assignee: 'Marcus Webb', closed_at: iso(90) }),
  task(31, 'Report mud, snow or a fallen tree', 'open', { parent: 'trail-30' }),
  task(32, 'Show reports on the map', 'closed', { parent: 'trail-30', assignee: 'Marcus Webb', closed_at: iso(150) }),
];

// Ana is the mock's signed-in person, so Yoke lists these agents under the viewer.
const ana = { name: 'Ana Lee', user_id: 'user_mock', this_mac: false };
const marcus = { name: 'Marcus Webb', user_id: 'm0', this_mac: false };
const agent = (name, backend, owner, active) => ({ name, role: 'eng', state: active ? 'busy' : 'idle', active: active ?? null, active_seconds: 240, backend, owner });
const room = { online: true, hold: false, held: [], members: ['Marcus Webb', 'Lena Ortiz', 'Dev Okafor'].map((name, i) => ({ id: `m${i}`, name, admitted: true, role: i === 2 ? 'viewer' : 'collaborator' })) };
const answers = {
  kitchen_status: { kitchen_id: 'readme', agents: [
    { name: 'sous', role: 'sous', state: 'idle', active: null, backend: 'claude', owner: ana },
    agent('cedar', 'claude', ana, 't11'), agent('finch', 'codex', marcus, 't12'),
    agent('juniper', 'claude', ana, 't13'), agent('maple', 'codex', marcus, 't21'),
  ] },
  agent_brief: { tickets: {
    t11: 'trail-11: Save map tiles for a whole trail', t12: 'trail-12: Download button you can hit in gloves',
    t13: 'trail-13: Test the map in airplane mode', t21: 'trail-21: Share a hike with one link',
  }, last_reports: {} },
  room_view: room,
  room_act: room,
  deploy_inspect: {
    repository: 'trailhead/app', instructions: null, warnings: [], needs_instructions: false, knightwatch: [],
    methods: [{ name: 'GitHub Releases', evidence: 'Published release v2.8.0', candidate: false }],
    head_checks: { sha: '3f2a9c4', state: 'passing', failing: [], pending: [] },
  },
  starter_ci_state: { plan: null, reason: null, pending: null },
  knightwatch_pulls: { mode: 'automatic', pulls: [] },
  site_deploy_state: {
    local: true, site: 'dist', live: 'https://ydp-trailhead.example.workers.dev', access: 'permissioned', skipped: [], can_roll_back: true,
    pack: { state: 'live', paid_until: NOW + 21 * 86_400_000, price_credits: 5 },
    history: [[4, 'Ana Lee', '3f2a9c4'], [190, 'Marcus Webb', 'a81d0e7']].map(([m, by, commit]) => ({ at: ago(m) / 1000, project: PROJECT, action: 'deploy', ok: true, url: 'https://ydp-trailhead.example.workers.dev', by, commit })),
  },
};

const person = (name) => (name === 'Ana Lee' ? undefined : { name, role: 'guest', id: name });
const said = (id, minutes, name, text) => ({ type: 'sent', id, at: ago(minutes), text, to: PROJECT, label: 'Atlas', ...(person(name) && { author: person(name) }) });
const reply = (id, minutes, text) => ({ type: 'reply', id, at: ago(minutes), file: `${id}.md`, seq: null, is_final: true, text });
const thread = [
  said('r1', 9, 'Ana Lee', 'Hikers lose signal right where they need the map. Let’s make maps work offline.'),
  reply('r1', 8, 'On it. Three agents, three pieces:\n\n- **cedar** saves the tiles trail-11\n- **finch** builds the download button trail-12\n- **juniper** tests it in airplane mode trail-13'),
  said('r2', 6, 'Marcus Webb', 'Keep each map under 200 MB. My phone is always full.'),
  reply('r2', 5, 'Done, with a test. trail-15'),
  said('r3', 3, 'Lena Ortiz', 'Make that button bigger. I’ll be wearing gloves.'),
  reply('r3', 2, 'Told finch. It’s now twice the size. trail-12'),
];

await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const open = async (view) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, reducedMotion: 'reduce', timezoneId: 'UTC', locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.clock.setFixedTime(NOW);
    await page.route('**/dev/mock.html*', async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
    });
    await page.route('**/dev/beads.local.json*', (route) => route.fulfill({ json: beads }));
    await page.addInitScript(({ answers, projects, thread, id }) => {
      localStorage.setItem('yoke-mock-projects', JSON.stringify(projects));
      localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(thread));
      // The mock installs its own invoke; answer these commands first and pass on the rest.
      let mock;
      const internals = (window.__TAURI_INTERNALS__ = {});
      Object.defineProperty(internals, 'invoke', {
        configurable: true,
        get: () => mock && ((cmd, args, options) => (Object.hasOwn(answers, cmd) ? Promise.resolve(structuredClone(answers[cmd])) : mock(cmd, args, options))),
        set: (f) => { mock = f; },
      });
    }, { answers, projects, thread, id: PROJECT });
    await page.goto(`${url.href}?signedin=1&silent=1&update=none&relay=up`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async (v) => { localStorage.setItem('yoke.ship', 'deploys'); (await import('/src/app.ts')).setView(v); }, view);
    return page;
  };
  const save = async (page, name, words, height = 800) => {
    // The Inbox count and the project's status colour come in after the view.
    await page.locator('.inbox-badge').waitFor();
    await page.waitForFunction((w) => w.every((x) => document.body.innerText.includes(x)), words);
    await page.evaluate(async () => { await document.fonts.ready; await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
    const png = join(out, `${name}.png`);
    await page.screenshot({ path: png, clip: { x: 0, y: 0, width: 1280, height } });
    execFileSync('cwebp', ['-quiet', '-q', '86', '-resize', '1800', '0', png, '-o', join(out, `${name}.webp`)]);
    await rm(png);
    await page.context().close();
    console.log(`${name}.webp`);
  };
  // Replies show in their thread, so open the one that hands out the work.
  const chat = await open('chat');
  await chat.getByText('1 reply').first().click();
  await save(chat, 'chat', ['Hikers lose signal', 'Three agents, three pieces', 'cedar', 'juniper']);
  await save(await open('board'), 'board', ['Offline maps', 'Share a hike with one link']);
  await save(await open('deploy'), 'deploy', ['ydp-trailhead', 'Permissioned: only signed-in', 'Marcus Webb'], 480);
  const share = await open('chat');
  await share.getByRole('button', { name: /invite people/i }).first().click();
  await save(share, 'multiplayer', ['Copy secret link', 'Dev Okafor']);
} finally {
  await browser.close();
}
