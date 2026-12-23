// Headless check: the agent-to-agent chat log reads like a log file, newest first, opens from the
// icons beside the Agents heading and on each other Mac's row, and its pills open what they name.
//   scripts/slot.sh -- python3 scripts/check-ui.py --timeout 400 [--base origin/main] -- node dev/agentChatLog.check.mjs OUT_DIR
// The run against the base (SHOT_TAG=before) takes the pictures without the checks.
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const NAME = 'Agent-to-agent chat log';

// The log is written here, not by the mock page, so the base shows the same one.
const [HERE, THERE] = ['01SEEDLOCAL', '01SEEDREMOTE'];
const [ad, app, mock, reviewer] = ['AD', 'app', 'mock', 'reviewer'].map((name) => ({ name, project: HERE }));
const ap = { name: 'AP', project: THERE };
const LINES = [
  [ad, app, 'ticket', 'yoke-7k2.4: Detect when speech starts and stops (claimed from the work order)'],
  [app, reviewer, 'ticket', 'Review yoke#952 at 4f1c2d9a0b7e (app, risk:low): the composer waits for a second of silence before it sends. Please check the timer and the Escape path, then post the verdict with the SHA.'],
  [reviewer, app, 'report', 'PASS for yoke#952 at 4f1c2d9a0b7e. I checked the timer, the Escape path and the tests. One small note: the silence limit could live beside the other voice settings.'],
  [app, ad, 'report', 'STATUS: DONE\nSummary: The composer detects when speech starts and stops, for yoke-7k2.4. PR #951 is merged.\nEvidence: 41 tests passed.'],
  [ad, mock, 'ticket', 'yoke-7k2.7: Mock data for the board. Keep the change to dev/ and add the ids the screenshots need.'],
  [mock, ad, undefined, 'yoke-is/yoke#957 and yoke#958 both change the mock page. I\'ll rebase on whichever lands first.'],
  [ad, ap, undefined, 'Can you run the relay check on your Mac before PR #955 merges? It changes how a frame is sealed.'],
  [ap, ad, undefined, 'Both Macs pass with PR #955. Nothing else to do here.'],
  [ad, reviewer, 'ticket', 'Second look at #955 and the relay change, please. The first reviewer is out of room this week.'],
];
const id = (i) => `01LINE${String(i).padStart(4, '0')}`;
/** `n` lines, two minutes apart, ending now. */
const log = (n) => Array.from({ length: n }, (_, i) => {
  const [from, to, activity, text] = LINES[i % LINES.length];
  return { type: 'agent_chat', id: id(i), at: Date.now() - (n - i) * 120_000, from, to, ...(activity ? { activity } : {}), text };
});
const asked = { type: 'sent', id: '01ASKED', at: Date.now() - 3_600_000, to: HERE, label: 'AD', text: 'Coordinate the voice work with the others, and tell me when it lands.' };
const answered = { type: 'reply', id: '01ASKED', at: Date.now() - 3_000_000, file: 'a.md', seq: null, is_final: true, text: 'On it. I\'ll bring you the result here.' };

/** The mock page with `threads` (project id → events) already in place. */
async function open(browser, threads, size = { width: 1400, height: 900 }) {
  const page = await browser.newPage({ viewport: size, deviceScaleFactor: 2 });
  page.setDefaultTimeout(60_000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.addInitScript((t) => {
    for (const [id, events] of Object.entries(t)) localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events));
  }, threads);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  return page;
}
const opener = (page) => page.getByRole('button', { name: NAME, exact: true });
const panelOf = (page) => page.getByRole('complementary', { name: NAME });

/** The line at the top of the log's view, and how far from that top it starts. */
const place = (page) => page.locator('.agent-chat-log').evaluate((list) => {
  const top = list.getBoundingClientRect().top;
  const line = [...list.querySelectorAll('[data-msg]')].find((l) => l.getBoundingClientRect().bottom > top);
  return `${line.dataset.msg} ${Math.round(line.getBoundingClientRect().top - top)}`;
});
const focused = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent);

