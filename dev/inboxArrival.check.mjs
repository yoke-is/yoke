// Headless check: opening another project's task from the Inbox names that project over its Board and
// its chat, in a wide and a narrow window, and Back to Inbox returns to the same search and scroll.
//   python3 scripts/check-ui.py -- node dev/inboxArrival.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const width of [1280, 760]) {
    const page = await browser.newPage({ viewport: { width, height: 620 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // One message in the other project's chat, to open a thread under.
    await page.addInitScript(() => localStorage.setItem('yoke-mock-thread-01SEEDSHARED', JSON.stringify([
      { type: 'sent', id: 'a', at: Date.now() - 3_600_000, to: '01SEEDSHARED', label: 'Concierge', text: 'Can we ship the pricing page this week?' },
    ])));
    await page.goto(`${process.env.YOKE_MOCK_URL}?shared&drodio=needs&needs=30&signedin=1&silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    // A project's tasks are read once it has been opened (or a minute after launch): open the other, then the first.
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const first = app.state.selected;
      app.select('01SEEDSHARED');
      app.select(first);
    });
    await page.locator('nav.side').getByRole('button', { name: /^Inbox/ }).click();
    const list = page.locator('main.inbox');
    const theirs = list.locator("section[aria-label='Tasks that need you'] .inbox-item").filter({ has: page.locator('.inbox-project', { hasText: /^DROdio$/ }) }).first();
    await theirs.waitFor();
    const bar = page.locator('.inbox-arrival');

    // Scrolled: the row is brought to the middle of the list, and Back finds it there again.
    // Not scrollIntoView, which can scroll the page behind the window too.
    const top = await theirs.evaluate((el) => {
      const main = el.closest('main');
      main.scrollTop += el.getBoundingClientRect().top - main.getBoundingClientRect().top - main.clientHeight / 2;
      return main.scrollTop;
    });
    await page.screenshot({ path: `${out}/${width}-1-inbox${tag}.png` });
    await theirs.click();
    await page.locator('main.board').waitFor();
    // The card opens once the Board has read its tasks.
    await page.locator('.drawer').first().waitFor();
    await page.screenshot({ path: `${out}/${width}-2-task${tag}.png` });
    if (tag === '-before') { await page.close(); continue; }
    assert.ok(top > 100, `the Inbox was scrolled (${top})`);
    assert.equal(await bar.locator('strong').textContent(), 'DROdio');
    const seen = await bar.locator('strong').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { shown: el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), size: parseFloat(getComputedStyle(el).fontSize) };
    });
    assert.deepEqual(seen, { shown: true, size: 20 }, 'the name is on top, in large type');
    await page.getByRole('button', { name: 'Discuss', exact: true }).click();
    await page.locator('main.chat').waitFor();
    assert.equal(await bar.locator('strong').textContent(), 'DROdio', 'it stays over the chat');
    await page.screenshot({ path: `${out}/${width}-3-chat${tag}.png` });
    await page.locator('main.chat [data-msg="a"]').waitFor();
    // A thread opens beside the chat, or over its right when narrow, under the strip, so Back stays in reach.
    await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      (await import('/src/components/chatView.ts')).openThreadOf(app.selectedProject(), 'a');
      app.render();
    });
    const reply = page.locator('.window > .thread-panel');
    await reply.waitFor();
    await page.screenshot({ path: `${out}/${width}-3-thread${tag}.png` });
    const edge = await page.evaluate(() => {
      const b = document.querySelector('.inbox-arrival-back').getBoundingClientRect();
      return {
        gap: document.querySelector('.window > .thread-panel').getBoundingClientRect().top - document.querySelector('.inbox-arrival').getBoundingClientRect().bottom,
        back: !!document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('.inbox-arrival-back'),
      };
    });
    assert.deepEqual(edge, { gap: 0, back: true }, 'an open thread starts under the strip');
    const tall = await page.evaluate(() => ['main', '.thread-panel', '.side'].map((s) => {
      const r = document.querySelector(`.window > ${s}`).getBoundingClientRect();
      return [s, r.top, r.bottom];
    }));
    assert.deepEqual(tall, [['main', 100, 620], ['.thread-panel', 100, 620], ['.side', 0, 620]], 'the chat and its thread reach the bottom');
    await bar.getByRole('button', { name: 'Back to Inbox' }).click();
    await list.waitFor();
    await page.waitForTimeout(500);
    assert.equal(await list.evaluate((el) => el.scrollTop), top, 'Back returns to the same scroll');
    assert.equal(await bar.count(), 0);
    await page.screenshot({ path: `${out}/${width}-4-back${tag}.png` });

    // Searched: leaving the Inbox ends its search, and Back brings it back.
    await list.getByRole('searchbox').fill('DROdio');
    const rows = await list.locator('.inbox-item').count();
    await theirs.click();
    await bar.waitFor();
    await bar.getByRole('button', { name: 'Back to Inbox' }).click();
    assert.equal(await list.getByRole('searchbox').inputValue(), 'DROdio');
    assert.equal(await list.locator('.inbox-item').count(), rows);
    await list.getByRole('searchbox').fill('');

    // An item in the project that was already open says nothing.
    await list.locator("section[aria-label='Tasks that need you'] .inbox-item").filter({ has: page.locator('.inbox-project', { hasText: /^Yoke$/ }) }).first().click();
    await page.locator('main.board').waitFor();
    assert.equal(await bar.count(), 0, 'no strip for the project already open');

    // A project's own row opens it on whatever view was up: the strip has its row over each of them.
    for (const view of ['chat', 'board', 'library', 'memory', 'deploy', 'shipped']) {
      await page.evaluate(async (v) => {
        const app = await import('/src/app.ts');
        app.select('01SEEDLOCAL');
        app.setView(v);
        app.setMode({ kind: 'inbox' });
      }, view);
      await list.locator("section[aria-label='Projects that need you'] .inbox-item").filter({ hasText: /DROdio/ }).click();
      await bar.waitFor();
      const at = await page.evaluate(() => {
        const box = (s) => document.querySelector(s).getBoundingClientRect();
        const [strip, tools, main, back] = [box('.inbox-arrival'), box('.app-bar'), box('.window > main'), box('.inbox-arrival-back')];
        const side = box('.window > .side');
        const agents = document.querySelector('.window > .panel')?.getBoundingClientRect();
        return { side: [side.top, side.bottom - innerHeight], agents: agents ? [agents.top - strip.bottom, agents.bottom - innerHeight, agents.right - innerWidth] : null, left: strip.left - tools.left, right: strip.right - tools.right, above: strip.top - tools.bottom, height: strip.height, below: main.top - strip.bottom, bottom: main.bottom - innerHeight, backInside: back.right < strip.right };
      });
      // The agents panel is beside the chat only.
      assert.deepEqual(at, { side: [0, 0], agents: view === 'chat' ? [0, 0, 0] : null, left: 0, right: 0, above: 0, height: 48, below: 0, bottom: 0, backInside: true }, `${width}px ${view}`);
    }

    // A task under Only you can do, whose row opens it by its pill.
    await page.evaluate(async () => {
      localStorage.setItem('yoke-mock-hands', JSON.stringify({ items: [{ id: 'token', project: '01SEEDSHARED', source: 'task/01SEEDSHARED/dro-2', need: { title: 'Mint a deploy token', steps: ['Mint it.'] }, done: false, active: true }] }));
      const app = await import('/src/app.ts');
      app.select('01SEEDLOCAL');
      app.setMode({ kind: 'inbox' });
      await (await import('/src/components/hands.ts')).refreshHands(true);
    });
    const only = list.locator("section[aria-label='Only you can do']");
    await only.locator('.needs-toggle').click();
    await only.locator('[data-hands-id="token"] .pill-open').first().click();
    await page.locator('main.board').waitFor();
    assert.equal(await bar.locator('strong').textContent(), 'DROdio', 'Only you can do names it too');
    await bar.getByRole('button', { name: 'Back to Inbox' }).click();
    await only.waitFor();
    assert.equal(await page.evaluate(async () => (await import('/src/app.ts')).state.selected), '01SEEDLOCAL');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('ok inbox arrival');
} finally {
  await browser.close();
}
