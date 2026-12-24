// Headless check: every dialog over the window closes on Escape and on a click outside it, asks first
// when words typed into it would go, and has one of the four shared widths, corner and shade. Every side
// panel with a box to write in closes on Escape from that box, asks first unless it keeps the words, and
// stays open on a click in the view beside it.
//   python3 scripts/check-ui.py --timeout 240 -- node dev/dialogsClose.check.mjs OUT_DIR [chromium|webkit]
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
const P = '01SEEDLOCAL';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SMALL = 440, MEDIUM = 524, LARGE = 680, FULL = 960;

const dialogs = (fn, ...args) => (p) => p.evaluate(async ([fn, args]) => void (await import('/src/components/dialogs.ts'))[fn](...args), [fn, args]);
const run = (path, body) => (p) => p.evaluate(`import('${path}').then((m) => { ${body} })`);

const tool = (p, name) => p.locator(`.excalidraw [data-testid="toolbar-${name}"]`);
const drawBox = async (p) => {
  await tool(p, 'rectangle').click({ force: true });
  const { x, y, width, height } = await p.locator('.excalidraw canvas.interactive').boundingBox();
  await p.mouse.move(x + width / 2, y + height / 2);
  await p.mouse.down();
  await p.mouse.move(x + width / 2 + 60, y + height / 2 + 40, { steps: 5 });
  await p.mouse.up();
  await p.waitForTimeout(200);
};
const answer = (p, title, yes) => p.locator('dialog.confirm-dialog', { hasText: title }).locator(yes ? '.confirm-dialog-yes' : '.confirm-dialog-cancel').click();

/** Escape in the real canvas: it ends a tool, a menu or text being typed there, and otherwise leaves. */
async function canvasEscape(p, dialog, title = 'Throw this drawing away?') {
  const stays = async (what) => {
    await p.keyboard.press('Escape');
    await p.waitForTimeout(200);
    assert.deepEqual([await dialog.count(), await p.locator('dialog.confirm-dialog').count()], [1, 0], `Escape ends ${what} and nothing else`);
  };
  await drawBox(p);
  await tool(p, 'ellipse').click({ force: true });
  await stays('a tool');
  assert.equal(await tool(p, 'selection').isChecked(), true, 'the tool ended');
  await p.locator('.excalidraw [data-testid="main-menu-trigger"]').click();
  await p.locator('.excalidraw [data-testid="dropdown-menu"]').waitFor();
  await stays('the menu');
  assert.equal(await p.locator('.excalidraw [data-testid="dropdown-menu"]').count(), 0, 'the menu closed');
  const { x, y } = await p.locator('.excalidraw canvas.interactive').boundingBox();
  await tool(p, 'text').click({ force: true });
  await p.mouse.click(x + 320, y + 160);
  await p.keyboard.type('words');
  await stays('text being typed');
  assert.equal(await p.locator('.excalidraw textarea.excalidraw-wysiwyg').count(), 0, 'the text was kept and its box closed');
  await p.mouse.click(x + 300, y + 260);
  await p.waitForTimeout(200);
  await p.keyboard.press('Escape');
  await answer(p, title, false);
  await p.keyboard.press('Escape');
  await answer(p, title, true);
}

/** Annotating a picture: Escape leaves the canvas as above, and an annotation applied with Done isn't lost unasked. */
async function annotateEscape(p, dialog) {
  const annotate = async () => {
    await dialog.locator('[aria-label="Annotate"]').click();
    await p.locator('.excalidraw canvas.interactive').waitFor();
    await dialog.getByRole('button', { name: 'Done', exact: true }).and(p.locator(':enabled')).waitFor();
    await p.waitForTimeout(400);
  };
  await annotate();
  await canvasEscape(p, dialog, 'Discard your annotation?');
  assert.equal(await dialog.count(), 1, 'leaving the canvas keeps the picture open');
  await annotate();
  await drawBox(p);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await p.locator('.excalidraw').waitFor({ state: 'detached' });
  await p.keyboard.press('Escape');
  await answer(p, 'Discard your annotated image?', false);
  assert.equal(await dialog.count(), 1);
  await dialog.locator('[aria-label="Copy"]').click();
  await p.locator('.viewer-note', { hasText: 'Image copied.' }).waitFor();
  await p.keyboard.press('Escape');
}

