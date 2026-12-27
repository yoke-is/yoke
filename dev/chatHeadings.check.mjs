// Headless check, in Chromium and WebKit: a heading in a person's message and in an agent's reply is a
// real heading, larger than the words under it, beside the rest of Markdown; and a quote of a message
// ("RE:") draws the words as the chat does, with no raw ##, > or ** left.
//   python3 scripts/check-ui.py -- node dev/chatHeadings.check.mjs OUT_DIR
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright-core';
import { ID } from './threadFixture.mjs';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : '';
const RICH = '## Testing (ignore)\n\nSome **bold** and *italic* words, `code` and [a link](https://yoke.is).\n\n### Steps\n- one\n- two\n\n> a quoted line\n\n```\nnpm test\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |';
const QUOTED = '> **A. The agent** waits for your answer\n\n## Next\nShip it.';
const events = [
  { type: 'sent', id: 'hm', at: 1_000, to: ID, label: 'Concierge', text: RICH },
  { type: 'posted', id: 'hq', at: 2_000, file: 'hq.md', text: QUOTED },
];

const check = async (name, type) => {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 1000 }, deviceScaleFactor: 2 });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(([key, events]) => localStorage.setItem(key, JSON.stringify(events)), [`yoke-mock-thread-${ID}`, events]);
    await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor();
    await page.evaluate(async () => (await import('/src/app.ts')).setView('chat'));
    const mine = page.locator('.thread .msg.me .bubble').filter({ hasText: 'Testing (ignore)' });
    await mine.waitFor();
    await page.locator('.thread').screenshot({ path: `${out}/headings-${name}${tag}.png` });

    const drawn = await mine.evaluate((b) => {
      const px = (el) => parseFloat(getComputedStyle(el).fontSize);
      return { headings: [...b.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((x) => [x.tagName, x.textContent, px(x)]), body: px(b.querySelector('p')), kinds: ['strong', 'em', 'code', 'a', 'ul', 'blockquote', 'pre', 'table'].filter((k) => !b.querySelector(k)), text: b.innerText };
    });
    console.log(name, JSON.stringify(drawn.headings), 'body', drawn.body);
    assert.deepEqual(drawn.headings, [['H4', 'Testing (ignore)', 17], ['H5', 'Steps', 15.5]]);
    assert.equal(drawn.body, 14);
    assert.deepEqual(drawn.kinds, [], 'the rest of Markdown still draws');
    assert.doesNotMatch(drawn.text, /##|\*\*/);
    await page.getByRole('heading', { name: 'Testing (ignore)', level: 4 }).waitFor();
    await page.locator('.thread').getByRole('heading', { name: 'Next', level: 4 }).first().waitFor();

    // Reply on the agent's message opens its thread; Reply on it again there quotes it above the box.
    const reply = () => page.evaluate(async () => {
      const [{ replyTo }, { selectedProject }, { sourceAt }, { chat }] = await Promise.all([import('/src/components/composer.ts'), import('/src/app.ts'), import('/src/replySources.ts'), import('/src/chat.ts')]);
      const p = selectedProject();
      replyTo(p, sourceAt(chat.threads.get(p.id), 'hq#0'));
    });
    await reply();
    await page.locator('.thread-panel').waitFor();
    await reply();
    const quote = page.locator('.reply-quote-text').first();
    await quote.waitFor();
    await page.locator('.reply-quote').first().screenshot({ path: `${out}/quote-${name}${tag}.png` });
    const words = await quote.evaluate((q) => ({ text: q.textContent, strong: q.querySelector('strong')?.textContent, height: q.getBoundingClientRect().height }));
    console.log(name, JSON.stringify(words));
    assert.equal(words.strong, 'A. The agent');
    assert.doesNotMatch(words.text, /##|> |\*\*/);
    assert(words.height > 15 && words.height < 80, `the quote stays short: ${words.height} px`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
};
const ran = await Promise.allSettled([check('chromium', chromium), check('webkit', webkit)]);
for (const r of ran) if (r.status === 'rejected') console.error(r.reason);
if (ran.some((r) => r.status === 'rejected')) process.exit(1);
console.log('chat headings check passed:', out);
