// python3 scripts/check-ui.py -- node dev/personCardFocus.check.mjs
// The keyboard is on a person's name in chat, their card is open, and the message changes: a reaction has
// it drawn again, in the chat and in its open thread. The card stays, the keyboard is on the name's new
// copy in the same place, and Tab still reaches Message. Then the pointer's card: it goes when a new
// message moves the name from under the pointer. In Chromium and WebKit.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&people&dms&personpanel&photos';

async function check(kind, name) {
  const browser = await kind.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
    await page.goto(mockUrl.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const card = page.locator('.person-card');
    const gone = (what) => card.waitFor({ state: 'detached', timeout: 10_000 }).catch((e) => assert.fail(`${what}: ${e.message}`));
    const pill = page.locator('.thread .msg .who .person-pill', { hasText: 'Priya Nair' }).last();
    await pill.waitFor({ timeout: 15_000 });
    await pill.scrollIntoViewIfNeeded();
    await page.waitForTimeout(1500);
    // A Mac's WebKit reaches buttons with Option+Tab.
    const tab = name === 'webkit' ? 'Alt+Tab' : 'Tab';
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
      const who = page.locator(`${place} [data-msg="${id}"] .who .person-pill`);
      await who.waitFor();
      await page.waitForTimeout(500);
      // After an Escape their card stays away until the focus has been elsewhere.
      await page.locator('.vc-text').first().focus();
      await who.evaluate((el) => { el.previousElementSibling.tabIndex = -1; el.previousElementSibling.focus(); });
      await page.keyboard.press(tab);
      await card.waitFor();
      const was = await who.elementHandle();
      await page.evaluate(([id, on, at]) => {
        const { call, state } = window.__app;
        void call('chat_record', { id: state.selected, event: { type: 'reaction', id: `r${at}`, at, target: `message|${id}`, emoji: '👍', on } });
      }, [id, on = !on, Date.now()]);
      await page.waitForFunction((el) => !el.isConnected, was);
      await page.waitForTimeout(100);
      assert.equal(await who.evaluate((el) => el === document.activeElement), true, `${place}: the keyboard is on the name's new copy, not on ${await page.evaluate(() => document.activeElement.outerHTML.slice(0, 80))}`);
      assert.equal(await card.count(), 1, `${place}: the card stays`);
      await page.keyboard.press(tab);
      assert.equal(await card.getByRole('button').evaluate((el) => el === document.activeElement), true, `${place}: Tab still reaches Message`);
      await page.keyboard.press('Escape');
      await gone(`${place}: Escape closes the card`);
      assert.equal(await who.evaluate((el) => el === document.activeElement), true, `${place}: Escape goes back to the name`);
    }
    await page.locator('.thread-panel .side-panel-close').click();
    await page.locator('.thread-panel').waitFor({ state: 'detached' });

    await page.locator('.vc-text').first().focus();
    await page.evaluate(() => { const t = document.querySelector('.thread'); t.scrollTop = t.scrollHeight; });
    await page.waitForTimeout(700);
    await pill.hover();
    await card.waitFor();
    const top = (await pill.boundingBox()).y;
    await page.evaluate((at) => {
      const { call, state } = window.__app;
      void call('chat_record', { id: state.selected, event: { type: 'sent', id: 'long', at, text: Array(12).fill('One more line.').join('\n\n'), to: 'x', label: 'Lead' } });
    }, Date.now());
    await gone("the pointer's card closes once a message has moved the name");
    assert.ok((await pill.boundingBox()).y < top - 20, 'the message moved the name');
    console.log(`${name}: passed`);
  } finally {
    await browser.close();
  }
}

await Promise.all([[chromium, 'chromium'], [webkit, 'webkit']].map(([kind, name]) => check(kind, name)));