// [name, how it opens, the box, its width (null: as big as what it shows), a field to type in, extra URL flags, more to try once it closes both ways]
const scenes = [
  ['share', dialogs('openDialog', 'invite', P), '.whats-new.dialog', LARGE],
  ['add-agents', dialogs('openDialog', 'bots', P), '.whats-new.dialog', MEDIUM],
  ['instructions', dialogs('openInstructions', P, 'mock', 'mock', false), '.whats-new.dialog', MEDIUM, 'textarea:not([readonly])'],
  ['jobs', dialogs('openJobs', P), '.whats-new.dialog', MEDIUM],
  ['audit', dialogs('openAudit', P), '.whats-new.dialog', MEDIUM],
  ['autonomy', dialogs('openAutonomy', P, 'mock', 'mock'), '.whats-new.dialog', MEDIUM],
  ['session', dialogs('openSessionSetup', P, 'mine'), '.whats-new.dialog', MEDIUM],
  ['linear', dialogs('openLinear', P), '.whats-new.dialog', MEDIUM],
  ['split', run('/src/components/allocation.ts', 'm.openAllocation()'), '.dialog.alloc', LARGE],
  ['report', run('/src/components/reportProblem.ts', 'm.openReport()'), '.report', MEDIUM, '[name=message]'],
  ['record-short', run('/src/components/shortClip.ts', 'm.openShortClip()'), '.short-clip', MEDIUM],
  ['edit-profile', run('/src/profile.ts', 'm.openProfile()'), '.edit-profile', MEDIUM, 'input:not([type=file])'],
  ['delete-account', run('/src/signin.ts', "m.openAccount('delete', m.signedInPerson().user_id)"), '.account-confirm', MEDIUM],
  ['shortcuts', (p) => p.keyboard.press('Meta+Slash'), '.shortcut-sheet', MEDIUM],
  ['palette', (p) => p.keyboard.press('Meta+k'), '.command-palette', LARGE],
  ['whats-new', () => {}, '.release-notes', LARGE, null, { release: JSON.parse(readFileSync(new URL('./whatsNewReleaseFixture.json', import.meta.url), 'utf8')).version }],
  ['pasted', run('/src/components/pastedPill.ts', "m.showPasted('one\\ntwo', 1, () => {})"), '.paste-dialog', LARGE],
  ['picture', run('/src/components/attachmentViewer.ts', `m.openViewer({ name: 'a.png', picture: '${PNG}' })`), '.image-dialog', null],
  // Its own dialog only where there is no message box to draw above.
  ['canvas', run('/src/app.ts', `m.setView('board'); return import('/src/components/attachments.ts').then((a) => void a.draw(m.state.projects.find((p) => p.id === '${P}')))`), '.draw-dialog', FULL, null, {}, canvasEscape],
  ['annotate', run('/src/components/attachmentViewer.ts', `const c = document.createElement('canvas'); c.width = 400; c.height = 300; m.openViewer({ name: 'a.png', picture: c.toDataURL() }, null, { copy: async () => {}, download: async () => true, chat() {} })`), '.image-dialog', null, null, {}, annotateEscape],
  ['stop', run('/src/components/emergencyStop.ts', 'm.confirmEmergencyStop(() => {})'), 'dialog.emergency-stop', SMALL],
  ['question', run('/src/components/confirmDialog.ts', "m.confirmDialog({ title: 'Forget it?', yes: 'Forget', from: null, act() {} })"), 'dialog.confirm-dialog', SMALL],
  ['join-name', run('/src/components/joinName.ts', 'void m.askJoinName(async () => null)'), 'dialog.join-name', SMALL, 'input'],
  ['sync', run('/src/components/boardView.ts', `const b = m.syncButton({ id: '${P}', name: 'Yoke', folder: '/y', kitchen: { host: 'local', name: 'y' } }); (b.matches('button') ? b : b.querySelector('button')).click()`), 'dialog.project-registry', SMALL],
  ['secret-link', run('/src/components/secretShare.ts', "m.openSecretShare({ kind: 'message', id: 'm', title: 'A message', projectName: 'Yoke' }, { loadLinks: async () => [], createLink: async () => ({}) })"), 'dialog.secret-share-dialog[open]', MEDIUM],
];

