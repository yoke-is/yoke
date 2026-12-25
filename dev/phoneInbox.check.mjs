// The real iPhone page, with a stand-in for its native commands and room events.
// python3 scripts/check-ui.py -- node dev/phoneInbox.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

function core() {
  const callbacks = [], listeners = {}, commands = {}, requests = {};
  let next = 0, producer, taskOpens = 0;
  const remembered = new Set();
  const items = [
    { id: 'question', project: 'Garden plan', section: 'Needs you', title: 'Release the new plan?',
      body: 'The full question and its recommendation.\n\n' + Array.from({ length: 70 }, (_, i) => `Context ${i + 1}: the north bed is ready for planting.`).join('\n'),
      actions: [{ id: 'approve', label: 'Approve' }, { id: 'comment', label: 'Comment', text: true }] },
    { id: 'task', project: 'Garden plan', section: 'Tasks that need you', title: 'Choose the planting date',
      body: 'Open this item to read its task and comments.', actions: [{ id: 'read', label: 'Refresh task' }] },
    { id: 'request', project: 'Garden plan', section: 'Needs you', title: 'Allow this request?', body: 'A one-time request.', actions: [{ id: 'approve', label: 'Approve' }] },
    ...['Mentions', 'Direct messages', 'New in your threads', 'Only you can do', 'Requests to your agents'].map((section, i) => ({
      id: `item${i}`, project: 'Garden plan', section, title: `${section} item`, body: 'The complete item, not just its first line.', actions: i === 0 ? [{ id: 'comment', label: 'Comment', text: true }] : [],
    })),
  ];
  items.push({ id: 'notice:support', project: 'Yoke team', section: 'Yoke team messages', title: 'Read on your Mac',
    body: 'Open Yoke on your Mac to read and reply to these messages.', actions: [] });
  const visible = new Set(items.map((i) => i.id));
  const entry = (item) => ({ ...item,
    refresh: item.id === 'request' ? undefined : () => entry(item),
    actions: item.actions.map((action) => ({ ...action, run: async (text) => {
      if (action.id === 'approve' && item.id === 'request') visible.delete(item.id);
      if (action.id === 'read' && item.id === 'task') Object.assign(item, {
        body: 'The complete task description.\n\nFern: Recommendation: plant on Tuesday.',
        actions: [{ id: 'read', label: 'Refresh task' }, { id: 'comment', label: 'Comment', text: true }, { id: 'approve', label: 'Approve' }],
      });
      if (action.id === 'comment' && item.id === 'question') {
        item.body += `\n\nSam: ${text}\n\nFern: The new plan is ready.`;
        visible.delete(item.id);
      }
    } })),
  });
  const getProducer = () => producer ??= import(new URL('/src/phoneInboxLogic.ts', location.href).href).then(({ phoneInbox }) => phoneInbox(() => items.filter((i) => visible.has(i.id)).map(entry), {
    remember: (e) => { if (e.id !== 'request') remembered.add(e.id); },
    restore: (id) => remembered.has(id) && items.find((i) => i.id === id) ? entry(items.find((i) => i.id === id)) : null,
    forget: () => remembered.clear(),
  })).catch((error) => { window.core.producerError = String(error); throw error; });
  const mirror = { version: 1, inbox_owner: 'owner', inbox: [], inbox_receipts: [], projects: [], boards: {}, threads: {}, asks: [] };
  const emit = (event, payload) => (listeners[event] ?? []).forEach((id) => callbacks[id]({ event, id, payload }));
  window.core = {
    calls: [], mirror, last: '', renewals: 0, keepTick: () => {}, holdWithdrawal: false, releaseWithdrawal: null,
    link(value) { emit('link', value); },
    async hideItem(id) { visible.delete(id); await this.pulse(); },
    async restartMac() { producer = null; await this.pulse(); },
    async pulse(append = false, after = null) {
      mirror.version++;
      if (append) items[0].body += '\nA new line arrived in this item.';
      mirror.inbox = (await getProducer()).items();
      if (after && !mirror.inbox_receipts.includes(after)) mirror.inbox_receipts.push(after);
      emit('control', structuredClone(mirror));
    },
    receipt(id, state) { commands[id] = state; emit('control-command', { id, state }); },
    async finishBeforeSnapshot(id) {
      const producer = await getProducer();
      await producer.act(requests[id]);
      this.receipt(id, { state: 'acked', ack: { status: 'done' } });
    },
    async renameItem(id, replacement) {
      items.find((item) => item.id === id).id = replacement;
      visible.delete(id); visible.add(replacement);
      await this.pulse();
    },
    async dispatch(id) {
      if (commands[id]?.state === 'acked') return;
      let ack;
      try {
        const producer = await getProducer();
        await producer.act(requests[id]);
        ack = { status: 'done' };
      }
      catch (error) { ack = { status: 'failed', error: error.message }; }
      // Data before the receipt: the pending editor must adopt it when the receipt arrives.
      await this.pulse(false, ack.status === 'done' ? id : null);
      this.receipt(id, { state: 'acked', ack });
    },
  };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person: { sub: 'owner', name: 'Sam', email: 'sam@example.test' } }),
    link_state: () => ({ kind: 'connected', mac: 'Studio Mac' }),
    control_state: async () => { mirror.inbox = (await getProducer()).items(); return structuredClone(mirror); },
    inbox_action: (args) => {
      if (args.action === 'keep') {
        if (!args.view) return null;
        window.core.renewals++;
        void getProducer().then(async (producer) => {
          try { await producer.act(args); }
          catch { await producer.act({ ...args, action: 'open' }); }
          await window.core.pulse();
        });
        return null;
      }
      const id = `command${++next}`;
      if (args.action !== 'keep') window.core.last = id;
      requests[id] = args; commands[id] = { state: 'queued' };
      const reopenTask = args.action === 'open' && args.item === 'task' && ++taskOpens > 1;
      if (['close', 'seen', 'keep'].includes(args.action) || (args.action === 'open' && args.item !== 'task') || reopenTask) queueMicrotask(() => void window.core.dispatch(id));
      return id;
    },
    command_state: ({ id }) => commands[id] ?? null,
    withdraw_command: async ({ id }) => { if (commands[id]?.state !== 'queued') return false; delete commands[id]; if (window.core.holdWithdrawal) await new Promise((resolve) => { window.core.releaseWithdrawal = resolve; }); return true; },
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': ({ event, handler }) => ((listeners[event] ??= []).push(handler), handler),
  };
  const interval = window.setInterval.bind(window);
  window.setInterval = (callback, ms, ...args) => {
    if (ms === 20_000) window.core.keepTick = () => callback(...args);
    return interval(callback, ms, ...args);
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (callback) => callbacks.push(callback) - 1,
    invoke: async (command, args) => { window.core.calls.push([command, args]); return answers[command]?.(args) ?? null; },
  };
}

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  if (process.env.YOKE_PHONE_ENGINE && process.env.YOKE_PHONE_ENGINE !== name) continue;
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(core);
    await page.goto(url);
    await page.getByRole('button', { name: 'Inbox', exact: true }).tap();
    try { await page.locator('.inbox-row').first().waitFor({ timeout: 12_000 }); }
    catch (error) {
      console.log(name, await page.evaluate(() => ({ producerError: window.core.producerError, headings: [...document.querySelectorAll('h2')].map((h) => h.textContent), calls: window.core.calls.map(([command]) => command) })));
      throw error;
    }
    assert.equal(await page.locator('.inbox-row').count(), 9, 'all Inbox rows arrived, including the read-on-Mac notice');
    const shot = async (label) => out && page.screenshot({ path: `${out}/${name}-${label}.png` });
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390 && document.querySelector('.phone-page').scrollWidth <= 390));
    await fits();
    await shot('inbox');
    await page.getByRole('button', { name: 'Release the new plan? Garden plan' }).tap();
    await page.getByRole('heading', { name: 'Release the new plan?' }).waitFor();
    assert.ok(await page.locator('.inbox-body').textContent().then((s) => s.includes('Context 70:')));
    const box = page.getByRole('textbox', { name: 'Comment', exact: true });
    await box.fill('Keep this draft across Projects');
    await page.evaluate(async () => {
      window.core.mirror.projects = [{ id: 'garden', name: 'Garden plan', agents: [] }];
      await window.core.pulse();
    });
    await page.getByRole('button', { name: 'Projects', exact: true }).tap();
    await page.getByRole('button', { name: 'Garden plan' }).tap();
    await page.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Projects', exact: true }).tap();
    await page.evaluate(async () => {
      window.core.mirror.projects = [{ id: 'garden-again', name: 'Garden plan', agents: [] }];
      await window.core.pulse();
    });
    await page.getByRole('button', { name: 'Garden plan' }).tap();
    await page.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Projects', exact: true }).tap();
    await page.getByRole('button', { name: 'Inbox', exact: true }).tap();
    assert.equal(await box.inputValue(), 'Keep this draft across Projects', 'Projects chat and Inbox keep their own editors');
    assert.deepEqual(errors, []);
    await box.tap();
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => window.innerHeight - 336 });
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    for (const field of [box, page.getByRole('button', { name: 'Comment', exact: true })]) {
      const bounds = await field.boundingBox();
      assert.ok(bounds.y + bounds.height <= 844 - 336, `${name}: Inbox comment controls stay above the keyboard`);
    }
    await shot('keyboard');
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => window.innerHeight });
      window.visualViewport.dispatchEvent(new Event('resize'));
    });
    await box.fill('');

    const scrolling = await page.evaluate(async () => {
      const el = document.querySelector('.phone-page');
      el.scrollTop = 200;
      const before = el.scrollTop;
      el.scrollBy({ top: 600, behavior: 'smooth' });
      const samples = [];
      for (let i = 0; i < 45; i++) {
        await new Promise(requestAnimationFrame);
        if (i % 4 === 0) await window.core.pulse(true);
        samples.push(el.scrollTop);
      }
      return { before, after: el.scrollTop, samples };
    });
    assert.ok(Math.abs(scrolling.after - scrolling.before - 600) < 3, `${name}: a moving reader's scroll finishes during Inbox updates`);
    assert.ok(scrolling.samples.some((v) => v > scrolling.before && v < scrolling.after));
    await box.fill('Keep my dra');
    const renewalBase = await page.evaluate(() => window.core.renewals);
    await page.evaluate(() => window.core.keepTick());
    await page.waitForFunction((n) => window.core.renewals > n, renewalBase);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await page.evaluate(() => window.core.keepTick());
    assert.ok(await page.evaluate((n) => window.core.renewals >= n + 2, renewalBase), 'a volatile renewal must not wait for a durable receipt');
    const keptThroughReconnect = await page.evaluate(() => {
      const box = document.activeElement;
      window.core.link({ kind: 'connecting', mac: 'Studio Mac' });
      const connecting = box === document.querySelector('textarea') && document.activeElement === box;
      window.core.link({ kind: 'connected', mac: 'Studio Mac' });
      return connecting && box === document.querySelector('textarea') && document.activeElement === box;
    });
    assert.ok(keptThroughReconnect, 'connecting and reconnecting keep the same editor mounted and focused');
    await page.evaluate(() => { window.savedBox = document.activeElement; window.core.pulse(true); });
    await box.pressSequentially('ft');
    assert.equal(await box.inputValue(), 'Keep my draft');
    assert.ok(await page.evaluate(() => window.savedBox === document.activeElement), 'the same field keeps focus during a room update');
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Release the new plan? Garden plan' }).tap();
    assert.equal(await box.inputValue(), 'Keep my draft', 'the item keeps its draft across navigation');
    await page.getByRole('button', { name: 'Comment', exact: true }).tap();
    const failedId = await page.evaluate(() => window.core.last);
    assert.equal(await page.getByRole('button', { name: 'Comment', exact: true }).isDisabled(), true);
    await page.getByRole('button', { name: 'Comment', exact: true }).evaluate((b) => b.click());
    assert.equal(await page.evaluate(() => window.core.calls.filter(([c, a]) => c === 'inbox_action' && a.action === 'comment').length), 1, 'one press while the command is pending');
    await page.getByText('Queued on this phone. Not received by the Mac yet.').waitFor();
    await shot('queued');
    assert.equal(await page.getByRole('button', { name: 'Back to Inbox', exact: true }).isEnabled(), true, 'a pending write never traps the reader in its detail');
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Mentions item Garden plan' }).tap();
    await page.evaluate((id) => window.core.receipt(id, { state: 'acked', ack: { status: 'failed', error: 'The Mac could not confirm that comment.' } }), failedId);
    await page.getByRole('heading', { name: 'Mentions item', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Release the new plan? Garden plan' }).tap();
    assert.equal(await box.inputValue(), 'Keep my draft', 'a failure retains the comment');
    await page.getByRole('button', { name: 'Comment', exact: true }).tap();
    await page.evaluate(() => window.core.dispatch(window.core.last));
    await page.getByText('The Mac confirmed the action.').waitFor();
    assert.equal(await box.inputValue(), '');
    await page.getByText('Fern: The new plan is ready.', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Approve', exact: true }).count(), 0, 'a settled question keeps its conversation, without a stale Approve');
    await box.fill('One more detail');
    await page.getByRole('button', { name: 'Comment', exact: true }).tap();
    await page.evaluate(() => window.core.finishBeforeSnapshot(window.core.last));
    const completedId = await page.evaluate(() => window.core.last);
    assert.equal(await box.inputValue(), 'One more detail', 'an ack before its updated item keeps the draft');
    assert.equal(await page.getByRole('button', { name: 'Comment', exact: true }).isDisabled(), true, 'an ack before the snapshot keeps old actions disabled');
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Mentions item Garden plan' }).tap();
    await page.evaluate(() => window.core.pulse(false, 'another-command'));
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Release the new plan? Garden plan' }).tap();
    assert.equal(await box.inputValue(), 'One more detail', 'another command’s catchup cannot release this draft');
    assert.equal(await page.getByRole('button', { name: 'Comment', exact: true }).isDisabled(), true, 'returning to a pending item cannot enable its old actions');
    await page.evaluate(() => window.core.restartMac());
    await page.evaluate((id) => window.core.pulse(false, id), completedId);
    const recoveredRead = await page.waitForFunction(() => document.querySelector('textarea')?.value === '', null, { timeout: 3000 }).then(() => true, () => false);
    assert.ok(recoveredRead, 'a completed command reopens the read when its old view was lost');
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Choose the planting date Garden plan' }).tap();
    await page.waitForFunction(() => window.core.calls.some(([c, a]) => c === 'inbox_action' && a.action === 'open' && a.item === 'task'));
    await page.evaluate(() => window.core.dispatch(window.core.last));
    await page.getByText('The complete task description.', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Approve', exact: true }).waitFor({ state: 'visible' });
    await fits();
    await shot('task');
    await page.clock.install();
    await page.clock.fastForward(21_000);
    await page.waitForFunction(() => window.core.calls.some(([c, a]) => c === 'inbox_action' && a.action === 'keep' && a.item === 'task'));
    assert.equal(await page.getByRole('button', { name: 'Keep open', exact: true }).count(), 0, 'view renewal is bookkeeping');
    await page.evaluate(() => window.core.hideItem('task'));
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
    await page.clock.fastForward(91_000);
    await page.evaluate(() => window.core.pulse());
    assert.equal(await page.getByRole('button', { name: 'Comment', exact: true }).count(), 0, 'the backgrounded view really expired');
    const beforeReturn = await page.evaluate(() => window.core.calls.filter(([c, a]) => c === 'inbox_action' && a.action === 'open' && a.item === 'task').length);
    await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
    assert.ok(await page.evaluate((before) => window.core.calls.filter(([c, a]) => c === 'inbox_action' && a.action === 'open' && a.item === 'task').length > before, beforeReturn), 'returning from background reopens the remembered item');
    await page.getByRole('button', { name: 'Comment', exact: true }).waitFor();
    await page.evaluate(() => window.core.restartMac());
    await page.clock.fastForward(21_000);
    await page.getByRole('button', { name: 'Comment', exact: true }).waitFor();
    assert.ok(await page.evaluate((before) => window.core.calls.filter(([c, a]) => c === 'inbox_action' && a.action === 'open' && a.item === 'task').length > before + 1, beforeReturn), 'an expired renewal reopens after the Mac window reloads');
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Allow this request? Garden plan' }).tap();
    const requestOpens = await page.evaluate(() => window.core.calls.filter(([c, a]) => c === 'inbox_action' && a.item === 'request' && a.action === 'open').length);
    await page.getByRole('button', { name: 'Approve', exact: true }).tap();
    await page.evaluate(() => window.core.dispatch(window.core.last));
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(await page.evaluate(() => window.core.calls.filter(([c, a]) => c === 'inbox_action' && a.item === 'request' && a.action === 'open').length), requestOpens, 'a confirmed one-time request must not reopen its vanished item');
    await page.getByText('The Mac confirmed the action.', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Mentions item Garden plan' }).tap();
    await box.fill('Keep this withdrawn draft');
    await page.evaluate(() => { window.core.holdWithdrawal = true; });
    await page.getByRole('button', { name: 'Comment', exact: true }).tap();
    await page.getByRole('button', { name: "Don't send", exact: true }).tap();
    await page.waitForFunction(() => window.core.releaseWithdrawal !== null);
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'New in your threads item Garden plan' }).tap();
    await page.evaluate(() => { window.core.releaseWithdrawal(); window.core.holdWithdrawal = false; });
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Mentions item Garden plan' }).tap();
    const withdrawn = await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent === 'Comment' && !b.disabled), null, { timeout: 3000 }).then(() => true, () => false);
    assert.ok(withdrawn, 'a successful withdrawal after Back restores the cached draft');
    assert.equal(await box.inputValue(), 'Keep this withdrawn draft');
    await shot('withdrawn');
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.evaluate(() => window.core.renameItem('item0', 'replacement'));
    await page.getByRole('button', { name: 'Mentions item Garden plan' }).tap();
    await page.locator('.inbox-detail[data-inbox-item="replacement"]').waitFor();
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Read on your Mac Yoke team', exact: true }).tap();
    await page.getByRole('heading', { name: 'Read on your Mac', exact: true }).waitFor();
    assert.equal(await page.locator('.inbox-body').textContent(), 'Open Yoke on your Mac to read and reply to these messages.');
    assert.equal(await page.locator('.inbox-actions button').count(), 0);
    await shot('team-notice');
    await page.getByRole('button', { name: 'Back to Inbox', exact: true }).tap();
    await page.getByRole('button', { name: 'Mentions item Garden plan' }).tap();
    await page.locator('.inbox-detail[data-inbox-item="replacement"]').waitFor();
    await page.evaluate(() => { window.core.mirror.inbox_owner = 'another-owner'; window.core.pulse(); });
    await page.getByRole('heading', { name: 'Signed in as someone else', exact: true }).waitFor();
    assert.equal(await page.locator('.inbox-body').count(), 0, 'another account sees no cached item');
    await page.evaluate(async () => {
      window.core.mirror.inbox_owner = 'owner';
      await window.core.pulse();
      window.core.link({ kind: 'unpaired' });
    });
    await page.getByRole('button', { name: 'Scan the code', exact: true }).waitFor();
    assert.equal(await page.locator('h1').innerText(), 'Inbox');
    await shot('unpaired-inbox');
    assert.deepEqual(errors, []);
    console.log(`${name}: Inbox membership, opening, lazy task read, drafts, receipt states, double press, account isolation and moving scroll passed`);
  } finally { await browser.close(); }
}
