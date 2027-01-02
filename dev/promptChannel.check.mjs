// Headless check that an agent's prompt card is in General and the Inbox and in no other channel, that
// General's count and the Inbox's say so from another channel, and that a channel scrolls its whole
// length with Project details open. Chromium and WebKit, light and dark, 1280 and 390 px.
//   python3 scripts/check-ui.py -- node dev/promptChannel.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.', tag = process.env.SHOT_TAG ?? 'after';
const SEED = 'said("01MSGLAUNCH1"';
const failures = [];

async function run(name, type, theme, width) {
  const where = `${name}, ${theme}, ${width}px`;
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width, height: 760 }, colorScheme: theme });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // Enough messages in one channel to scroll.
    await page.route('**/dev/mock.ts*', async (route) => {
      const answer = await route.fetch(), text = await answer.text();
      assert.equal(text.split(SEED).length, 2, 'the mock seeds its channels where this check expects');
      await route.fulfill({ response: answer, body: text.replace(SEED, () => `for (let n = 0; n < 12; n++) said("01MSGBUG" + n, "Bug report " + n + ": the list jumps when a row is added.", "c-launch", 90 - n);\n${SEED}`) });
    });
    await page.goto(`${process.env.YOKE_MOCK_URL}?demochannels&prompt=two&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // The app next reads the agents' screens up to 15 seconds after it opens: read them now.
    await page.evaluate(async (narrow) => {
      const { state, render } = await import('/src/app.ts');
      const { prompts, readPrompts } = await import('/src/agentPrompts.ts');
      for (let i = 0; i < 100 && !state.projects.length; i++) await new Promise((r) => setTimeout(r, 100));
      const p = state.projects[0];
      for (let i = 0; i < 100 && (prompts.open.get(p.id)?.length ?? 0) < 2; i++) {
        if (state.status.get(p.id)) await readPrompts(p, state.status.get(p.id));
        await new Promise((r) => setTimeout(r, 100));
      }
      // A card far taller than the window.
      for (const x of prompts.open.get(p.id)) x.subject = Array.from({ length: 40 }, (_, n) => `hook ${n} runs bd prime`).join('\n');
      if (narrow) {
        const panes = await import('/src/components/panes.ts');
        panes.setSideCollapsed(true);
        panes.setAgentsPanelCollapsed(true);
      }
      render();
    }, width < 700);
    const cards = page.locator('.thread .agent-prompt'), row = (id) => page.locator(`.channel-row[data-channel="${id}"]`);
    const open = async (id) => {
      await row(id).click();
      await page.locator(`.channel-row.current[data-channel="${id}"]`).waitFor();
      await page.waitForTimeout(400);
    };
    const check = (ok, words) => { if (!ok) failures.push(`${where}: ${words}`); };
    const count = async () => (await row('general').locator('.channel-waiting').count()) ? row('general').locator('.channel-waiting').textContent() : null;
    const place = () => page.locator('.thread').evaluate((t) => ({ top: t.scrollTop, max: t.scrollHeight - t.clientHeight }));

    await cards.nth(1).waitFor();
    check(await cards.count() === 2, `General draws both cards, not ${await cards.count()}`);
    for (const id of ['c-launch', 'c-design']) {
      await open(id);
      check(await cards.count() === 0, `${id} draws ${await cards.count()} prompt cards`);
      check(await count() === '2', `from ${id}, General's row counts ${await count()}`);
    }
    await open('c-launch');
    await page.locator('.thread').evaluate((t) => { t.scrollTop = t.scrollHeight; });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/prompt-channel-${name}-${theme}-${width}-${tag}.png` });
    // The box leaves the channels in another change: open it while it is there.
    const details = page.locator('.thread .project-facts summary');
    if (await details.count()) await details.evaluate((s) => s.click());
    // The wheel, from the top to the end and back, with a redraw at each step.
    await page.locator('.thread').evaluate((t) => { t.scrollTop = 0; });
    await page.waitForTimeout(300);
    await page.locator('.thread').hover({ position: { x: 30, y: 20 } });
    const turn = async (by, there) => {
      for (let i = 0; i < 80 && !there(await place()); i++) {
        await page.mouse.wheel(0, by);
        await page.evaluate(async () => (await import('/src/app.ts')).render());
        await page.waitForTimeout(30);
      }
      return place();
    };
    const down = await turn(400, (s) => s.top >= s.max - 2), up = await turn(-400, (s) => s.top <= 1);
    check(down.max > 100 && down.top >= down.max - 2, `the wheel stops at ${down.top} of ${down.max}`);
    check(up.top <= 1, `the wheel comes back only to ${up.top}`);

    // From the channel, the Inbox counts both and answers one there.
    const before = await page.evaluate(async () => (window.__hands = await import('/src/components/hands.ts')).handsCount());
    await page.evaluate(async () => (await import('/src/app.ts')).setMode({ kind: 'inbox' }));
    const listed = page.locator('.inbox-section.hands .hands-live').first().locator('.agent-prompt');
    await listed.first().waitFor();
    check(await listed.count() === 2, `the Inbox lists ${await listed.count()}`);
    if (theme === 'light') await page.screenshot({ path: `${out}/prompt-inbox-${name}-${width}-${tag}.png` });
    await listed.locator('button').first().click();
    await page.waitForFunction((n) => window.__hands.handsCount() === n - 1, before);
    await page.evaluate(async () => { const a = await import('/src/app.ts'); a.setMode({ kind: 'view' }); a.setView('chat'); });
    await row('general').waitFor();
    check(await count() === '1', `once one is answered in the Inbox, General's row counts ${await count()}`);

    // Leaving General from a card's button by the keyboard: the message box has focus, as after any row.
    await open('general');
    await cards.locator('button').first().focus();
    await row('c-launch').focus();
    await page.keyboard.press('Enter');
    await page.locator('.channel-row.current[data-channel="c-launch"]').waitFor();
    await page.waitForTimeout(300);
    const at = await page.evaluate(() => document.activeElement?.closest('.composer-wrap') ? 'the message box' : document.activeElement?.tagName);
    check(at === 'the message box', `focus is on ${at}`);
    check(!errors.length, errors.join(' | '));
    console.log(`${where}: wheel ${down.top} of ${down.max}, focus ${at}`);
  } finally {
    await browser.close();
  }
}

// The first page Vite serves can reload once while it finds what the app imports.
const first = await chromium.launch({ headless: true });
const warm = await first.newPage();
await warm.goto(process.env.YOKE_MOCK_URL);
await warm.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
await warm.waitForTimeout(3000);
await first.close();
const jobs = [['chromium', chromium], ['webkit', webkit]].flatMap(([n, t]) => ['light', 'dark'].flatMap((theme) => [1280, 390].map((w) => [n, t, theme, w])));
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job; (job = jobs.shift());) await run(...job).catch((e) => failures.push(`${job[0]}, ${job[2]}, ${job[3]}px: ${e.message.split('\n').slice(0, 4).join(' ')}`));
}));
assert.deepEqual(failures, []);
console.log('ok');