// [name, how it opens, the panel, its box, whether it keeps what is written there]
const helpCard = (offer) => async (p) => {
  await p.evaluate(async () => {
    const app = await import('/src/app.ts');
    app.setView('chat');
    await (await import('/src/chat.ts')).startHelp(app.selectedProject());
  });
  await p.locator('.help-offers').last().getByRole('button', { name: offer }).click();
};
const task = (p) => p.evaluate(async (id) => {
  const app = await import('/src/app.ts');
  const beads = await app.call('beads_list', { id });
  (await import('/src/components/chatTaskPanel.ts')).openChatTask(id, beads.find((b) => b.issue_type === 'task' && b.status !== 'closed').id, null);
}, P);
const live = (p) => p.evaluate(async (id) => {
  const app = await import('/src/app.ts');
  const { liveCook, openLive } = await import('/src/components/liveView.ts');
  if (!liveCook()) openLive(app.state.projects.find((x) => x.id === id), app.state.status.get(id).agents[0].name);
}, P);
const thread = async (p) => {
  await p.locator('.thread [data-msg="a"]').hover();
  await p.locator('.thread [data-msg="a"] .message-reply').click();
};
const panels = [
  ['thread', thread, '.thread-panel', '.vc-text', true],
  ['message', run('/src/dm.ts', `m.openDm('${P}', 'm0')`), '.dm-panel', 'textarea', false],
  ['ticket', helpCard('Create ticket'), '.ticket-panel', 'textarea', false],
  ['team-message', helpCard('Send DM'), '.support-dm-panel', 'textarea', true],
  ['agents-log', run('/src/components/agentChatLogPanel.ts', `m.openAgentChatLog('${P}')`), '.side-panel[data-panel="agent-chat-log"]', 'textarea', true],
  ['task', task, '.drawer', '.discussion-box textarea', false],
  ['live', live, '.live-view', '.live-input', false],
];

const engine = kind === 'webkit' ? webkit : chromium;
const browser = await engine.launch({ headless: true });
const failures = [];

async function check([name, open, box, width, field, flags = {}, more]) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const problems = [];
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  try {
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of Object.entries({ relay: 'up', signedin: '1', silent: '1', update: 'none', ...flags })) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.composer-wrap .vc-text').first().waitFor();
    const dialog = page.locator(box).last();
    const shown = async () => { await open(page); await dialog.waitFor(); await page.waitForTimeout(250); };
    const gone = async (how) => {
      try { await dialog.waitFor({ state: 'detached', timeout: 3000 }); } catch { problems.push(`${how} left it open`); return false; }
      return true;
    };
    const outside = () => page.mouse.click(6, 852);
    const asks = page.locator('dialog.confirm-dialog', { hasText: 'Discard' });
    await shown();
    const look = await dialog.evaluate((el) => {
      const s = getComputedStyle(el);
      const native = el instanceof HTMLDialogElement;
      const r = el.getBoundingClientRect();
      return { width: Math.round(r.width), radius: s.borderTopLeftRadius, fits: r.top >= 0 && r.bottom <= innerHeight,
        shade: native ? getComputedStyle(el, '::backdrop').backgroundColor : getComputedStyle(el.parentElement).backgroundColor };
    });
    await page.screenshot({ path: `${out}/${kind}-${name}.png` });
    if (width) assert.deepEqual(look, { width, radius: '6px', fits: true, shade: 'rgba(21, 20, 15, 0.32)' });
    await page.keyboard.press('Escape');
    if (!await gone('Escape')) return;
    if (flags.release) return; // Shown once per version; its click outside is the same shade's.
    await shown();
    await outside();
    if (!await gone('A click outside')) return;
    if (more) {
      await shown();
      if (name === 'canvas') await page.locator('.excalidraw canvas.interactive').waitFor();
      await page.waitForTimeout(400);
      await more(page, dialog);
      if (!await gone('The last answer')) return;
    }
    if (field) {
      for (const [how, leave] of [['Escape', () => page.keyboard.press('Escape')], ['A click outside', outside]]) {
        await shown();
        await dialog.locator(field).first().click();
        await page.keyboard.type('typed');
        await leave();
        await asks.waitFor();
        await asks.locator('.confirm-dialog-cancel').click();
        assert.match(await dialog.locator(field).first().inputValue(), /typed/, `${how}, then Cancel, keeps the words`);
        await leave();
        await asks.locator('.confirm-dialog-yes').click();
        if (!await gone(`${how}, then Discard,`)) return;
      }
    }
  } catch (e) {
    problems.push(e.message.split('\n').slice(0, 14).join('\n'));
    await page.screenshot({ path: `${out}/${kind}-${name}-failed.png` }).catch(() => {});
  } finally {
    await context.close();
    console.log(`${kind} ${name}: ${problems.length ? `FAILED ${problems.join('; ')}` : 'ok'}`);
    if (problems.length) failures.push(name);
  }
}

