// Run with: python3 scripts/check-ui.py [--base origin/main] -- node dev/ownerOffers.check.mjs OUT_DIR [webkit]
// An admitted Owner's own window lists the agents their Yoke offered to the project, under them:
// one waiting for the host's Approve and one in the project, each with Withdraw, and one the host
// removed, with Offer again. Withdraw waits for the host's Yoke before it says the agent is out (and keeps
// waiting while that Yoke is away), and Offer again, its undo, puts it back without asking anyone;
// only the one the host removed waits for the host's Approve. Each press says on the agent's own row
// that it is under way and how it ended, a refusal's reason included, in sight of someone reading the
// newest messages, and after an Add, a Withdraw or a refusal the keyboard's place stays on that row.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Start this check with check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const engine = process.argv[3] ?? 'chromium';
const tag = `${process.env.SHOT_TAG ?? 'after'}${engine === 'webkit' ? '-webkit' : ''}`;
// The mock redraws the panel as its agents change, which can detach an element mid-shot.
const shot = async (locator, name) => {
  for (let i = 0; ; i++) {
    try {
      return await locator.screenshot({ path: join(output, `${name}-${tag}.png`), animations: 'disabled' });
    } catch (e) {
      if (i >= 4) throw e;
    }
  }
};

const urlWith = (myagents, more = {}) => {
  const u = new URL(process.env.YOKE_MOCK_URL);
  u.search = new URLSearchParams({ mode: 'guest', access: 'owner', myagents, relay: 'up', silent: '1', update: 'none', ...more });
  return u.href;
};
const WITHDRAWING = "Withdrawing it: waiting for Marlow's Yoke to take it out";
const browser = await { chromium, webkit }[engine].launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(urlWith('1'));
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  let group = page.locator('.owner-agents-group');
  await group.waitFor();
  const head = (await group.locator('.owner-agents-head.own h2').innerText()).trim();
  console.log(`Own group: ${JSON.stringify(head)}`);
  assert.equal(head, 'Your agents');
  const rows = () => group.locator('.owner-offer');
  const text = async () => (await rows().allInnerTexts()).map((r) => r.replace(/\s+/g, ' ').trim());
  const shown = await text();
  console.log(`Rows: ${JSON.stringify(shown)}`);
  assert.deepEqual(shown, [
    "probe Withdraw In this project. Yoke can't see what it's doing yet.",
    "scout Withdraw Waiting for Marlow's Approve",
    'ranger Offer again Marlow removed it from this project',
  ]);
  await shot(group, 'owner-offers');
  await shot(rows().filter({ hasText: 'scout' }), 'owner-offer-waiting');
  await shot(rows().filter({ hasText: 'probe' }), 'owner-offer-approved');
  await shot(rows().filter({ hasText: 'ranger' }), 'owner-offer-removed');

  // Withdraw waits for the host's Yoke, with nothing to press, then says the agent is out.
  await rows().filter({ hasText: 'probe' }).locator('.owner-offer-withdraw').click();
  await rows().filter({ hasText: WITHDRAWING }).waitFor();
  assert.deepEqual((await text())[0], `probe ${WITHDRAWING}`);
  assert.equal(await rows().filter({ hasText: 'probe' }).locator('button').count(), 0, 'no button while the Withdraw waits');
  await shot(group, 'owner-offers-withdrawing');
  await rows().filter({ hasText: 'You withdrew it from this project' }).waitFor();
  assert.deepEqual(await text(), [
    "scout Withdraw Waiting for Marlow's Approve",
    'probe Offer again You withdrew it from this project',
    'ranger Offer again Marlow removed it from this project',
  ]);
  await shot(group, 'owner-offers-withdrawn');
  // Offer again, Withdraw's undo, puts it back at once; one the host removed waits for them.
  for (const [name, then] of [['probe', 'In this project.'], ['ranger', "Waiting for Marlow's Approve"]]) {
    await rows().filter({ hasText: name }).locator('.owner-offer-again').click();
    await rows().filter({ hasText: name }).filter({ hasText: then }).waitFor();
  }

  // By keyboard, the row holds the focus while the Withdraw waits, then its Offer again does, unless
  // the person has moved on. Tab goes on from there.
  const focused = () => page.evaluate(() => `${document.activeElement.closest('.owner-offer')?.querySelector('.name').textContent} ${document.activeElement.tagName}`);
  const tab = () => page.keyboard.press(engine === 'webkit' ? 'Alt+Tab' : 'Tab');
  for (const moves of [false, true]) {
    await page.goto(urlWith('1'));
    await rows().filter({ hasText: 'probe' }).locator('.owner-offer-withdraw').press('Enter');
    await rows().filter({ hasText: WITHDRAWING }).waitFor();
    assert.equal(await focused(), 'probe LI');
    if (moves) await tab();
    await rows().filter({ hasText: 'You withdrew it from this project' }).waitFor();
    assert.equal(await focused(), moves ? 'scout BUTTON' : 'probe BUTTON');
    // Said once: a repeat would end in a no-break space.
    assert.equal(await page.locator('body > .visually-hidden[role="status"]').textContent(), `probe: ${WITHDRAWING}`);
    if (!moves) await tab();
    assert.equal(await focused(), moves ? 'scout BUTTON' : 'ranger BUTTON');
  }

  // Held down, Enter presses Withdraw once: not the Offer again that takes the focus after it. Let go, it does.
  await page.goto(urlWith('1'));
  const out = rows().filter({ hasText: 'probe' }).filter({ hasText: 'You withdrew it from this project' });
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  await rows().filter({ hasText: 'probe' }).locator('.owner-offer-withdraw').evaluate((el) => el.focus());
  assert.equal(await focused(), 'probe BUTTON');
  await page.keyboard.down('Enter');
  await out.waitFor();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.down('Enter');
    await page.waitForTimeout(150);
  }
  assert.equal(await out.count(), 1, 'a held Enter leaves it withdrawn');
  await page.keyboard.up('Enter');
  assert.equal(await focused(), 'probe BUTTON');
  await page.keyboard.press('Enter');
  await rows().filter({ hasText: 'probe' }).filter({ hasText: 'In this project.' }).waitFor();

  // By mouse, no ring would show where the focus is, so Offer again doesn't get it: Space must not undo
  // the Withdraw. The second round starts with the focus that the first one's Offer again left on Withdraw.
  await page.goto(urlWith('1'));
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  const probe = rows().filter({ hasText: 'probe' });
  for (const again of [false, true]) {
    if (again) await probe.locator('.owner-offer-again').click();
    await probe.locator('.owner-offer-withdraw').click();
    await probe.filter({ hasText: 'You withdrew it from this project' }).waitFor();
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('.owner-offer')), false, 'no row has the focus after a click');
    await page.keyboard.press('Space');
    await page.waitForTimeout(500);
    assert.equal(await probe.locator('.owner-offer-again').count(), 1, 'Space leaves it withdrawn');
  }
  // A click on the waiting row doesn't give it the focus either, where its button was or on its text, nor
  // after a Withdraw by keyboard once the person has moved on.
  for (const where of ['button', 'text', 'moved on']) {
    await page.goto(urlWith('1'));
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const withdraw = probe.locator('.owner-offer-withdraw');
    // Where the button is on its row, which can move as the list is drawn again.
    const position = await withdraw.evaluate((el) => {
      const [b, r] = [el, el.closest('.owner-offer')].map((x) => x.getBoundingClientRect());
      return { x: b.x + b.width / 2 - r.x, y: b.y + b.height / 2 - r.y };
    });
    if (where === 'moved on') await withdraw.press('Enter');
    else await withdraw.click();
    await probe.filter({ hasText: WITHDRAWING }).waitFor();
    if (where === 'moved on') await tab();
    if (where === 'button') await probe.click({ position });
    else await probe.locator('.note').click();
    await probe.filter({ hasText: 'You withdrew it from this project' }).waitFor();
    await page.keyboard.press('Space');
    await page.waitForTimeout(500);
    assert.equal(await probe.locator('.owner-offer-again').count(), 1, `Space leaves it withdrawn after a click on the waiting row (${where})`);
  }
  // By keyboard after that, the row holds the focus again.
  await probe.locator('.owner-offer-again').click();
  await probe.locator('.owner-offer-withdraw').press('Enter');
  await rows().filter({ hasText: WITHDRAWING }).waitFor();
  assert.equal(await focused(), 'probe LI');

  // Refused by the host's Yoke: Withdraw, the row's only button then, takes the focus, and the reason
  // is said once, however often the row is drawn again.
  await page.goto(urlWith('refuses'));
  await rows().filter({ hasText: 'probe' }).locator('.owner-offer-withdraw').press('Enter');
  await rows().filter({ hasText: WITHDRAWING }).waitFor();
  const refused = "Withdraw didn't go through: relay error";
  await rows().filter({ hasText: refused }).waitFor();
  assert.equal(await focused(), 'probe BUTTON');
  await page.evaluate(async () => (await import('/src/app.ts')).render());
  assert.equal(await page.locator('body > .visually-hidden[role="status"]').textContent(), `probe: ${refused}`);

  // While the host's Yoke is away, the Withdraw keeps waiting: it never says the agent is out.
  await page.goto(urlWith('away'));
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
  group = page.locator('.owner-agents-group');
  await rows().filter({ hasText: 'scout' }).locator('.owner-offer-withdraw').click();
  await rows().filter({ hasText: 'scout' }).filter({ hasText: WITHDRAWING }).waitFor();
  await page.waitForTimeout(2500);
  assert.deepEqual(await rows().filter({ hasText: 'scout' }).allInnerTexts().then((t) => t.map((r) => r.replace(/\s+/g, ' ').trim())), [`scout ${WITHDRAWING}`]);
  await shot(rows().filter({ hasText: 'scout' }), 'owner-offer-withdrawing-away');

  // One the host's list has that this Mac hasn't added: Add says so while it goes, then that it's done.
  const open = async (more) => {
    await page.goto(urlWith('1', { unclaimed: '1', ...more }));
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    group = page.locator('.owner-agents-group');
    return rows().filter({ hasText: 'kestrel' });
  };
  let kestrel = await open({});
  await shot(kestrel, 'owner-offer-unclaimed');
  // By keyboard: WebKit gives a clicked button no focus to keep.
  await kestrel.getByRole('button', { name: 'Add', exact: true }).press('Enter');
  await kestrel.getByRole('button', { name: 'Adding…' }).waitFor();
  await kestrel.getByText('Added. It can take messages now.').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Withdraw', 'Tab goes on from the row');
  await shot(kestrel, 'owner-offer-added');

  // A refusal is on the row, which stays in view, and Tab goes on from the button that was pressed.
  const why = 'Everything is stopped. Resume, then try again.';
  for (const verb of ['Add', 'Withdraw']) {
    kestrel = await open({ offersfail: why });
    await kestrel.getByRole('button', { name: verb, exact: true }).press('Enter');
    const said = kestrel.getByText(`Couldn't ${verb.toLowerCase()} kestrel: ${why}`);
    await said.waitFor();
    const seen = await said.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + 4, r.top + 4);
      return { onTop: el === at || el.contains(at), fits: el.scrollWidth <= el.clientWidth + 1 || getComputedStyle(el).display === 'inline', focus: document.activeElement?.textContent };
    });
    assert.deepEqual(seen, { onTop: true, fits: true, focus: verb });
    await shot(kestrel, `owner-offer-${verb.toLowerCase()}-refused`);
    await page.screenshot({ path: join(output, `window-${verb.toLowerCase()}-refused-${tag}.png`), animations: 'disabled' });
  }
  assert.deepEqual(errors, []);
  console.log('ok');
} finally {
  await browser.close();
}
