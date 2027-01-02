// Every control a phone guest taps is a 44px target, on a touch screen only.
// npm run build:web && python3 scripts/check-ui.py -- node dev/webPhoneTaps.check.mjs [OUT_DIR]
// The mock (YOKE_MOCK_URL) covers a joined guest's window; dist-web covers the browser's signed-out page.
import { screenshotFolder } from './screenshotFolder.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { webBuild } from './webBuild.mjs';

const dist = webBuild();
if (!process.env.YOKE_MOCK_URL) throw Error('Run through scripts/check-ui.py');
const out = await screenshotFolder(process.argv[2]);
const phone = { viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true };

/** Fails unless a tap 21px above, below, left and right of each visible match's centre lands on it,
 *  which makes it a 44px target however its box is drawn (a transparent border, a ::after). */
async function assertTargets(page, where, selectors) {
  for (const selector of selectors) {
    // Parts of the window (the bar's switch) draw after the chat does. Found and measured in one
    // call: a redraw between two (as in locator.evaluateAll) leaves only removed elements to measure.
    const measured = await page.waitForFunction((css) => {
      const drawn = (el) => { const r = el.getBoundingClientRect(); return el.checkVisibility({ visibilityProperty: true }) && r.width > 0 && r.height > 0; };
      const els = [...document.querySelectorAll(css)].filter((el) => drawn(el) && !el.closest('[inert]'));
      return els.length > 0 && els.map((el) => {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
        const missed = [[0, -21], [0, 21], [-21, 0], [21, 0]].filter(([dx, dy]) => !el.contains(document.elementFromPoint(x + dx, y + dy)));
        return missed.length ? `${Math.round(r.width)}x${Math.round(r.height)}, missed at ${missed.map((p) => p.join(',')).join(' ')}` : '';
      });
    }, selector, { timeout: 15000 }).catch((cause) => { throw Error(`${where}: nothing visible matches ${selector}`, { cause }); });
    for (const miss of await measured.jsonValue()) assert.equal(miss, '', `${where}: ${selector} is not a 44px target (${miss})`);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), phone.viewport.width, `${where}: the page scrolls sideways`);
}

const browser = await chromium.launch({ headless: true });
try {
  // A control the app redraws at any moment is still measured: this one is replaced nonstop.
  const redrawn = await browser.newPage(phone);
  await redrawn.setContent('<meta name="viewport" content="width=device-width"><button style="margin: 40px; width: 44px; height: 44px"></button>');
  await redrawn.evaluate(() => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      const button = document.querySelector('button');
      button.replaceWith(button.cloneNode());
      port2.postMessage(0);
    };
    port2.postMessage(0);
  });
  await assertTargets(redrawn, 'redrawn', ['button']);
  await redrawn.close();
  // One that starts hidden, or with no size, is waited for.
  for (const early of ['visibility: hidden', 'width: 0; height: 0; padding: 0; border: 0']) {
    const late = await browser.newPage(phone);
    await late.setContent(`<meta name="viewport" content="width=device-width"><button style="${early}"></button>`);
    await late.evaluate(() => { setTimeout(() => { document.querySelector('button').style = 'margin: 40px; width: 44px; height: 44px'; }, 500); });
    await assertTargets(late, `at first ${early}`, ['button']);
    await late.close();
  }

  const guest = `${process.env.YOKE_MOCK_URL}?mode=guest&access=collaborator&signedin=1&update=none&filed=1`;
  const page = await browser.newPage(phone);
  await page.goto(guest);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await page.locator('main.chat').waitFor();
  await assertTargets(page, 'chat', ['.app-bar .modes button', '.sub-seg button', 'main.chat dd button.link', '.vc-tool:not([hidden])', '.vc-send', '.thread-bar', '.who-tools .copy', '.who-tools .message-reply', '.who-tools .more']);
  await page.screenshot({ path: `${out}/chat.png` });
  await page.getByRole('button', { name: 'Agents', exact: true }).tap();
  await assertTargets(page, 'agents', ['.agent .caret.agent-pill', '.panel .fold-caret', '.panel .help-ask']);
  await page.screenshot({ path: `${out}/agents.png` });
  await page.getByRole('button', { name: 'Projects', exact: true }).tap();
  await assertTargets(page, 'projects', ['.side .side-home', '.side .command-launch', '.side .add']);
  await page.locator('button.account-row').tap();
  await assertTargets(page, 'account', ['.account-menu .item', '.theme-choices button', 'button.account-row']);
  await page.screenshot({ path: `${out}/account.png` });
  await page.keyboard.press('Escape');
  await page.evaluate(async () => (await import('/src/app.ts')).setView('board'));
  await page.locator('.card .task-id-pill .pill-open').first().waitFor();
  await assertTargets(page, 'board', ['.card .task-id-pill .pill-open', '.board-filters .filter-btn']);
  await page.screenshot({ path: `${out}/board.png` });
  await page.locator('.card').first().tap();
  await assertTargets(page, 'a task', ['.drawer .close', '.drawer .refer', '.drawer .task-places button', '.drawer .vc-send']);
  await page.screenshot({ path: `${out}/task.png` });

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
