// The real phone page, using made-up data and the native file input's selected-file path.
// This checks WebKit/Chromium; it does not claim a simulator camera or a live Mac connection.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';
const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
const config = JSON.parse(await readFile(new URL('../src-tauri-ios/tauri.conf.json', import.meta.url), 'utf8'));
const imagePolicy = config.app.security.csp.split(';').find(s => s.trim().startsWith('img-src')).trim();
if (out) await mkdir(out, { recursive: true });
function core() {
  const at = Date.now() - 3600_000;
  const events = [];
  const answer = '**Two beds are ready.** Still to do:\n\n- order seeds from `rows.csv`\n- ask Ann about the [plan](https://example.com/garden/plan)\n\n| Bed | Ready |\n|---|---|\n| North | Yes |\n| South, by the long fence | Yes |';
  for (let i = 0; i < 12; i++) {
    events.push({ type: 'sent', id: `m${i}`, at: at + i * 60_000, text: `Where are we on bed ${i + 1}?`, to: 'p1', label: 'Garden plan', author: { name: 'Sam', role: 'host' } });
    events.push({ type: 'reply', id: `m${i}`, at: at + i * 60_000 + 30_000, file: `m${i}.1.md`, seq: 1, is_final: true, text: i === 11 ? answer : 'On it.' });
  }
  const mirror = { version: 1, projects: [{ id: 'p1', name: 'Garden plan', agents: [{}, {}] }, { id: 'p2', name: 'A project whose name is far too long for one line of a phone', agents: [] }], boards: {}, threads: { p1: events }, asks: [] };
  const on = {};
  const callbacks = [];
  window.core = {
    calls: [],
    emit: (event, payload) => (on[event] ?? []).forEach((id) => callbacks[id]({ event, id: 0, payload })),
    say: (e) => {
      mirror.version++;
      mirror.threads.p1.push(e);
      window.core.emit('control', structuredClone(mirror));
    },
  };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person: { sub: 'u1', name: 'Sam', email: 'sam@example.com' } }),
    link_state: () => ({ kind: 'connected', mac: 'studio' }),
    control_state: () => structuredClone(mirror),
    send_message: () => `c${window.core.calls.length}`,
    command_state: () => ({ state: 'queued' }),
    'plugin:yoke-voice|start': ({ onHeard }) => {
      window.core.hear = (text) => { window.core.heard = text; onHeard.onmessage({ kind: 'words', text }); };
      window.core.heard = '';
    },
    'plugin:yoke-voice|stop': () => ({ text: window.core.heard, interrupted: false }),
    'plugin:yoke-voice|speak': () => new Promise((r) => { window.core.readDone = r; }),
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': ({ event, handler }) => ((on[event] ??= []).push(handler), handler),
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (f) => callbacks.push(f) - 1,
    invoke: async (cmd, args) => {
      window.core.calls.push([cmd, args]);
      return answers[cmd]?.(args) ?? null;
    },
  };
}


for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true });
    page.on('pageerror', e => { throw e; });
    await page.addInitScript(core);
    // Match the packaged iPhone app's image policy: a blob URL would work in Vite but fail in WKWebView.
    await page.addInitScript(imagePolicy => document.addEventListener('DOMContentLoaded', () => {
      const meta = document.createElement('meta'); meta.httpEquiv = 'Content-Security-Policy';
      meta.content = imagePolicy; document.head.append(meta);
    }), imagePolicy);
    await page.goto(url);
    await page.getByRole('button', { name: 'Garden plan' }).tap();
    await page.getByText('Two beds are ready.').waitFor();
    const shot = async name => out && page.screenshot({ path: `${out}/${engine}-${process.env.SHOT_TAG || 'after'}-${name}.png` });
    await shot('composer');
    if (process.env.SHOT_TAG === 'before') continue;
    const picture = await page.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 1800; c.height = 1200;
      const p = c.getContext('2d'); p.fillStyle = '#b8d6ae'; p.fillRect(0, 0, c.width, c.height);
      for (let y = 150; y < 1100; y += 280) {
        p.fillStyle = '#6a472b'; p.fillRect(120, y, 1550, 180);
        for (let x = 160; x < 1600; x += 150) { p.fillStyle = '#276541'; p.beginPath(); p.ellipse(x, y + 80, 38, 55, 0.6, 0, Math.PI * 2); p.fill(); }
      }
      return c.toDataURL('image/png').split(',')[1];
    });
    const input = page.locator('input[type=file]');
    assert.equal(await input.getAttribute('capture'), 'environment');
    await page.getByRole('textbox', { name: 'Message' }).fill('Can we plant tomatoes in this bed?');
    // Prime the real Photo handler without opening an operating-system picker in headless mode.
    await page.evaluate(() => {
      const input = document.querySelector('input[type=file]');
      const click = input.click; input.click = () => {};
      document.querySelector('.chat-photo-button').click(); input.click = click;
    });
    await input.setInputFiles({ name: 'garden.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
    const preview = page.getByRole('img', { name: 'Photo ready to send' });
    await preview.waitFor({ timeout: 10_000 });
    assert.ok(await preview.evaluate(img => img.complete && img.naturalWidth > 0), 'prepared photo decodes');
    assert.ok(await page.getByRole('button', { name: 'Speak', exact: true }).isDisabled(), 'photo waits for an explicit Send');
    await shot('photo-ready');
    await page.getByRole('button', { name: 'Send', exact: true }).tap();
    await page.getByText('Waiting to reach studio').waitFor();
    const calls = await page.evaluate(() => window.core.calls);
    const [index, args] = calls.map(([cmd, args], i) => [i, cmd, args]).filter(([,cmd]) => cmd === 'send_message').map(([i,,args]) => [i,args])[0];
    assert.equal(args.project, 'p1');
    assert.ok(args.text.startsWith('Can we plant tomatoes in this bed?\n\n![Photo](data:image/jpeg;base64,'));
    assert.ok(Buffer.byteLength(args.text) <= 64 * 1024, 'fits the native command bound');
    const id = `c${index + 1}`;
    await page.evaluate(({ id, text }) => {
      window.core.emit('control-command', { id, state: { state: 'acked', ack: { status: 'done' } } });
      window.core.say({ type: 'sent', id: 'photo-message', at: Date.now(), text, to: 'p1', label: 'Garden plan', author: { name: 'Sam', role: 'host' } });
    }, { id, text: args.text });
    await page.locator('.line.pending').waitFor({ state: 'detached' });
    assert.equal(await page.getByText('Can we plant tomatoes in this bed?', { exact: true }).count(), 1);
    assert.equal(await page.locator('.line img').count(), 1);
    assert.ok(await page.locator('.line img').evaluate(img => img.complete && img.naturalWidth > 0));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 390));
    await shot('photo-sent');
    console.log(`${engine}: prepared, sent and displayed a photo and caption`);
  } finally { await browser.close(); }
}
