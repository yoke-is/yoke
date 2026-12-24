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
  assert.match(await bar.locator(".screen-video-time").textContent(), /^0:0\d of 3:00$/);
  await page.screenshot({ path: `${out}/selection-video-recording${tag}.png` });

  await bar.getByRole("button", { name: "Stop", exact: true }).click();
  await bar.getByRole("button", { name: "Show in Finder", exact: true }).waitFor();
  assert.match(await bar.textContent(), /Video saved: Yoke-video-\d+\.mp4/);
  await bar.screenshot({ path: `${out}/selection-video-saved${tag}.png` });
  await bar.getByRole("button", { name: "Close", exact: true }).click();
  await bar.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
