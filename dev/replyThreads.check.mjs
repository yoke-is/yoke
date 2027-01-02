// python3 scripts/check-ui.py -- node dev/replyThreads.check.mjs [OUT_DIR]
// Reply threads in Chromium and WebKit: what answers a message leaves the channel, the message says
// how many replies it has and from whom, and its thread opens over the right of the chat, as a
// task's details do, with the message box writing in it. The channel keeps its own words.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';
import { inApp } from './threadFixture.mjs';

assert.ok(process.env.YOKE_MOCK_URL, 'Run this through scripts/check-ui.py.');
const out = process.argv[2];
if (out) mkdirSync(out, { recursive: true });
const ID = '01SEEDLOCAL';
const now = Date.now() - 3_600_000;
const quote = (id, source, from, text) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source, from, text })}\n[End quoted Yoke message]`;
const sam = { role: 'guest', id: 'm1', name: 'Sam Lee' };
const ask = (id, min, text, more = {}) => ({ type: 'sent', id, at: now + min * 60_000, to: ID, label: 'Concierge', text, ...more });
const answer = (id, min, text, final = true) => ({ type: 'reply', id, at: now + min * 60_000, file: `${id}-${min}.md`, seq: null, is_final: final, text });
const events = [
  ask('a', 0, 'Can we ship the new pricing page this week?'),
  answer('a', 1, 'Checking what is left.', false),
  answer('a', 2, 'Yes. Two things are left: the FAQ and the yearly discount.'),
  // Quoted replies from before threads: of the answer, and of that reply.
  ask('b', 4, 'I can write the FAQ today.', { author: sam, context: quote('a', 'reply|a|a-2.md', 'Concierge', 'Yes. Two things are left.') }),
  ask('c', 6, 'Great, and make the discount 20%.', { context: quote('b', 'message|b', 'Sam Lee', 'I can write the FAQ today.') }),
  answer('c', 7, 'Done: the yearly plan shows 20% off.\n\n<!-- yoke:thread-name Pricing page launch -->'),
  // Later, unasked, in the thread of the message it names.
  { type: 'posted', id: 'f', at: now + 8 * 60_000, file: 'f.md', text: 'The new pricing page is live.', answers: 'c' },
  { type: 'posted', id: 'p', at: now + 10 * 60_000, file: 'p.md', text: 'The nightly backup finished.' },
  ask('e', 11, 'Thanks everyone.'),
  ask('d', 12, 'What broke the build last night?'),
  answer('d', 14, '<!-- yoke:needs-answer -->\nA flaky test. Should I turn it off or fix it?'),
];

async function run(engine) {
  const name = engine.name();
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on('pageerror', (e) => { if (!/access control/.test(e.message)) errors.push(e.message); });
    await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&ownphoto&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await inApp(page, '/src/app.ts', (app, id) => { app.select(id); void app.setView('chat'); }, ID);
    const channel = page.locator('.thread');
    const panel = page.locator('.thread-panel');
    const box = (at) => at.locator('.composer-wrap .vc-text');
    const shot = (n) => out ? page.screenshot({ path: `${out}/${n}-${name}.png` }) : null;
    const keys = (at) => at.locator('[data-msg]').evaluateAll((all) => all.map((m) => m.dataset.msg));
    await channel.locator('[data-msg="d"]').waitFor();

    assert.deepEqual(await keys(channel), ['a', 'p#0', 'e', 'd'], 'only messages that answer none are in the channel');
    const bar = (root) => channel.locator(`.thread-bar[data-thread="${root}"]`);
    assert.match(await bar('a').innerText(), /5 replies/);
    assert.equal(await bar('a').locator('.thread-faces > *').count(), 3, 'the agent, Sam and the host');
    // Your own picture, and an agent's name: hovering takes the innermost tooltip under the pointer.
    await bar('a').locator('.thread-faces .member-avatar[title="Ana Lee"] img').waitFor();
    const mark = bar('a').locator('.thread-agent');
    const tip = await mark.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2).closest('[title]').title;
    });
    assert.equal(tip, 'AD', 'the agent as its answers are headed, not what runs it');
    assert.match(await bar('d').innerText(), /1 reply[\s\S]*Needs your answer/);
    assert.equal(await bar('p').count() + await bar('e').count(), 0, 'nothing under a message with no replies');
    await shot('channel');

    await box(page.locator('main')).fill('Words for the channel');
    await bar('a').click();
    await panel.locator('[data-msg="c#0"]').waitFor();
    assert.deepEqual((await keys(panel)).filter((k) => k !== 'a#0'), ['a', 'a#1', 'b', 'c', 'c#0', 'f#0'], 'the whole thread, oldest first');
    const [p, m] = [await panel.boundingBox(), await page.locator('main').boundingBox()];
    assert.ok(Math.abs(p.x + p.width - 1280) <= 1 && p.x > m.x && p.x < m.x + m.width, `laid over the right of the chat (${JSON.stringify({ p, m })})`);
    assert.equal(await panel.locator('.reply-quote').count(), 0, 'no quote of what is right above');
    await box(panel).waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('.thread-panel .vc-text'));
    await page.waitForFunction(() => !document.querySelector('.thread-panel .vc-text')?.textContent?.includes('channel'));
    assert.equal(await box(page.locator('main')).count(), 0, 'one message box, in the thread');
    const heading = panel.locator('.thread-name h3');
    assert.equal(await heading.innerText(), 'Pricing page launch', 'the name its answer gave it');
    // Its pencil shows only under the pointer (or the keyboard's focus, below), and moves nothing as it comes.
    const rename = panel.getByRole('button', { name: 'Rename thread' });
    const pencil = () => rename.evaluate((el) => getComputedStyle(el).opacity);
    const places = async () => JSON.stringify([await heading.boundingBox(), await rename.boundingBox()]);
    await page.mouse.move(5, 5);
    assert.equal(await pencil(), '0', 'no pencil until the name is pointed at');
    const resting = await places();
    await shot('thread');
    await heading.hover();
    assert.equal(await pencil(), '1', 'the pencil, with the name pointed at');
    assert.equal(await places(), resting, 'nothing moves as the pencil shows');
    await shot('thread-pointed-at');

    // The host's own name for it, and its Undo.
    const before = await panel.locator('.side-panel-head').boundingBox();
    await rename.click();
    const field = panel.getByRole('textbox', { name: 'Thread name' });
    assert.equal(await field.evaluate((el) => el === document.activeElement), true);
    assert.ok(Math.abs((await panel.locator('.side-panel-head').boundingBox()).height - before.height) <= 2, 'the box takes the place of the name');
    await shot('thread-renaming');
    await field.fill('Pricing, before the holidays');
    await field.press('Enter');
    await panel.getByText('Renamed.').waitFor();
    assert.equal(await heading.innerText(), 'Pricing, before the holidays');
    await shot('thread-renamed');
    await panel.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.thread-name h3')?.textContent === 'Pricing page launch');
    await rename.click();
    await page.mouse.move(5, 5);
    await field.press('Escape');
    await rename.waitFor();
    assert.equal(await rename.evaluate((el) => el === document.activeElement), true);
    assert.equal(await pencil(), '1', 'the pencil, with the keyboard on it');
    await rename.evaluate((el) => el.blur());
    assert.equal(await pencil(), '0', 'no pencil once the keyboard leaves it');
    assert.equal(await panel.count(), 1, 'Escape leaves the box, not the thread');

    // A reply stays in the thread, and the channel's own words come back.
    await box(panel).focus();
    await page.keyboard.type('And on the monthly plan?');
    await box(panel).press('Enter');
    await panel.locator('.bubble', { hasText: 'And on the monthly plan?' }).waitFor();
    assert.equal(await channel.locator('.bubble', { hasText: 'monthly plan' }).count(), 0, 'not in the channel');
    await page.waitForFunction(() => /[67] replies/.test(document.querySelector('.thread .thread-bar[data-thread="a"]').textContent));
    const sent = await page.evaluate(async (id) => (await import('/src/chat.ts')).chat.threads.get(id).find((e) => e.text === 'And on the monthly plan?'), ID);
    assert.match(sent.context, /"id":"f","source":"posted\|f"/, 'it answers the newest answer');
    assert.equal(JSON.parse(sent.context.split('\n')[1]).thread, true, 'delivery asks for the thread without copying its history into the message');
    await box(panel).fill('Half written');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    await page.waitForFunction(() => /Words for the channel/.test(document.querySelector('main .vc-text')?.value ?? document.querySelector('main .vc-text')?.textContent ?? ''));
    await bar('a').click();
    await page.waitForFunction(() => /Half written/.test(document.querySelector('.thread-panel .vc-text')?.value ?? document.querySelector('.thread-panel .vc-text')?.textContent ?? ''));

    // Reply in thread starts one, on a message that has none.
    await page.keyboard.press('Escape');
    await channel.locator('[data-msg="p#0"]').hover();
    const reply = channel.locator('[data-msg="p#0"] .message-reply');
    assert.equal(await reply.getAttribute('aria-label'), 'Reply in thread');
    await shot('reply-in-thread');
    await reply.click();
    await panel.locator('[data-msg="p#0"]').waitFor();
    assert.equal(await panel.locator('.thread-count').isVisible(), false);
    await page.waitForFunction(() => document.activeElement?.closest('.thread-panel .vc-text'));

    // Secret link at the top of a thread shares all of it, in the usual dialog.
    await inApp(page, '/src/sharedItemNavigation.ts', ({ openSharedItem }, id) => {
      openSharedItem({ project: id, kind: 'message', id: 'thread-a' });
      const internals = window.__TAURI_INTERNALS__;
      const invoke = internals.invoke.bind(internals);
      internals.invoke = (cmd, args, options) => {
        if (cmd === 'item_share_create') window.shared = args;
        return invoke(cmd, args, options);
      };
    }, ID);
    await panel.locator('[data-msg="c#0"]').waitFor();
    await shot('thread-secret-link-button');
    await panel.locator('.side-panel-head').getByRole('button', { name: 'Secret link', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Share a secret link' });
    await dialog.getByText('later messages are added while Yoke is open', { exact: false }).waitFor();
    await page.waitForFunction(() => window.shared);
    const shared = await page.evaluate(() => window.shared);
    assert.equal(shared.target.id, 'thread-a');
    assert.match(JSON.stringify(shared), /Pricing page launch · Thread started by /);
    for (const words of ['new pricing page', 'Two things are left', '**Sam Lee** · ', 'yearly plan shows 20% off', 'pricing page is live', 'monthly plan']) assert.ok(shared.text.includes(words), `${words} is in the link`);
    assert.ok(!/nightly backup|broke the build/.test(shared.text), 'nothing from outside the thread is');
    if (out) writeFileSync(`${out}/thread-link-${name}.json`, JSON.stringify(shared));
    await shot('thread-secret-link');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();

    // A link to a post opens its thread without the reply's number.
    await inApp(page, '/src/components/chatView.ts', (chat, id) => { chat.showInChat(id, 'f'); }, ID);
    await panel.locator('[data-msg="f#0"].shown').waitFor();
    await shot('post-in-thread');

    // A link to a reply opens its thread there.
    await inApp(page, '/src/components/chatView.ts', (chat, id) => { chat.showInChat(id, 'd#0'); }, ID);
    await panel.locator('[data-msg="d#0"].shown').waitFor();
    // The channel clears its pending jump when its matching highlight is drawn, after the panel's.
    await channel.locator('[data-msg="d"].shown').waitFor();

    // A long conversation opens at its newest message, ready to keep writing.
    const long = Array.from({ length: 30 }, (_, n) => [
      ask(`long${n}`, 20 + n / 2, `Earlier detail ${n}. ${'The launch plan has many moving parts. '.repeat(12)}`, { context: quote('a', 'message|a', 'You', events[0].text) }),
      answer(`long${n}`, 20.25 + n / 2, `Detail ${n} is in the plan. What would you like to change?`),
    ]).flat();
    const modules = await page.evaluateHandle(() => Promise.all([
      import('/src/chat.ts'), import('/src/threadOpen.ts'), import('/src/app.ts'),
    ]));
    await modules.evaluate(([chat, open, app], [id, events]) => {
      chat.chat.threads.set(id, events);
      open.setThread(id, 'a');
      app.render();
    }, [ID, [...events, ...long]]);
    await page.waitForFunction(() => document.activeElement?.closest('.thread-panel .vc-text'));
    await page.waitForFunction(() => {
      const list = document.querySelector('.thread-list');
      return list && list.scrollHeight > list.clientHeight * 3 && Math.abs(list.scrollHeight - list.clientHeight - list.scrollTop) < 2;
    });
    await shot('long-thread');
    const list = panel.locator('.thread-list');
    await list.evaluate((el) => { el.scrollTop = 100; });
    await modules.evaluate(([, , app]) => app.render());
    assert.ok(Math.abs(await list.evaluate((el) => el.scrollTop) - 100) < 2, 'redraw does not pull a reader back to the newest message');
    const moving = await list.evaluate(async (el, [, , app]) => {
      const { render } = app;
      const start = el.scrollTop, target = start + 400;
      const frames = [];
      el.scrollBy({ top: 400, behavior: 'smooth' });
      let redrawn = false;
      const until = performance.now() + 3000;
      while (performance.now() < until) {
        await new Promise(requestAnimationFrame);
        frames.push(el.scrollTop);
        if (!redrawn && el.scrollTop > start + 1 && el.scrollTop < target - 1) {
          render();
          redrawn = true;
        }
        if (redrawn && Math.abs(el.scrollTop - target) < 2) break;
      }
      return { start, target, frames, redrawn, last: el.scrollTop };
    }, modules);
    assert.ok(moving.redrawn, 'the redraw happened while smooth scrolling');
    assert.ok(Math.abs(moving.last - moving.target) < 2, 'the scroll finishes after a redraw');
    assert.ok(moving.frames.every(y => y >= moving.start - 2 && y <= moving.target + 2), 'no frame jumps to the newest message');
    assert.deepEqual(errors, []);
    for (const [width, colorScheme] of [[1280, 'light'], [700, 'dark']]) await move(browser, `${name}-${colorScheme}`, { viewport: { width, height: 700 }, colorScheme });
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
}
/** Move to channel: a thread's first message takes its replies along, and Undo brings them back. */
async function move(browser, name, window) {
  const page = await browser.newPage(window);
  page.setDefaultTimeout(15_000);
  await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [ID, events]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&demochannels&joinchannel`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const shows = (keys) => page.waitForFunction((keys) => [...document.querySelectorAll('.thread [data-msg]')].map((m) => m.dataset.msg).join() === keys, keys).catch(async (e) => { throw new Error(`${name}: ${await page.locator('.thread [data-msg]').evaluateAll((all) => all.map((m) => m.dataset.msg))} is not ${keys}`, { cause: e }); });
  const row = (channel) => page.locator(`.channel-row[data-channel="${channel}"]`);
  const menu = (key, at = '.thread') => page.locator(`${at} [data-msg="${key}"] .msg-menu`), more = (key, at) => menu(key, at).locator('> summary');
  const item = page.locator('.msg-menu[open] .move-message'), list = page.getByRole('group', { name: 'Move to channel' });
  const said = page.locator('.thread-moved'), panel = page.locator('.thread-panel');
  const shot = (n) => out ? page.screenshot({ path: `${out}/move-${n}-${name}.png` }) : null;
  await shows('a,p#0,e,d');
  await page.locator('.thread-bar[data-thread="a"]').click();
  await panel.locator('.vc-text').fill('Half written');
  await more('b', '.thread-panel').click();
  await menu('b', '.thread-panel').getByText('Draft in…').waitFor();
  assert.equal(await item.isVisible(), false, 'a reply goes only with its thread');
  await more('a', '.thread-panel').click();
  await menu('a', '.thread-panel').locator('.move-message').click();
  await list.waitFor();
  assert.deepEqual(await list.getByRole('menuitem').allInnerTexts(), ['#launch', '#engineering'], 'no private channel, nor its own');
  await shot('list');
  await list.getByText('#launch').click();
  await panel.waitFor({ state: 'detached' });
  await shows('p#0,e,d');
  assert.match(await said.innerText(), /^Moved to #launch\./);
  await shot('moved');
  await row('c-launch').click();
  await shows('a,01MSGLAUNCH1,01MSGLAUNCH2');
  assert.match(await page.locator('.thread-bar[data-thread="a"]').innerText(), /5 replies/);
  await shot('there');
  await page.locator('.thread-bar[data-thread="a"]').click();
  await page.waitForFunction(() => /Half written/.test(document.querySelector('.thread-panel .vc-text')?.textContent));
  await shot('half-written');
  await panel.locator('.side-panel-close').click();
  await row('c-design').click();
  // In a small window Project details can lie over the button.
  await more('01MSGDESIGN1').press('Enter');
  await menu('01MSGDESIGN1').getByText('Draft in…').waitFor();
  assert.equal(await item.isVisible(), false, 'nothing leaves a private channel');
  await row('general').click();
  await shows('p#0,e,d');
  await said.getByRole('button', { name: 'Undo' }).click();
  await shows('a,p#0,e,d');

  // From the keyboard, and refused.
  await page.evaluate(() => {
    const internals = window.__TAURI_INTERNALS__, invoke = internals.invoke.bind(internals);
    internals.invoke = (cmd, ...rest) => cmd === 'thread_move' && !window.refused ? Promise.reject(window.refused = { message: 'Not yet.' }) : invoke(cmd, ...rest);
  });
  for (const then of [page.locator('.channel-error', { hasText: 'Not yet.' }), said]) {
    await more('d').press('Enter');
    await item.waitFor();
    await item.press('Enter');
    await page.keyboard.press('Escape');
    assert.equal(await more('d').evaluate((el) => el === document.activeElement && !el.parentElement.open), true, 'Escape closes the list');
    await more('d').press('Enter');
    await item.waitFor();
    assert.equal(await list.count(), 0, 'the menu starts over');
    await item.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await then.waitFor();
    await page.waitForFunction((el) => { const r = el.getBoundingClientRect(); return r.bottom <= el.closest('.channels').getBoundingClientRect().bottom + 1; }, await then.elementHandle());
  }
  assert.match(await said.innerText(), /#engineering/);
  await page.waitForFunction(() => document.activeElement?.matches('.thread-moved-undo'));
  await page.keyboard.press('Enter');
  await shows('a,p#0,e,d');
  await page.close();
}
await Promise.all([chromium, webkit].map(run));
