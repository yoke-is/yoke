// Headless check of a mention reaching an invited person in the browser: with the tab in the
// background and notifications allowed, someone's message that @-mentions them raises a browser
// notification and puts the unread count in the tab's title; a click opens their thread.
// The mock is the Mac build, so its `notify` goes to the web app's handler, as the web app's bridge
// (src/web/tauri.ts) sends it, and `set_badge` sets the title as the web shell (src/web/main.ts) does.
//   python3 scripts/check-ui.py -- node dev/webMention.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // The tab is in the background, and the browser hasn't asked about notifications yet.
  await page.addInitScript(() => {
    let front = false;
    window.__front = (f) => { front = f; };
    Document.prototype.hasFocus = () => front;
    window.__shown = [];
    class Note {
      static permission = 'default';
      static async requestPermission() { Note.permission = 'granted'; return 'granted'; }
      constructor(title, options) { this.title = title; this.options = options; this.onclick = null; window.__shown.push(this); }
      close() { this.closed = true; }
    }
    window.Notification = Note;
  });
  await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&calm&silent&relay=up`);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('.vc-box .vc-text').waitFor();
  const asked = await page.evaluate(async () => {
    const web = await import('/src/web/attention.ts');
    const tauri = window.__TAURI_INTERNALS__;
    const { invoke } = tauri;
    window.__opened = [];
    tauri.invoke = async (cmd, args, ...rest) => {
      if (cmd === 'notify') { web.showBanner(args, (p) => window.__opened.push(p)); return null; }
      if (cmd === 'set_badge') { const count = Number(args.count); document.title = count > 0 ? `(${count}) Yoke` : 'Yoke'; web.showAppBadge(count); return null; }
      return invoke(cmd, args, ...rest);
    };
    return { before: web.mayAskForNotifications(), answer: await web.askForNotifications(), after: web.mayAskForNotifications() };
  });
  assert.deepEqual(asked, { before: true, answer: 'granted', after: false });
  await page.waitForTimeout(1500);
  // The host writes a message that @-mentions this person.
  const sent = await page.evaluate(async () => {
    const { state } = await import('/src/app.ts');
    const { chat } = await import('/src/chat.ts');
    const { noteThread } = await import('/src/attention.ts');
    const { viewerIn } = await import('/src/role.ts');
    const { selfHandles } = await import('/src/components/chatView.ts');
    const thread = state.joined?.room ?? state.selected;
    const project = state.projects.find((p) => p.id === thread);
    const handle = selfHandles(project)[0];
    const text = `@${handle.replace(/^@/, '')} can you check the launch copy before noon?`;
    const events = [...(chat.threads.get(thread) ?? []), { type: 'sent', id: 'web-mention-1', at: Date.now(), text, to: 'Concierge', label: 'Concierge', author: { id: 'host', name: 'Dana', role: 'host' } }];
    noteThread(thread, events, viewerIn(thread));
    return { thread, text };
  });
  const shown = await page.evaluate(() => window.__shown.map((n) => ({ title: n.title, body: n.options?.body, tag: n.options?.tag })));
  console.log('notification:', JSON.stringify(shown));
  assert.equal(shown.length, 1);
  assert.match(shown[0].title, /^Dana mentioned you/);
  assert.equal(shown[0].body, sent.text);
  const title = await page.title();
  console.log('tab title:', title);
  assert.match(title, /^\(1\) /);
  // The notification as the browser shows it, drawn over the page for the record, with the tab's
  // title above it.
  await page.evaluate(({ n, title }) => {
    const bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;height:34px;background:#dee1e6;font:13px system-ui;color:#222;z-index:99999;display:flex;align-items:end;padding-left:12px';
    const tab = document.createElement('div');
    tab.style.cssText = 'background:#fff;border-radius:8px 8px 0 0;padding:7px 16px;min-width:180px';
    tab.textContent = title;
    bar.append(tab);
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;top:46px;right:12px;width:360px;padding:12px 14px;border-radius:12px;background:rgba(245,245,245,.98);box-shadow:0 6px 24px rgba(0,0,0,.25);font:13px system-ui;color:#111;z-index:99999';
    d.innerHTML = '<div style="font-size:11px;color:#666;margin-bottom:4px">app.yoke.is · now</div>';
    const t = document.createElement('div'); t.style.fontWeight = '600'; t.textContent = n.title;
    const m = document.createElement('div'); m.textContent = n.body;
    d.append(t, m); document.body.append(bar, d);
  }, { n: shown[0], title });
  await page.screenshot({ path: `${out}/web-mention-notification.png` });
  // A click brings the tab forward and opens the thread.
  await page.evaluate(() => { window.__front(true); window.__shown[0].onclick(new Event('click')); });
  const opened = await page.evaluate(() => window.__opened);
  assert.deepEqual(opened.map((o) => o.thread), [sent.thread]);
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
