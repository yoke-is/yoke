// Headless task-window check, including a long title, Canvas, and resizing over Chat.
//   python3 scripts/check-ui.py [--base origin/main] -- node dev/taskPage.check.mjs OUT_DIR
// The run against the base (SHOT_TAG=before) captures the old layout.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const out = process.argv[2] ?? '.';
const tag = process.env.SHOT_TAG ? `${process.env.SHOT_TAG}-` : '';
const check = process.env.SHOT_TAG !== 'before';
const longTitle = 'Ask for microphone access on first use and explain how to change the permission if recording is blocked';
await mkdir(out, { recursive: true });

// Opening or renaming a task draws its panel's top anew a few times, and a measure can land on what was
// just taken off the page. `measure` answers nothing for that, and is asked again of what replaced it.
async function measured(locator, measure) {
  for (;;) {
    const found = await locator.evaluate(measure);
    if (found) return found;
  }
}

async function checkHeaderButtons(header) {
  const { visible, buttons } = await measured(header, element => {
    if (!element.isConnected) return null;
    const bounds = element.getBoundingClientRect();
    const shown = (e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility === 'visible';
    return { visible: shown(element), buttons: [...element.querySelectorAll('button')].filter(shown).map(button => {
      const box = button.getBoundingClientRect();
      const text = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      const tops = new Set();
      while (text.nextNode()) {
        if (!text.currentNode.textContent.trim()) continue;
        range.selectNodeContents(text.currentNode);
        for (const box of range.getClientRects()) tops.add(Math.round(box.top));
      }
      return { name: button.getAttribute('aria-label') ?? button.textContent, lines: tops.size,
        fits: box.x >= bounds.x - 1 && box.right <= bounds.right + 1 };
    }) };
  });
  assert.ok(visible, 'the header is visible');
  assert.ok(buttons.length > 1, 'the header has multiple controls to fit');
  for (const { name, fits, lines } of buttons) {
    assert.ok(fits, `the ${name} button fits the header`);
    assert.ok(lines <= 1, `a header button wraps to ${lines} lines`);
  }
}

function sameChatBounds(before, after) {
  assert.ok(before && after, 'Chat is visible behind the task');
  for (const edge of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(before[edge] - after[edge]) < 1, `the task overlaid Chat without changing its ${edge}`);
  }
}

// A wide panel's title, description, properties and chat each look their own part, with nothing cut off.
async function checkLayers(drawer) {
  const seen = await drawer.evaluate((el) => {
    const q = (s) => el.querySelector(s), box = (s) => q(s).getBoundingClientRect(), css = (s) => getComputedStyle(q(s));
    const side = box('.task-side'), desc = box('.desc');
    return {
      sizes: ['.task-title', '.desc', '.task-side .task-prop'].map((s) => css(s).fontSize),
      names: [...el.querySelectorAll('.task-side .task-prop')].map((n) => getComputedStyle(n, '::before').content),
      first: q('.task-side').firstElementChild.className,
      beside: side.left >= desc.right && Math.abs(side.top - desc.top) < 1,
      tinted: css('.task-side').backgroundColor !== getComputedStyle(el).backgroundColor,
      chatBelow: box('.task-chat').top >= box('.task-meta').bottom && box('.task-chat').width === el.clientWidth,
      cut: [...el.querySelectorAll('.task-side *')].filter((n) => n.getClientRects().length && n.getBoundingClientRect().right > side.right + 1).map((n) => n.className),
    };
  });
  assert.deepEqual(seen, {
    sizes: ['22px', '14.5px', '12.5px'], names: ['"Priority"', '"Risk"'], first: 'task-state',
    beside: true, tinted: true, chatBelow: true, cut: [],
  });
  // As the panel is dragged, the properties change place at one width, and a name always has room.
  const at = await drawer.evaluate(async (el) => {
    const before = el.style.width, found = {};
    for (const wide of [440, 620, 621, 720, 1000]) {
      el.style.width = `${wide}px`;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const row = el.querySelector('.assignee-label .arci-row-value').getBoundingClientRect();
      found[wide] = [el.querySelector('.task-state').parentElement.className, row.width >= 88];
    }
    el.style.width = before;
    return found;
  });
  assert.deepEqual(at, { 440: ['task-top', true], 620: ['task-top', true], 621: ['task-side', true], 720: ['task-side', true], 1000: ['task-side', true] });
}

