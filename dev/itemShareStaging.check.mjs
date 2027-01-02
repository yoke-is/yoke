// Invoked by the Mac publisher smoke against a disposable staging project.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import './webBuild.mjs'; // Tries a refused screenshot again.

const [manifest, screenshot] = process.argv.slice(2);
const { link, title, text } = JSON.parse(await readFile(manifest, 'utf8'));
const url = new URL(link);
assert.equal(url.origin, 'https://relay-staging.yoke.is');
const path = /^\/s\/([a-f0-9]{32})\/([a-f0-9]{32})$/.exec(url.pathname);
assert.ok(path && /^#k=[A-Za-z0-9_-]{43}$/.test(url.hash), 'a staging share path and fragment are present');
const itemPath = `/api/rooms/${path[1]}/shares/${path[2]}`;

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
  assert.equal((await context.cookies()).length, 0);
  await context.route('**/*', route => {
    return new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const [read] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === itemPath),
    page.goto(url.href).catch(() => { throw new Error('Could not load the staging share page.'); }),
  ]);
  assert.equal(read.status(), 200);
  assert.equal(await read.request().headerValue('authorization'), null);
  const { sealed } = await read.json();
  assert.ok(typeof sealed === 'string' && sealed.length > 0, 'the anonymous relay returned ciphertext');
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  const article = page.locator('article');
  await article.waitFor();
  assert.equal(await article.innerText(), text);
  assert.equal(await page.getByRole('link', { name: /sign up|log in|sign in/i }).count(), 0);
  await page.screenshot({ path: screenshot });
  console.log('PASS signed-out Chromium opened the synthetic message published to staging by the Mac publisher.');
} finally {
  await browser.close();
}