async function headings(page) {
  assert.equal(await page.locator('.panel > .panel-head .panel-title > h2 + button').getAttribute('title'), NAME, 'the icon is right after the Agents heading');
  assert.equal(await page.locator('.remote-mac .agent-log-button').getAttribute('title'), `${NAME}: Pool House iMac`, 'and one on the other Mac\'s row');
  assert.equal(await page.locator(`.app-bar [title="${NAME}"]`).count(), 0, 'and no longer in the toolbar');
  assert.doesNotMatch(await page.locator('main.chat').innerText(), /Agents exchanged|Open log/);
}

async function looks(panel) {
  const [mark, title] = await Promise.all([panel.locator('.side-panel-head > svg').boundingBox(), panel.locator('h3').boundingBox()]);
  assert.ok(mark.x + mark.width <= title.x && Math.abs(mark.y + mark.height / 2 - title.y - title.height / 2) <= 2, 'an icon starts the log\'s heading');
  const rows = await panel.locator('details > summary').evaluateAll((all) => all.map((row) => {
    const text = row.querySelector('.agent-chat-preview').getBoundingClientRect();
    const shown = [...row.querySelectorAll('.agent-chat-preview > .chip')].map((c) => c.getBoundingClientRect()).filter((c) => c.top < text.bottom);
    return {
      id: row.parentElement.dataset.msg,
      height: row.offsetHeight,
      font: getComputedStyle(row.querySelector('.agent-chat-preview')).fontFamily,
      names: /yoke#\d|PR #\d/.test(row.textContent),
      pills: shown.length,
      cut: shown.some((c) => c.right > text.right + 0.5),
      inside: row.lastElementChild.getBoundingClientRect().right <= row.getBoundingClientRect().right,
    };
  }));
  assert.deepEqual(rows.map((r) => r.id), rows.map((r) => r.id).sort().reverse(), 'the newest line is at the top');
  for (const r of rows) {
    assert.equal(r.height, 22, `${r.id} is one line`);
    assert.match(r.font, /ui-monospace/);
    assert.ok(!r.cut && r.inside, `${r.id} fits`);
    if (r.names) assert.ok(r.pills, `${r.id} shows a pull request's pill`);
  }
}

async function pills(page, panel) {
  const line = panel.locator(`[data-msg="${id(19)}"]`); // Review yoke#952
  const pr = line.locator('> summary .pr-pill');
  await pr.click();
  assert.deepEqual(await page.evaluate(() => window.__opened), ['https://github.com/yoke-is/yoke/pull/952']);
  // A bare number an agent wrote becomes a pill once GitHub has that pull request.
  const bare = panel.locator(`[data-msg="${id(26)}"] > summary .pr-pill`); // Second look at #955
  await bare.waitFor();
  assert.equal(await bare.getAttribute('data-href'), 'https://github.com/yoke-is/yoke/pull/955');
  // That pill came after its closed line was drawn, and Tab from the line still skips it.
  const late = panel.locator(`[data-msg="${id(26)}"] > summary`);
  await late.focus();
  await page.keyboard.press('Tab');
  assert.equal(await late.evaluate((s) => s !== document.activeElement && s.contains(document.activeElement)), false, 'Tab from a closed line skips the pill that arrived in it');
  assert.equal(await bare.evaluate((b) => b.tabIndex), -1);
  // A task opens over the log, which comes back where it was.
  await panel.locator('.agent-chat-log').evaluate((list) => { list.scrollTop = 100; });
  await page.waitForTimeout(100);
  const at = await place(page);
  const task = panel.locator(`[data-msg="${id(18)}"] .task-id-pill`); // a ticket about yoke-7k2.4
  assert.equal(await panel.locator('details[open]').count(), 0, 'the pill opened its pull request, not its line');
  await task.locator('.prio').click();
  await page.waitForFunction(() => document.querySelector('.drawer [name="title"]')?.value);
  assert.equal(await panel.count(), 0, 'the task has the column');
  await page.locator('.drawer button.close').click();
  await panel.waitFor();
  assert.equal(await panel.locator('details[open]').count(), 0);
  assert.equal(await place(page), at);
  assert.match(await focused(page), /7k2\.4/);
  // By keyboard a closed line is one stop, and its pills are stops once it is open.
  const summary = line.locator('> summary');
  await summary.focus();
  await page.keyboard.press('Enter');
  assert.equal(await line.evaluate((l) => l.open), true);
  await pr.focus();
  for (const key of ['Enter', 'Space']) await page.keyboard.press(key);
  assert.equal((await page.evaluate(() => window.__opened)).length, 3);
  assert.equal(await line.evaluate((l) => l.open), true, 'keys on a pill leave its line open');
  await summary.press('Enter');
  assert.equal(await line.evaluate((l) => l.open), false);
  // The line sets its pills' stops on its `toggle` event, which comes after the key press returns.
  await page.waitForFunction((l) => [...l.querySelectorAll(':scope > summary button')].every((b) => b.tabIndex === -1), await line.elementHandle(), { timeout: 3000 });
}

