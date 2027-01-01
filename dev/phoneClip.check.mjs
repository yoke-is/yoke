// The iPhone app's real page (mobile.html) with a stand-in for its Rust core and its video plugin:
// add a video, say what to do with it, send it, watch it go, and see the Mac's copy.
// python3 scripts/check-ui.py -- node dev/phoneClip.check.mjs [OUT_DIR]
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
  const poster = () => {
    const c = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    const g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, 180);
    sky.addColorStop(0, '#f2b880'); sky.addColorStop(0.6, '#d98c5f'); sky.addColorStop(0.61, '#4c6b45'); sky.addColorStop(1, '#2f4a30');
    g.fillStyle = sky; g.fillRect(0, 0, 320, 180);
    g.fillStyle = '#fff3d6'; g.beginPath(); g.arc(230, 70, 22, 0, 7); g.fill();
    return c.toDataURL('image/jpeg');
  };
  const answers = {
    account_state: () => ({ kind: 'signed_in', person: { sub: 'u1', name: 'Sam', email: 'sam@example.com' } }),
    link_state: () => ({ kind: 'connected', mac: 'studio' }),
    control_state: () => structuredClone(mirror),
    'plugin:yoke-clip|pick': () => new Promise((take, fail) => {
      window.core.pick = (seconds, size) => take({ file: 'a.mp4', seconds, size, poster: poster() });
      window.core.noPick = (code, message) => fail({ code, message });
    }),
    send_clip: () => 'clip1',
    command_state: () => ({ state: 'queued' }),
    withdraw_command: () => true,
    sign_out: () => ({ kind: 'signed_out' }),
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
    await page.addInitScript(core);
    await page.goto(url);
    const shot = async (name) => out && page.screenshot({ path: `${out}/${engine}-${width}-${name}.png` });
    const fits = async (what) => {
      const over = await page.evaluate((w) => [...document.querySelectorAll('.chat-composer *, .chat-lines *')].filter((e) => e.getBoundingClientRect().right > w + 0.5).map((e) => e.className || e.tagName), width);
      assert.deepEqual(over, [], `${what} fits ${width}px`);
    };
    const video = page.getByRole('button', { name: 'Video', exact: true });
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await page.getByRole('button', { name: 'Garden film' }).tap();
    await video.waitFor();
    await fits('the composer');
    await shot('1-composer');

    await video.tap();
    await page.getByText('Getting the video ready…').waitFor();
    await page.evaluate(() => window.core.noPick('failed', 'That video is longer than two minutes. Pick a shorter one, or trim it first.'));
    await page.getByText('That video is longer than two minutes.').waitFor();
    await fits('the reason');
    await shot('2-too-long');

    await video.tap();
    await page.evaluate(() => window.core.pick(102, 11_848_909));
    await page.getByText('Video · 1:42 · 11.3 MB').waitFor();
    await page.getByRole('textbox', { name: 'Message' }).fill('Use the light in this scene for our opening.');
    await fits('the video');
    const picture = await page.locator('.chat-clip img').boundingBox();
    assert.deepEqual([picture.width, picture.height], [56, 56]);
    await shot('3-ready');

    await send.tap();
    await page.getByText('Waiting to reach studio').waitFor();
    const [, args] = await page.evaluate(() => window.core.calls.find(([c]) => c === 'send_clip'));
    const text = 'Use the light in this scene for our opening.\n\nVideo from iPhone · 1:42 · 11.3 MB';
    assert.deepEqual([args.project, args.text, args.file], ['p1', text, 'a.mp4']);
    assert.match(args.name, /^Video from iPhone \d{4}-\d\d-\d\d at \d\d\.\d\d\.mp4$/);
    await page.evaluate(() => window.core.emit('control-command', { id: 'clip1', state: { state: 'uploading', have: 5_000_000, size: 11_848_909 } }));
    await page.getByText('Sending the video, 42%. Keep Yoke open').waitFor();
    await fits('the video on its way');
    await shot('4-sending');

    await page.evaluate((text) => {
      window.core.emit('control-command', { id: 'clip1', state: { state: 'acked', ack: { status: 'done' } } });
      window.core.say({ type: 'sent', id: 'm2', at: Date.now(), text, to: 'p1', label: 'Garden film', author: { name: 'Sam', role: 'host' } });
    }, text);
    await page.getByText('Sending the video').waitFor({ state: 'detached' });
    assert.equal(await page.getByText('Video from iPhone · 1:42 · 11.3 MB').count(), 1);
    await shot('5-in-chat');

    // A change of account takes every video with it: someone else signed in, then a sign-out.
    const forgot = () => page.evaluate(() => window.core.calls.filter(([c]) => c === 'plugin:yoke-clip|forget').length);
    const draft = async () => {
      await video.tap();
      await page.evaluate(() => window.core.pick(102, 11_848_909));
      await page.getByText('Video · 1:42 · 11.3 MB').waitFor();
    };
    await draft();
    assert.equal(await forgot(), 0);
    await page.evaluate(() => window.core.emit('link', { kind: 'mismatch', mac: 'studio' }));
    await page.getByRole('heading', { name: 'Signed in as someone else' }).waitFor();
    assert.equal(await forgot(), 1);
    await page.evaluate(() => window.core.emit('link', { kind: 'connected', mac: 'studio' }));
    if (!(await send.isVisible())) await page.getByRole('button', { name: 'Garden film' }).tap();
    await send.waitFor();
    assert.equal(await page.getByText('Video · 1:42').count(), 0, 'the first account is back, its video is not');
    await draft();
    await send.tap();
    await page.getByText('Waiting to reach studio').waitFor();
    await draft();
    await page.getByRole('button', { name: 'Projects' }).first().tap();
    await page.getByRole('button', { name: 'Settings' }).tap();
    await page.getByRole('button', { name: 'Sign out' }).tap();
    await page.getByText('Log in with the same Yoke account as your Mac.').waitFor();
    assert.equal(await forgot(), 2);
    assert.deepEqual(await page.evaluate(() => window.core.calls.filter(([c]) => c === 'withdraw_command').map(([, a]) => a.id)), ['clip1']);
    await page.getByRole('button', { name: 'Projects' }).first().tap();
    await page.getByRole('button', { name: 'Garden film' }).tap();
    await send.waitFor();
    assert.equal(await page.getByText('1:42').count(), 1, 'only the one the Mac has');
    await page.close();
  }
  await browser.close();
}
console.log('phone clip: ok');