async function checkPanel([name, open, box, field, keeps]) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const problems = [];
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  try {
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of Object.entries({ relay: 'up', signedin: '1', silent: '1', update: 'none', members: '3', supportdm: '1' })) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('.composer-wrap .vc-text').first().waitFor();
    const panel = page.locator(box);
    if (name === 'thread') {
      await page.evaluate(([id, sent]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify([sent])), [P, { type: 'sent', id: 'a', at: Date.now() - 60_000, to: P, label: 'Concierge', text: 'Can we ship it?' }]);
      await page.reload();
      await page.locator('.thread [data-msg="a"]').waitFor();
    }
    const words = panel.locator(field).first();
    const asks = page.locator('dialog.confirm-dialog', { hasText: 'Discard what you typed?' });
    const shown = async () => { await open(page); await words.waitFor(); await words.click(); };
    const gone = () => panel.waitFor({ state: 'detached', timeout: 3000 });
    await shown();
    await page.keyboard.press('Escape');
    await gone();
    await shown();
    await page.keyboard.type('typed');
    await page.locator('main').click({ position: { x: 8, y: 300 } });
    assert.deepEqual([await panel.count(), await asks.count()], [1, 0], 'a click in the view beside it leaves it open');
    await words.click();
    await page.keyboard.press('Escape');
    if (keeps) {
      await gone();
      assert.equal(await asks.count(), 0, 'nothing would go, so nothing is asked');
      await shown();
      assert.match(await words.evaluate((el) => el.value ?? el.textContent), /typed/, 'the words are there when it opens again');
      return;
    }
    await asks.waitFor();
    await page.screenshot({ path: `${out}/${kind}-panel-${name}.png` });
    await asks.locator('.confirm-dialog-cancel').click();
    assert.match(await words.inputValue(), /typed/);
    await panel.locator('[aria-label^="Close"]').first().click();
    await asks.locator('.confirm-dialog-yes').click();
    await gone();
  } catch (e) {
    problems.push(e.message.split('\n').slice(0, 14).join('\n'));
    await page.screenshot({ path: `${out}/${kind}-panel-${name}-failed.png` }).catch(() => {});
  } finally {
    await context.close();
    console.log(`${kind} panel ${name}: ${problems.length ? `FAILED ${problems.join('; ')}` : 'ok'}`);
    if (problems.length) failures.push(`panel ${name}`);
  }
}

try {
  const left = [...scenes.map((s) => () => check(s)), ...panels.map((s) => () => checkPanel(s))];
  await Promise.all(Array.from({ length: 3 }, async () => { while (left.length) await left.shift()(); }));
} finally {
  await browser.close();
}
assert.deepEqual(failures, []);
console.log(`${kind}: all ${scenes.length} dialogs and ${panels.length} side panels ok`);
