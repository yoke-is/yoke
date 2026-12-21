// The web app's "use Yoke for Mac" banner is amber with ink text, in light and dark, at desktop and phone widths.
//   npm run build:web && node dev/webMacBanner.check.mjs [OUT_DIR]
// It serves dist-web through the web worker, as yoke.is does, and keeps the page off the network.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import worker, { WEB_ORIGINS } from '../web/worker.mjs';
import { webBuild } from './webBuild.mjs';

const out = process.argv[2];
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const dist = webBuild();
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

const lum = (rgb) => {
  const [r, g, b] = rgb.match(/\d+/g).slice(0, 3).map((v) => {
    const s = Number(v) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  for (const scheme of ['light', 'dark']) {
    for (const [name, viewport, phone] of [['desktop', { width: 1280, height: 800 }, false], ['phone', { width: 390, height: 844 }, true]]) {
      const p = await browser.newPage({ viewport, colorScheme: scheme, isMobile: phone, hasTouch: phone, deviceScaleFactor: 2 });
      await p.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
      await p.goto(`http://127.0.0.1:${server.address().port}/`);
      const banner = p.locator('.web-mac-banner');
      await banner.waitFor();
      const got = await banner.evaluate((el) => {
        const s = getComputedStyle(el);
        const a = el.querySelector('a');
        return { bg: s.backgroundColor, fg: s.color, link: a ? getComputedStyle(a).color : null, width: el.getBoundingClientRect().width };
      });
      if (out) await p.screenshot({ path: `${out}/web-mac-banner-${name}-${scheme}${tag}.png`, clip: { x: 0, y: 0, width: viewport.width, height: 220 } });
      const where = `${name} ${scheme}`;
      assert.equal(got.bg, 'rgb(255, 178, 0)', `${where}: the banner is ${got.bg}, not amber`);
      assert.ok(contrast(got.fg, got.bg) >= 4.5, `${where}: banner text ${got.fg} on ${got.bg} is under 4.5:1`);
      assert.ok(got.link && contrast(got.link, got.bg) >= 4.5, `${where}: the download link ${got.link} on ${got.bg} is under 4.5:1`);
      assert.equal(Math.round(got.width), viewport.width, `${where}: the banner is ${got.width}px wide, not the page's width`);
      await p.close();
    }
  }
  console.log('ok: the Yoke for Mac banner is ink on amber in light and dark, at desktop and phone widths');
} finally {
  await browser.close();
  server.close();
}