async function reading(page, panel) {
  const list = panel.locator('.agent-chat-log');
  const more = panel.getByRole('button', { name: 'Show 200 earlier (50 more)' });
  assert.equal(await more.count(), 0);
  await list.evaluate((l) => { l.scrollTop = 1005; });
  await page.waitForTimeout(100);
  let at = await place(page);
  await page.evaluate(([key, line]) => localStorage.setItem(key, JSON.stringify([...JSON.parse(localStorage.getItem(key)), line])), [`yoke-mock-thread-${HERE}`, { ...log(1)[0], id: id(9000), at: Date.now() }]);
  await panel.locator(`[data-msg="${id(9000)}"]`).waitFor({ state: 'attached' });
  assert.equal(await place(page), at, 'a new line leaves the reader where they were');
  const earlier = panel.locator('.agent-log-earlier');
  await earlier.scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  at = await place(page);
  await earlier.click();
  await page.waitForFunction((n) => document.querySelectorAll('.agent-chat-log details').length === n, 251);
  assert.equal(await place(page), at, 'and so do earlier ones');
  assert.equal(await earlier.count(), 0);
  // Back at the top, it follows new lines again.
  await list.evaluate((l) => { l.scrollTop = 0; });
  await page.waitForFunction((n) => document.querySelectorAll('.agent-chat-log details').length === n, 200);
  assert.equal(await place(page), `${id(9000)} 6`);
}

for (const [name, engine] of [['webkit', webkit], ['chromium', chromium]]) {
  if (tag === 'before' && name !== 'webkit') continue;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await open(browser, { [HERE]: [asked, answered, ...log(27)], [THERE]: log(3).map((e) => ({ ...e, from: ap, to: { name: 'ph-1', project: THERE } })) });
    const panel = panelOf(page);
    const remote = page.getByRole('button', { name: `${NAME}: Pool House iMac`, exact: true });
    await opener(page).waitFor();
    if (tag !== 'before') await remote.waitFor();
    if (name === 'webkit') await page.screenshot({ path: `${out}/${tag}-chat.png` });
    if (tag !== 'before') await headings(page);
    await opener(page).click();
    await panel.locator(tag === 'before' ? 'details' : '.pr-pill[data-state]').first().waitFor();
    await page.waitForTimeout(1_000);
    await page.mouse.move(0, 0);
    if (name === 'webkit') await page.screenshot({ path: `${out}/${tag}-log.png` });
    if (tag === 'before') continue;

    await looks(panel);
    await pills(page, panel);
    for (const close of [() => panel.getByRole('button', { name: `Close ${NAME}` }).click(), () => page.keyboard.press('Escape')]) {
      if (!(await panel.count())) await opener(page).click();
      await panel.waitFor();
      await close();
      await panel.waitFor({ state: 'detached' });
      assert.equal(await focused(page), NAME, 'closing gives its icon the keyboard');
    }
    await remote.click();
    await panel.locator('details').first().waitFor();
    assert.equal(await panel.locator('details').count(), 3, 'the other Mac\'s icon opens that Mac\'s own log');
    assert.deepEqual(page.errors, []);
    await page.close();

    const long = await open(browser, { [HERE]: log(250) });
    await opener(long).click();
    await panelOf(long).locator('details').first().waitFor();
    await reading(long, panelOf(long));
    assert.deepEqual(long.errors, []);
    await long.close();
    console.log(`agent chat log, ${name}: passed`);
  } finally {
    await browser.close();
  }
}
