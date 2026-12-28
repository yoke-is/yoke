// Run with: python3 scripts/check-ui.py -- node dev/liveStream.check.mjs OUT_DIR
// The live stream dialog and the project's streaming state, on the mock page: the app has no way
// in to them yet, so the check opens them itself.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output, 'Pass a directory for the screenshots.');
assert.ok(process.env.YOKE_MOCK_URL, 'Start this check with scripts/check-ui.py.');
await mkdir(output, { recursive: true });

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (flags) => {
    const url = new URL(process.env.YOKE_MOCK_URL);
    url.search = new URLSearchParams({ signedin: '1', update: 'none', ...flags });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url.origin });
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => {
      const { liveStreamStatus } = await import('/src/liveStream.ts');
      const bar = document.createElement('div');
      bar.className = 'live-stream-check-bar';
      bar.style.cssText = 'position:fixed;top:8px;right:16px;z-index:10;background:var(--white);padding:6px 10px;border:1px solid var(--rule);border-radius:8px';
      bar.append(liveStreamStatus('mock-stream-project').element);
      document.body.append(bar);
    });
  };
  const dialogOpen = () => page.evaluate(async () => {
    const { openLiveStream } = await import('/src/liveStream.ts');
    await openLiveStream('mock-stream-project', 'Launch plan');
  });
  const dialog = page.getByRole('dialog', { name: 'Live stream this project', exact: true });
  const hide = dialog.getByRole('checkbox', { name: 'Hide sensitive data' });
  const visibility = dialog.getByRole('combobox', { name: 'Visibility', exact: true });
  const shot = async (name) => { await page.mouse.move(0, 0); await page.screenshot({ path: join(output, name) }); };

  await open({});
  await dialogOpen();
  await dialog.waitFor();
  assert.equal(await visibility.inputValue(), 'members', 'A new stream is for project members');
  await visibility.selectOption('anyone');
  assert.equal(await hide.isChecked(), true);
  assert.equal(await hide.isDisabled(), true, 'Hide is locked on for anyone with the link');
  await shot('live-stream-anyone-hide-locked.png');

  await visibility.selectOption('members');
  assert.equal(await hide.count(), 0, 'no Hide checkbox for project members');
  await dialog.getByText('Only signed-in project members can watch.').waitFor();
  await shot('live-stream-members-no-hide.png');

  await visibility.selectOption('anyone');
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  const bar = page.locator('.live-stream-status');
  await bar.getByText('Live · 0 watching', { exact: true }).waitFor();
  await dialog.getByRole('textbox', { name: 'Secret link' }).waitFor();
  // The server ends a stream by itself 7 days after it starts, and the dialog says when.
  await dialog.getByText(/^Opens a read-only view of the whole project, live\. Ends [A-Z][a-z]+ \d+ at \d+:\d\d [AP]M\.$/).waitFor();
  await shot('live-stream-created.png');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await bar.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  await shot('live-stream-live-with-stop.png');

  // Links kept in a room apart from the members: members-only reads "Only you".
  await open({ itemsapart: '' });
  await dialogOpen();
  await visibility.selectOption('members');
  assert.equal(await visibility.locator('option[value="members"]').textContent(), 'Only you');
  await dialog.getByText('Only you can watch.', { exact: false }).waitFor();
  await shot('live-stream-only-you.png');

  // The relay never confirms the stop: the bar says Stopping…, never that it ended.
  await open({ streamstops: 'hang' });
  await dialogOpen();
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  await bar.getByText('Live · 0 watching', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await bar.getByRole('button', { name: 'Stop', exact: true }).click();
  await bar.getByText('Stopping…').waitFor();
  await shot('live-stream-stopping.png');

  // The answer to a change of who can watch is lost: neither choice reads as made, also after the
  // dialog opens again, and the earlier one can be chosen.
  await open({ streamwho: 'lost' });
  await dialogOpen();
  await visibility.selectOption('anyone');
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Secret link' }).waitFor();
  await visibility.selectOption('members');
  const unsure = dialog.getByText('Who can watch is unconfirmed. Choose it again or stop the live stream.');
  await unsure.waitFor();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await dialogOpen();
  await unsure.waitFor();
  assert.equal(await visibility.inputValue(), '');
  await shot('live-stream-who-unconfirmed.png');
  await visibility.selectOption('anyone');
  await dialog.getByRole('textbox', { name: 'Secret link' }).waitFor();
  assert.equal(await visibility.inputValue(), 'anyone');
  assert.equal(await unsure.count(), 0);

  // Something else paused the stream since: Set live in its dialog sets it live again.
  await open({ streamheld: '' });
  await dialogOpen();
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  await dialog.getByText(/^Paused: viewers get nothing new\. Press Set live to set it live again\./).waitFor();
  const setLive = dialog.getByRole('button', { name: 'Set live', exact: true });
  await setLive.waitFor();
  await shot('live-stream-held-set-live.png');
  await setLive.click();
  await dialog.getByText('Live stream is live again.').waitFor();
  await dialog.getByText(/^Opens a read-only view of the whole project, live\./).waitFor();
  assert.equal(await setLive.isVisible(), false);
  await shot('live-stream-set-live-done.png');

  // A stream on a server this Yoke doesn't use: nothing says it was stopped, only forgotten.
  const forgotten = "Live stream forgotten on this Mac. Its server wasn't asked, so its link may work until the stream ends by itself.";
  await open({ streamelsewhere: '' });
  await dialogOpen();
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  await bar.getByText("Live stream on a server Yoke doesn't use", { exact: true }).waitFor();
  await dialog.getByText("so Yoke can't change or stop it there.", { exact: false }).waitFor();
  assert.equal(await visibility.isDisabled(), true);
  await shot('live-stream-elsewhere.png');
  await dialog.getByRole('button', { name: 'Forget live stream', exact: true }).click();
  const forget = page.getByRole('dialog', { name: 'Forget this live stream?' });
  await forget.getByText("Yoke can't stop it on its server.", { exact: false }).waitFor();
  await shot('live-stream-elsewhere-confirm.png');
  await forget.getByRole('button', { name: 'Forget', exact: true }).click();
  await dialog.getByText(forgotten).waitFor();
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await bar.getByRole('button', { name: 'Forget', exact: true }).click();
  await page.getByText(forgotten).first().waitFor();
  await shot('live-stream-elsewhere-forgotten.png');

  // The server ends the stream by itself after its 7 days: the bar says so, never Live, until dismissed.
  await open({});
  await dialogOpen();
  await dialog.getByRole('button', { name: 'Create link', exact: true }).click();
  await bar.getByText('Live · 0 watching', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.evaluate(async () => {
    const { endStreamsByServer } = await import('/dev/mockStreams.ts');
    endStreamsByServer('mock-stream-project', true);
    window.dispatchEvent(new CustomEvent('yoke:live-streams', { detail: 'mock-stream-project' }));
  });
  await bar.getByText('The live stream ended', { exact: true }).waitFor();
  await bar.getByText('It ran for its 7 days.', { exact: true }).waitFor();
  assert.equal(await bar.getByText(/^Live/).count(), 0, 'an ended stream never reads as live');
  await shot('live-stream-ended.png');
  await bar.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await bar.waitFor({ state: 'hidden' });

  assert.deepEqual(errors, []);
  console.log(`live stream screenshots in ${output}`);
} finally {
  await browser.close();
}
