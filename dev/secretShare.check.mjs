// Run with: python3 scripts/check-ui.py -- node dev/secretShare.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output, 'Pass a directory for the screenshots.');
assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
await mkdir(output, { recursive: true });

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = new URLSearchParams({ signedin: '1', update: 'none' });
const fixture = {
  title: 'Prepare the launch review',
  textBlock: 'Confirm launch timing with the support team.',
  headers: 'Launch review\nNext steps',
};
const url = 'https://yoke.is/shared/mock-launch-review';
const email = 'ada@example.test';

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: mockUrl.origin });
  // Services below are synthetic. The browser cannot open a share link or contact an email provider.
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const openMockDialog = () => page.evaluate(async ({ fixture, url }) => {
    const { openSecretShare } = await import('/src/components/secretShare.ts');
    const { observeStop } = await import('/src/stopSignal.ts');
    observeStop(false);
    const calls = [];
    const service = {
      async createLink(visibility) {
        calls.push({ action: 'create', visibility });
        return { url, visibility };
      },
      async setVisibility(link, visibility) {
        calls.push({ action: 'visibility', link: { ...link }, visibility });
        return { ...link, visibility };
      },
      async emailLink(link, recipient) {
        calls.push({ action: 'email', link: { ...link }, recipient });
      },
      async revokeLink(link) {
        calls.push({ action: 'revoke', link: { ...link } });
      },
    };
    window.secretShareCheck = {
      calls,
      open: (link) => openSecretShare({ ...fixture, link }, service),
    };
    window.secretShareCheck.open();
  }, { fixture, url });
  const ready = () => page.locator('html[data-mock-ready]').waitFor();
  await page.goto(mockUrl.href);
  await ready();
  await openMockDialog();

  const dialog = page.getByRole('dialog', { name: 'Share a secret link', exact: true });
  const control = (name) => dialog.getByRole('button', { name, exact: true });
  const visibility = dialog.getByRole('combobox', { name: 'Visibility', exact: true });
  const calls = () => page.evaluate(() => window.secretShareCheck.calls);
  const waitForCall = (action) => page.waitForFunction(
    (action) => window.secretShareCheck.calls.some((call) => call.action === action), action);
  const screenshot = async (name) => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(output, name) });
  };
  const copy = async (button, expected) => {
    await control(button).click();
    // Only a promise reads the clipboard, and waitForFunction takes a promise as true, so ask again here.
    await page.evaluate(async (expected) => {
      const end = Date.now() + 10_000;
      while ((await navigator.clipboard.readText()) !== expected) {
        if (Date.now() > end) throw new Error('The clipboard never held what Copy writes');
        await new Promise((again) => setTimeout(again, 50));
      }
    }, expected);
  };

  await dialog.waitFor();
  assert.equal(await visibility.inputValue(), 'members', 'A new link is for project members');
  await visibility.selectOption('anyone');
  assert.deepEqual(await calls(), [], 'Opening a share dialog does not create a link');
  await control('Create link').click();
  await waitForCall('create');
  await control('Copy link').waitFor();
  assert.deepEqual(await calls(), [{ action: 'create', visibility: 'anyone' }]);
  await screenshot('secret-share-default.png');

  await copy('Copy link', url);
  await copy('Copy text block', fixture.textBlock);
  await copy('Copy headers', fixture.headers);
  await visibility.selectOption('members');
  await waitForCall('visibility');
  await dialog.getByRole('textbox', { name: 'Email address', exact: true }).fill(email);
  await control('Send link').click();
  await waitForCall('email');
  assert.deepEqual((await calls()).slice(1), [
    { action: 'visibility', link: { url, visibility: 'anyone' }, visibility: 'members' },
    { action: 'email', link: { url, visibility: 'members' }, recipient: email },
  ]);
  await screenshot('secret-share-members.png');
  await page.setViewportSize({ width: 390, height: 844 });
  const { x, y, width, height } = await dialog.boundingBox();
  assert.ok(x >= 0 && x + width <= 390 && y >= 0 && y + height <= 844, 'The dialog fits the narrow viewport');
  assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    'Narrow dialog contents fit without horizontal scrolling');
  await screenshot('secret-share-narrow.png');

  await control('Revoke link').click();
  const confirmation = page.getByRole('dialog', { name: 'Revoke this link?', exact: true });
  await confirmation.waitFor();
  await confirmation.getByText('Anyone who has it loses access.', { exact: true }).waitFor();
  const focused = (locator) => locator.evaluate((element) => element === document.activeElement);
  assert.ok(await focused(confirmation.getByRole('button', { name: 'Cancel', exact: true })));
  assert.equal((await calls()).length, 3, 'Opening the confirmation does not revoke');
  await screenshot('secret-share-revoke.png');
  await page.keyboard.press('Escape');
  await confirmation.waitFor({ state: 'hidden' });
  assert.ok(await focused(control('Revoke link')), 'Cancel returns focus to Revoke link');
  assert.equal((await calls()).length, 3, 'Cancel leaves the link live');
  await control('Revoke link').press('Enter');
  await confirmation.getByRole('button', { name: 'Revoke', exact: true }).press('Enter');
  await waitForCall('revoke');
  assert.deepEqual((await calls()).at(-1), { action: 'revoke', link: { url, visibility: 'members' } });
  await dialog.getByText('Link revoked.', { exact: true }).waitFor();
  assert.ok(await focused(control('Create link')), 'Successful revoke moves focus to Create link');
  await control('Close').click();
  await dialog.waitFor({ state: 'hidden' });

  await page.evaluate(() => window.secretShareCheck.open());
  await dialog.waitFor();
  assert.equal(await visibility.inputValue(), 'members', 'The next new link remembers the last selected visibility');
  await control('Close').click();
  await page.evaluate((url) => window.secretShareCheck.open({ url, visibility: 'anyone' }), url);
  await dialog.waitFor();
  assert.equal(await visibility.inputValue(), 'anyone', 'An existing link shows its own visibility');
  assert.equal((await calls()).length, 4, 'Reopening did not write visibility or create another link');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.reload();
  await ready();
  await openMockDialog();
  await dialog.waitFor();
  assert.equal(await visibility.inputValue(), 'members', 'The remembered visibility survives a page reload');
  assert.deepEqual(await calls(), []);
  assert.deepEqual(errors, []);
  console.log('Share dialog: confirmed clipboard, per-link visibility, remembered default, email, revoke, and narrow layout.');
} finally {
  await browser.close();
}
