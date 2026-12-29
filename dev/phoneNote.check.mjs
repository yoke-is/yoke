// The iPhone app's real page (mobile.html) with a stand-in for its Rust core and its recorder:
// record a voice note, watch it go, and see the Mac's copy.
// python3 scripts/check-ui.py -- node dev/phoneNote.check.mjs [OUT_DIR]
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';

const url = new URL('/mobile.html', process.env.YOKE_MOCK_URL).href;
const out = process.argv[2];
if (out) await mkdir(out, { recursive: true });

function core() {
  const at = Date.now() - 3600_000;
  const events = [
    { type: 'sent', id: 'm1', at, text: 'We are making a short film about the garden.', to: 'p1', label: 'Garden film', author: { name: 'Sam', role: 'host' } },
    { type: 'reply', id: 'm1', at: at + 30_000, file: 'm1.1.md', seq: 1, is_final: true, text: 'Lovely. Show me a scene you like, and I will match its light and pace.' },
  ];
  const mirror = { version: 1, projects: [{ id: 'p1', name: 'Garden film', agents: [{}] }], boards: {}, threads: { p1: events }, asks: [] };
  const on = {};
  const callbacks = [];
  window.core = {
    calls: [],
    emit: (event, payload) => (on[event] ?? []).forEach((id) => callbacks[id]({ event, id: 0, payload })),
    say: (e) => { mirror.version++; mirror.threads.p1.push(e); window.core.emit('control', structuredClone(mirror)); },
  };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person: { sub: 'u1', name: 'Sam', email: 'sam@example.com' } }),
    link_state: () => ({ kind: 'connected', mac: 'studio' }),
    control_state: () => structuredClone(mirror),
    'plugin:yoke-voice|note': ({ onHeard }) => {
      const send = callbacks[onHeard.id];
      let n = 0;
      window.core.hear = (h) => send({ index: n++, message: h });
    },
    'plugin:yoke-voice|keep': () => ({ file: 'n.m4a', size: 1_153_434, seconds: 187.2, text: window.core.words, interrupted: false }),
    send_clip: () => 'clip1',
    command_state: () => ({ state: 'queued' }),
    withdraw_command: () => true,
    'plugin:app|version': () => '0.1.0',
    'plugin:event|listen': ({ event, handler }) => ((on[event] ??= []).push(handler), handler),
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (f) => callbacks.push(f) - 1,
    invoke: async (cmd, args) => { window.core.calls.push([cmd, args]); return (await answers[cmd]?.(args)) ?? null; },
  };
}

for (const [engine, type] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await type.launch();
  // The smallest iPhone the app runs on, zoomed, and a usual one.
  for (const width of [320, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : 844 }, deviceScaleFactor: 2, hasTouch: true });
    page.on('pageerror', (e) => { throw e; });
    await page.clock.install();
    await page.addInitScript(core);
    await page.goto(url);
    const shot = async (name) => out && page.screenshot({ path: `${out}/${engine}-${width}-${name}.png` });
    const fits = async (what) => {
      const over = await page.evaluate((w) => [...document.querySelectorAll('.chat-composer *, .chat-lines *')].filter((e) => e.getBoundingClientRect().right > w + 0.5).map((e) => e.className || e.tagName), width);
      assert.deepEqual(over, [], `${what} fits ${width}px`);
    };
    const clock = page.clock;
    const record = page.getByRole('button', { name: 'Record', exact: true });
    const stop = page.getByRole('button', { name: 'Stop and send' });
    const words = 'The north gate sticks again and the hinge needs oil. Ask the grower for two more rows of beans by the wall, and film it once they climb.';
    await page.getByRole('button', { name: 'Garden film' }).tap();
    await record.waitFor();
    await fits('the composer');
    const big = await record.boundingBox();
    assert.ok(big.height >= 64 && big.width >= width - 24, 'the button is big');
    await shot('1-ready');

    await record.tap();
    await stop.waitFor();
    await page.evaluate((text) => { window.core.words = text; window.core.hear({ kind: 'words', text }); }, words);
    await page.getByText(words).waitFor();
    await clock.runFor(187_000);
    await page.getByText('3:07').waitFor();
    await fits('the recording');
    assert.ok((await stop.boundingBox()).height >= 96, 'Stop is bigger');
    assert.equal(await page.getByRole('textbox', { name: 'Message' }).isVisible(), false);
    // What was said may outgrow its lines; the buttons stay on the screen.
    const bottom = await page.getByRole('button', { name: "Stop, don't send yet" }).boundingBox();
    assert.ok(bottom.y + bottom.height <= page.viewportSize().height, 'both buttons are on the screen');
    await shot('2-recording');

    await page.getByRole('button', { name: "Stop, don't send yet" }).tap();
    await page.getByText('Voice note · 3:07 · 1.1 MB').waitFor();
    await fits('the note');
    await shot('3-not-sent');
    await page.getByRole('button', { name: 'Remove' }).tap();
    await page.getByRole('textbox', { name: 'Message' }).fill('');

    await record.tap();
    await stop.tap();
    await page.getByText('Waiting to reach studio').waitFor();
    const [, args] = await page.evaluate(() => window.core.calls.find(([c]) => c === 'send_clip'));
    const text = `${words}\n\nVoice note from iPhone · 3:07 · 1.1 MB`;
    assert.deepEqual([args.project, args.text, args.file], ['p1', text, 'n.m4a']);
    assert.match(args.name, /^Voice note from iPhone \d{4}-\d\d-\d\d at \d\d\.\d\d\.m4a$/);
    await page.evaluate(() => window.core.emit('control-command', { id: 'clip1', state: { state: 'uploading', have: 700_000, size: 1_153_434 } }));
    await page.getByText('Sending the voice note, 60%. Keep Yoke open').waitFor();
    await shot('4-sending');
    await page.evaluate((text) => {
      window.core.emit('control-command', { id: 'clip1', state: { state: 'acked', ack: { status: 'done' } } });
      window.core.say({ type: 'sent', id: 'm2', at: Date.now(), text, to: 'p1', label: 'Garden film', author: { name: 'Sam', role: 'host' } });
    }, text);
    await page.getByText('Sending the voice note').waitFor({ state: 'detached' });
    assert.equal(await page.getByText('Voice note from iPhone · 3:07 · 1.1 MB').count(), 1);
    await shot('5-in-chat');
    await page.close();
  }
  await browser.close();
}
console.log('phone note: ok');
