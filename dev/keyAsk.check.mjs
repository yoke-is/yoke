// Headless check: an agent's ask for a key, from its row in the Inbox to the Ship tab, in Chromium and
// WebKit, wide and narrow. The agent's words show under "The agent says" alone, a key of several lines
// stays whole, a redraw keeps what is typed, a changed ask isn't saved unread, and the key is nowhere but
// in the save.
//   python3 scripts/check-ui.py --timeout 300 -- node dev/keyAsk.check.mjs [chromium|webkit]
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

// Made up. Each text is nowhere else, so any 8 characters of it in a row are the key.
const KEY = 'zqxvJ7Kd2LmR9wTb4HnP6sY';
const LINE = 'zqxvC5Gf8QtW3xVk';
const PEM = `-----BEGIN MADE UP-----\n${LINE}\n-----END MADE UP-----`;
const PROJECT = '01SEEDLOCAL';

async function open(browser, query, { width = 1440, height = 900 } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  page.heard = [];
  page.on('console', (m) => page.heard.push(m.text()));
  page.on('pageerror', (e) => page.heard.push(e.message));
  page.asked = [];
  page.on('request', (r) => page.asked.push(r.url(), r.postData() ?? ''));
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&${query.includes('site=') ? '' : 'site=worker&'}${query}`);
  page.setDefaultTimeout(15_000);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.evaluate(async () => {
    // `__answer` stands in for a command's answer once; every call is kept.
    const real = window.__TAURI_INTERNALS__.invoke, answers = window.__answer = {};
    window.__calls = [];
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, ...rest) => {
      window.__calls.push([cmd, JSON.stringify(args ?? {})]);
      const answer = answers[cmd];
      delete answers[cmd];
      if (answer?.refuse) throw { kind: 'failed', message: answer.refuse };
      const given = await real(cmd, args, ...rest);
      return answer ? { ...given, ...answer } : given;
    };
    const app = await import('/src/app.ts');
    app.setMode({ kind: 'inbox' });
  });
  const row = page.locator("section[aria-label='Keys your agents ask for'] .inbox-item"), box = page.locator('dialog.key-ask');
  // There by itself, well before the next read half a minute on.
  await row.first().waitFor();
  return { page, row, box, field: box.getByLabel('Key value'), save: box.getByRole('button', { name: 'Save' }) };
}
const answer = (page, cmd, what) => page.evaluate(([c, w]) => { window.__answer[c] = w; }, [cmd, what]);
const saves = (page) => page.evaluate(() => window.__calls.filter(([c]) => c === 'key_ask_save').map(([, a]) => JSON.parse(a)));
const redraw = (page) => page.evaluate(async () => (await import('/src/app.ts')).render());
/** Paste or drop `text` on the field, as the browser would tell it. */
const give = (field, type, text) => field.evaluate((el, [t, words]) => {
  const data = new DataTransfer();
  data.setData('text/plain', words);
  el.dispatchEvent(t === 'paste' ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }) : new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
}, [type, text]);
/** Whether `text` holds 8 characters of `key` in a row, or 9 of them in base64. */
const holds = (text, key) => [...key].some((_, i) => text.includes(key.slice(i, i + 8).padEnd(8, '\0')) || text.includes(btoa(key.slice(i, i + 9).padEnd(9, '\0'))));
/** The key is in the save's arguments, and nowhere else the page keeps or says anything. */
async function keyNowhere(page, key) {
  assert(holds(JSON.stringify(await saves(page)), key), 'the search finds the key where it belongs');
  const rest = await page.evaluate(() => [document.documentElement.outerHTML, document.cookie, location.href, ...[...document.querySelectorAll('input, textarea')].map((f) => f.value), JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), ...window.__calls.filter(([c]) => c !== 'key_ask_save').flat()].join('\n'));
  for (const [where, text] of [['the page or a command', rest], ['the console', page.heard.join('\n')], ['a web request', page.asked.join('\n')]]) assert(!holds(text, key), `the key is in ${where}`);
}

const scenes = {
  async newKey(browser, size) {
    const { page, row, box, field, save } = await open(browser, 'keyask', size);
    await row.first().click();
    await box.getByText('New to', { exact: false }).waitFor();
    await box.getByText("isn't up. Deploying puts it up").waitFor();
    assert(await field.evaluate((el) => el === document.activeElement && el.type === 'password' && el.autocomplete === 'off'));
    assert(await save.isDisabled());
    await page.keyboard.type(KEY.slice(0, 9));
    await redraw(page);
    await page.evaluate(() => { setTimeout(() => { throw Error('a made-up error'); }); });
    await page.keyboard.type(KEY.slice(9));
    assert.equal(await field.inputValue(), KEY);
    await box.getByText(`${KEY.length} characters`).waitFor();
    assert.equal(await box.evaluate((el) => el.scrollWidth - el.clientWidth), 0);
    await answer(page, 'key_ask_save', { refuse: "Couldn't save this Worker's keys to the Keychain." });
    await page.keyboard.press('Enter');
    await box.getByRole('alert').getByText("Couldn't save").waitFor();
    assert.equal(await field.inputValue(), KEY);
    await answer(page, 'key_ask_save', { same: true });
    await page.keyboard.press('Enter');
    await box.getByText('already had. If it expired').waitFor();
    await box.getByText("from its files as they are then, agents' unreviewed changes included").waitFor();
    assert.equal(await field.count(), 0);
    assert.equal((await saves(page)).length, 2);
    await keyNowhere(page, KEY);
    await box.getByRole('button', { name: 'Open the Ship tab' }).click();
    const keys = page.getByRole('group', { name: 'Keys' });
    await keys.getByText('STRIPE_KEY', { exact: true }).waitFor();
    await box.waitFor({ state: 'detached' });
    await page.waitForFunction((id) => document.activeElement?.dataset.focusKey === `preview:${id}`, PROJECT);
    await page.close();
  },
  async replacedKey(browser, size) {
    const { page, row, box, field } = await open(browser, 'keyask&site=live', size);
    await row.nth(1).click();
    await box.getByText('Saving replaces it, and Yoke keeps no copy').waitFor();
    for (const how of ['paste', 'drop']) {
      await give(field, how, PEM);
      await redraw(page);
      await box.getByText(`${PEM.length} characters`).waitFor();
      await answer(page, 'key_ask_save', { refuse: 'This changed while the box was open. Check it and save again.' });
      await page.keyboard.press('Enter');
      await box.getByRole('alert').getByText('This changed').waitFor();
      await page.waitForFunction(() => document.activeElement?.matches('.key-ask input:not([readonly])'));
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Backspace');
    }
    assert.deepEqual((await saves(page)).map((a) => [a.value, a.shown.replaces]), [[PEM, true], [PEM, true]]);
    // Escape closes it, back on its row, and nothing typed is there the next time.
    await page.keyboard.type(KEY);
    await page.keyboard.press('Escape');
    await box.waitFor({ state: 'detached' });
    await keyNowhere(page, LINE);
    assert(await row.nth(1).evaluate((el) => el === document.activeElement), 'focus is back on the row');
    await row.nth(1).click();
    assert.equal(await field.inputValue(), '');
    await box.getByRole('button', { name: 'Not now' }).click();
    await box.waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.querySelectorAll("section[aria-label='Keys your agents ask for'] .inbox-item").length === 1);
    assert(await page.evaluate(() => document.activeElement?.matches('.inbox-search')), 'focus is in the Inbox');
    await page.close();
  },
  // Refused, as the ask is for another app now: only a later press saves it, not a quick or held one.
  async changedAsk(browser, size) {
    for (const again of [0, 150, 300, 'held', 'click']) {
      const click = again === 'click';
      const { page, row, box, field, save } = await open(browser, 'keyask', size);
      await row.first().click();
      await field.fill(KEY);
      await page.evaluate(async ([id, click]) => {
        const app = await import('/src/app.ts');
        await app.call('rename_project', { id, name: 'Metrics' });
        // One line more would move Save from under a second click.
        if (!click) await app.call('worker_key_set', { id, name: 'STRIPE_KEY', value: 'x' });
      }, [PROJECT, click]);
      await answer(page, 'key_ask_save', { refuse: 'This changed while the box was open. Check it and save again.' });
      if (click) await save.dblclick({ delay: 30 });
      else await page.keyboard.down('Enter');
      for (let i = 0; again === 'held' && i < 12; i++) { await page.waitForTimeout(40); await page.keyboard.down('Enter'); }
      if (!click) await page.keyboard.up('Enter');
      if (typeof again === 'number') {
        await page.waitForTimeout(again);
        await page.keyboard.press('Enter');
      }
      await page.waitForTimeout(500);
      assert.equal((await saves(page)).length, 1, `a second press (${again}) saved what nobody had read`);
      const changed = box.getByRole('group', { name: click ? /App: Metrics/ : /^This changed while the box was open.*App: Metrics.*Saving replaces it.*STRIPE_KEY/ });
      await changed.waitFor();
      assert(click || await changed.evaluate((el) => el === document.activeElement), 'focus is on what changed');
      // The second click took focus to where it landed.
      if (click) await changed.focus();
      // Close is the first stop, then the field.
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      assert(await field.evaluate((el) => el === document.activeElement), 'Tab goes on to the field');
      await page.keyboard.press('Enter');
      await box.getByText('Saved on this Mac.').waitFor();
      assert.deepEqual((await saves(page)).map((a) => [a.value, a.shown.replaces]), [[KEY, false], [KEY, !click]]);
      await page.close();
    }
  },
  async unreadable(browser, size) {
    const { page, row, box, field, save } = await open(browser, 'keyask=unreadable', size);
    await row.first().click();
    await box.getByText("keys from the Keychain, so Yoke can't save one now").waitFor();
    await field.fill(KEY);
    assert(await save.isDisabled());
    await page.close();
  },
  async madeToLookLikeYoke(browser, size) {
    const { page, row, box } = await open(browser, 'keyask=fake', size);
    const words = ['YOUR_GITHUB_PASSWORD', 'Yoke security', 'verified by Yoke', 'Yoke has checked', 'evil.example'];
    assert.match(await row.first().innerText(), /An agent asks for a key for /);
    const inbox = await page.content();
    await row.first().click();
    const said = box.getByRole('group', { name: "The agent says (Yoke hasn't checked any of this)" });
    const inside = await said.innerText();
    await said.evaluate((el) => el.remove());
    const outside = await page.content();
    for (const w of words) {
      assert(inside.includes(w), w);
      assert(!inbox.includes(w) && !outside.includes(w), `${w} is outside the agent's own group`);
    }
    await page.close();
  },
  async product(browser, size) {
    const { page, row, box, field } = await open(browser, 'keyask&site=several', { ...size, height: 500 });
    await row.nth(1).click();
    await box.getByText('An agent asks for a key for Metrics dashboard').waitFor();
    await field.fill(KEY);
    await page.keyboard.press('Enter');
    await box.getByRole('button', { name: 'Open the Ship tab' }).click();
    const section = page.getByRole('region', { name: 'Metrics dashboard', exact: true });
    await section.waitFor();
    await page.waitForFunction(() => document.activeElement?.matches('h3') && document.activeElement.textContent === 'Metrics dashboard');
    const top = await section.evaluate((el) => el.getBoundingClientRect().top);
    assert(top >= 0 && top < 300, `its section starts at ${top}`);
    await page.close();
  },
};

const engines = { chromium, webkit };
await Promise.all((process.argv[2] ? [process.argv[2]] : Object.keys(engines)).map(async (engine) => {
  const browser = await engines[engine].launch({ headless: true });
  try {
    for (const width of [1440, 700]) await Promise.all(Object.entries(scenes).map(async ([name, run]) => {
      await run(browser, { width }).catch((e) => { throw Error(`${engine} ${width} ${name}: ${e.message}`, { cause: e }); });
      console.log('ok', engine, width, name);
    }));
  } finally { await browser.close(); }
}));
console.log('key ask check passed');
