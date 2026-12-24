// python3 scripts/check-ui.py -- node dev/selectionVideo.check.mjs OUT_DIR
// A dragged selection's Video button closes the viewer and records that area: a bar with the
// time and Stop shows while it records, and Stop ends it with the saved file and Show in Finder.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : "";
mkdirSync(out, { recursive: true });
const url = new URL(process.env.YOKE_MOCK_URL);
url.searchParams.set("update", "none");
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const target = page.getByRole("img", { name: "Yoke", exact: true });
  const { x, y, width, height } = await target.boundingBox();
  await page.mouse.move(x + 2, y + 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 2, y + height - 2, { steps: 5 });
  await page.mouse.up();
  const viewer = page.getByRole("dialog", { name: "Selection" });
  await viewer.waitFor();
  const video = viewer.getByRole("button", { name: "Video", exact: true });
  await video.waitFor();
  await viewer.screenshot({ path: `${out}/selection-video-button${tag}.png` });

  await video.click();
  await viewer.waitFor({ state: "detached" });
  const bar = page.locator(".screen-video-bar");
  await bar.getByRole("button", { name: "Stop", exact: true }).waitFor();
  assert.match(await bar.textContent(), /Recording Yoke in the area you selected, with the microphone/);
  // No camera in this browser: the bar says so and the bubble isn't left in the video.
  await bar.getByText("Yoke couldn't use the camera.", { exact: false }).waitFor();
  assert.equal(await page.locator(".camera-bubble").count(), 0);
  assert.match(await bar.locator(".screen-video-time").textContent(), /^0:0\d of 3:00$/);
  await page.screenshot({ path: `${out}/selection-video-recording${tag}.png` });

  await bar.getByRole("button", { name: "Stop", exact: true }).click();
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
  assert.deepEqual(errors, []);
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
