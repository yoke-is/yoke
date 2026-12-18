// python3 scripts/check-ui.py -- node dev/webGuestLayout.check.mjs [evidence/web]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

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
        composer: el.querySelector('.vc-text[aria-label="Message"]').getBoundingClientRect().width,
        page: document.documentElement.scrollWidth,
      }));
      assert.ok(sizes.text >= (phone ? 310 : 560), `${name} ${viewport.width}: chat text width was ${sizes.text}px`);
      assert.ok(sizes.composer >= (phone ? 315 : 550), `${name} ${viewport.width}: composer width was ${sizes.composer}px`);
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
        const logName = 'Agent-to-agent chat log';
        const opensLog = agents.getByRole('button', { name: logName, exact: true });
        const log = page.getByRole('complementary', { name: logName });
        await agentsToggle.click();
        await opensLog.click();
        assert.equal(await width(log), viewport.width);
        // The Agents pane the log opened from comes back, with the keyboard on its button.
        await log.getByRole('button', { name: `Close ${logName}` }).click();
        await agents.waitFor();
        assert.equal(await opensLog.evaluate((el) => el === document.activeElement), true);
        await opensLog.click();
        await projectsToggle.click();
        const coveredLog = page.locator('aside[data-panel="agent-chat-log"]');
        assert.equal(await coveredLog.isVisible(), false);
        assert.equal(await coveredLog.getAttribute('inert'), '');
        await page.keyboard.press('Escape');
        await log.waitFor();
        await log.getByRole('button', { name: `Close ${logName}` }).click();
        await chat.waitFor();
        await projectsToggle.click();
        assert.equal(await projectsToggle.getAttribute('aria-expanded'), 'true');
        const openProjects = async () => { if (!(await page.locator('nav.side .project-menu').count())) await page.locator('nav.side .project-switch').click(); };
        await openProjects();
        await side.locator('.proj[aria-current="true"]').click();
        await chat.waitFor();
        await projectsToggle.click();
        await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
        await page.locator('main.board').waitFor();
        await page.getByRole('button', { name: 'Chat', exact: true }).click();
        await projectsToggle.click();
        await shot('projects');
      }
      await side.locator('button.account-row').click();
      await page.getByRole('menuitem', { name: 'Sign out' }).click();
      await side.getByRole('button', { name: 'Sign up / Sign in' }).waitFor();
      if (phone) {
        await side.getByRole('button', { name: /^Search/ }).click();
        await page.getByRole('combobox', { name: 'Search commands' }).fill('Open Board');
        await page.getByRole('option', { name: /^Open Board/ }).click();
      } else {
        await page.getByRole('button', { name: /^Board/ }).first().click();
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
