// Headless check: its pills, Show, Download and older entries work, its links open the Share dialog,
// Project details opens the project's Audit log, newest first, and a guest
// is offered no Audit log.
//   python3 scripts/check-ui.py -- node dev/auditLog.check.mjs OUT_DIR
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  const open = async (query, details = true) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}${query}`);
    await page.locator('html[data-mock-ready]').waitFor();
    const prompt = page.locator('.update-prompt');
    if (await prompt.count()) await prompt.locator('button').first().click();
    const facts = page.locator('details.project-facts');
    if (!details) return { page, errors, facts };
    await facts.waitFor({ timeout: 15000 });
    return { page, errors, facts };
  };

  // A redraw that lands between the press and the section's toggle event draws it closed again.
  const openAudit = async (facts) => {
    const button = facts.getByRole('button', { name: 'Open the audit log' });
    for (let i = 0; i < 20 && !(await button.isVisible()); i++) {
      await facts.locator('summary').click();
      await button.waitFor({ timeout: 1000 }).catch(() => {});
    }
    await button.click();
  };

  // The asserts on `rows` below call the mock's Marlow and Tamsin by their earlier names.
  const earlier = (row) => row.replaceAll('Marlow', 'DROdio').replaceAll('Tamsin', 'Megan');
  for (const [query, shot] of [['', 'audit-log'], ['?audit=broken', 'audit-log-broken']]) {
    const { page, errors, facts } = await open(query);
    await openAudit(facts);
    const dialog = page.locator('.dialog .audit-log');
    await dialog.locator('.audit-row').first().waitFor({ timeout: 15000 });
    const shown = await dialog.locator('.audit-row').evaluateAll((els) => els.map((el) => el.textContent.replace(/\s+/g, ' ').trim()));
    assert.doesNotMatch(shown.join(' '), /DROdio|Megan/, 'the sample log shows made-up names');
    const rows = shown.map(earlier);
    console.log(shot, rows);
    assert.equal(rows.length, 6);
    assert.match(rows[0], /Approved automatically: dragon is on YOLO/);
    assert.match(rows[0], /Approved automatically: YOLO, turned on by DROdio/);
    assert.match(rows[1], /Denied by DROdio/);
    assert.match(rows[2], /Waiting for approval#Generalmsg-1MOCKM3Show/);
    assert.match(rows[3], /Approved by DROdio/);
    assert.match(rows[4], /By Megan · Rdragon \(DROdio's agent\) · ADROdio/);
    const letters = await dialog.locator('.audit-row').evaluateAll((els) => els.map((el) => [...el.querySelectorAll('.audit-who .arci')].map((x) => x.textContent).join('')));
    assert.deepEqual(letters, Array(6).fill('RA'), 'each entry marks its agent and its Accountable person');
    assert.match(rows[4], /Waiting for approval#Generalmsg-1MOCKM2Show/);
    assert.match(rows[5], /No approval needed/);
    const alert = await dialog.locator('[role="alert"]').count();
    assert.equal(alert, query ? 1 : 0, 'only a broken log says so');
    await page.locator('.dialog').first().screenshot({ path: `${out}/${shot}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }

  // Everything an entry leads to, in a long log with a channel.
  const { page, errors, facts } = await open('?audit=long');
  const openLog = async () => {
    await openAudit(facts);
    await page.locator('.dialog .audit-row').first().waitFor({ timeout: 15000 });
  };
  await openLog();
  const log = page.locator('.dialog .audit-log');
  assert.equal(await log.locator('.audit-row').count(), 100, 'a page at a time');
  const row = log.locator('.audit-row').nth(5);
  await row.getByRole('button', { name: 'Show', exact: true }).click();
  await row.locator('.audit-message').waitFor();
  assert.equal((await row.locator('.audit-message').innerText()).trim(), 'Draft the launch post for Tuesday.');
  const agents = log.locator('.audit-row').nth(6);
  await agents.getByRole('button', { name: 'Show', exact: true }).click();
  assert.equal((await agents.locator('.audit-message').innerText()).trim(), 'The build is green. Ready for review.');
  await log.locator('.audit-row').nth(2).getByRole('button', { name: 'Show', exact: true }).click();
  assert.match(await log.locator('.audit-row').nth(2).innerText(), /This message isn't in the project's chat\./);
  await log.getByRole('button', { name: 'Download' }).click();
  await log.getByText('Saved in Downloads as Audit log for').waitFor();
  await page.locator('.dialog').first().screenshot({ path: `${out}/audit-log-open.png` });
  await row.scrollIntoViewIfNeeded();
  await page.locator('.dialog').first().screenshot({ path: `${out}/audit-log-shown.png` });
  await row.getByRole('button', { name: 'Hide' }).click();
  assert.equal(await row.locator('.audit-message').count(), 0);
  await log.getByRole('button', { name: 'Show older entries (156 more)' }).click();
  assert.equal(await log.locator('.audit-row').count(), 200);
  await log.getByRole('button', { name: 'Show older entries (56 more)' }).click();
  assert.equal(await log.locator('.audit-row').count(), 256);
  assert.equal(await log.getByRole('button', { name: /Show older/ }).count(), 0);
  await row.getByRole('button', { name: '#Launch' }).click();
  await page.locator('.dialog .audit-log').waitFor({ state: 'detached' });
  await page.screenshot({ path: `${out}/audit-log-channel.png` });
  await openLog();
  await row.locator('.msg-pill').click();
  await page.locator('.dialog .audit-log').waitFor({ state: 'detached' });
  await page.locator('main.chat .msg').first().waitFor();
  await openLog();
  await row.locator('.agent-pill').first().click();
  await page.locator('.dialog .audit-log').waitFor({ state: 'detached' });
  await page.screenshot({ path: `${out}/audit-log-agent.png` });
  assert.deepEqual(errors, []);
  await page.close();

  // A link to the log, then one to an entry, from the open dialog.
  const links = await open('?audit=long&signedin=1&relay=up');
  await openAudit(links.facts);
  const shareLog = links.page.locator('.dialog .audit-share');
  await shareLog.click();
  const share = links.page.getByRole('dialog', { name: 'Share a secret link' });
  const visibility = share.getByRole('combobox', { name: 'Visibility' });
  await share.getByRole('textbox', { name: 'Secret link' }).waitFor();
  assert.equal(await visibility.inputValue(), 'members');
  await links.page.screenshot({ path: `${out}/audit-share-log-members.png` });
  await visibility.selectOption('anyone');
  await share.getByText('Anyone with the link sees who did what').waitFor();
  assert.equal(await share.getByRole('checkbox').count(), 0, 'the log has no Hide sensitive data');
  await links.page.screenshot({ path: `${out}/audit-share-log-anyone.png` });
  await share.getByRole('button', { name: 'Close' }).click();
  await links.page.locator('.audit-row').nth(5).getByRole('button', { name: 'Secret link' }).click();
  await share.getByRole('textbox', { name: 'Secret link' }).waitFor();
  assert.equal(await visibility.inputValue(), 'members', "the log's choice isn't the next link's");
  await visibility.selectOption('anyone');
  await share.getByText('Made a new link for this.').waitFor();
  assert.equal(await share.getByRole('checkbox').isChecked(), true, 'an entry hides sensitive data');
  await share.getByText('Project members who sign in on its page also see the hidden names, emails and other details, but not keys or invite links.').waitFor();
  await links.page.screenshot({ path: `${out}/audit-share-entry.png` });
  await share.getByRole('button', { name: 'Close' }).click();
  await links.page.locator('.dialog .audit-log').waitFor();
  assert.deepEqual(links.errors, []);
  await links.page.close();

  // An entry about a message only the host sees shows here with no link, and the log's link leaves it out.
  const held = await open('?audit=private&signedin=1&relay=up');
  await openAudit(held.facts);
  const first = held.page.locator('.dialog .audit-row').nth(5);
  await first.waitFor();
  assert.equal(await first.getByRole('button', { name: 'Secret link' }).count(), 0, 'no link to a private entry');
  assert.equal(await held.page.locator('.dialog .audit-link').count(), 5);
  await held.page.locator('.dialog').first().screenshot({ path: `${out}/audit-private-entry.png` });
  assert.deepEqual(held.errors, []);
  await held.page.close();

  // A guest's chat has no Project details; whatever it shows, it has no Audit log.
  const guest = await open('?mode=guest&relay=up', false);
  await guest.page.locator('main').first().waitFor({ timeout: 15000 });
  await guest.page.waitForTimeout(1000);
  assert.equal(await guest.page.getByRole('button', { name: 'Open the audit log' }).count(), 0, 'a guest has no Audit log row');
  assert.deepEqual(guest.errors, []);
  await guest.page.close();
  console.log('ok');
} finally {
  await browser.close();
}
