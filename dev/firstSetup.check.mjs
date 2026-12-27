// Headless check of a new Mac's first setup: one sentence, one main button and the progress, with the
// tools' names, their paths and the storage choices only under Details. Takes a picture of each state.
//   python3 scripts/check-ui.py -- node dev/firstSetup.check.mjs OUT_DIR [chromium|webkit]
// Mock: ?mode=fresh is a Mac with nothing installed; ?setup-fail stops the first install of Claude Code
// and ?setup-unchecked leaves its sign-in unknown.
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
    const url = new URL(process.env.YOKE_MOCK_URL);
    for (const [k, v] of [['mode', 'fresh'], ['setup-fail', '1'], ['silent', '1'], ['update', 'none']]) url.searchParams.set(k, v);
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    const setup = page.locator('.setup');
    const technical = /Swarm engine|tmux|beads|Claude Code|\.local|not installed|Postgres/;
    const look = async (name, say, label) => {
      await setup.locator('.setup-say', { hasText: say }).waitFor();
      await setup.getByRole('button', { name: label }).waitFor();
      assert.equal(await setup.locator('.btn:visible').count(), 1, `${name}: one main button`);
      assert.doesNotMatch(await setup.innerText(), technical, `${name}: nothing technical in view`);
      assert.equal(await setup.locator('select:visible').count(), 0, `${name}: no choices in view`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${name}: nothing runs off the side`);
      await page.screenshot({ path: `${out}/${kind}-${size}-${name}.png` });
    };
    await page.getByRole('button', { name: 'Set up this Mac' }).click();
    await look('1-nothing-installed', 'nothing for you to choose', 'Set up this Mac');
    await setup.locator('summary').click();
    await setup.getByText('Swarm engine').waitFor();
    await page.screenshot({ path: `${out}/${kind}-${size}-2-details.png` });
    await setup.locator('summary').click();
    await setup.getByRole('button', { name: 'Set up this Mac' }).click();
    await setup.getByText('1 of 5 steps done').waitFor();
    await look('3-working', 'nothing for you to choose', 'Setting up…');
    await setup.getByText('Setup stopped before it finished').waitFor();
    await look('4-failed', 'nothing for you to choose', 'Try again');
    await setup.locator('summary').click();
    await setup.getByText('Could not resolve host').waitFor();
    await setup.locator('summary').click();
    await setup.getByRole('button', { name: 'Try again' }).click();
    await look('5-sign-in', 'sign in to Claude', 'Sign in to Claude');
    await setup.getByRole('button', { name: 'Sign in to Claude' }).click();
    await look('6-ready', 'This Mac is ready', /Choose a folder/);
    const question = setup.getByRole('group', { name: 'How much may your agents do without asking you?' });
    assert.equal(await question.getByRole('radio').count(), 3);
    assert.equal(await question.getByRole('radio', { name: /^Do everyday work/ }).isChecked(), true);
    const [dot, words] = await Promise.all([question.getByRole('radio').first(), question.getByText('Ask me before changing anything')].map((l) => l.boundingBox()));
    assert.ok(words.x > dot.x + dot.width && words.y < dot.y + dot.height, 'each choice sits beside its button');
    await question.getByText('Ask me before changing anything').click();
    await question.getByText('where this choice is called Intern.').waitFor();
    // WebKit doesn't focus a radio button that is clicked.
    await question.getByRole('radio', { checked: true }).focus();
    await page.keyboard.press('ArrowDown');
    await question.getByText('where this choice is called Teammate.').waitFor();
    await page.keyboard.press('ArrowDown');
    await question.getByText('where this choice is called Senior.').waitFor();
    await page.screenshot({ path: `${out}/${kind}-${size}-6b-more-chosen.png` });
    assert.equal(await page.evaluate(() => localStorage.getItem('yoke-mock-risk-levels')), null, 'a pick alone saves nothing');
    await setup.getByText("I'm technical, let me decide").click();
    await setup.getByLabel('Saved memories').waitFor();
    await page.screenshot({ path: `${out}/${kind}-${size}-7-technical.png` });
    await page.evaluate(() => localStorage.clear());
    url.searchParams.set('setup-unchecked', '1');
    url.searchParams.delete('setup-fail');
    await page.goto(url.href);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'Set up this Mac' }).click();
    await setup.getByText('0 of 5 steps done').waitFor();
    await setup.getByRole('button', { name: 'Set up this Mac' }).click();
    await setup.getByRole('button', { name: 'Check again' }).waitFor();
    await look('8-sign-in-unchecked', "couldn't check whether you're signed in", /Choose a folder/);
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`first setup: ok in ${kind}`);
} finally {
  await browser.close();
}
