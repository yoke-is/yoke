// python3 scripts/check-ui.py -- node dev/selectionVideo.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
// A dragged selection's Video button closes the viewer and records that area: a bar with the
// time and Stop shows while it records, and Stop ends it with the saved file and Show in Finder.
// While it records a line surrounds the area, outside it, since what is inside is in the video.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : "";
mkdirSync(out, { recursive: true });
const url = new URL(process.env.YOKE_MOCK_URL);
url.searchParams.set("update", "none");
const browser = await (process.env.ENGINE === "webkit" ? webkit : chromium).launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.recorded = [];
    window.positionReads = 0;
    // No camera here: headless WebKit would leave the request unanswered.
    MediaDevices.prototype.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); };
    let internals;
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set(v) {
        internals = v;
        v.metadata = { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } };
        let invoke = v.invoke;
        Object.defineProperty(v, "invoke", {
          configurable: true,
          get: () => (cmd, args, ...rest) => {
            if (cmd === "screen_video_start") window.recorded.push(args.rect);
            // The browser mock has no desktop window; keep its page at the recorder's origin.
            if (cmd === "plugin:window|inner_position") { window.positionReads++; return { x: 0, y: 0 }; }
            if (cmd === "plugin:window|scale_factor") return 1;
            return invoke(cmd, args, ...rest);
          },
          set: (next) => { invoke = next; },
        });
      },
    });
  });
  const outline = page.locator(".recording-outline");
  // The line is 2 px wide and starts 1 px clear of what the Mac is told to record.
  const surrounds = async () => {
    const rect = await page.evaluate(() => window.recorded.at(-1));
    assert(rect, "the recording's area was seen");
    // Resizing can hide the line between separate visibility and geometry reads.
    const box = await (await page.waitForFunction(() => {
      const line = document.querySelector(".recording-outline");
      const rect = line?.getBoundingClientRect();
      return rect?.width && rect.height ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
    })).jsonValue();
    const near = (a, b, what) => assert(Math.abs(a - b) < 0.1, `${what}: ${a}, not ${b}`);
    near(box.x, rect.left - 3, "left");
    near(box.y, rect.top - 3, "top");
    near(box.x + box.width, rect.right + 3, "right");
    near(box.y + box.height, rect.bottom + 3, "bottom");
    assert.deepEqual(await outline.evaluate((el) => {
      const s = getComputedStyle(el);
      return [s.borderTopWidth, s.borderLeftWidth, s.backgroundColor, s.boxShadow, s.pointerEvents];
    }), ["2px", "2px", "rgba(0, 0, 0, 0)", "none", "none"]);
    return box;
  };
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const target = page.locator("nav.side .side-home img");
  await target.waitFor();
  const { x, y, width, height } = await target.boundingBox();
  await page.mouse.move(x + 2, y + 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 2, y + height - 2, { steps: 5 });
  await page.mouse.up();
  const viewer = page.getByRole("dialog", { name: "Selection" });
  await viewer.waitFor();
  const video = viewer.getByRole("button", { name: "Video", exact: true });
  await video.waitFor();
  await viewer.getByRole("button", { name: "Sketch", exact: true }).waitFor({ timeout: 2000 });
  const look = await video.evaluate((b) => {
    const svg = b.querySelector("svg"), dot = svg.querySelector("circle"), box = svg.getBoundingClientRect();
    return { width: box.width, height: box.height, dot: dot && getComputedStyle(dot).fill };
  });
  assert.deepEqual(look, { width: 20, height: 16, dot: "rgb(217, 45, 32)" }, "a red dot in a wider screen");
  await viewer.screenshot({ path: `${out}/selection-video-button${tag}.png` });

  await video.click();
  await viewer.waitFor({ state: "detached" });
  const bar = page.locator(".screen-video-bar");
  await bar.getByRole("button", { name: "Stop", exact: true }).waitFor();
  assert.match(await bar.textContent(), /Recording Yoke in the area you selected, with the microphone/);
  // No camera in this browser: the bar says so and the bubble isn't left in the video.
  await bar.getByText("Yoke couldn't use the camera.", { exact: false }).waitFor();
  assert.equal(await page.locator(".camera-bubble").count(), 0);
  assert.match(await bar.locator(".screen-video-time").textContent(), /^0:0\d of 10:00$/);
  await surrounds();
  await page.screenshot({ path: `${out}/selection-video-recording${tag}.png` });

  await bar.getByRole("button", { name: "Stop", exact: true }).click();
  await outline.waitFor({ state: "detached" });
  const saved = page.getByRole("dialog", { name: "Saved video", exact: true });
  await saved.waitFor();
  await saved.getByRole("button", { name: "Show in Finder", exact: true }).waitFor();
  await page.waitForFunction(() => { const video = document.querySelector(".saved-video-dialog video"); return video && video.readyState >= 1 && video.duration > 0; });
  await saved.locator("video").evaluate((video) => video.play());
  await page.waitForFunction(() => document.querySelector(".saved-video-dialog video").currentTime > 0);
  await saved.locator("video").evaluate((video) => video.pause());
  assert.match(await saved.textContent(), /Video saved: Yoke-video-\d+\.mp4/);
  await saved.screenshot({ path: `${out}/selection-video-saved${tag}.png` });
  await saved.getByLabel("Caption", { exact: true }).fill("A walkthrough for the team");
  await saved.getByRole("button", { name: "Copy", exact: true }).click();
  await saved.getByRole("status").filter({ hasText: "Video and caption copied." }).waitFor();
  await saved.getByRole("button", { name: "Show in Finder", exact: true }).click();
  await saved.getByRole("button", { name: "Share", exact: true }).click();
  await saved.getByRole("button", { name: "Open X", exact: true }).click();
  await saved.getByRole("status").filter({ hasText: "finish your post in X" }).waitFor();
  await saved.getByRole("button", { name: "Share via macOS", exact: true }).click();
  await saved.getByRole("status").filter({ hasText: "Choose an app" }).waitFor();
  await page.setViewportSize({ width: 360, height: 640 });
  assert.ok(await saved.evaluate((d) => d.scrollWidth <= d.clientWidth), "saved video fits a narrow window");
  await saved.getByRole("button", { name: "Share via macOS", exact: true }).scrollIntoViewIfNeeded();
  await saved.screenshot({ path: `${out}/selection-video-narrow${tag}.png` });
  await saved.getByRole("button", { name: "Close", exact: true }).click();
  await saved.waitFor({ state: "detached" });

  await page.setViewportSize({ width: 1024, height: 900 });
  // Part of the window, then all of it: every side of the line stays in view, in both themes.
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    for (const [name, rect] of [["part", { left: 300, top: 120, right: 900, bottom: 620 }], ["whole", { left: 0, top: 0, right: 1024, bottom: 900 }]]) {
      await page.evaluate(async (rect) => {
        const { startSelectionVideo } = await import("/src/components/selectionVideo.ts");
        await startSelectionVideo((cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args), rect, () => {});
      }, rect);
      const box = await surrounds();
      assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1024 && box.y + box.height <= 900, `${name}: all in view`);
      await page.screenshot({ path: `${out}/selection-video-${name}-${colorScheme}${tag}.png` });
      // An image opened while recording shades the app, not the line.
      const shaded = await (await page.waitForFunction(() => {
        const line = document.querySelector(".recording-outline");
        if (!line || line.hidden || !line.getBoundingClientRect().width) return null;
        const scrim = document.body.appendChild(Object.assign(document.createElement("div"), { className: "image-scrim" }));
        line.style.pointerEvents = "auto";
        const { left, top, height } = line.getBoundingClientRect();
        const hit = document.elementFromPoint(left + 1, top + height / 2);
        line.style.pointerEvents = "";
        scrim.remove();
        return { covered: hit !== line, hit: hit?.tagName, className: hit?.className };
      })).jsonValue();
      assert.equal(shaded.covered, false, `${name}: the line stays over an opened image (${JSON.stringify(shaded)})`);
      await bar.getByRole("button", { name: "Stop", exact: true }).click();
      await outline.waitFor({ state: "detached" });
      await saved.waitFor();
      await saved.getByRole("button", { name: "Close", exact: true }).click();
      await saved.waitFor({ state: "detached" });
    }
  }
  assert.ok(await page.evaluate(() => window.positionReads > 0), "the outline read the stand-in window position");
  assert.deepEqual(errors, []);
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
