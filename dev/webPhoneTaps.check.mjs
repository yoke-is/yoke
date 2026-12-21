// Every control a phone guest taps is a 44px target, on a touch screen only.
// npm run build:web && python3 scripts/check-ui.py -- node dev/webPhoneTaps.check.mjs [OUT_DIR]
// The mock (YOKE_MOCK_URL) covers a joined guest's window; dist-web covers the browser's signed-out page.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { webBuild } from './webBuild.mjs';

const dist = webBuild();
if (!process.env.YOKE_MOCK_URL) throw Error('Run through scripts/check-ui.py');
const out = process.argv[2] ?? 'evidence/web/phone-taps';
await mkdir(out, { recursive: true });
const phone = { viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true };

/** Fails unless a tap 21px above, below, left and right of each visible match's centre lands on it,
 *  which makes it a 44px target however its box is drawn (a transparent border, a ::after). */
async function assertTargets(page, where, selectors) {
  for (const selector of selectors) {
    // Parts of the window (the bar's switch, the Inbox badge) draw after the chat does.
    await page.locator(selector).first().waitFor({ state: 'visible', timeout: 15000 });
    const misses = await page.locator(selector).evaluateAll((els) => els
      .filter((el) => el.checkVisibility() && !el.closest('[inert]'))
      .map((el) => {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
        const missed = [[0, -21], [0, 21], [-21, 0], [21, 0]].filter(([dx, dy]) => !el.contains(document.elementFromPoint(x + dx, y + dy)));
        return missed.length ? `${Math.round(r.width)}x${Math.round(r.height)}, missed at ${missed.map((p) => p.join(',')).join(' ')}` : '';
      }));
    assert.ok(misses.length > 0, `${where}: nothing visible matches ${selector}`);
    for (const miss of misses) assert.equal(miss, '', `${where}: ${selector} is not a 44px target (${miss})`);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), phone.viewport.width, `${where}: the page scrolls sideways`);
}

const browser = await chromium.launch({ headless: true });
try {
  const guest = `${process.env.YOKE_MOCK_URL}?mode=guest&access=collaborator&signedin=1&update=none&filed=1`;
  const page = await browser.newPage(phone);
  await page.goto(guest);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('main.chat').waitFor();
  await assertTargets(page, 'chat', ['.app-bar .modes button', '.app-bar .stop-act', '.sub-seg button', '.build-bar button.badge.needs-step', 'main.chat dd button.link']);
  // The badge's reach stops short of the Board tab beside it.
  const boardEdge = await page.locator('.sub-seg button').last().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.right - 1, r.top + r.height / 2));
  });
  assert.ok(boardEdge, 'a tap on the Board tab\'s right edge opened something else');
  await page.screenshot({ path: `${out}/chat.png` });
  await page.getByRole('button', { name: 'Agents', exact: true }).tap();
  await assertTargets(page, 'agents', ['.agent .caret.agent-pill']);
  await page.screenshot({ path: `${out}/agents.png` });
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.card .task-id-pill .pill-open').first().waitFor();
  await assertTargets(page, 'board', ['.card .task-id-pill .pill-open']);
  await page.screenshot({ path: `${out}/board.png` });

  // A Mac's pointer is fine, never coarse: the same narrow window keeps its own sizes.
  const mac = await browser.newPage({ viewport: phone.viewport });
  await mac.goto(guest);
  await mac.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await mac.locator('main.chat').waitFor();
  const macHeight = await mac.locator('.sub-seg button').first().evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(macHeight < 30, `a fine pointer kept the Chat tab's own height, got ${macHeight}`);
  await mac.screenshot({ path: `${out}/chat-fine-pointer.png` });

  const asset = async (request) => {
    const file = resolve(dist, `.${decodeURIComponent(new URL(request.url ?? request).pathname)}`);
    if (!file.startsWith(`${dist}${sep}`)) return new Response('Not found', { status: 404 });
    const body = await readFile(file).catch(() => null);
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[extname(file)];
    return body ? new Response(body, { headers: { 'content-type': type ?? 'application/octet-stream' } }) : new Response('Not found', { status: 404 });
  };
  const { relay, issuer } = WEB_ORIGINS.production;
  const env = { RELAY_ORIGIN: relay, CLERK_ISSUER: issuer, CLERK_CLIENT_ID: 'public-check-client', ASSETS: { fetch: asset } };
  const server = createServer(async (input, output) => {
    const response = await worker.fetch(new Request(new URL(input.url, 'http://127.0.0.1'), { method: input.method }), env);
    output.writeHead(response.status, Object.fromEntries(response.headers));
    output.end(Buffer.from(await response.arrayBuffer()));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const web = await browser.newPage(phone);
    // The signed-out page makes no network calls of its own; anything else stays off the network.
    await web.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
    await web.goto(`http://127.0.0.1:${server.address().port}/`);
    await web.locator('main.web-welcome').waitFor();
    await assertTargets(web, 'signed out', ['.web-welcome .add-form .btn', '.web-welcome > button.link', '.web-mac-banner .banner-close', '.web-mac-banner a']);
    await web.screenshot({ path: `${out}/signed-out.png` });
  } finally {
    server.close();
  }
  console.log('PASS phone taps: guest window and signed-out page controls are 44px on touch; a fine pointer keeps its sizes');
} finally {
  await browser.close();
}
