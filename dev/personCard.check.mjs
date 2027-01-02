// python3 scripts/check-ui.py -- node dev/personCard.check.mjs OUT_DIR
// Resting the pointer on a person's name or picture in chat opens their card: a larger picture, their
// name and Message. It stays while the pointer moves onto it and through redraws, never covers the
// message box, covers the message's own tools only when nowhere else is free, stays away while a message's More
// is open, closes on Escape or on leaving, and the keyboard reaches Message. In Chromium and WebKit.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';
import { ID, inApp } from './threadFixture.mjs';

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
    // First with a cover over it that goes, as a dialog does: a pointer that lies still opens nothing.
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div id="cover" style="position:fixed;inset:0;z-index:9999"></div>'));
    await pill.hover({ force: true, position: { x: 5, y: 5 } });
    await page.evaluate(() => document.getElementById('cover').remove());
    await page.waitForTimeout(1000);
    assert.equal(await card.count(), 0, 'no card opens until the pointer moves');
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

    // In a narrow chat a message's tools sit just above its name: the card leaves every one of them in sight.
    await page.setViewportSize({ width: 760, height: 820 });
    await page.locator('main.chat.narrow').waitFor();
    await pill.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    let beside = 0;
    for (const who of await page.locator('.thread .msg .who .person-pill').all()) {
      await who.scrollIntoViewIfNeeded();
      await away();
      await gone('the card closes when the pointer leaves');
      await who.hover();
      await page.waitForTimeout(700);
      assert.equal(await card.count(), 1, 'every name in the narrow chat opens its card');
      beside++;
      const hidden = await who.evaluate((el) => {
        const c = document.querySelector('.person-card').getBoundingClientRect();
        return [...el.closest('.msg').querySelectorAll('.who-tools, .who-tools > button, .who-tools > details > summary')].filter((x) => {
          const r = x.getBoundingClientRect();
          return r.width && c.left < r.right && r.left < c.right && c.top < r.bottom && r.top < c.bottom;
        }).map((x) => x.className || x.getAttribute('aria-label'));
      });
      await page.screenshot({ path: join(output, `${name}-6-narrow-${beside}.png`) });
      assert.deepEqual(hidden, [], "the card covers the message's tools");
    }
    assert.ok(beside > 0, 'a card opened in the narrow chat');
    // The last one is above the tools, a little further from the name: the pointer still reaches it.
    const far = await card.boundingBox();
    // In Chromium, with one stop between them: each step there can take 0.1 s, and the card waits 0.25 s in all.
    await page.mouse.move(far.x + 60, far.y + far.height - 20, { steps: name === 'webkit' ? 12 : 2 });
    await page.waitForTimeout(700);
    assert.equal(await card.count(), 1, 'the card stays while the pointer goes to it past the tools');

    // With More open on a message near the top, where its card would open below, no card opens over the
    // menu; once it is closed, one does.
    const top = page.locator('.thread .msg .who .person-pill', { hasText: 'Priya Nair' }).first();
    const more = top.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " msg ")][1]').locator('.msg-menu');
    await top.scrollIntoViewIfNeeded();
    await away();
    await gone('the card closes when the pointer leaves');
    await top.hover();
    await card.waitFor();
    await more.locator('summary').click();
    await more.locator('.items').waitFor();
    await top.hover();
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(output, `${name}-7-more.png`) });
    assert.equal(await card.count(), 0, 'no card opens while More is open');
    await more.locator('summary').click();
    await away();
    await top.hover();
    await card.waitFor();
    await away();
    await gone('the card closes when the pointer leaves');
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.waitForTimeout(500);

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
    await mention(browser, name);
    assert.deepEqual(errors, []);
    console.log(`${name}: passed`);
  } finally {
    await browser.close();
  }
}

/** In a narrow chat, a mention near the top of the newest message has its tools above and the message box
 *  below: its card opens over the tools, the only place left, and still leaves the message box in sight. */
async function mention(browser, name) {
  const page = await browser.newPage({ viewport: { width: 760, height: 820 }, colorScheme: 'light' });
  const at = Date.now() - 3_600_000;
  const texts = [...Array.from({ length: 9 }, (_, i) => `Older ${i}.`), '@Sam can you take a look at this today?'];
  await page.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), [`yoke-mock-thread-${ID}`,
    texts.map((text, i) => ({ type: 'sent', id: `m${i}`, at: at + i * 60_000, to: ID, label: 'Concierge', text, author: { role: 'guest', id: 'm1', name: 'Sam Ortiz' } }))]);
  await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none&relay=up&people&photos`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await inApp(page, '/src/app.ts', (app, id) => { app.select(id); void app.setView('chat'); }, ID);
  await page.locator('main.chat.narrow').waitFor();
  const named = page.locator('.thread [data-msg="m9"] .person-mention').first();
  await named.waitFor();
  await page.waitForTimeout(900);
  await named.hover();
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(output, `${name}-8-mention.png`) });
  const card = page.locator('.person-card');
  assert.equal(await card.count(), 1, 'a mention near the top of the newest message opens its card');
  const [c, box] = [await card.boundingBox(), await page.locator('.composer-wrap').boundingBox()];
  assert.ok(c.y + c.height <= box.y, 'the card leaves the message box in sight');
  await page.close();
}

await Promise.all([[chromium, 'chromium'], [webkit, 'webkit']].map(([kind, name]) => check(kind, name)));
