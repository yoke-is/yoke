// python3 scripts/check-ui.py -- node dev/viewerShareFits.check.mjs OUT_DIR
// A selection as large as the window: the viewer's Share options, and the bar that says the
// video of that area is saved, stay on screen in Chromium and WebKit.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ? `-${process.env.SHOT_TAG}` : "";
mkdirSync(out, { recursive: true });
const url = new URL(process.env.YOKE_MOCK_URL);
url.searchParams.set("update", "none");

async function check(kind, name) {
  const browser = await kind.launch({ headless: true });
  try {
    await Promise.all([[1280, 800], [1024, 600], [700, 500]].map(async ([width, height]) => {
      const at = `${name} ${width}x${height}`;
      const page = await browser.newPage({ viewport: { width, height } });
      page.setDefaultTimeout(10_000);
      // Playwright's WebKit never answers a request for the camera, and the video waits for an answer.
      await page.addInitScript(() => { MediaDevices.prototype.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); }; });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(url.href);
      await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      const onScreen = async (locator, what) => {
        const box = await locator.boundingBox();
        assert.ok(box && box.height > 0, `${at}: ${what} is drawn`);
        assert.ok(box.y >= 0 && box.y + box.height <= height, `${at}: ${what} runs from ${box.y} to ${box.y + box.height}`);
        assert.ok(box.x >= 0 && box.x + box.width <= width, `${at}: ${what} fits across`);
        return box;
      };
      await page.evaluate(async ({ width, height }) => {
        const [{ openViewer }, { startSelectionVideo }, { call }] = await Promise.all([
          import("/src/components/attachmentViewer.ts"), import("/src/components/selectionVideo.ts"), import("/src/app.ts"),
        ]);
        const canvas = Object.assign(document.createElement("canvas"), { width: width * 2, height: height * 2 });
        const g = canvas.getContext("2d");
        g.fillStyle = "#66aa88";
        g.fillRect(0, 0, canvas.width, canvas.height);
        openViewer({ name: "Selection", picture: canvas.toDataURL("image/png") }, null, {
          copy: async () => {}, download: async () => true, chat: () => {},
          video: () => void startSelectionVideo(call, { left: 0, top: 0, right: width, bottom: height }, () => {}),
        });
      }, { width, height });

      const viewer = page.getByRole("dialog", { name: "Selection" });
      await viewer.getByRole("button", { name: "Share", exact: true }).click();
      const options = viewer.getByRole("group", { name: "Share image" });
      await options.waitFor();
      await onScreen(options, "Share options");
      await onScreen(viewer.getByRole("button", { name: "Close image", exact: true }), "Close");
      const picture = await onScreen(viewer.locator(":scope > img"), "the picture");
      assert.ok(Math.abs(picture.width / picture.height - width / height) < 0.05, `${at}: the picture keeps its shape, ${picture.width}x${picture.height}`);
      await page.screenshot({ path: `${out}/viewer-share-${name}-${width}x${height}${tag}.png` });
      const last = options.getByRole("button", { name: "Copy caption", exact: true });
      await last.scrollIntoViewIfNeeded();
      await onScreen(last, "Copy caption");
      // This one keeps the options open and adds a line under them.
      await options.getByRole("textbox", { name: "Caption" }).fill("A caption");
      await options.getByRole("button", { name: "Copy caption", exact: true }).click();
      const note = viewer.locator(".viewer-note:not(:empty)");
      await note.waitFor();
      await onScreen(note, "the line under the options");

      await page.keyboard.press("Escape");
      await viewer.getByRole("button", { name: "Video", exact: true }).click();
      const bar = page.locator(".screen-video-bar");
      await bar.getByRole("button", { name: "Stop", exact: true }).click();
      await bar.getByText("Video saved: Yoke-video-").waitFor();
      await onScreen(bar, "the saved-video bar");
      await page.screenshot({ path: `${out}/video-saved-${name}-${width}x${height}${tag}.png` });
      assert.deepEqual(errors, []);
      await page.close();
    }));
  } finally {
    await browser.close();
  }
}
const results = await Promise.allSettled([check(chromium, "chromium"), check(webkit, "webkit")]);
for (const r of results) if (r.status === "rejected") console.error(r.reason.message);
if (results.some((r) => r.status === "rejected")) process.exit(1);
console.log(`Share options and the saved-video bar fit in both browsers. Screenshots in ${out}`);
