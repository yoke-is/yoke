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
  const { x, y, width, height } = await target.boundingBox();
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
} finally {
  await browser.close();
}

if (failures.length) throw new AggregateError(failures, "Selection viewer Chat checks failed");
