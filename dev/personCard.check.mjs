// python3 scripts/check-ui.py -- node dev/personCard.check.mjs OUT_DIR
// Resting the pointer on a person's name or picture in chat opens their card: a larger picture, their
// name and Message. It stays while the pointer moves onto it and through redraws, never covers the
// message box, closes on Escape or on leaving, and the keyboard reaches Message, also once the message has been drawn
// again, in the chat and in its open thread. In Chromium and WebKit.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&people&dms&personpanel&photos';

async function check(kind, name) {
  const browser = await kind.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
    const errors = [];
    // The mock's own seeding emits before its Tauri stand-in is there; nothing on the page is wrong.
    let ready = false;
    page.on('pageerror', (error) => { if (ready || !/invoke/.test(error.message)) errors.push(error.stack ?? error.message); });
    await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
    await page.goto(mockUrl.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    ready = true;
    const card = page.locator('.person-card');
    const gone = (what) => card.waitFor({ state: 'detached', timeout: 10_000 }).catch((e) => assert.fail(`${what}: ${e.message}`));
    const away = () => page.mouse.move(640, 5);
    const pill = page.locator('.msg .who .person-pill', { hasText: 'Priya Nair' }).last();
    await pill.waitFor({ timeout: 15_000 });
    await pill.scrollIntoViewIfNeeded();
    await page.waitForTimeout(1500);

    // From the name: the picture is larger than the one on the message, and the card says who and how to write.
    await pill.hover();
    await card.waitFor();
    await card.locator('.face').waitFor();
    assert.equal(await card.locator('.person-card-name').innerText(), 'Priya Nair');
    assert.equal(await card.getByRole('button').innerText(), 'Message Priya');
    assert.match(await card.ariaSnapshot(), /group "About Priya Nair"/);
    const wide = (l) => l.evaluate((el) => el.getBoundingClientRect().width);
    const face = pill.locator('xpath=preceding-sibling::*[contains(@class, "member-avatar")]');
    assert.ok(await wide(card.locator('.member-avatar')) >= 2 * await wide(face), 'the picture is at least twice the size');
    await page.screenshot({ path: join(output, `${name}-1-name.png`) });

    // On the way to it, on it, and through the page's own redraws.
    const box = await card.boundingBox();
    await page.mouse.move(box.x + 60, box.y + 60, { steps: 12 });
    await page.waitForTimeout(5000);
    assert.equal(await card.count(), 1, 'the card stays while the pointer is on it');
    await away();
    await gone('the card closes when the pointer leaves');

    // From the picture, and Escape closes it without another window or panel hearing of it.
    await face.hover();
    await card.waitFor();
    await page.keyboard.press('Escape');
    await gone('Escape closes the card');
    await page.waitForTimeout(800);
    assert.equal(await card.count(), 0, 'it stays closed under a pointer that has not moved on');
    await away();

    // While a long message is being written: the box and the card never overlap.
    const text = page.locator('.composer-wrap .vc-text');
    await text.click();
    await page.keyboard.insertText('A line of the message.');
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.insertText('And another.');
    }
    for (const who of await page.locator('.msg .who .person-pill').all()) {
      const at = await who.boundingBox();
      const writing = await page.locator('.composer-wrap').boundingBox();
      if (!at || at.y < 60 || at.y + at.height > writing.y) continue;
      await who.hover();
      await page.waitForTimeout(600);
      if (!(await card.count())) continue;
      const c = await card.boundingBox();
      assert.ok(c.y + c.height <= writing.y || c.y >= writing.y + writing.height || c.x >= writing.x + writing.width || c.x + c.width <= writing.x, 'the card covers the message box');
      await page.keyboard.insertText('x');
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('vc-text')), true, 'typing goes on in the message box');
      await page.screenshot({ path: join(output, `${name}-2-writing.png`) });
      await away();
      await gone('the card closes when the pointer leaves');
    }

    // The names an @ offers grow as they are read, with nothing more typed: the card and the list never overlap.
    await pill.hover();
    await card.waitFor();
    const names = page.locator('.composer-wrap .mentions');
    await names.evaluate((el) => { el.style.maxHeight = '80px'; });
    await page.keyboard.insertText(' @');
    await names.waitFor();
    assert.equal(await card.count(), 1, 'a short list leaves the card where it is');
    await names.evaluate((el) => { el.style.maxHeight = ''; });
    await page.waitForTimeout(300);
    const over = await page.evaluate(() => {
      const c = document.querySelector('.person-card')?.getBoundingClientRect(), m = document.querySelector('.composer-wrap .mentions').getBoundingClientRect();
      return !!c && c.left < m.right && m.left < c.right && c.top < m.bottom && m.top < c.bottom;
    });
    assert.equal(over, false, 'the card covers the names an @ offers');
    await page.screenshot({ path: join(output, `${name}-5-names.png`) });
    await page.keyboard.press('Backspace');
    await away();
    await gone('the card closes when the pointer leaves');

    // The keyboard: onto the name, Tab to Message, Shift+Tab back, and Enter on Message opens the conversation.
    // A Mac's WebKit reaches buttons with Option+Tab.
    const [tab, back] = name === 'webkit' ? ['Alt+Tab', 'Alt+Shift+Tab'] : ['Tab', 'Shift+Tab'];
    await pill.evaluate((el) => { el.previousElementSibling.tabIndex = -1; el.previousElementSibling.focus(); });
    await page.keyboard.press(tab);
    assert.equal(await pill.evaluate((el) => el === document.activeElement), true, 'Tab lands on the name');
    await card.waitFor();
    await page.keyboard.press(tab);
    assert.equal(await card.getByRole('button').evaluate((el) => el === document.activeElement), true, 'Tab reaches Message');
    await page.screenshot({ path: join(output, `${name}-3-keyboard.png`) });
    await page.keyboard.press(back);
    assert.equal(await pill.evaluate((el) => el === document.activeElement), true, 'Shift+Tab goes back to the name');
    // Tab from Message goes on to what follows the name, as if the card weren't there.
    await page.keyboard.press(tab);
    await page.keyboard.press(tab);
    await gone('Tab from Message closes the card');
    const next = await page.evaluate(() => { window.__after = document.activeElement; return document.activeElement.outerHTML.slice(0, 120); });
    await page.keyboard.press(back);
    assert.equal(await pill.evaluate((el) => el === document.activeElement), true, `Shift+Tab from what followed comes back to the name: ${next}`);
    await page.keyboard.press(tab);
    assert.equal(await page.evaluate(() => document.activeElement === window.__after && document.activeElement !== document.body), true, 'the same control follows the name with no card up');
    console.log(`${name}: after Message comes ${next}`);
    await page.keyboard.press(back);
    await card.waitFor();
    await page.keyboard.press(tab);
    await page.keyboard.press('Enter');
    await page.locator('aside.dm-panel').waitFor();
    await gone('Message closes the card');
    await page.locator('.dm-panel .side-panel-close').click();

    // The keyboard is on the name, in the chat and then in its open thread, and the message changes: a
    // reaction has it drawn again in both. The card stays, and the keyboard is on the new copy.
    await away();
    const id = await pill.evaluate((el) => el.closest('[data-msg]').dataset.msg);
    // Started, then looked for: Chromium can collect the promise of an import waited for here, and
    // Playwright then says the page navigated.
    await page.evaluate((id) => {
      void Promise.all([import('/src/app.ts'), import('/src/components/chatView.ts')]).then(([app, { openThreadOf }]) => {
        openThreadOf(app.selectedProject(), id);
        app.render();
        window.__app = app;
      });
    }, id);
    await page.waitForFunction(() => !!window.__app);
    let on = false;
    for (const place of ['.thread', '.thread-panel']) {
      const name = page.locator(`${place} [data-msg="${id}"] .who .person-pill`);
      await name.waitFor();
      await page.waitForTimeout(500);
      // After an Escape their card stays away until the focus has been elsewhere.
      await page.locator('.vc-text').first().focus();
      await name.evaluate((el) => { el.previousElementSibling.tabIndex = -1; el.previousElementSibling.focus(); });
      await page.keyboard.press(tab);
      await card.waitFor();
      const was = await name.elementHandle();
      await page.evaluate(([id, on, at]) => {
        const { call, state } = window.__app;
        void call('chat_record', { id: state.selected, event: { type: 'reaction', id: `r${at}`, at, target: `message|${id}`, emoji: '👍', on } });
      }, [id, on = !on, Date.now()]);
      await page.waitForFunction((el) => !el.isConnected, was);
      await page.waitForTimeout(100);
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, `${place}: the keyboard is on the name's new copy, not on ${await page.evaluate(() => document.activeElement.outerHTML.slice(0, 80))}`);
      assert.equal(await card.count(), 1, `${place}: the card stays`);
      await page.keyboard.press(tab);
      assert.equal(await card.getByRole('button').evaluate((el) => el === document.activeElement), true, `${place}: Tab still reaches Message`);
      await page.keyboard.press('Escape');
      await gone(`${place}: Escape closes the card`);
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, `${place}: Escape goes back to the name`);
    }
    await page.locator('.thread-panel .side-panel-close').click();
    await page.locator('.thread-panel').waitFor({ state: 'detached' });

    // A press still opens their panel, and Message by mouse opens the same conversation as the panel's.
    await away();
    await pill.hover();
    await card.waitFor();
    await pill.click();
    await page.locator('aside.person-panel').waitFor();
    await gone('a press on the name closes the card');
    await pill.click();
    await away();
    await page.waitForTimeout(400);
    await pill.hover();
    await card.getByRole('button').click();
    await page.locator('aside.dm-panel').waitFor();
    await page.screenshot({ path: join(output, `${name}-4-message.png`) });
    assert.deepEqual(errors, []);
    console.log(`${name}: passed`);
  } finally {
    await browser.close();
  }
}

await Promise.all([[chromium, 'chromium'], [webkit, 'webkit']].map(([kind, name]) => check(kind, name)));
