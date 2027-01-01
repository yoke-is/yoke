// Headless check: ?shippedpost has Yoke's post that what Sam asked for is out. Sam's window asks
// under it whether it works, shows the reply before it goes, sends exactly that, then asks no more.
//   python3 scripts/check-ui.py -- node dev/shippedReply.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
const run = async (name, engine) => {
  const browser = await engine.launch({ headless: true });
  try {
    const open = async (query, width, colorScheme, row = 'visible') => {
      const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2, colorScheme });
      page.errors = [];
      page.on('pageerror', (e) => page.errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&relay=up&calm=1&silent=1&update=none&${query}`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      // The channels can be there before the messages are.
      await page.evaluate(async () => Object.assign(window, { app: await import('/src/app.ts'), channels: await import('/src/components/channelsPanel.ts'), chatView: await import('/src/components/chatView.ts') }));
      await page.waitForFunction((plans) => {
        const { projects, selected } = window.app.state;
        if (plans) window.channels.showChannel(selected, '01PLANS');
        return window.chatView.openThreadOf(projects.find((p) => p.id === selected), '01SHIPPEDASK');
      }, query.includes('plans'), { polling: 250 });
      await page.locator('.shipped-reply').waitFor({ state: row });
      return page;
    };
    const press = (page, label) => page.locator('.shipped-reply').getByRole('button', { name: label, exact: true }).click();
    const sent = (page) => page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      const all = (await import('/src/chat.ts')).chat.threads.get(state.selected);
      return all.filter((e) => e.type === 'sent' && (e.context ?? '').includes('01SHIPPEDPOST')).map((e) => ({ text: e.text, cook: e.cook, by: e.author.name }));
    });
    const shot = (page, what) => page.screenshot({ path: `${out}/shipped-reply-${name}-${what}.png` });
    const fits = (page) => page.evaluate(() => {
      const row = document.querySelector('.shipped-reply'), box = row.getBoundingClientRect();
      return [...row.querySelectorAll('*')].every((x) => x.getBoundingClientRect().right <= box.right + 1);
    });
    const body = async (page, want) => {
      assert.equal(await page.locator('.shipped-reply-words').textContent(), want.text);
      await press(page, 'Send');
      await page.locator('.shipped-reply').waitFor({ state: 'detached' });
      assert.deepEqual(await sent(page), [want], 'what was shown is what went, as Sam, once');
      assert.match(await page.evaluate(() => document.activeElement.dataset.placeholder ?? ''), /in this thread/, "the keyboard is in the thread's message box");
      assert.deepEqual(page.errors, []);
      await page.close();
    };
    await Promise.all([['light', 1280], ['dark', 1280], ['light', 400], ['dark', 400]].map(async ([scheme, width]) => {
      const page = await open('shippedpost', width, scheme);
      await shot(page, `${scheme}-${width}-asks`);
      await press(page, 'Not yet');
      const box = page.getByRole('textbox', { name: "What's still wrong?" });
      assert.ok(await box.evaluate((el) => el === document.activeElement), 'the note has the keyboard');
      await box.pressSequentially('The file is empty.');
      // The chat redraws every 4 s: the words and the keyboard stay.
      await page.waitForTimeout(4500);
      assert.equal(await box.inputValue(), 'The file is empty.');
      assert.ok(await box.evaluate((el) => el === document.activeElement), 'and keeps it through a redraw');
      assert.ok(await fits(page), `nothing spills out at ${width} px`);
      // An input method's Escape only drops its word; the person's own closes the note, which keeps its words.
      await box.evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })));
      await page.waitForTimeout(500);
      await box.press('Escape');
      await box.waitFor({ state: 'detached' });
      await press(page, 'Not yet');
      assert.equal(await box.inputValue(), 'The file is empty.', 'kept for the next Not yet');
      assert.equal(await page.getByRole('group', { name: 'Did it work?' }).getByRole('button', { name: 'Send', description: /^Not yet: The file is empty\./ }).count(), 1, 'Send is read with the reply');
      await shot(page, `${scheme}-${width}-note`);
      await body(page, { text: 'Not yet: The file is empty.\n\nThis is about yoke-7k2.9. Please reopen it if it is closed, and add this note to it.', cook: undefined, by: 'Sam' });
    }));
    // With no agents in the project, nobody could do what the reply asks.
    const alone = await open('shippedpost&guestagentless', 1280, 'light', 'detached');
    await alone.waitForFunction(() => window.app.state.status.get(window.app.state.selected)?.without_agents);
    await alone.getByText('what you asked for is out in v2').last().waitFor();
    assert.equal(await alone.locator('.shipped-reply').count(), 0, 'not asked without agents');
    await alone.close();
    const plans = await open('shippedpost=plans', 1280, 'light');
    await press(plans, 'Works');
    await shot(plans, 'plans-works');
    await body(plans, { text: '@reviewer It works: yoke-7k2.9. Please add a note to the task saying so. Nothing else is needed.', cook: 'reviewer', by: 'Sam' });
    console.log(`${name}: ok`);
  } finally {
    await browser.close();
  }
};
await run('chromium', chromium);
await run('webkit', webkit);
