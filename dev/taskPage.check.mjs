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

async function checkHeaderButtons(header) {
  const bounds = await header.boundingBox();
  assert.ok(bounds, 'the header is visible');
  const buttons = header.locator('button:visible');
  assert.ok(await buttons.count() > 1, 'the header has multiple controls to fit');
  for (const button of await buttons.all()) {
    const box = await button.boundingBox();
    assert.ok(box.x >= bounds.x - 1 && box.x + box.width <= bounds.x + bounds.width + 1,
      `the ${await button.getAttribute('aria-label') ?? await button.textContent()} button fits the header`);
    const lines = await button.evaluate(element => {
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      const tops = new Set();
      while (text.nextNode()) {
        if (!text.currentNode.textContent.trim()) continue;
        range.selectNodeContents(text.currentNode);
        for (const box of range.getClientRects()) tops.add(Math.round(box.top));
      }
      return tops.size;
    });
    assert.ok(lines <= 1, `a header button wraps to ${lines} lines`);
  }
}

function sameChatBounds(before, after) {
  assert.ok(before && after, 'Chat is visible behind the task');
  for (const edge of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(before[edge] - after[edge]) < 1, `the task overlaid Chat without changing its ${edge}`);
  }
}

// Title, properties, description and discussion each look their own part.
async function checkLayers(drawer, width) {
  await drawer.locator('.discussion-line .text').first().waitFor();
  const seen = await drawer.evaluate(el => {
    const style = selector => getComputedStyle(el.querySelector(selector));
    const box = selector => el.querySelector(selector).getBoundingClientRect();
    const size = selector => parseFloat(style(selector).fontSize);
    const main = box('.task-main'), properties = box('.task-properties');
    const cut = [...el.querySelectorAll('.task-properties *')].filter(node => node.getClientRects().length
      && node.getBoundingClientRect().right > properties.right + 1).map(node => node.className);
    return {
      sizes: { title: size('.task-title'), description: size('.desc'), discussion: size('.discussion-line .text'), properties: size('.task-properties dd') },
      beside: properties.left >= main.right && Math.abs(properties.top - main.top) < 1,
      above: properties.bottom <= main.top,
      tinted: style('.task-properties').backgroundColor !== style('.drawer-head').backgroundColor
        && style('.task-properties').backgroundColor !== getComputedStyle(el).backgroundColor,
      ruled: style('.card-discussion').borderTopWidth,
      quieter: style('.discussion-line .text').color !== style('.desc').color,
      cut,
    };
  });
  assert.deepEqual(seen, {
    sizes: { title: 22, description: 14.5, discussion: 13, properties: 12.5 },
    beside: width === 1440, above: width === 760, tinted: true, ruled: '1px', quieter: true, cut: [],
  }, `the task's parts read apart at ${width}px`);
  // At every width the panel can be dragged to, a person's row keeps room for a name.
  const rooms = await drawer.evaluate(el => {
    const before = el.style.width;
    const found = {};
    for (const wide of [280, 320, 440, 500, 560, 600, 639, 640, 720]) {
      el.style.width = `${wide}px`;
      const row = el.querySelector('.assignee-label .arci-row-value') ?? el.querySelectorAll('.arci-row-value')[1];
      if (el.getBoundingClientRect().width === wide) found[wide] = row.getBoundingClientRect().width;
    }
    el.style.width = before;
    return found;
  });
  assert.equal(Object.keys(rooms).length, 9, `measured ${JSON.stringify(rooms)}`);
  for (const [wide, room] of Object.entries(rooms)) assert.ok(room >= (wide === '280' ? 76 : 88), `a ${wide}px panel leaves ${room}px for a name`);
  console.log('room for a name by panel width:', JSON.stringify(rooms));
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
      assert.equal(await cardRisk.textContent(), 'High', 'the card names the level, as the task panel does');
      assert.match(await cardRisk.getAttribute('title'), /^High risk: Auth, API keys/);
      assert.equal(await drawer.locator('details:not(.task-audit)').count(), 0, 'only the audit log collapses');
      const audit = drawer.locator('details.task-audit');
      assert.equal(await audit.evaluate((d) => d.open), false, 'audit log starts closed');
      assert.equal(await drawer.locator('[data-task-section]').last().getAttribute('data-task-section'), 'audit log');
      await audit.locator('summary').click();
      await audit.locator('.audit-list li').first().waitFor();
      assert.match(await audit.textContent(), /Mic prompt wired behind the Talk button/);
      await audit.locator('.audit-list li').last().scrollIntoViewIfNeeded();
      await shot('audit');
      const risk = drawer.locator('[data-task-section="details"] .risk-pill');
      assert.equal(await risk.textContent(), 'High', 'the Details row names the level beside its Risk label');
      assert.match(await risk.getAttribute('title'), /^High risk: Auth, API keys/);
      const titleBox = await title.boundingBox();
      const row = await drawer.locator('.task-properties:has(> .task-assignee:first-child)').boundingBox();
      const gap = row.y - (titleBox.y + titleBox.height);
      assert.ok(gap >= 0 && gap <= 14, `the properties, assignee first, start ${gap}px under the title`);
      await checkLayers(drawer, width);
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
      const layout = await title.evaluate(element => {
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

    const canvasButton = header.getByRole('button', { name: 'Canvas', exact: true });
    if (check) assert.equal(await canvasButton.getAttribute('aria-pressed'), 'false');
    await canvasButton.click();
    const canvas = page.locator('.canvas-panel');
    const canvasHeader = canvas.locator('.drawer-head');
    await canvasHeader.waitFor();
    await canvas.locator('.excalidraw').waitFor({ timeout: 60000 });
    await shot('canvas');
    if (check) {
      const active = canvasHeader.getByRole('button', { name: 'Canvas', exact: true });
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
