// Headless check: Share's Domain row adds a domain, refuses free mail, and asks before removing
// one with how many people go with it; a room that can't take domains shows no row.
//   python3 scripts/check-ui.py -- node dev/shareDomain.check.mjs OUT_DIR
// Mock: ?members=3 opens the first project's room; ?domains=ibm shares it with ibm.com (4 joined).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ?? 'after';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const open = async (domains) => {
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of [['members', '3'], ['domains', domains], ['relay', 'up'], ['silent', '1'], ['update', 'none'], ['signedin', '1']]) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.locator('button.bar-act[aria-label="Invite people"]').click();
    const dialog = page.getByRole('dialog', { name: /^Share the .+ project$/ });
    await dialog.getByRole('heading', { name: 'Invite by email' }).waitFor();
    return dialog;
  };

  let dialog = await open('none');
  // The read that says whether domains are allowed has answered once the cards show a button.
  await dialog.getByRole('button', { name: 'Create secret link' }).first().waitFor();
  assert.equal(await dialog.getByRole('heading', { name: 'Share with a domain' }).count(), 0, 'no Domain row');

  dialog = await open('ibm');
  const card = dialog.locator('.share-domains');
  await card.getByText('For anyone at ibm.com').waitFor();
  const box = card.getByRole('textbox', { name: 'Domain to share with' });
  await box.fill('gmail.com');
  await card.getByRole('button', { name: 'Add domain' }).click();
  await dialog.getByText("Free email domains like gmail.com can't be added. Invite people by email instead.").waitFor();
  await card.getByRole('textbox', { name: 'Domain to share with' }).fill(' Example.COM ');
  await card.getByRole('combobox', { name: 'Join as' }).selectOption('collaborator');
  await card.getByRole('button', { name: 'Add domain' }).click();
  await card.getByText('For anyone at example.com').waitFor();
  const url = await card.getByRole('textbox', { name: 'Link for anyone at example.com' }).inputValue();
  assert.ok(!url.includes('k='), 'no room key in the link');
  await card.screenshot({ path: `${out}/${tag}-domain-row.png` });

  await card.locator('.share-domain', { hasText: 'ibm.com' }).getByRole('button', { name: 'Remove' }).click();
  const confirm = page.locator('dialog.confirm-dialog');
  await confirm.getByText('Remove ibm.com and the 4 people who joined through it?').waitFor();
  await confirm.screenshot({ path: `${out}/${tag}-domain-remove.png` });
  await confirm.getByRole('button', { name: 'Remove domain' }).click();
  await dialog.getByText('ibm.com removed. No one else can join with its link. 4 people who joined through it were removed.').waitFor();
  assert.equal(await card.getByText('For anyone at ibm.com').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Domain row: added, refused free mail, removed with its count; hidden where not allowed');
} finally {
  await browser.close();
}
