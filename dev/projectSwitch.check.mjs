// Headless check that ⌘1–⌘9 into a large project shows its name and chat within 100 ms of the key,
// with every backend read the switch starts held unanswered: 3,000 chat lines and 600 tasks.
// Prints each switch's time from the key event to the frame that shows both, and how many times
// the window was redrawn before that frame. Then the same for the first switch after a launch: the
// app opens on another project in a new browser profile, and the large one was never drawn.
//   python3 scripts/check-ui.py --base origin/main -- node dev/projectSwitch.check.mjs
// LIMIT_MS=0 only measures. RUNS is how many switches (default 9), and launches; the median is what
// must be fast, since one switch can land on another program's burst of work. ENGINE=webkit times
// WebKit, which the Mac app uses.
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { ID } from './threadFixture.mjs';

const limit = Number(process.env.LIMIT_MS ?? 100);
const runs = Number(process.env.RUNS ?? 9);
/** No redraw for this long: the switch before has finished drawing. */
const QUIET_MS = 300;
const LAST = 'The last thing said in the large project.';
const task = (i) => `yoke-big${i}`;
const events = Array.from({ length: 1500 }, (_, i) => [
  { type: 'posted', id: `q${i}`, at: 1_001 + i * 10, file: `q${i}.md`, text: i === 1499 ? LAST : `**${task(i % 600)}** is under way, after ${task((i + 7) % 600)}.\n\n- The first part is done.\n- The second waits on \`${task((i + 11) % 600)}\`.\n\nMore when it lands.` },
]).flat();
const tasks = Array.from({ length: 600 }, (_, i) => ({ id: task(i), title: `Task number ${i}`, status: ['open', 'in_progress', 'closed'][i % 3], issue_type: 'task', priority: i % 4, labels: [], dependencies: [], created_at: '2026-12-01T10:00:00Z' }));

/** Where the mock keeps its projects, for a launch that opens on another project than the large one. */
const SITE_FIRST = [
  { id: '01SEEDREMOTEREPO', name: 'Site', folder: '/Users/me/code/site', kitchen: { host: 'imac', name: 'site' } },
  { id: ID, name: 'Yoke', folder: '/Users/me/agents/yoke', kitchen: { host: 'local', name: 'yoke' }, chief: 'AD' },
];

const isWebkit = process.env.ENGINE === 'webkit';
/** Headless Chromium can leave 150 ms between the frames of an empty page on a busy Mac, longer than
 *  the switch itself takes. So it draws each frame as soon as it can, and the longest wait for one
 *  on a 60 Hz screen is added to every time. */
