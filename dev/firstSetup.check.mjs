// Headless check of a new Mac's setup when something goes wrong: what it says in plain words, the
// reason only under Details, a sign-in that is closed or can't be checked, and the storage choices folded away
// here and on Add project. Takes a picture of each state.
//   python3 scripts/check-ui.py -- node dev/firstSetup.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?mode=fresh is a Mac with nothing installed; ?setup-fail stops the first install of Claude Code,
// ?setup-unchecked leaves its sign-in unknown, and ?setup-sign-in-closed closes the first one before it finishes.
import { mkdir } from 'node:fs/promises';
import { chromium, webkit } from 'playwright-core';
import assert from 'node:assert/strict';

const out = process.argv[2] ?? '.';
const kind = process.argv[3] ?? 'chromium';
await mkdir(out, { recursive: true });
const browser = await (kind === 'webkit' ? webkit : chromium).launch({ headless: true });
try {
  for (const [size, viewport] of [['wide', { width: 1280, height: 860 }], ['narrow', { width: 640, height: 700 }]]) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const setup = page.locator('.first-run-setup');
    const begin = async (flag) => {
      const url = new URL(process.env.YOKE_MOCK_URL);
      for (const [k, v] of [['mode', 'fresh'], [flag, '1'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
      await page.goto(url.href);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      await page.getByRole('button', { name: 'Start a project', exact: true }).click();
      await setup.getByRole('button', { name: "Install what's missing" }).and(page.locator(':enabled')).click();
    };
    const look = async (name, at) => {
      await at.scrollIntoViewIfNeeded();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${name}: nothing runs off the side`);
      await page.screenshot({ path: `${out}/${kind}-${size}-${name}.png` });
    };

    await begin('setup-fail');
    const problem = setup.locator('.first-run-problem');
    await problem.getByText("Yoke couldn't add Claude Code. Try again,").waitFor();
    const reason = problem.getByText('Could not resolve host');
    assert.equal(await reason.isVisible(), false, 'the reason is folded away');
    assert.equal(await setup.locator('.first-run-parts li').count(), 5, 'every part still shows');
    await look('1-failed', problem);
    await problem.locator('summary').click();
    await reason.waitFor();
    await look('2-failed-details', problem);
    await setup.getByRole('button', { name: "Install what's missing" }).and(page.locator(':enabled')).click();
    const waits = setup.getByText('Yoke carries on by itself');
    await setup.getByRole('button', { name: 'Sign in…' }).click();
    await waits.waitFor();
    // Nothing is pressed: the finished sign-in brings the next step.
    const choose = setup.getByRole('button', { name: /^Choose a folder/ });
    await choose.waitFor();
    assert.equal(await problem.count(), 0, 'the failure is gone once it worked');
    assert.equal(await setup.locator('select:visible').count(), 0, 'no choices in view');
    await look('3-ready', choose);
    await setup.getByText("I'm technical, let me decide").click();
    await setup.getByLabel('Saved memories').waitFor();
    await look('4-ready-technical', setup.getByLabel('Saved memories'));

    await begin('setup-sign-in-closed');
    await setup.getByRole('button', { name: 'Sign in…' }).waitFor();
    await look('5-sign-in', setup.getByText('on your own Claude plan'));
    await setup.getByRole('button', { name: 'Sign in…' }).click();
    await waits.waitFor();
    await look('5b-signing-in', waits);
    const closed = setup.getByText("the sign-in was closed or didn't finish");
    await closed.waitFor();
    await look('5c-sign-in-closed', closed);
    await setup.getByRole('button', { name: 'Try again' }).click();
    await waits.waitFor();
    assert.equal(await closed.count(), 0, 'trying again drops what went wrong');
    await choose.waitFor();

    await begin('setup-unchecked');
    const unknown = setup.locator('li .error', { hasText: "couldn't check whether you're signed in" });
    await unknown.waitFor();
    await setup.getByRole('button', { name: 'Check again' }).waitFor();
    await setup.getByRole('button', { name: 'Sign in…' }).waitFor();
    await choose.and(page.locator(':enabled')).waitFor();
    assert.doesNotMatch(await setup.innerText(), /timed out/, 'the reason stays in the log');
    await look('6-sign-in-unchecked', unknown);

    await setup.getByRole('button', { name: 'Make a project without agents' }).click();
    const form = page.locator('form.add-form');
    await form.waitFor();
    assert.equal(await form.locator('select:visible').count(), 0, 'Add project shows no choices');
    await look('7-add-project', form);
    await form.getByText("I'm technical, let me decide").click();
    await form.getByLabel('Saved memories').waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`first setup: ok in ${kind}`);
} finally {
  await browser.close();
}
