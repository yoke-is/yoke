// Run with scripts/check-ui.py -- node dev/selectionViewerChat.check.mjs [screenshot directory].
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const output = process.argv[2];
const url = new URL(process.env.YOKE_MOCK_URL);
url.searchParams.set("update", "none");
const browser = await chromium.launch({ headless: true });
const failures = [];

async function check(name, run) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
  try {
    await page.clock.install();
    await page.goto(url.href);
    await page.locator("html[data-mock-ready]").waitFor();
    await run(page);
    console.log(`${name} passed`);
  } catch (error) {
    failures.push(error);
    console.error(`${name}: ${error.message}`);
  } finally {
    await page.close();
  }
}

async function drag(page, target) {
  // Right after load the browser can answer null for an element that is already laid out: ask again.
  let box = await target.boundingBox();
  for (let i = 0; !box && i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50));
    box = await target.boundingBox();
  }
  assert.ok(box, "the drag target has no position after 2 s");
  const { x, y, width, height } = box;
  await page.mouse.move(x + 2, y + 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 2, y + height - 2, { steps: 5 });
  await page.mouse.up();
  const viewer = page.getByRole("dialog", { name: "Selection" });
  await viewer.waitFor();
  return viewer;
}

try {
  await check("Chat on the sidebar logo", async (page) => {
    const viewer = await drag(page, page.getByRole("img", { name: "Yoke", exact: true }));
    await viewer.getByRole("button", { name: "Chat", exact: true }).press("Enter");
    await page.clock.runFor(1700);
    assert.deepEqual(await page.evaluate(() => window.__yokeTickets), [], "an image with no context must send no question");
    assert.equal(await page.locator(".yk-pop").count(), 0);
    assert.equal(await viewer.isVisible(), true);
    assert.equal(await viewer.getByRole("button", { name: "Chat", exact: true }).isDisabled(), true);
    if (output) await page.screenshot({ path: `${output}/selection-without-context.png` });
    await page.evaluate(() => {
      navigator.clipboard.write = async ([item]) => {
        window.copiedSelection = (await item.getType("image/png")).size;
      };
    });
    await viewer.getByRole("button", { name: "Copy", exact: true }).click();
    await page.waitForFunction(() => window.copiedSelection > 0);
    await viewer.getByRole("button", { name: "Download", exact: true }).click();
    await page.waitForFunction(() => window.exported?.some(({ name }) => name === "Yoke selection.png"));
  });

  await check("Chat after resizing the selection viewer", async (page) => {
    await page.evaluate(() => {
      const card = document.createElement("div");
      card.id = "selected-card";
      card.setAttribute("data-yoke-context", JSON.stringify({ kind: "region", text: "Selected card context" }));
      card.style.cssText = "position: fixed; left: 280px; top: 750px; width: 120px; height: 56px; background: #ddd; z-index: 20";
      document.body.append(card);
    });
    const viewer = await drag(page, page.locator("#selected-card"));
    await page.setViewportSize({ width: 760, height: 520 });
    await viewer.getByRole("button", { name: "Chat", exact: true }).click();
    const popover = page.locator(".yk-pop");
    await popover.locator(".vc-text").waitFor();
    for (const control of [popover.locator(".vc-text"), popover.locator(".vc-send")]) {
      const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 760 && box.y + box.height <= 520,
        `Ask control is outside the resized window: ${JSON.stringify(box)}`);
    }
    assert.equal(await page.locator(".yk-box").count(), 0, "a selection outside the window must not dim the whole app");
    await page.waitForFunction(() => window.__yokeTickets.some(({ body }) => body.includes("Tell me about this.")));
    const questions = await page.evaluate(() => window.__yokeTickets.map(({ body }) => body));
    assert.equal(questions.length, 1);
    assert.match(questions[0], /Selected card context/);
    if (output) await page.screenshot({ path: `${output}/ask-after-resize.png` });
  });

  await check("Ask Help beside Chat, and support set apart", async (page) => {
    await page.evaluate(async () => {
      const card = document.createElement("div");
      card.id = "selected-card";
      card.setAttribute("data-yoke-context", JSON.stringify({ kind: "region", text: "Save is greyed out" }));
      card.style.cssText = "position: fixed; left: 280px; top: 300px; width: 120px; height: 56px; background: #ddd; z-index: 20";
      document.body.append(card);
      window.bugs = [];
      (await import("/src/help.ts")).provideBugReport((p, s) => window.bugs.push({ project: p.name, ...s }));
    });
    let viewer = await drag(page, page.locator("#selected-card"));
    const image = viewer.getByRole("group", { name: "Image actions" });
    const support = viewer.getByRole("group", { name: "Support" });
    assert.deepEqual(await support.getByRole("button").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label"))), ["Get support"]);
    for (const width of [1024, 360]) {
      await page.setViewportSize({ width, height: 700 });
      const [a, b] = [await image.boundingBox(), await support.boundingBox()];
      assert.ok(b.x >= a.x + a.width + 4 || b.y >= a.y + a.height + 4, `the two boxes touch at ${width}px`);
      assert.ok(a.x >= 0 && b.x >= 0 && b.x + b.width <= width && b.y + b.height <= 700, `a box is off screen at ${width}px`);
      if (output) await page.screenshot({ path: `${output}/ask-help-and-support-${width}.png` });
    }
    await page.setViewportSize({ width: 1024, height: 900 });
    await viewer.getByRole("button", { name: "Sketch" }).click();
    await viewer.locator(".viewer-annotation").waitFor();
    assert.equal(await support.isVisible(), false, "Get support stays while annotating");
    await page.keyboard.press("Escape");
    await support.waitFor();
    // By keyboard alone: Close, the six image actions and the Camera choice, then Ask Help.
    await viewer.getByRole("button", { name: "Close image" }).focus();
    for (let i = 0; i < 8; i++) await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Ask Help");
    await page.keyboard.press("Enter");
    const ask = page.getByRole("dialog", { name: "Ask Help about the selection" });
    await ask.locator(".vc-text").waitFor();
    await page.clock.runFor(1700);
    await page.waitForFunction(() => window.__yokeTickets.length > 0);
    const tickets = await page.evaluate(() => window.__yokeTickets.map(({ body }) => body));
    assert.equal(tickets.length, 1);
    assert.match(tickets[0], /@help Tell me about this\./);
    assert.match(tickets[0], /Save is greyed out/);
    if (output) await page.screenshot({ path: `${output}/ask-help.png` });
    await ask.getByRole("button", { name: "Close" }).click();
    viewer = await drag(page, page.locator("#selected-card"));
    await viewer.getByRole("button", { name: "Get support" }).dblclick();
    const bugs = await page.evaluate(() => window.bugs);
    assert.equal(bugs.length, 1, "one press, one report");
    assert.match(bugs[0].context, /Save is greyed out/);
    assert.match(bugs[0].picture, /^data:image\/png;base64,/);
  });
} finally {
  await browser.close();
}

if (failures.length) throw new AggregateError(failures, "Selection viewer Chat checks failed");