async function checkNarrowTaskHeader(browser) {
  const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
  try {
    const task = {
      id: 'yoke-343hi.123456.789012', title: 'Review the draft task window',
      status: 'open', issue_type: 'task', priority: 1, labels: ['size:S'],
    };
    await page.addInitScript(() => localStorage.setItem('yoke.task-panel-width.main', '280'));
    await page.route('**/dev/beads.local.json*', route => route.fulfill({ json: [task] }));
    await page.goto(`${process.env.YOKE_MOCK_URL}?update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    await page.getByRole('button', { name: task.title, exact: true }).click();
    const drawer = page.locator('.drawer');
    const header = drawer.locator('.drawer-head');
    const id = header.getByText('task-343hi.123456.789012', { exact: true });
    await id.waitFor();
    const drawerWidth = (await drawer.boundingBox()).width;
    if (check) assert.equal(drawerWidth, 280, 'the drawer is 280 pixels wide');
    else if (drawerWidth !== 280) console.warn(`before picture: the drawer is ${drawerWidth}px wide, not 280`);
    await drawer.screenshot({ path: `${out}/${tag}task-panel-280.png` });
    // The run against the base stops here, so the comparison has a 280 px before picture.
    if (!check) return;
    assert.equal(await header.getByRole('button', { name: 'Secret link', exact: true }).count(), 1,
      'the narrow header includes the Secret link action');
    const layout = await id.evaluate(element => {
      const style = getComputedStyle(element);
      return {
        oneLine: element.getBoundingClientRect().height <= parseFloat(style.lineHeight) + 1,
        clips: element.scrollWidth > element.clientWidth,
        ellipsis: style.textOverflow === 'ellipsis',
      };
    });
    assert.deepEqual(layout, { oneLine: true, clips: true, ellipsis: true }, 'the long task ID truncates on one line');
    await checkHeaderButtons(header);
    assert.match(await header.locator('.pill-open').getAttribute('aria-label'), /^task-343hi\.123456\.789012 ·/);
    const title = header.locator('.title-edit');
    const { readable, firstWord } = await title.evaluate(element => {
      const style = getComputedStyle(element);
      const canvas = document.createElement('canvas').getContext('2d');
      canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      // Leave room for the title's 12 px fade beyond the fully readable text.
      return {
        readable: Math.max(0, element.clientWidth - padding - 12),
        firstWord: canvas.measureText(element.value.split(' ')[0]).width,
      };
    });
    assert.ok(readable >= firstWord, `the first word of the title needs ${firstWord.toFixed(1)}px before the fade, but has ${readable}px`);
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
try {
  await checkNarrowTaskHeader(browser);
  if (check) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.goto(`${process.env.YOKE_MOCK_URL}?mode=guest&access=collaborator&signedin=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
    await page.evaluate(async () => {
      const { state } = await import('/src/app.ts');
      const { openChatTask } = await import('/src/components/chatTaskPanel.ts');
      openChatTask(state.selected, 'yoke-7k2.4', null);
    });
    const drawer = page.locator('.compact-guest .task-panel .drawer');
    await drawer.getByRole('heading', { name: 'Detect when speech starts and stops' }).waitFor();
    const box = await drawer.boundingBox();
    const toolbar = await page.locator('.app-bar').boundingBox();
    assert.ok(box && toolbar);
    assert.equal(box.y, toolbar.y + toolbar.height, 'the compact task starts directly below the toolbar');
    assert.equal(box.width, 390, 'the compact task fills the guest view');
    await checkHeaderButtons(drawer.locator('.drawer-head'));
    await page.screenshot({ path: `${out}/${tag}guest-task-390.png` });
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('textbox', { name: 'Message', exact: true }).waitFor();
    await page.close();
  }
  for (const width of [760, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${process.env.YOKE_MOCK_URL}?media=1&update=none`);
    await page.locator('html[data-mock-ready]').waitFor({ state: 'attached' });
    await page.locator('.view-toggle button[aria-label^="Build"]').click();
    const card = page.locator('.board-view .card', { hasText: 'Ask for microphone access' });
    await card.waitFor();
    const shot = name => page.screenshot({ path: `${out}/${tag}${name}-${width}.png` });
    await shot('board');
    await card.locator('button.t').click();
    const drawer = page.locator('.drawer');
    const header = drawer.locator('.drawer-head');
    const title = drawer.locator('.title-edit');
    await title.waitFor();
    await shot('task');
    if (check) {
      assert.equal(await header.getByRole('tab', { name: 'Details', exact: true }).count(), 0, 'there is no Details tab');
      await checkHeaderButtons(header);
      const cardRisk = card.locator('.risk-pill');
      assert.equal(await cardRisk.textContent(), 'High · Asks first', 'the card names the level, as the task panel does');
      assert.match(await cardRisk.getAttribute('title'), /^High risk: Auth, API keys/);
      assert.equal(await drawer.locator('details:not(.task-audit)').count(), 0, 'only the audit log collapses');
      const audit = drawer.locator('details.task-audit');
      assert.equal(await audit.evaluate((d) => d.open), false, 'audit log starts closed');
      assert.deepEqual((await drawer.locator('[data-task-section]').evaluateAll((all) => all.map((n) => n.dataset.taskSection))).slice(-2), ['audit log', 'discussion']);
      await audit.locator('summary').click();
      await audit.locator('.audit-list li').first().waitFor();
      assert.match(await audit.textContent(), /Mic prompt wired behind the Talk button/);
      await audit.locator('.audit-list li').last().scrollIntoViewIfNeeded();
      await shot('audit');
      const risk = drawer.locator('.task-labels .risk-pill');
      assert.equal(await risk.textContent(), 'High · Asks first', 'the panel names the level');
      assert.match(await risk.getAttribute('title'), /^High risk: Auth, API keys/);
      await drawer.locator('.task-scroll').evaluate((el) => { el.scrollTop = 0; });
      // Under the title, or the status row a narrow panel keeps there: Details and Chat, then what the task is about.
      const wide = width === 1440;
      const [titleBox, state, places, about] = await measured(drawer, (el) => el.isConnected && ['.title-edit', '.task-state', '.task-places', '.task-meta > :first-child'].map((part) => {
        const box = el.querySelector(part)?.getBoundingClientRect();
        return box?.height ? { y: box.y, height: box.height } : null;
      }));
      // Details and Chat are left out where both fit.
      const down = [[titleBox, 'the title'], ...(wide ? [] : [[state, 'the status row']]), ...(places ? [[places, 'Details and Chat']] : []), [about, 'what the task is about']];
      for (const [i, [below, what]] of down.slice(1).entries()) {
        const above = down[i][0];
        const gap = below.y - (above.y + above.height);
        assert.ok(gap >= 0 && gap <= 22, `${what} is ${gap}px under what is above it`);
      }
      if (wide) await checkLayers(drawer);
    }

    await title.fill(longTitle);
    await title.press('Enter');
    await page.waitForFunction(value => {
      const input = document.querySelector('.drawer .title-edit');
      return input?.value === value && document.activeElement !== input;
    }, longTitle);
    // A rename redraws the panel twice in quick succession; the field can be swapped between the wait and the scroll.
    for (let attempt = 0; ; attempt++) {
      try {
        await title.scrollIntoViewIfNeeded();
        break;
      } catch (error) {
        if (attempt >= 3 || !/not attached/.test(error.message)) throw error;
      }
    }
    if (check) {
      const layout = await measured(title, element => {
        if (!element.isConnected) return null;
        const style = getComputedStyle(element);
        const line = parseFloat(style.lineHeight);
        const verticalInsets = [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth]
          .reduce((total, size) => total + parseFloat(size), 0);
        const canvas = document.createElement('canvas').getContext('2d');
        canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        let fade = false;
        for (let candidate = element; candidate && !candidate.classList.contains('drawer-head'); candidate = candidate.parentElement) {
          const css = getComputedStyle(candidate);
          const overlay = getComputedStyle(candidate, '::after');
          if ([css.maskImage, css.webkitMaskImage, overlay.backgroundImage].some(value => value?.includes('linear-gradient'))) fade = true;
        }
        return { oneLine: element.offsetHeight <= line + verticalInsets + 2,
          long: canvas.measureText(element.value).width > element.clientWidth, fade };
      });
      assert.deepEqual(layout, { oneLine: true, long: true, fade: true }, 'the long title stays on one line and fades at the edge');
      await checkHeaderButtons(header);
    }
    await shot('task-long');

    const canvasButton = header.getByRole('button', { name: 'Sketch', exact: true });
    if (check) assert.equal(await canvasButton.getAttribute('aria-pressed'), 'false');
    await canvasButton.click();
    const canvas = page.locator('.canvas-panel');
    const canvasHeader = canvas.locator('.drawer-head');
    await canvasHeader.waitFor();
    await canvas.locator('.excalidraw').waitFor({ timeout: 60000 });
    await shot('canvas');
    if (check) {
      const active = canvasHeader.getByRole('button', { name: 'Sketch', exact: true });
      assert.equal(await active.getAttribute('aria-pressed'), 'true', 'Canvas is highlighted while open');
      assert.equal(await canvasHeader.getByRole('tab', { name: 'Details', exact: true }).count(), 0);
      await checkHeaderButtons(canvasHeader);
      await canvas.locator('.excalidraw').press('Escape');
      assert.equal(await active.getAttribute('aria-pressed'), 'true', 'Escape in the editor keeps Canvas open');
      await active.click();
      await canvas.waitFor({ state: 'hidden' });
      await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    } else {
      await canvas.getByRole('button', { name: 'Close', exact: true }).click();
      await canvas.waitFor({ state: 'hidden' });
    }

    await page.locator('.view-toggle button[aria-label="Discuss"]').click();
    const chat = page.locator('main.chat');
    const taskPill = chat.locator('.bead-pill[data-bead-id="yoke-7k2.4"] .pill-open').first();
    await taskPill.waitFor();
    const chatBefore = await chat.boundingBox();
    await taskPill.click();
    await title.waitFor();
    await shot('chat-task');
    if (check) {
      sameChatBounds(chatBefore, await chat.boundingBox());
      assert.equal(await title.inputValue(), 'Detect when speech starts and stops');
      await drawer.getByRole('button', { name: /^Priority .*change$/ }).click();
      const menu = page.locator('.task-panel .prio-menu');
      const selected = menu.locator('button[aria-checked="true"]');
      await selected.waitFor();
      assert.ok(await selected.evaluate(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }), 'the overlay priority menu accepts clicks');
      await selected.click();
      await menu.waitFor({ state: 'hidden' });
      const resize = drawer.getByRole('separator', { name: 'Resize the task panel' });
      const initial = await drawer.boundingBox();
      const edge = await resize.boundingBox();
      assert.ok(initial && edge, 'the open task has a visible resize handle');
      const x = edge.x + edge.width / 2;
      const y = edge.y + edge.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(width - 1, y, { steps: 8 });
      await page.mouse.up();
      const minimum = Number(await resize.getAttribute('aria-valuemin'));
      const resized = await drawer.boundingBox();
      assert.ok(minimum > 0 && Math.abs(resized.width - minimum) <= 2 && resized.width < initial.width,
        `task width changed from ${initial.width}px to the ${minimum}px minimum (measured ${resized.width}px)`);
      sameChatBounds(chatBefore, await chat.boundingBox());
      await checkHeaderButtons(header);
      await shot('chat-task-min');
      assert.deepEqual(errors, []);
    }
    await page.close();
  }
  console.log(check ? 'task page: OK' : 'task page: pictures taken');
} finally {
  await browser.close();
}
