// Headless check of making a task from a chat message: its grip dragged over Build opens the Board, a
// drop on a column makes the task there, quoted and linked, and Escape or a drop elsewhere makes none.
// "Make a task" in the message's menu does it by keyboard. In Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/messageToBoard.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const ID = '01SEEDLOCAL';
const MSG = '01KD0000000000000000000ABC';

async function run(type) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&calm=1`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async ([id, msg]) => {
      const app = await import('/src/app.ts');
      app.select(id);
      await app.setView('chat');
      await app.call('chat_record', { id, event: { type: 'sent', id: msg, at: Date.now() - 60_000, to: id, label: 'AP', text: 'Plan the launch post\n\nLead with the demo video.' } });
      await app.call('chat_record', { id, event: { type: 'reply', id: msg, at: Date.now() - 50_000, file: 'r.md', seq: null, is_final: true, text: 'On it.' } });
      await app.call('chat_record', { id, event: { type: 'reply', id: msg, at: Date.now() - 45_000, file: 'r2.md', seq: null, is_final: true, text: 'The outline is ready.' } });
      // Yoke's own notice is for the project's owner alone.
      await app.call('chat_record', { id, event: { type: 'sent', id: 'notice1', at: Date.now() - 40_000, to: id, label: 'AP', text: 'An agent stopped.', author: { id: '', name: 'Yoke', role: 'notice' } } });
    }, [ID, MSG]);
    const row = page.locator(`.thread [data-msg="${MSG}"]`);
    const grip = row.locator('.message-grip');
    const build = page.locator('[data-opens-board]');
    const at = async (l) => { const b = await l.boundingBox(); return [b.x + b.width / 2, b.y + Math.min(b.height / 2, 120)]; };
    const made = () => page.evaluate(async (id) => (await (await import('/src/app.ts')).call('beads_list', { id })).filter((b) => b.title === 'Plan the launch post'), ID);
    const lift = async () => {
      await row.waitFor();
      await row.hover();
      await page.mouse.move(...await at(grip));
      await page.mouse.down();
      await page.mouse.move(...await at(build), { steps: 8 });
      await page.locator('.message-ghost').waitFor();
    };
    const shot = (name) => type === chromium ? page.screenshot({ path: `${out}/${name}.png` }) : null;

    await row.locator('.message-grip').waitFor({ state: 'attached' });
    const notice = page.locator('.thread [data-msg="notice1"]');
    await notice.waitFor();
    assert.equal(await notice.locator('.message-grip').count(), 0);
    await row.hover();
    await shot('1-grip');
    // Let go over the tab, and Escape: no task, and nothing left on screen.
    await lift();
    await shot('2-over-build');
    await page.mouse.up();
    assert.equal(await page.locator('.message-ghost').count(), 0);
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    await lift();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.message-ghost').count(), 0);
    await page.waitForTimeout(700);
    assert.equal(await page.locator('.board-view .lane').count(), 0, 'the Board opened after Escape');
    await page.mouse.up();
    assert.deepEqual(await made(), []);

    await lift();
    const lane = page.locator('.board-view .lane-backlog');
    await lane.waitFor();
    await page.mouse.move(...await at(lane), { steps: 8 });
    await shot('3-over-backlog');
    await page.mouse.up();
    const card = lane.locator('.card', { hasText: 'Plan the launch post' });
    await card.waitFor();
    await shot('4-task');
    assert.equal(await page.locator('.message-ghost').count(), 0);
    const [task, ...more] = await made();
    assert.deepEqual(more, []);
    assert.match(task.description, new RegExp(`^From Ana Lee, msg-${MSG}\\n\\n> Plan the launch post\\n>\\n> Lead with the demo video\\.$`));
    await card.click();
    const pill = page.locator('.drawer .msg-pill');
    await pill.first().waitFor();
    await shot('5-linked');
    await pill.first().click();
    await row.waitFor();

    // By keyboard, from the message's menu.
    await row.locator('.msg-menu > summary').focus();
    await page.keyboard.press('Enter');
    await row.getByRole('menuitem', { name: 'Make a task' }).focus();
    await page.keyboard.press('Enter');
    const added = page.locator('.toast', { hasText: /^Added task-\S+ to Backlog\./ });
    await added.waitFor();
    assert.equal((await made()).length, 2);
    await shot('6-menu-undo');
    await added.getByRole('button', { name: 'Undo' }).click();
    await page.locator('.toast', { hasText: /^Closed task-/ }).waitFor();
    assert.deepEqual((await made()).map((b) => b.status), ['open', 'closed']);

    // A task made from an answer links to the answer, which the chat then shows.
    await page.locator('.thread').getByText('2 replies').click();
    const answer = page.locator(`[data-msg="${MSG}#1"]`);
    await answer.locator('.msg-menu > summary').click();
    await answer.getByRole('menuitem', { name: 'Make a task' }).click();
    const filed = () => page.evaluate(async (id) => (await (await import('/src/app.ts')).call('beads_list', { id })).filter((b) => b.title === 'The outline is ready.').length, ID);
    for (let tries = 0; !(await filed()) && tries < 20; tries++) await page.waitForTimeout(100);
    assert.equal(await filed(), 1, 'Make a task on an answer');
    // With its thread closed, only the link can bring the answer back.
    await page.evaluate(async () => {
      (await import('/src/threadOpen.ts')).dropThread();
      (await import('/src/app.ts')).setView('board');
    });
    await page.locator('.board-view .lane-backlog .card', { hasText: 'The outline is ready.' }).click();
    assert.equal(await answer.count(), 0);
    await page.locator('.drawer .msg-pill').first().click();
    await answer.waitFor();
    await shot('7-answer-linked');

    // Yoke can't add a task where the project keeps them in Linear or Postgres.
    for (const [tracker, offered] of [['linear', false], ['beads', true], ['postgres', false], ['beads', true]]) {
      await page.evaluate(async ([id, tracker]) => {
        const app = await import('/src/app.ts');
        app.state.projects = app.state.projects.map((p) => (p.id === id ? { ...p, task_tracker: tracker } : p));
        app.render();
      }, [ID, tracker]);
      await row.locator('.message-grip').waitFor({ state: offered ? 'attached' : 'detached', timeout: 5000 });
    }

    // Everyone in the project sees its tasks, so a message stops offering it once its channel is private.
    await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&calm=1&members=3&demochannels&relay=up`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.channel-row[data-channel="c-launch"]').click();
    // Answered, so the chat keeps its row between redraws.
    await page.evaluate(async (id) => (await import('/src/app.ts')).call('chat_record', { id, event: { type: 'reply', id: '01MSGLAUNCH1', at: Date.now(), file: 'l.md', seq: null, is_final: true, text: 'Drafted.' } }), ID);
    const said = page.locator('.thread [data-msg="01MSGLAUNCH1"]');
    await page.locator('.thread').getByText('1 reply').waitFor();
    await said.locator('.message-grip').waitFor({ state: 'attached' });
    await page.locator('.channel-settings').click();
    const settings = page.locator('.channel-settings-panel');
    await settings.locator('.channel-access-private').click();
    await settings.locator('.channel-person').first().check();
    await settings.locator('.channel-settings-save').click();
    await settings.waitFor({ state: 'detached' });
    await said.locator('.message-grip').waitFor({ state: 'detached', timeout: 5000 });
    await said.hover();
    await said.locator('.msg-menu > summary').click();
    await said.getByRole('menuitem').first().waitFor();
    assert.equal(await said.getByRole('menuitem', { name: 'Make a task' }).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

await run(chromium);
await run(webkit);
console.log('ok: a chat message dragged to a Board column, or sent there from its menu, is a task that quotes and links it');
