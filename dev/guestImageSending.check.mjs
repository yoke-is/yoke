// An invited person's picture shows as a picture from the moment they press Send, not as its
// base64 text, while the message is on its way and while it waits for the host's Approve. In
// Chromium and in WebKit (the Mac app's engine).
//   python3 scripts/check-ui.py --base origin/main -- node dev/guestImageSending.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';
const words = 'The totals overlap on this screen';

async function check(name, engine, stage, line) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent&update=none&mode=guest&held`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    line = line.replace('HOST', await page.evaluate(async () => (await window.__TAURI_INTERNALS__.invoke('app_mode')).rooms[0].host.name));
    // The mock's host holds the message at once; while sending, nothing has answered for it yet.
    if (stage === 'sending') await page.evaluate(() => {
      const t = window.__TAURI_INTERNALS__;
      const invoke = t.invoke.bind(t);
      t.invoke = async (cmd, args, ...rest) => {
        const answer = await invoke(cmd, args, ...rest);
        return cmd === 'guest_view' && answer ? { ...answer, outbox: answer.outbox.map((m) => ({ ...m, ack: null })) } : answer;
      };
    });
    const box = page.getByRole('textbox', { name: 'Message', exact: true });
    await box.waitFor();
    await box.evaluate((el) => {
      const c = Object.assign(document.createElement('canvas'), { width: 900, height: 500 });
      const g = c.getContext('2d');
      g.fillStyle = '#f4efe4'; g.fillRect(0, 0, 900, 500);
      g.fillStyle = '#15140f'; g.font = '40px system-ui';
      for (let y = 80; y < 480; y += 60) g.fillText(`Row ${y / 20}: total ${y * 37}`, 60, y);
      const png = Uint8Array.from(atob(c.toDataURL('image/png').split(',')[1]), (x) => x.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([png], 'Totals.png', { type: 'image/png' }));
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: dt });
      el.dispatchEvent(paste);
    });
    await page.locator('.composer-wrap img').waitFor();
    await box.fill(words);
    await box.press('Enter');
    const message = page.locator('.thread .msg.pending', { hasText: words });
    await message.waitFor();
    await message.getByText(line).waitFor();
    await page.evaluate(() => Promise.all([...document.querySelectorAll('.msg.pending img')].map((i) => i.decode())));
    await page.screenshot({ path: `${out}/guest-image-${stage}-${name}-${tag}.png` });
    const drawn = await message.locator('.bubble').evaluate((el) => {
      const img = el.querySelector('img');
      const r = img?.getBoundingClientRect();
      return { text: el.textContent, natural: img?.naturalWidth ?? 0, width: r?.width ?? 0, height: r?.height ?? 0 };
    });
    assert.ok(!drawn.text.includes('base64'), `${name}, ${stage}: the bubble shows picture data: ${drawn.text.slice(0, 90)}`);
    assert.equal(drawn.text, `${words}Totals.png`, `${name}, ${stage}`);
    assert.ok(drawn.natural === 900 && drawn.width > 150 && Math.abs(drawn.width / drawn.height - 1.8) < 0.05, `${name}, ${stage}: drawn as a picture: ${JSON.stringify(drawn)}`);
    await message.getByRole('button', { name: 'Enlarge Totals.png' }).click();
    await page.getByRole('dialog').locator('img').first().waitFor();
    console.log(`${name}: a picture while "${line}", ${drawn.width}x${drawn.height}, and it opens`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([['chromium', chromium], ['webkit', webkit]].flatMap(([name, engine]) => [
  check(name, engine, 'sending', 'Sending…'),
  check(name, engine, 'held', "Waiting for HOST's approval"),
]));
for (const r of results) if (r.status === 'rejected') console.error(r.reason);
if (results.some((r) => r.status === 'rejected')) process.exit(1);
