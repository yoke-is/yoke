// Invoked by the Mac publisher's staging test of both link visibilities and Revoke.
// state "live": the public link shows its item; the members link asks to sign in and shows nothing.
// state "revoked": both links say the item is unavailable.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import './webBuild.mjs'; // Tries a refused screenshot again.

const [manifest, shots] = process.argv.slice(2);
const { state, origin, publicLink, publicTitle, publicText, memberLink, memberText } = JSON.parse(await readFile(manifest, 'utf8'));
assert.equal(new URL(origin).protocol, 'https:');
for (const link of [publicLink, memberLink]) {
  const url = new URL(link);
  assert.equal(url.origin, origin);
  assert.match(url.pathname, /^\/s\/[a-f0-9]{32}\/[a-f0-9]{32}$/);
  assert.match(url.hash, /^#k=[A-Za-z0-9_-]{43}$/);
}
await mkdir(shots, { recursive: true });
const unavailable = 'This shared item is unavailable.';

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
  assert.equal((await context.cookies()).length, 0);
  // Only the relay itself: a signed-out reader needs nothing else to show the item or the prompt.
  await context.route('**/*', route => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()));
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const open = async link => {
    const path = new URL(link).pathname.replace(/^\/s\/([a-f0-9]{32})\/([a-f0-9]{32})$/, '/api/rooms/$1/shares/$2');
    const [read] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === path),
      page.goto(link),
    ]);
    assert.equal(await read.request().headerValue('authorization'), null);
    return read.status();
  };

  if (state === 'live') {
    assert.equal(await open(publicLink), 200);
    await page.getByRole('heading', { name: publicTitle, exact: true }).waitFor();
    assert.ok((await page.locator('article').first().innerText()).includes(publicText), 'the public item shows its text');
    await page.screenshot({ path: join(shots, 'public.png') });

    assert.equal(await open(memberLink), 401);
    await page.getByRole('link', { name: 'Sign up or log in', exact: true }).waitFor();
    assert.equal(await page.locator('article:visible').count(), 0);
    assert.equal(await page.getByText(memberText, { exact: false }).count(), 0);
    await page.screenshot({ path: join(shots, 'members-signed-out.png') });
  } else {
    assert.equal(state, 'revoked');
    for (const [name, link] of [['public', publicLink], ['members', memberLink]]) {
      assert.equal(await open(link), 404);
      await page.getByText(unavailable, { exact: false }).waitFor();
      assert.equal(await page.locator('article:visible').count(), 0);
      await page.screenshot({ path: join(shots, `revoked-${name}.png`) });
    }
  }
  console.log(`PASS staging links ${state}`);
} finally {
  await browser.close();
}
