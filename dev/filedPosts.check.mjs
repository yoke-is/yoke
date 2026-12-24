import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2];
mkdirSync(out, { recursive: true });
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.evaluate(async () => {
      try {
      const app = await import('/src/app.ts');
      const { chat } = await import('/src/chat.ts');
      const panel = await import('/src/components/channelsPanel.ts');
      const id = '01SEEDLOCAL';
      const { channel } = await app.call('channel_add', { id, name: 'Product' });
      const ask = { type: 'sent', id: 'ask', at: Date.now(), to: id, label: 'Concierge', text: 'Can we make the onboarding clearer?' };
      await app.call('chat_record', { id, event: ask });
      await app.call('chat_record', { id, event: { type: 'reply', id: ask.id, at: ask.at + 1, file: 'answer.md', is_final: true, text: 'I filed the onboarding changes.' } });
      await app.call('chat_record', { id, event: { type: 'posted', id: 'follow', at: ask.at + 2, file: 'follow.md', text: 'task-abc: simplify the first screen and explain the next step.' } });
      chat.threads.set(id, await app.call('chat_history', { id }));
      chat.beadIds.set(id, new Set(['yoke-abc']));
      chat.filedFor.set(id, new Map([[ask.id, ['yoke-abc']]]));
      app.select(id);
      await app.setView('chat');
      panel.placeSent(id, ask.id, channel.id);
      panel.showChannel(id, channel.id);
      } catch (e) { throw new Error(JSON.stringify(e, Object.getOwnPropertyNames(e))); }
    });
    await page.waitForFunction(async () => (await import('/src/components/channelsPanel.ts')).channelsOf('01SEEDLOCAL').channels.length === 2);
    console.log(await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const { chat } = await import('/src/chat.ts');
      const panel = await import('/src/components/channelsPanel.ts');
      const id = '01SEEDLOCAL';
      const result = await app.call('channel_add', { id, name: 'Research' });
      const view = result.view;
      chat.beadIds.set(id, new Set(['yoke-abc']));
      chat.filedFor.set(id, new Map([['ask', ['yoke-abc']]]));
      panel.channelsOf(id).channels.push(...view.channels.filter(c => c.id !== 'general'));
      panel.placeSent(id, 'ask', view.channels[1].id);
      panel.showChannel(id, view.channels[1].id);
      app.render();
      return { view: panel.channelsOf(id), text: document.querySelector('main')?.innerText, events: chat.threads.get(id) };
    }));
    const link = page.locator('.filed-post-link');
    await link.waitFor({ timeout: 5000 });
    assert.match(await page.locator('.filed').innerText(), /Follow-up in #General/);
    await page.screenshot({ path: `${out}/filed-${engine.name()}.png` });
    await link.click();
    await page.locator('[data-msg="follow#0"].shown').waitFor();
    assert.match(await page.locator('[data-msg="follow#0"]').innerText(), /simplify the first screen/);
    await page.screenshot({ path: `${out}/destination-${engine.name()}.png` });
    console.log(`${engine.name()}: Filed as opens its explanatory post in General`);
    const frames = await page.evaluate(async () => {
      const app = await import('/src/app.ts');
      const { chat } = await import('/src/chat.ts');
      const id = '01SEEDLOCAL';
      const events = chat.threads.get(id);
      chat.threads.set(id, [...events, ...Array.from({ length: 70 }, (_, i) => ({ type: 'posted', id: `long-${i}`, at: Date.now() + i, file: `long-${i}.md`, text: `Progress ${i}: keeping the reader in place while the channel redraws.` }))]);
      app.render();
      while (!document.querySelector('[data-msg="long-69#0"]')) await new Promise(requestAnimationFrame);
      const thread = document.querySelector('.thread');
      thread.scrollTop = 0;
      await new Promise(requestAnimationFrame);
      const seen = [];
      let redrew = false;
      thread.scrollBy({ top: 300, behavior: 'smooth' });
      await new Promise(resolve => {
        const frame = () => {
          seen.push(document.querySelector('.thread').scrollTop);
          if (!redrew && thread.scrollTop > 1 && thread.scrollTop < 299) { redrew = true; app.render(); }
          if (seen.length < 75) requestAnimationFrame(frame); else resolve();
        };
        requestAnimationFrame(frame);
      });
      return { seen, redrew, height: thread.scrollHeight, client: thread.clientHeight }; 
    });
    assert.ok(frames.redrew, `redraw happened while the smooth scroll was moving: ${JSON.stringify(frames)}`);
    assert.ok(Math.abs(frames.seen.at(-1) - 300) < 2, `smooth scroll completed: ${JSON.stringify(frames)}`);
    console.log(`${engine.name()}: smooth scroll completed through a redraw (${frames.seen.length} frames)`);
  } finally { await browser.close(); }
}
