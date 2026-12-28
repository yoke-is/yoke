// Headless check of the native one-use preview wrapper. The Rust test
// protocol_response_is_scoped_single_use_and_refused_while_stopped records the
// exact responses the yoke-preview protocol returned for one token (first
// request, repeated request) and for a request while stopped. This script
// replays those recorded responses in order, so the browser enforces Rust's own
// CSP header on Rust's own wrapper markup and sees Rust's own refusal.
//
//   YOKE_PREVIEW_TEST_URL=$ORIGIN/dev/visualWorkPage.html YOKE_PREVIEW_FIXTURE=/path/fixture.json \
//     cargo test --lib page_preview::tests::protocol_response
//   PREVIEW_ORIGIN=$ORIGIN PREVIEW_FIXTURE=/path/fixture.json node dev/previewWrapper.check.mjs
// dev/previewChecks.sh does both steps, and runs dev/visualWork.check.mjs too.
import { chromium } from 'playwright-core';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const origin = process.env.PREVIEW_ORIGIN;
assert.ok(origin, 'PREVIEW_ORIGIN must name the local server that serves dev/visualWorkPage.html: run this through dev/previewChecks.sh (docs/visual-work.md)');
assert.ok(process.env.PREVIEW_FIXTURE, 'PREVIEW_FIXTURE must name the fixture the Rust test wrote: run this through dev/previewChecks.sh (docs/visual-work.md)');
const fixture = JSON.parse(await readFile(process.env.PREVIEW_FIXTURE, 'utf8'));
assert.equal(new URL(fixture.url).origin, origin, 'record the fixture against PREVIEW_ORIGIN');

// Another origin on the same server: reachable, but not the one the wrapper may frame.
const other = new URL(origin);
other.hostname = other.hostname === '127.0.0.1' ? 'localhost' : '127.0.0.1';

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const wrapper = `${origin}/__yoke-preview/one-token`;
  let served = 0;
  const reply = (recorded) => ({ status: recorded.status, headers: recorded.headers, body: recorded.body });
  await page.route(wrapper, (route) => route.fulfill(reply(fixture.responses[Math.min(served++, fixture.responses.length - 1)])));
  await page.route(`${origin}/__yoke-preview/stopped`, (route) => route.fulfill(reply(fixture.stopped)));

  const first = await page.goto(wrapper);
  assert.equal(first.status(), 200);
  assert.match(first.headers()['content-security-policy'], new RegExp(`frame-src ${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')};`));

  // The framed page loads and works, but its sandbox gives it an opaque origin.
  const inner = page.frameLocator('iframe');
  await inner.getByRole('button', { name: 'Try the demo', exact: true }).click();
  await inner.getByRole('button', { name: 'You’re on the demo list', exact: true }).waitFor({ timeout: 4000 });
  const isolated = await inner.locator('body').evaluate(() => {
    let blocked = false;
    try { void parent.document.body; } catch { blocked = true; }
    return { blocked, origin: self.origin };
  });
  assert.deepEqual(isolated, { blocked: true, origin: 'null' });

  // Rust's CSP: the wrapper may frame only the requested origin and may run no script.
  const violations = await page.evaluate(async (otherOrigin) => {
    const seen = [];
    document.addEventListener('securitypolicyviolation', (event) => seen.push(event.effectiveDirective));
    const frame = document.createElement('iframe');
    frame.src = `${otherOrigin}/dev/visualWorkPage.html`;
    document.body.append(frame);
    const script = document.createElement('script');
    script.textContent = 'window.__ranInline = true';
    document.body.append(script);
    const deadline = Date.now() + 3000;
    while (seen.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    return { seen: [...new Set(seen)].sort(), ranInline: window.__ranInline === true };
  }, other.origin);
  assert.deepEqual(violations, { seen: ['frame-src', 'script-src-elem'], ranInline: false });

  // The same wrapper address refuses a second request, as does any request while stopped.
  for (const url of [wrapper, `${origin}/__yoke-preview/stopped`]) {
    const again = await page.goto(url);
    assert.equal(again.status(), 404, url);
    assert.equal(again.headers()['content-security-policy'], "default-src 'none'");
    assert.equal(await page.locator('iframe').count(), 0);
    assert.match(await page.locator('body').innerText(), /Preview expired or stopped/);
  }
  assert.equal(served, 2, 'the wrapper address was requested exactly twice');
  assert.deepEqual(errors, []);
  console.log('PASS preview wrapper: Rust CSP enforced (frame-src, script), sandboxed frame works, repeated and stopped requests refused');
} finally {
  await browser.close();
}