const FRAME_MS = isWebkit ? 0 : 1000 / 60;
const browser = isWebkit
  ? await webkit.launch({ headless: true })
  : await chromium.launch({ headless: true, args: ['--disable-gpu-vsync', '--disable-frame-rate-limit'], ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
const errors = [];

/** The app, launched in a profile of its own on `projects` (the mock's, unless given). Without
 *  `read`, the task lists it asks for never come. */
async function launch(projects, read = true) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/dev/beads.local.json*', (r) => read && r.fulfill({ json: tasks, headers: { etag: '"large"' } }));
  await page.addInitScript(([key, events, projects]) => {
    localStorage.setItem(key, JSON.stringify(events));
    if (projects) localStorage.setItem('yoke-mock-projects', JSON.stringify(projects));
  }, [`yoke-mock-thread-${ID}`, events, projects]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => {
    // Kept here because waitForFunction takes an async predicate's promise as true, and never waits.
    window.__app = (await import('/src/app.ts')).state;
    window.__chat = (await import('/src/chat.ts')).chat;
    const inside = window.__TAURI_INTERNALS__;
    const invoke = inside.invoke;
    window.__held = [];
    inside.invoke = (cmd, ...rest) => (window.__hold ? new Promise((answer) => window.__held.push({ cmd, go: () => answer(invoke(cmd, ...rest)) })) : invoke(cmd, ...rest));
    window.__drew = () => { window.__draws = (window.__draws ?? 0) + 1; };
  });
  return page;
}

/** What the project on screen read has landed. */
const statusRead = (page) => page.waitForFunction(() => typeof window.__app.status.get(window.__app.selected) === 'object');

/** The large project's task list has been read: its replies name tasks by their pills. */
const tasksRead = (page) => page.waitForFunction((id) => window.__chat.beadIds.get(id)?.size === 600, ID);

/** From Site, press ⌘`digit` for the large project, with every read held: how long until it shows. */
async function timeSwitch(page, digit) {
  await page.locator('.project-switch .name-text').getByText('Site', { exact: true }).waitFor();
  // Let what Site read land and its last redraw pass, so the switch is timed alone.
  await statusRead(page);
  await page.evaluate(async (quiet) => {
    for (let seen = -1; seen !== window.__draws; ) {
      seen = window.__draws;
      await new Promise((r) => setTimeout(r, quiet));
    }
  }, QUIET_MS);
  await page.evaluate(([last, digit]) => {
    window.__hold = true;
    window.__draws = 0;
    window.__shown = new Promise((done) => {
      addEventListener('keydown', function pressed(e) {
        if (e.key !== digit) return; // The ⌘ itself comes first.
        removeEventListener('keydown', pressed, true);
        const look = () => requestAnimationFrame(() => {
          const thread = document.querySelector('.thread');
          const box = thread?.getBoundingClientRect();
          const said = [...(thread?.querySelectorAll('[data-msg]') ?? [])].at(-1);
          const at = said?.getBoundingClientRect();
          const named = document.querySelector('.project-switch .name-text')?.textContent === 'Yoke';
          if (!named || !said?.textContent.includes(last) || at.top >= box.bottom || at.bottom <= box.top) return look();
          const draws = window.__draws;
          // A task queued from a frame runs once that frame is painted.
          const painted = new MessageChannel();
          painted.port1.onmessage = () => done({ ms: performance.now() - e.timeStamp, draws });
          painted.port2.postMessage(0);
        });
        look();
      }, true);
    });
  }, [LAST, digit]);
  await page.keyboard.press(`Meta+${digit}`);
  const { ms, draws } = await page.evaluate(() => window.__shown);
  const held = await page.evaluate(() => { window.__hold = false; const h = window.__held.splice(0); h.forEach((x) => x.go()); return h.map((x) => x.cmd); });
  assert.ok(held.includes('kitchen_status'), 'the switch read the project’s status, held here');
  return { ms: Math.round(ms + FRAME_MS), draws };
}

const slow = [];
function report(what, times) {
  const sorted = times.map((t) => t.ms).sort((a, b) => a - b);
  const median = sorted[runs >> 1];
  console.log(`${process.env.SHOT_TAG ?? 'after'}: ${what}: median ${median} ms, ${sorted[0]}–${sorted.at(-1)} ms; redraws before it showed: ${times.map((t) => t.draws).join(' ')}`);
  if (limit && median > limit) slow.push(`${what} took ${median} ms, over ${limit} ms`);
}

try {
  const page = await launch();
  await page.locator('.thread').getByText(LAST).waitFor();
  await tasksRead(page);
  const back = [];
  for (let i = 0; i < runs; i++) {
    await page.keyboard.press('Meta+2');
    back.push(await timeSwitch(page, '1'));
    await statusRead(page);
  }
  report('⌘1 back into the project, 3,000 chat lines and 600 tasks', back);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${process.env.SHOT_TAG ?? 'after'}.png` });
  await page.context().close();

  // The launch reads every project's tasks once their swarms are ready. A first switch before that
  // shows the messages before their task pills, and a later one draws both.
  for (const read of [false, true]) {
    const first = [];
    for (let i = 0; i < runs; i++) {
      const page = await launch(SITE_FIRST, read);
      // Every project's chat is read at launch, whichever one is on screen.
      await page.waitForFunction(([id, n]) => window.__chat.threads.get(id)?.length === n, [ID, events.length]);
      if (read) await tasksRead(page);
      else assert.ok(!(await page.evaluate((id) => window.__chat.beadIds.has(id), ID)), 'the large project was not shown before');
      first.push(await timeSwitch(page, '2'));
      await page.context().close();
    }
    report(`The first switch after a launch, 3,000 chat lines, ${read ? 'its 600 tasks read' : 'tasks not read yet'}`, first);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(slow, []);
} finally {
  await browser.close();
}
