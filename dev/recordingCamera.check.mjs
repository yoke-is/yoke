// python3 scripts/check-ui.py -- node dev/recordingCamera.check.mjs OUT_DIR
// The camera bubble in a screen video, with Chromium's fake camera: Video shows it in the dragged
// area, Camera in the bar turns it off and on, and it goes when the recording ends. The browser
// films its own page meanwhile, standing in for the Mac's recorder, and that clip is played back
// with the bubble in it at 160 and 288 px.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const url = new URL(process.env.YOKE_MOCK_URL);
url.searchParams.set("update", "none");
const size = { width: 1024, height: 768 };
const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
try {
  const context = await browser.newContext({ viewport: size, recordVideo: { dir: out, size }, permissions: ["camera"] });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  // Keep each camera's track, to ask it whether it is still on.
  await page.evaluate(() => {
    window.tracks = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => { const s = await real(c); window.tracks.push(...s.getTracks()); return s; };
  });
  const live = () => page.evaluate(() => window.tracks.map((t) => t.readyState));

  // The middle of the chat, down to near the bottom of the window.
  const area = { left: 420, top: 180, right: 800, bottom: 640 };
  await page.mouse.move(area.left, area.top);
  await page.mouse.down();
  await page.mouse.move(area.right, area.bottom, { steps: 6 });
  await page.mouse.up();
  const viewer = page.getByRole("dialog", { name: "Selection" });
  const choice = viewer.getByRole("checkbox", { name: "Camera", exact: true });
  await choice.waitFor();
  assert.equal(await choice.isChecked(), true);
  await viewer.screenshot({ path: `${out}/camera-choice.png` });
  await viewer.getByRole("button", { name: "Video", exact: true }).click();

  const bar = page.locator(".screen-video-bar");
  const bubble = page.locator(".camera-bubble");
  await bar.getByRole("button", { name: "Stop", exact: true }).waitFor();
  const playing = () => page.waitForFunction(() => document.querySelector(".camera-bubble-video")?.videoWidth > 0);
  const box = () => bubble.evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, bottom: r.bottom, size: r.width }; });
  await playing();
  await page.mouse.move(5, 5);
  const corner = { left: area.left + 16, bottom: area.bottom - 16 };
  assert.deepEqual(await box(), { ...corner, size: 160 });
  const covered = await bar.evaluate((el) => { const b = el.getBoundingClientRect(), c = document.querySelector(".camera-bubble").getBoundingClientRect(); return b.top < c.bottom && c.top < b.bottom && b.left < c.right && c.left < b.right; });
  assert.equal(covered, false, "the bar is off the bubble");
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/recording.png` });

  // What the person opens while recording goes under the bubble, not over it.
  await page.keyboard.press("Meta+k");
  await page.locator(".command-scrim").waitFor();
  const onTop = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".camera-bubble"), { x: corner.left + 80, y: corner.bottom - 80 });
  assert.equal(onTop, true, "the bubble stays over the command palette");
  const stopOnTop = await bar.getByRole("button", { name: "Stop", exact: true }).evaluate((el) => {
    const r = el.getBoundingClientRect(), bubble = document.querySelector(".camera-bubble"), was = bubble.style.cssText;
    // The bubble as it could end up after the window moved: right over Stop.
    Object.assign(bubble.style, { left: `${r.left - 40}px`, top: `${r.top - 40}px` });
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
    bubble.style.cssText = was;
    return hit;
  });
  assert.equal(stopOnTop, true, "Stop stays over the bubble and the command palette");
  await page.keyboard.press("Escape");
  await page.locator(".command-scrim").waitFor({ state: "detached" });

  const camera = bar.getByRole("checkbox", { name: "Camera", exact: true });
  await camera.uncheck();
  assert.equal(await bubble.count(), 0);
  assert.deepEqual(await live(), ["ended"]);
  await camera.check();
  await playing();
  // The icon beside Camera does the same, and the two agree.
  const press = bar.getByRole("button", { name: "Camera bubble", exact: true });
  const agree = async (on) => {
    assert.equal(await press.getAttribute("aria-pressed"), String(on));
    assert.equal(await camera.isChecked(), on);
    assert.equal(await bubble.count(), on ? 1 : 0);
  };
  await agree(true);
  await bar.screenshot({ path: `${out}/bar-camera-on.png` });
  await press.click();
  await agree(false);
  await bar.screenshot({ path: `${out}/bar-camera-off.png` });
  assert.deepEqual(await live(), ["ended", "ended"]);
  await press.click();
  await playing();
  await agree(true);
  const handle = page.locator("button.camera-bubble-resize");
  // Dragging the bubble's corner resizes it and takes no picture, and neither does a drag on the area's line.
  const noPicture = async (from, to, name) => {
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move(...to, { steps: 6 });
    await page.screenshot({ path: `${out}/${name}${process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : ""}.png` });
    const boxes = await page.locator(".yk-box").count();
    await page.mouse.up();
    assert.equal(boxes, 0, `${name}: no box to take a picture`);
    await page.waitForTimeout(300);
    assert.equal(await viewer.count(), 0, `${name}: no picture opened`);
  };
  const grip = await handle.boundingBox();
  const at = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  await noPicture(at, [at[0] + 50, at[1] - 50], "resize-camera");
  assert.deepEqual(await box(), { ...corner, size: 210 });
  await noPicture([area.right + 2, area.top + 150], [area.right + 90, area.top + 230], "drag-area-line");
  await page.evaluate(() => localStorage.setItem("yoke.cameraBubble", '{"size":160,"on":true}'));
  await press.click();
  await press.click();
  await playing();
  await handle.focus();
  for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowUp");
  await handle.blur();
  assert.deepEqual(await box(), { ...corner, size: 288 });
  await page.waitForTimeout(1500);

  // Stop turns the button off at once: read in the same step, before the file is saved.
  const locked = await bar.evaluate((el) => {
    el.querySelector(".screen-video-stop").click();
    return el.querySelector(".camera-press").disabled;
  });
  assert.equal(locked, true, "the camera button is off once Stop is pressed");
  await bar.getByText("Video saved").waitFor();
  assert.equal(await bubble.count(), 0);
  assert.deepEqual(await live(), ["ended", "ended", "ended", "ended"], "every camera is off once the recording ended");
  assert.deepEqual(errors, []);
  const clip = page.video();
  await context.close();

  // Play the clip back and look for the camera's picture inside the circle at each size.
  const player = await browser.newPage({ viewport: size });
  await player.setContent('<body style="margin:0"><video muted></video>');
  await player.evaluate(async (src) => {
    const v = document.querySelector("video");
    v.src = src;
    await new Promise((r) => (v.onloadeddata = r));
  }, `data:video/webm;base64,${readFileSync(await clip.path()).toString("base64")}`);
  for (const px of [160, 288]) {
    // The film's clock isn't the page's, so look through it for a frame with the bubble this size.
    const found = await player.evaluate(async ({ x, y, px }) => {
      const v = document.querySelector("video");
      const c = document.createElement("canvas");
      [c.width, c.height] = [v.videoWidth, v.videoHeight];
      const g = c.getContext("2d", { willReadFrequently: true });
      // Chromium's fake camera is a green picture; the page behind the bubble is white.
      const green = (dx) => { const [r, gr, b] = g.getImageData(x + dx, y - px / 2, 1, 1).data; return gr > r + 40 && gr > b + 40; };
      // A film from the browser says its length is unknown until it is played to its end.
      v.currentTime = 1e6;
      await new Promise((r) => (v.onseeked = r));
      const end = v.currentTime;
      for (let at = 0; at < end; at += 0.2) {
        v.currentTime = at;
        await new Promise((r) => (v.onseeked = r));
        g.drawImage(v, 0, 0);
        if (green(px - 6) && !green(px + 6)) return true;
      }
      return false;
    }, { x: corner.left, y: corner.bottom, px });
    await player.screenshot({ path: `${out}/played-back-${px}.png`, clip: { x: area.left - 20, y: area.top - 20, width: area.right - area.left + 40, height: area.bottom - area.top + 40 } });
    assert.equal(found, true, `the played-back clip shows the camera at ${px} px`);
  }
  console.log("PASS the clip plays back with the bubble at 160 and 288 px, and the camera is off after Stop");
} finally {
  await browser.close();
}
