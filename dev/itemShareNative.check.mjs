// Invoked by the ignored native publisher test against local Wrangler and fake Clerk.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import './webBuild.mjs'; // Tries a refused screenshot again.

const [manifest, fixtureDir] = process.argv.slice(2);
const { origin, publicLink, memberLink, expectedTask, threadLink, laterReply } = JSON.parse(await readFile(manifest, 'utf8'));
const base = new URL(origin);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
for (const link of [publicLink, memberLink, threadLink]) assert.equal(new URL(link).origin, origin);
const { guest } = JSON.parse(await readFile(join(fixtureDir, 'browser.json'), 'utf8'));
const output = process.env.YOKE_ITEM_SHARE_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 820 } });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.origin !== 'https://fake-clerk.test' || !url.pathname.startsWith('/npm/')) return route.abort();
    return route.fulfill({
      contentType: 'application/javascript',
      headers: { 'access-control-allow-origin': '*' },
      body: `window.Clerk = {
        load: async () => {},
        user: {firstName: "Fixture"},
        organization: {id: "org_fake"},
        session: {id: "sess_fixture", getToken: async () => ${JSON.stringify(guest)}},
        redirectWithAuth: async (url) => { location.href = url; }
      };`,
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  if (expectedTask === null) {
    for (const link of [publicLink, memberLink, threadLink]) {
      await page.goto(link);
      await page.getByText('This shared item is unavailable.', { exact: false }).waitFor();
      assert.equal(await page.locator('article:visible').count(), 0);
    }
    if (output) await page.screenshot({ path: join(output, 'revoked.png') });
  } else {
    await page.goto(publicLink);
    await page.getByText(expectedTask, { exact: true }).waitFor();
    assert.equal(await page.getByText('Members-only reply sample.', { exact: true }).count(), 0);
    if (output) await page.screenshot({ path: join(output, expectedTask === 'Updated task sample.' ? 'refreshed.png' : 'public.png') });
    // A thread's page, before and after a reply came to the thread: the same link.
    await page.goto(threadLink);
    await page.getByText('The pea and mint one sold best last year.').waitFor();
    assert.equal(await page.getByText('The farm has peas from April 10').count(), laterReply ? 1 : 0);
    if (output) await page.screenshot({ path: join(output, laterReply ? 'thread-after-reply.png' : 'thread-when-made.png'), fullPage: true });
    await page.goto(memberLink);
    const signIn = page.getByRole('link', { name: 'Sign up or log in', exact: true });
    await signIn.waitFor();
    assert.equal(await page.locator('article:visible').count(), 0);
    const popup = context.waitForEvent('page');
    await signIn.click();
    const auth = await popup;
    await auth.getByRole('button', { name: 'Continue', exact: true }).click();
    await auth.waitForURL('**/token');
    assert.equal(new URL(auth.url()).origin, origin);
    await page.getByText('Members-only reply sample.', { exact: true }).waitFor();
    assert.equal(await page.getByText(expectedTask, { exact: true }).count(), 0);
    if (output) await page.screenshot({ path: join(output, 'members.png') });
  }
} finally {
  await browser.close();
}
