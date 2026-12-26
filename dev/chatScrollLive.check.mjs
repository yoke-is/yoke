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

/** Record each painted frame: where the view is, the messages in it, the one being read (the first
 *  that starts in the upper half, else the one cut off at the top), and whether a wheel step went
 *  down since the last frame. */
const watchFrames = (page) => page.evaluate(() => {
  const t = document.querySelector('.thread');
  const log = (window.__frames = []);
  let down = false;
  t.addEventListener('wheel', (e) => { if (e.deltaY > 0) down = true; }, { passive: true });
  const frame = () => {
    const box = t.getBoundingClientRect();
    const inView = [...t.querySelectorAll('[data-msg]')].map((m) => ({ m, r: m.getBoundingClientRect() }))
      .filter(({ r }) => r.bottom > box.top + 1 && r.top < box.bottom)
      .map(({ m, r }) => ({ text: m.textContent.slice(0, 120), offset: r.top - box.top }));
    const read = inView.find((m) => m.offset >= -0.5 && m.offset < box.height / 2) ?? inView[0];
    log.push({ top: t.scrollTop, fromEnd: t.scrollHeight - t.scrollTop - t.clientHeight, inView, read, down, at: performance.now() });
    down = false;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
});

/** Scroll up `steps` small wheel steps, 100 ms apart, over the middle of the thread; then the
 *  frames from the first step on. */
async function scrollUp(page, steps, step = 12) {
  const box = await page.locator('.thread').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const began = await page.evaluate(() => performance.now());
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, -step);
    await page.waitForTimeout(100);
  }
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
    // The view moved when the message being read (known by its text: a late note renumbers its
    // turn's replies) slid up or is gone, not when turns grew above it.
    const now = b.inView.find((m) => m.text === a.read?.text);
    const slid = now ? a.read.offset - now.offset : b.top - a.top;
    if (up && !b.down && slid > 1) pulled.push({ frame: i, from: Math.round(a.read?.offset ?? 0), to: now ? Math.round(now.offset) : 'gone', top: [Math.round(a.top), Math.round(b.top)], fromEnd: Math.round(b.fromEnd) });
  }
  return { up, pulled };
}

async function open(engine, query, waiting) {
  const browser = await engine.launch({ headless: true, ...(engine === chromium && process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(60_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Keep the mock microphone quiet: only the reply playback speaks.
  await page.route('**/dev/voice-events.json*', (route) => route.fulfill({ contentType: 'application/javascript', body: 'export default [];' }));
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

/** The person sends a message, then scrolls up over the 6 s the agent takes to answer it. */
async function answered(engine) {
  const { browser, page, errors } = await open(engine, 'update=none', []);
  try {
    await watchFrames(page);
    await page.locator('.composer-wrap .vc-text').fill('What changed today?');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.thread [data-msg]')].some((m) => m.textContent.includes('What changed today?')));
    await page.waitForTimeout(300);
    report(engine, 'an agent answering', await scrollUp(page, 60), errors);
  } finally {
    await browser.close();
  }
}

/** A long reply is read aloud from the end of the thread; the person scrolls up away from it. */
async function readAloud(engine) {
  const { browser, page, errors } = await open(engine, 'silent&voice', ['wait1']);
  try {
    await page.locator('[data-mode="speak"]').click();
    await page.locator('.vc-mute').waitFor();
    await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
    await watchFrames(page);
    const spoken = () => page.evaluate(() => window.__tts.filter((x) => x[0] === 'tts_speak').length);
    const before = await spoken();
    // Paragraphs of 20 long words: several lines each, so the next one starts below the view while
    // the one just read is still in it. The mock speaks a word every 250 ms: 5 s a paragraph.
    const paragraph = (n) => Array.from({ length: 20 }, (_, i) => `paragraph${n}word${i}abcdefghijkl`).join(' ');
    await record(page, { type: 'reply', id: 'wait1', at: Date.now(), file: 'wait1.md', seq: null, is_final: true, text: [1, 2, 3, 4].map(paragraph).join('\n\n') });
    await page.waitForFunction((b) => window.__tts.filter((x) => x[0] === 'tts_speak').length > b, before);
    const frames = await scrollUp(page, 120, 4);
    const read = (await spoken()) - before;
    assert.ok(read >= 2, `${engine.name()}: only ${read} paragraphs were read while the reader scrolled`);
    report(engine, `a reply read aloud (${read} paragraphs)`, frames, errors);
  } finally {
    await browser.close();
  }
}

for (const engine of [chromium, webkit]) {
  await answered(engine);
  await readAloud(engine);
}
console.log('chat live scroll check passed');
