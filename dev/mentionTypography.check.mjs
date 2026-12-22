// python3 scripts/check-ui.py [--base origin/main] -- node dev/mentionTypography.check.mjs OUT_DIR
// A person's @mention pill reads as an agent's does: the same font, size, weight and height, no
// visible @, and the @ kept in the text a copy takes, while pressing it still opens that person.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const output = process.argv[2];
assert.ok(output && process.env.YOKE_MOCK_URL, 'Use check-ui.py and pass a screenshot directory.');
await mkdir(output, { recursive: true });
const tag = process.env.SHOT_TAG ?? 'after';

const mockUrl = new URL(process.env.YOKE_MOCK_URL);
mockUrl.search = 'signedin=1&silent=1&update=none&relay=up&people&dms';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => (new URL(route.request().url()).origin === mockUrl.origin ? route.continue() : route.abort()));
  await page.goto(mockUrl.href);
  await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });

  const box = page.locator('.vc-text');
  await box.click();
  await box.pressSequentially('@Priya and @AP please pair on the welcome email ');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  const bubble = page.locator('.msg .bubble', { hasText: 'pair on the welcome email' }).last();
  const person = bubble.locator('.person-mention');
  const agent = bubble.locator('.agent-pill');
  await person.waitFor({ timeout: 15_000 });
  await agent.waitFor({ timeout: 15_000 });
  await page.mouse.move(5, 5);
  await bubble.screenshot({ path: join(output, `mention-typography-${tag}.png`) });

  const look = (pill) => pill.evaluate((el) => {
    const name = el.querySelector('.agent-name, .person-name') ?? el;
    const s = getComputedStyle(name);
    const box = el.getBoundingClientRect();
    const at = el.querySelector('.mention-at');
    return { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, height: Math.round(box.height), name: name.textContent, atWidth: at ? at.getBoundingClientRect().width : null };
  });
  const [p, a] = [await look(person), await look(agent)];
  console.log(`${tag}: person ${JSON.stringify(p)}`);
  console.log(`${tag}: agent  ${JSON.stringify(a)}`);
  if (tag === 'before') process.exit(0);

  assert.equal(p.family, a.family, 'same font as the agent pill');
  assert.equal(p.size, a.size, 'same size');
  assert.equal(p.weight, a.weight, 'same weight');
  assert.equal(p.height, a.height, 'same height');
  assert.equal(p.atWidth, 0, 'no visible @');
  assert.equal(p.name, '@Priya', 'the @ stays in the pill\'s text');
  // The face's initials sit in the middle of its circle.
  const off = await person.evaluate((el) => {
    const face = el.querySelector('.member-avatar');
    const r = document.createRange();
    r.selectNodeContents(face);
    const [a, b] = [face.getBoundingClientRect(), r.getBoundingClientRect()];
    return Math.abs(a.left + a.width / 2 - (b.left + b.width / 2));
  });
  assert.ok(off <= 1, `initials centred in the face (${off}px off)`);
  // A copy of the message keeps each @mention in its line, with no face's initials.
  const copied = await bubble.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    return getSelection().toString();
  });
  console.log({ copied });
  assert.match(copied, /^@Priya and @AP please pair on the welcome email\s*$/);
  await page.evaluate(() => getSelection().removeAllRanges());
  const rim = () => person.evaluate((el) => getComputedStyle(el).boxShadow);
  const restingRim = await rim();

  // Pressing it still opens Priya's panel.
  await person.click();
  const panel = page.locator('aside.person-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('.side-panel-head h3').innerText(), 'Priya Nair');
  // Pressed, it keeps its rim and size: only its fill deepens.
  await page.mouse.move(5, 5);
  assert.equal(await person.getAttribute('aria-pressed'), 'true');
  assert.equal(await rim(), restingRim, 'the pressed pill keeps its rim');
  assert.equal(Math.round((await person.boundingBox()).height), p.height);
  assert.deepEqual(errors, []);
  console.log('mention typography: ok');
} finally {
  await browser.close();
}
