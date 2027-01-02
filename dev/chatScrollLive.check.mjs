// Headless check that a reader scrolling up with the wheel is never pulled back down. Two cases:
// the person sends a message and scrolls up while the mock's agent streams its progress note and
// answer; and a reply is read aloud from the end of the thread while the person scrolls up away
// from it. Either way they scroll in small wheel steps, as a trackpad does, and every painted
// frame records the message they are reading: once they have scrolled up, it may only move down the
// page with them, never back up, without a wheel step down. That is the one the chat keeps in place
// (`topVisible` in chatView.ts), not one cut off above it: a line that comes in between the two,
// such as "Not filed yet" once the tasks are read, moves the cut-off one up. Runs in Chromium and WebKit.
//   python3 scripts/check-ui.py --timeout 400 -- node dev/chatScrollLive.check.mjs
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { seedThread, record } from './threadFixture.mjs';

/** Record each painted frame: where the view is, the message being read (the first that starts in
 *  the upper half, else the one cut off at the top), how far up the one read in the last frame slid,
 *  and whether a wheel step went down since then. */
const watchFrames = (page) => page.evaluate(() => {
  const t = document.querySelector('.thread');
  const log = (window.__frames = []);
  let down = false;
  t.addEventListener('wheel', (e) => { if (e.deltaY > 0) down = true; }, { passive: true });
  const frame = () => {
    const box = t.getBoundingClientRect();
    // By the identity the chat keeps: a message's words can change, and a late note renumbers its turn's replies.
    const all = [...t.querySelectorAll('[data-msg]')].map((m) => ({ id: m.dataset.anchor ?? m.dataset.msg, r: m.getBoundingClientRect() }));
    const inView = all.filter(({ r }) => r.bottom > box.top + 1 && r.top < box.bottom);
    const read = inView.find(({ r }) => r.top >= box.top - 0.5 && r.top < box.top + box.height / 2) ?? inView[0];
    const was = log.at(-1);
    const now = was && all.find((m) => m.id === was.read);
    log.push({ top: t.scrollTop, fromEnd: t.scrollHeight - t.scrollTop - t.clientHeight, read: read?.id, offset: read ? read.r.top - box.top : 0, slid: now ? was.offset - (now.r.top - box.top) : was ? t.scrollTop - was.top : 0, down, at: performance.now() });
    down = false;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
});

/** Scroll up `steps` small wheel steps, 100 ms apart, over the middle of the thread, then do `last`;
 *  the frames from the first step on. */
async function scrollUp(page, steps, step = 12, last = () => {}) {
  const box = await page.locator('.thread').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const began = await page.evaluate(() => performance.now());
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, -step);
    await page.waitForTimeout(100);
  }
  await last();
  await page.waitForTimeout(500);
  return page.evaluate((began) => window.__frames.filter((f) => f.at >= began), began);
}

/** Each frame, once the reader has scrolled up, where the view moved without them. */
function pulls(frames) {
  let up = false;
  const pulled = [];
  for (let i = 1; i < frames.length; i++) {
    const [a, b] = [frames[i - 1], frames[i]];
    if (b.top < a.top - 0.5) up = true;
    // Not when turns grew above the message being read.
    if (up && !b.down && b.slid > 1) pulled.push({ frame: i, read: a.read, from: Math.round(a.offset), to: Math.round(a.offset - b.slid), top: [Math.round(a.top), Math.round(b.top)], fromEnd: Math.round(b.fromEnd) });
  }
  return { up, pulled };
}

/** That a pull is seen when the message being read gets new words in the same frame and the scroll
 *  position stays: something above it shrinks by 20 px, on a page of its own. */
async function seesPulls(engine) {
  const browser = await launch(engine);
  try {
    const page = await browser.newPage();
    await page.setContent(`<div class="thread" style="height:400px;overflow-y:scroll;overflow-anchor:none"><p style="height:1000px;margin:0"></p>${[1, 2, 3, 4, 5, 6].map((n) => `<div data-msg="m${n}" style="height:150px">Words ${n}</div>`).join('')}</div>`);
    await page.evaluate(() => { document.querySelector('.thread').scrollTop = 1100; });
    await watchFrames(page);
    const frames = await page.evaluate(async () => {
      const t = document.querySelector('.thread');
      const painted = async () => { for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame); };
      await painted();
      t.scrollTop -= 12;
      await painted();
      t.querySelector('p').style.height = '980px';
      t.querySelector('[data-msg="m2"]').textContent = 'New words';
      await painted();
      return window.__frames;
    });
    assert.deepEqual(pulls(frames).pulled.map(({ read, from, to }) => ({ read, from, to })), [{ read: 'm2', from: 62, to: 42 }], `${engine.name()}: a pull as the message being read changes is seen`);
  } finally {
    await browser.close();
  }
}

const launch = (engine) => engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });

