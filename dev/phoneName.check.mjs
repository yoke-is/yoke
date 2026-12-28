// The iPhone app's real page (mobile.html) with a stand-in for its Rust core: who is asked for a
// name on opening Projects, and what Save and Not now leave behind.
// python3 scripts/check-ui.py -- node dev/phoneName.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

/** In the page: answers `invoke` as src-tauri-ios does; `core.needed` is what the server says. */
function core({ needed, projects }) {
  const calls = [];
  const person = { sub: 'u1', name: '', email: 'sam@example.com' };
  window.core = { needed, calls, refuse: null };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person }),
    own_pages: () => [],
    link_state: () => ({ kind: 'connected', mac: 'studio' }),
    control_state: () => ({ version: 1, projects, boards: {}, threads: {}, asks: [] }),
    name_needed: async () => {
      if (window.core.held) await window.core.held;
      if (window.core.needed === 'fails') throw "Yoke couldn't be reached.";
      return window.core.needed;
    },
    save_name: ({ name }) => {
      if (window.core.refuse) throw window.core.refuse;
      window.core.needed = null;
      return name;
    },
    sign_out: () => ({ kind: 'signed_out' }),
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': () => 1,
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      calls.push(cmd);
      return answers[cmd]?.(args) ?? null;
    },
  };
}

const PROJECTS = [{ id: 'p1', name: 'Garden plan', agents: [{}, {}] }];
for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  const open = async (needed, projects = PROJECTS) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => { throw e; });
    await page.addInitScript(core, { needed, projects });
    await page.goto(url);
    await page.getByText('Connected to studio').first().waitFor();
    return page;
  };
  const looked = (page, times) => page.waitForFunction((n) => window.core.calls.filter((c) => c === 'name_needed').length === n, times);
  const tab = (page, name) => page.getByRole('navigation').getByRole('button', { name }).click();
  const shot = async (page, name) => out && page.screenshot({ path: `${out}/${engine}-${name}.png` });

  const page = await open('u1');
  const ask = page.getByRole('dialog', { name: 'Add your name' });
  await ask.waitFor();
  assert.equal(await page.getByLabel('Name', { exact: true }).evaluate((el) => el === document.activeElement), true, 'ready to type');
  const box = await ask.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, 'fits the phone');
  // The keyboard takes about the bottom 336 px of this screen.
  assert.ok(box.y + box.height < 844 - 336, `clear of the keyboard: ends at ${box.y + box.height}`);
  await shot(page, 'asked');

  await ask.getByRole('button', { name: 'Not now' }).click();
  await ask.waitFor({ state: 'detached' });
  await page.getByText('Garden plan').waitFor();
  await tab(page, 'Waiting');
  await tab(page, 'Projects');
  await ask.waitFor();
  await looked(page, 2);

  await page.evaluate(() => { window.core.refuse = "That name wasn't accepted. Try another."; });
  await page.getByLabel('Name', { exact: true }).fill('Sam Rivera');
  await ask.getByRole('button', { name: 'Save' }).click();
  await ask.getByRole('alert').getByText("That name wasn't accepted. Try another.").waitFor();
  await shot(page, 'refused');
  await page.evaluate(() => { window.core.refuse = null; });
  await ask.getByRole('button', { name: 'Save' }).click();
  await ask.waitFor({ state: 'detached' });
  await tab(page, 'Settings');
  await page.getByText('Signed in as Sam Rivera').waitFor();
  await tab(page, 'Projects');
  await looked(page, 3);
  assert.equal(await ask.count(), 0, 'a saved name ends it');

  for (const needed of [null, 'fails', 'u2']) {
    const other = await open(needed);
    await looked(other, 1);
    await other.waitForTimeout(100);
    assert.equal(await other.getByRole('dialog').count(), 0, `not asked when the server says ${needed}`);
    await other.getByText('Garden plan').waitFor();
    await other.close();
  }

  // A project opened while the server is still answering: the question waits for the list.
  const chat = await open(null);
  await looked(chat, 1);
  await tab(chat, 'Waiting');
  await chat.evaluate(() => { window.core.needed = 'u1'; window.core.held = new Promise((r) => { window.core.answer = r; }); });
  await tab(chat, 'Projects');
  await looked(chat, 2);
  await chat.getByRole('button', { name: 'Garden plan' }).click();
  await chat.getByRole('textbox').waitFor();
  await chat.evaluate(() => window.core.answer());
  await chat.waitForTimeout(200);
  assert.equal(await chat.getByRole('dialog').count(), 0, 'not asked over an open chat');
  await chat.getByRole('button', { name: 'Projects' }).first().click();
  await chat.getByRole('dialog', { name: 'Add your name' }).waitFor();
  await chat.close();

  const empty = await open('u1', []);
  await empty.getByText('No projects on studio').waitFor();
  await tab(empty, 'Settings');
  await empty.getByRole('button', { name: 'Sign out' }).click();
  await empty.getByText('Log in with the same Yoke account').waitFor();
  assert.equal(await empty.evaluate(() => window.core.calls.includes('name_needed')), false, 'nothing is looked up with no project to open');
  await browser.close();
  console.log(`${engine}: ok`);
}
