// python3 scripts/check-ui.py --timeout 300 -- node dev/composerFormat.check.mjs OUT_DIR
// Formatting in the chat's message box, in Chromium and in WebKit (the Mac app's engine), light and
// dark: Markdown shows formatted as it is typed with the caret where it was, the format buttons and
// keys work and say what is on, a pasted web page keeps its formats, words being said still start
// where the draft ends, and the sent message shows the same formats.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright-core';

const out = process.argv[2] ?? '.';
mkdirSync(out, { recursive: true });
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

for (const [name, engine] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await engine.launch({ headless: true });
  try {
    for (const colorScheme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: 1100, height: 820 }, deviceScaleFactor: 2, colorScheme });
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${process.env.YOKE_MOCK_URL}?silent=1&update=none`);
      await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
      const box = page.locator('.composer-wrap .vc-text').first();
      await box.waitFor();
      const shot = (what) => page.locator('.composer-wrap .vc-box').first().screenshot({ path: join(out, `composer-format-${what}-${name}-${colorScheme}.png`), caret: 'initial' });
      const value = () => box.evaluate((el) => el.value);
      const selection = () => box.evaluate((el) => [el.selectionStart, el.selectionEnd]);
      const pressed = () => page.locator('.vc-format button[aria-pressed="true"]').evaluateAll((bs) => bs.map((b) => b.getAttribute('aria-label')));
      const button = (label) => page.locator('.vc-format').getByRole('button', { name: label, exact: true });
      const clear = () => box.evaluate((el) => { el.value = ''; el.dispatchEvent(new Event('input')); el.focus(); });
      const look = (selector) => box.locator(selector).first().evaluate((e) => {
        const s = getComputedStyle(e);
        return { weight: s.fontWeight, style: s.fontStyle, line: s.textDecorationLine, size: parseFloat(s.fontSize), color: s.color };
      });

      await box.click();
      await shot('empty');
      // Typed key by key: the caret stays after each one through every redraw.
      const lines = ['## Release plan', '**Owner:** Sam, *today*, not ~~Friday~~', '- run `npm test`', 'tag it'];
      for (const [i, line] of lines.entries()) {
        if (i) await page.keyboard.press('Shift+Enter');
        await page.keyboard.type(line);
      }
      const words = '## Release plan\n**Owner:** Sam, *today*, not ~~Friday~~\n- run `npm test`\n- tag it';
      assert.equal(await value(), words, 'the list went on to its next item');
      assert.deepEqual(await selection(), [words.length, words.length]);
      const plain = await box.evaluate((e) => ({ size: parseFloat(getComputedStyle(e).fontSize), color: getComputedStyle(e).color }));
      const heading = await look('.vc-is-heading:not(.vc-is-mark)');
      assert.equal(heading.weight, '700');
      assert.ok(heading.size > plain.size, `heading ${heading.size}px over ${plain.size}px`);
      assert.equal((await look('.vc-is-strong:not(.vc-is-mark)')).weight, '700');
      assert.equal((await look('.vc-is-em:not(.vc-is-mark)')).style, 'italic');
      assert.equal((await look('.vc-is-del:not(.vc-is-mark)')).line, 'line-through');
      const mark = await look('.vc-is-mark');
      assert.equal(mark.weight, '400');
      assert.notEqual(mark.color, plain.color, 'markers are dimmed');
      assert.equal(await box.locator('.vc-is-bullet').count(), 2);
      assert.deepEqual(await pressed(), ['Bulleted list']);
      await shot('typed');

      // Selected, a list's - stays out of sight: without its dot, its place is one flat colour.
      const bare = await page.addStyleTag({ content: '.vc-is-bullet::before { content: none !important; }' });
      await page.keyboard.press(`${mod}+a`);
      const png = (await box.locator('.vc-is-bullet').first().screenshot()).toString('base64');
      const colours = await page.evaluate(async (data) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height }).getContext('2d');
        c.drawImage(img, 0, 0);
        // Its edges can take in the highlight on the words beside it.
        const { data: px } = c.getImageData(1, 4, img.width - 3, img.height - 8);
        return new Set(Array.from({ length: px.length / 4 }, (_, n) => px.slice(n * 4, n * 4 + 3).join())).size;
      }, png);
      assert.equal(colours, 1, "a selected list's - is out of sight");
      await bare.evaluate((e) => e.remove());
      await page.keyboard.press('ArrowRight');

      // The layer that shows words being said keeps to the draft's own wrapping and height.
      const layers = await page.locator('.composer-wrap .vc-field').first().evaluate((f) => {
        const end = (root) => {
          const r = document.createRange();
          r.selectNodeContents(root);
          const all = [...r.getClientRects()].filter((x) => x.width);
          const last = all[all.length - 1];
          return [Math.round(last.right), Math.round(last.bottom)];
        };
        return [end(f.querySelector('.vc-text')), end(f.querySelector('.vc-ghost-draft'))];
      });
      assert.deepEqual(layers[0], layers[1], 'words being said start where the draft ends');

      // A button formats the selection and keeps it, and the box keeps the focus.
      await clear();
      await page.keyboard.type('ship it today');
      await box.evaluate((el) => el.setSelectionRange(5, 7));
      await button('Bold').click();
      assert.equal(await value(), 'ship **it** today');
      assert.deepEqual(await selection(), [7, 9]);
      assert.ok(await box.evaluate((el) => document.activeElement === el), 'the box keeps the focus');
      assert.deepEqual(await pressed(), ['Bold']);
      await page.keyboard.press(`${mod}+i`);
      assert.equal(await value(), 'ship ***it*** today');
      assert.deepEqual((await pressed()).sort(), ['Bold', 'Italic']);
      await shot('selected');
      await page.keyboard.press(`${mod}+z`);
      await page.keyboard.press(`${mod}+z`);
      assert.equal(await value(), 'ship it today', 'each press is one step of Undo');
      assert.deepEqual(await selection(), [5, 7], 'and Undo brings the selection back');
      if (process.platform === 'darwin') {
        // Control's own keys still move the caret: ⌃E to the line's end, ⌃B back one.
        await page.keyboard.press('Control+e');
        assert.deepEqual([await value(), ...await selection()], ['ship it today', 13, 13]);
        await page.keyboard.press('Control+b');
        assert.deepEqual([await value(), ...await selection()], ['ship it today', 12, 12]);
      }

      // Pressed at a caret, what is typed next takes the format, and moving out turns it off.
      await clear();
      await page.keyboard.press(`${mod}+b`);
      assert.deepEqual(await pressed(), ['Bold']);
      await page.keyboard.type('now');
      assert.equal(await value(), '**now**');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => !document.querySelector('.vc-format button[aria-pressed="true"]'), null, { timeout: 1000 });

      // A label: the second press ends the bold.
      await clear();
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('Owner: ');
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('Sam');
      assert.equal(await value(), '**Owner:** Sam');
      await page.keyboard.press(`${mod}+z`);
      assert.ok(!(await value()).endsWith('Sam'), 'Undo takes back the words, not a move of the caret');

      // A space typed first in the bold goes in front of it.
      await clear();
      await page.keyboard.type('please');
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type(' check');
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type(' this');
      assert.equal(await value(), 'please **check** this');

      // Bold still on, with a space last: it is sent as bold.
      await clear();
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('sail it today ');
      assert.deepEqual(await pressed(), ['Bold']);
      await page.keyboard.press('Enter');
      const sailed = page.locator('.msg.me .bubble').filter({ hasText: 'sail it today' }).last();
      await sailed.waitFor();
      assert.ok(!(await sailed.innerText()).includes('*'), await sailed.innerText());
      assert.equal(await sailed.locator('strong').innerText(), 'sail it today');

      // Two labels, each left with the arrow keys after its space.
      await clear();
      for (const [label, words] of [['Lead: ', 'Sam, '], ['Due: ', 'Friday']]) {
        await page.keyboard.press(`${mod}+b`);
        await page.keyboard.type(label);
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.type(words);
      }
      await page.keyboard.press('Enter');
      const labels = page.locator('.msg.me .bubble').filter({ hasText: 'Friday' }).last();
      await labels.waitFor();
      assert.deepEqual(await labels.locator('strong').allInnerTexts(), ['Lead:', 'Due:']);
      assert.ok(!(await labels.innerText()).includes('*'), await labels.innerText());

      // Undo of a second press brings back the first with where it ends.
      for (const [words, again] of [['Undone label: ', 'b'], ['undone words ', 'i']]) {
        await clear();
        await page.keyboard.press(`${mod}+b`);
        await page.keyboard.type(words);
        await page.keyboard.press(`${mod}+${again}`);
        await page.keyboard.press(`${mod}+z`);
        await page.keyboard.press('Enter');
        const undone = page.locator('.msg.me .bubble').filter({ hasText: words.trim() }).last();
        await undone.waitFor();
        assert.deepEqual(await undone.locator('strong').allInnerTexts(), [words.trim()]);
        assert.ok(!(await undone.innerText()).includes('*'), await undone.innerText());
      }

      // So does Undo of a deletion.
      await clear();
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('Deleted once ');
      await page.keyboard.press(`${mod}+a`);
      await page.keyboard.press('Backspace');
      await page.keyboard.press(`${mod}+z`);
      await page.keyboard.press('Enter');
      const back = page.locator('.msg.me .bubble').filter({ hasText: 'Deleted once' }).last();
      await back.waitFor();
      assert.deepEqual(await back.locator('strong').allInnerTexts(), ['Deleted once']);
      assert.ok(!(await back.innerText()).includes('*'), await back.innerText());

      // Words typed right after a code block show under it.
      await clear();
      await page.getByRole('button', { name: 'Code block' }).click();
      await page.keyboard.type('npm ci');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('End');
      await page.keyboard.type(' then tell me');
      await page.keyboard.press('Enter');
      const under = page.locator('.msg.me .bubble').filter({ hasText: 'npm ci' }).last();
      await under.waitFor();
      assert.ok((await under.innerText()).includes('then tell me'), await under.innerText());

      // And words typed on its opening line, one Up away, show above it.
      await clear();
      await page.getByRole('button', { name: 'Code block' }).click();
      await page.keyboard.type('npm test');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.type('Run this please:');
      await page.keyboard.press('Enter');
      const above = page.locator('.msg.me .bubble').filter({ hasText: 'npm test' }).last();
      await above.waitFor();
      assert.ok((await above.innerText()).includes('Run this please:'), await above.innerText());

      // Pasted there, they do too.
      await clear();
      await page.getByRole('button', { name: 'Code block' }).click();
      await page.keyboard.type('npm run lint');
      await page.keyboard.press('ArrowUp');
      await page.evaluate(() => {
        const e = new Event('paste', { bubbles: true, cancelable: true });
        const data = { 'text/plain': 'First this\nthen the rest' };
        Object.defineProperty(e, 'clipboardData', { value: { files: [], getData: (type) => data[type] ?? '' } });
        document.activeElement.dispatchEvent(e);
      });
      await page.keyboard.press('Enter');
      const lintMsg = page.locator('.msg.me .bubble').filter({ hasText: 'npm run lint' }).last();
      await lintMsg.waitFor();
      assert.equal(await lintMsg.locator('pre').innerText(), 'npm run lint');
      assert.match(await lintMsg.innerText(), /First this\s+then the rest/);

      // Clearing words takes the marks around them along.
      await clear();
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('scrap');
      for (let n = 0; n < 7; n++) await page.keyboard.press('Backspace');
      await page.keyboard.type('Started over');
      await page.keyboard.press('Enter');
      const over = page.locator('.msg.me .bubble').filter({ hasText: 'Started over' }).last();
      await over.waitFor();
      assert.equal(await over.locator('strong').count(), 0);
      assert.ok(!(await over.innerText()).includes('*'), await over.innerText());

      // A list turned on after a label.
      await clear();
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('Listed: ');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.type('Sam');
      await page.locator('.vc-format button[aria-label^="Bulleted list"]').first().click();
      await page.keyboard.press('Enter');
      const listed = page.locator('.msg.me .bubble').filter({ hasText: 'Listed:' }).last();
      await listed.waitFor();
      assert.deepEqual(await listed.locator('li strong').allInnerTexts(), ['Listed:']);
      assert.ok(!(await listed.innerText()).includes('*'), await listed.innerText());

      // A new item after bold words leaves their marks whole.
      await clear();
      await button('Bulleted list').click();
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('docs');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('site');
      assert.equal(await value(), '- **docs**\n- site');

      // Where ⌘Return sends, a plain Return ends the format too, and goes on with a list.
      const sends = (cmd) => page.evaluate(async (cmd) => (await import('/src/sendKey.ts')).setCmdReturnSends(cmd), cmd);
      await sends(true);
      await clear();
      await page.keyboard.press(`${mod}+b`);
      await page.keyboard.type('Title');
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await page.keyboard.type('- one');
      await page.keyboard.press('Enter');
      await page.keyboard.type('two');
      assert.equal(await value(), '**Title**\n\n- one\n- two');
      await sends(false);

      // Formatting a whole message leaves who it goes to.
      await clear();
      await page.keyboard.type('@app');
      await page.keyboard.press('Enter');
      await page.keyboard.type('please check the build');
      const pills = await box.locator('.vc-mark').count();
      await page.keyboard.press(`${mod}+a`);
      await page.keyboard.press(`${mod}+b`);
      assert.equal(await value(), '@app **please check the build**');
      assert.ok(pills > 0, 'the name is a pill');
      assert.equal(await box.locator('.vc-mark').count(), pills);
      await shot('mention');

      // A code block goes below the name it would hide.
      await clear();
      await page.keyboard.type('@app');
      await page.keyboard.press('Enter');
      await button('Code block').click();
      await page.keyboard.type('npm ci');
      assert.equal(await value(), '@app\n```\nnpm ci\n```');
      await page.getByText('Goes to app').first().waitFor();

      // Words picked back to a name, which takes in no "@": the format starts after it, and Return sends.
      await clear();
      await page.keyboard.type('@app');
      await page.keyboard.press('Enter');
      await page.keyboard.type('ship it');
      await box.evaluate((el) => el.setSelectionRange(1, el.value.length));
      await page.keyboard.press(`${mod}+b`);
      assert.equal(await value(), '@app **ship it**');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('.composer-wrap .vc-text').value);
      await page.locator('.msg.me').last().getByText('ship it').waitFor();

      await clear();
      await button('Code block').click();
      await page.keyboard.type('npm ci');
      assert.equal(await value(), '```\nnpm ci\n```');
      await shot('block');

      // A paste from a web page.
      await clear();
      await box.evaluate((el) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'Release plan\nOwner: Sam\nrun npm test');
        dt.setData('text/html', '<h2>Release plan</h2><p><strong>Owner:</strong> Sam</p><ul><li>run <code>npm test</code></li></ul>');
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      const pasted = '## Release plan\n\n**Owner:** Sam\n\n- run `npm test`';
      assert.equal(await value(), pasted);
      await shot('pasted');
      await page.keyboard.press('Enter');
      const sent = page.locator('.msg, .message, article').filter({ hasText: 'Release plan' }).last();
      await sent.waitFor();
      assert.equal(await sent.locator('strong', { hasText: 'Owner:' }).count(), 1);
      assert.equal(await sent.locator('li', { hasText: 'run npm test' }).count(), 1);
      assert.doesNotMatch(await sent.innerText(), /##|\*\*/);
      assert.equal(await value(), '');
      assert.deepEqual(await pressed(), [], 'nothing is on in the empty box');

      // The narrowest window: every button is inside the box.
      await page.setViewportSize({ width: 760, height: 600 });
      await box.click();
      const inside = await page.locator('.composer-wrap .vc-box').first().evaluate((b) => {
        const r = b.getBoundingClientRect();
        return [...b.querySelectorAll('.vc-format button')].every((x) => x.getBoundingClientRect().right <= r.right);
      });
      assert.ok(inside, 'the format buttons fit the narrow box');
      await shot('narrow');
      assert.deepEqual(errors, []);
      console.log(`${name} ${colorScheme}: ok`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