async function open(engine, query, waiting, tasks) {
  const browser = await launch(engine);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(60_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Keep the mock microphone quiet: only the reply playback speaks.
  await page.route('**/dev/voice-events.json*', (route) => route.fulfill({ contentType: 'application/javascript', body: 'export default [];' }));
  // The task list, once `tasks` lets it come.
  if (tasks) await page.route('**/dev/beads.local.json*', async (route) => { await tasks; await route.fulfill({ status: 404, body: '' }).catch(() => {}); });
  await seedThread(page, waiting, { answered: true });
  await page.goto(`${process.env.YOKE_MOCK_URL}?${query}&signedin=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor();
  await page.locator('.thread [data-msg="q149#0"]').waitFor({ state: 'attached' });
  return { browser, page, errors };
}

function report(engine, name, frames, errors) {
  const { up, pulled } = pulls(frames);
  const last = frames.at(-1);
  console.log(`${engine.name()}, ${name}: ${frames.length} frames, ended ${Math.round(last.fromEnd)}px from the end; pulled down ${pulled.length} times${pulled.length ? `: ${JSON.stringify(pulled.slice(0, 5))}` : ''}`);
  assert.ok(up, `${engine.name()}, ${name}: the wheel never moved the view up`);
  assert.deepEqual(pulled, [], `${engine.name()}, ${name}: the view moved down while the reader scrolled up`);
  assert.ok(last.fromEnd > 300, `${engine.name()}, ${name}: the reader ended ${Math.round(last.fromEnd)}px from the end, not where they scrolled`);
  assert.deepEqual(errors, []);
}

/** Further up, the person sends a tall message while another is on its way: the chat goes to the end
 *  and follows it. Then they scroll up over the 6 s the agent takes to answer. */
async function answered(engine) {
  const { browser, page, errors } = await open(engine, 'update=none', []);
  try {
    // Small enough that the empty message box's hint wraps, so the box changes size twice as it empties.
    await page.setViewportSize({ width: 640, height: 600 });
    await watchFrames(page);
    await page.evaluate(() => { const t = window.__TAURI_INTERNALS__, was = t.invoke; t.invoke = async (cmd, ...a) => { if (cmd === 'chat_send') await new Promise((r) => setTimeout(r, 700)); return was(cmd, ...a); }; });
    await page.locator('.composer-wrap .vc-text').fill('First');
    await page.keyboard.press('Enter');
    await page.locator('.composer-wrap .vc-text').fill(`What changed today?${'\n\nAnd before?'.repeat(12)}`);
    await page.evaluate(() => { document.querySelector('.thread').scrollTop -= 2000; });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.thread [data-msg]')].some((m) => m.textContent.includes('What changed today?')));
    await page.waitForTimeout(300);
    await page.waitForFunction(() => { const t = document.querySelector('.thread'); return t.scrollHeight - t.clientHeight - t.scrollTop <= 1; }, null, { timeout: 2000 }).catch(() => assert.fail(`${engine.name()}: Send goes to the end`));
    report(engine, 'an agent answering', await scrollUp(page, 60), errors);
  } finally {
    await browser.close();
  }
}

/** A long reply is read aloud from the end of the thread; the person scrolls up away from it. The
 *  tasks are read only once they stop, which draws "Not filed yet" under each answered question. */
async function readAloud(engine) {
  let readTasks;
  const { browser, page, errors } = await open(engine, 'silent&voice', ['wait1'], new Promise((r) => { readTasks = r; }));
  try {
    await page.locator('[data-mode="speak"]').click();
    await page.locator('[data-mode="speak"][aria-pressed="true"]').waitFor();
    await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
    await watchFrames(page);
    const spoken = () => page.evaluate(() => window.__tts.filter((x) => x[0] === 'tts_speak').length);
    const before = await spoken();
    // Paragraphs of 20 long words: several lines each, so the next one starts below the view while
    // the one just read is still in it. The mock speaks a word every 250 ms: 5 s a paragraph.
    const paragraph = (n) => Array.from({ length: 20 }, (_, i) => `paragraph${n}word${i}abcdefghijkl`).join(' ');
    await record(page, { type: 'reply', id: 'wait1', at: Date.now(), file: 'wait1.md', seq: null, is_final: true, text: [1, 2, 3, 4].map(paragraph).join('\n\n') });
    await page.waitForFunction((b) => window.__tts.filter((x) => x[0] === 'tts_speak').length > b, before);
    const late = page.locator('.thread .not-filed');
    const frames = await scrollUp(page, 120, 4, async () => {
      assert.equal(await late.count(), 0, `${engine.name()}: no "Not filed yet" before the tasks are read`);
      readTasks();
      await late.first().waitFor();
    });
    const read = (await spoken()) - before;
    assert.ok(read >= 2, `${engine.name()}: only ${read} paragraphs were read while the reader scrolled`);
    report(engine, `a reply read aloud (${read} paragraphs)`, frames, errors);
  } finally {
    readTasks();
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) {
  await seesPulls(engine);
  await answered(engine);
  await readAloud(engine);
}
console.log('chat live scroll check passed');
