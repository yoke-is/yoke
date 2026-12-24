// python3 scripts/check-ui.py -- node dev/webGuestLayout.check.mjs [evidence/web]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';
import { openProjectMenu } from './projectMenu.mjs';

const out = process.argv[2] ?? 'evidence/web';
await mkdir(out, { recursive: true });

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
      const phone = viewport.width === 390;
      const page = await browser.newPage({ viewport, isMobile: phone, hasTouch: phone });
      const shot = (view) => page.screenshot({ path: `${out}/guest-layout-${name}-${viewport.width}-${view}.png` });
      await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=collaborator&signedin=1&update=none&filed=1`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const message = page.locator('.thread .msg[data-msg]').first();
      await message.waitFor({ state: 'attached' });
      const chat = page.locator('main.chat');
      const composer = page.getByRole('textbox', { name: 'Message', exact: true });
      const side = page.getByRole('navigation', { name: 'Projects' });
      const agents = page.locator('aside.panel');
      const width = async (el) => (await el.boundingBox())?.width ?? 0;
      const chatWidth = await width(chat);
      assert.ok(chatWidth >= (phone ? 380 : 650), `${name} ${viewport.width}: chat width was ${chatWidth}px`);
      await message.waitFor();
      await composer.waitFor();
      const sizes = await chat.evaluate((el) => ({
        text: el.querySelector('.thread > .col').getBoundingClientRect().width,
        // What the thread leaves inside its padding: the column takes all of it, up to 680px.
        room: (() => { const t = el.querySelector('.thread'), s = getComputedStyle(t); return t.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight); })(),
        channels: el.querySelector('.thread-box > .channels')?.getBoundingClientRect().width ?? 0,
        composer: el.querySelector('.vc-text[aria-label="Message"]').getBoundingClientRect().width,
        page: document.documentElement.scrollWidth,
      }));
      // At 1280 the host's shared channels list sits left of the thread, as in the host's own window, so
      // the text column is narrower there than the chat. It must still fill the thread.
      if (!phone) assert.ok(sizes.channels > 0, `${name} ${viewport.width}: no channels list beside the thread`);
      assert.equal(sizes.text, Math.min(680, sizes.room), `${name} ${viewport.width}: chat text column ${sizes.text}px doesn't fill the thread's ${sizes.room}px`);
      // At 1280 the prompt rail also keeps 34px clear of the Agents panel's resize handle, and the
      // message box is as wide as the messages: 508px, less its own padding.
      assert.ok(sizes.text >= (phone ? 310 : 470), `${name} ${viewport.width}: chat text width was ${sizes.text}px`);
      assert.ok(sizes.composer >= (phone ? 315 : 470), `${name} ${viewport.width}: composer width was ${sizes.composer}px`);
      assert.equal(sizes.page, viewport.width);
      await shot('chat');

      const projectsToggle = page.getByRole('button', { name: 'Projects', exact: true });
      const agentsToggle = page.getByRole('button', { name: 'Agents', exact: true });
      const agent = agents.getByRole('button', { name: /^Details for / }).first();
      if (phone) {
        assert.equal(await side.isVisible(), false);
        assert.equal(await agents.isVisible(), false);
        await projectsToggle.focus();
        await page.evaluate(async () => (await import('/src/app.ts')).render());
        assert.equal(await projectsToggle.evaluate(el => el === document.activeElement), true);
        await composer.fill('Draft kept while switching panes');
        await agentsToggle.tap();
        assert.equal(await agentsToggle.getAttribute('aria-expanded'), 'true');
        assert.equal(await composer.isVisible(), false);
      } else {
        await side.waitFor();
        await agents.waitFor();
        assert.equal(await projectsToggle.count(), 0);
      }
      await agent.click();
      assert.equal(await agent.getAttribute('aria-expanded'), 'true');
      if (phone) {
        await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
        assert.equal(await agentsToggle.getAttribute('aria-expanded'), 'true');
        assert.equal(await agent.getAttribute('aria-expanded'), 'true');
        await shot('agents');
        await page.keyboard.press('Escape');
        await composer.waitFor();
        assert.equal(await composer.evaluate((el) => el.value), 'Draft kept while switching panes');
        // The room never carries what agents say to each other, so a guest's Agents pane has no log.
        await agentsToggle.click();
        await agents.waitFor();
        assert.equal(await agents.getByRole('button', { name: 'Agent-to-agent chat log', exact: true }).count(), 0);
        await page.keyboard.press('Escape');
        await chat.waitFor();
        await projectsToggle.click();
        assert.equal(await projectsToggle.getAttribute('aria-expanded'), 'true');
        const openProjects = () => openProjectMenu(page);
        await openProjects();
        await side.locator('.proj[aria-current="true"]').click();
        await chat.waitFor();
        await projectsToggle.click();
        await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
        await page.locator('main.board').waitFor();
        await page.locator('.view-toggle button[aria-label="Discuss"]').click();
        await projectsToggle.click();
        await shot('projects');
      }
      await side.locator('button.account-row').click();
      await page.getByRole('menuitem', { name: 'Sign out' }).click();
      await side.getByRole('button', { name: 'Sign up or log in' }).waitFor();
      if (phone) {
        await side.getByRole('button', { name: /^Search/ }).click();
        await page.getByRole('combobox', { name: 'Search commands' }).fill('Open Board');
        await page.getByRole('option', { name: /^Open Board/ }).click();
      } else {
        await page.locator('.view-toggle button[aria-label^="Build"]').click();
      }
      await page.locator('main.board').waitFor({ timeout: 5000 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      await shot('board');
      console.log(`${name} ${viewport.width}×${viewport.height}: chat, composer, projects, sign-out, agents and board passed`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
