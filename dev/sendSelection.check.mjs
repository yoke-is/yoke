// Drags a box over the window and sends it to an agent, in light and dark, Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/sendSelection.check.mjs [screenshot directory]
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright-core";

const output = process.argv[2];
const url = new URL(process.env.YOKE_MOCK_URL);
url.searchParams.set("update", "none");

async function run(engine, name, colorScheme, size, large = false) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: size, colorScheme });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url.href);
    await page.locator("html[data-mock-ready]").waitFor();
    await page.evaluate(() => {
      const card = document.createElement("div");
      card.id = "selected-card";
      card.setAttribute("data-yoke-context", JSON.stringify({ kind: "region", text: "Save is greyed out" }));
      card.style.cssText = "position: fixed; left: 300px; top: 300px; width: 160px; height: 60px; background: #ddd; z-index: 20";
      document.body.append(card);
    });
    await page.mouse.move(304, 304);
    await page.mouse.down();
    await page.mouse.move(450, 350, { steps: 5 });
    await page.mouse.up();
    const viewer = page.getByRole("dialog", { name: "Selection" });
    await viewer.getByRole("button", { name: "Send to agent" }).click();
    // The mock's picture is small; a real one can be as large as the window.
    if (large) await viewer.locator("img").evaluate(async (img, [w, h]) => {
      const c = Object.assign(document.createElement("canvas"), { width: w, height: h });
      c.getContext("2d").fillRect(0, 0, w, h);
      img.src = c.toDataURL("image/png");
      await img.decode();
    }, [size.width, size.height]);
    const panel = viewer.getByRole("group", { name: "Send to agent" });
    const options = await panel.locator("option").allTextContents();
    assert.ok(options.some((o) => o.includes("Codex")) && options.some((o) => o.includes("Claude Code")), options.join(", "));
    const picked = options.find((o) => o.includes("Codex"));
    await panel.locator("select").selectOption({ label: picked });
    await panel.locator("textarea").fill("Why is Save greyed out?");
    for (const control of ["select", "textarea", "button"]) {
      const b = await panel.locator(control).boundingBox();
      assert.ok(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= size.width && b.y + b.height <= size.height, `${control} is off screen: ${JSON.stringify(b)}`);
    }
    if (output) await page.screenshot({ path: `${output}/${name}-panel.png` });
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    const agent = picked.split(" · ")[0];
    await page.waitForFunction((a) => document.querySelector(".viewer-note")?.textContent.startsWith(`Sent to ${a}`), agent);
    if (output) await page.screenshot({ path: `${output}/${name}-sent.png` });
    const sent = await page.evaluate(() => window.__yokeTickets.filter((t) => t.body.includes("Why is Save greyed out?")));
    assert.equal(sent.length, 1);
    assert.ok(sent[0].cook, "it went to an agent, not the Concierge");
    assert.match(sent[0].body, /^\[Sent from a selection in Yoke\]\n/);
    assert.match(sent[0].body, /Save is greyed out/);
    assert.match(sent[0].body, /Attached:\n- \/.*\.png/);
    await page.keyboard.press("Escape");
    // The chat keeps it, with what was selected.
    await page.locator(".msg.me").filter({ hasText: "Why is Save greyed out?" }).filter({ hasText: "Save is greyed out" }).first().waitFor();
    if (output) await page.screenshot({ path: `${output}/${name}-chat.png` });
    assert.deepEqual(errors, []);
    console.log(`${name} passed`);
  } catch (e) {
    throw new Error(`${name}: ${e.message}`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([
  run(chromium, "chromium-light", "light", { width: 1280, height: 860 }),
  run(webkit, "webkit-dark", "dark", { width: 1280, height: 860 }, true),
  run(chromium, "chromium-short", "light", { width: 760, height: 520 }, true),
]);
const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
if (failed.length) throw new AggregateError(failed, failed.map((e) => e.message).join("\n"));
