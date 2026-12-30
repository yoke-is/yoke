// Share > X, LinkedIn and Facebook in the image viewer: each copies the picture shown, then opens a
// new post, then asks for the panel that says how to add it. Nothing here opens a site.
//   python3 scripts/check-ui.py -- node dev/shareSites.check.mjs OUT_DIR
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const out = process.argv[2] ?? "/tmp/share-sites";
const tag = process.env.SHOT_TAG ?? "after";
mkdirSync(out, { recursive: true });
const SITES = [
  ["Open X composer", "https://x.com/intent/tweet?text=Look"],
  ["Open LinkedIn composer", "https://www.linkedin.com/feed/?shareActive=true&text=Look"],
  ["Open Facebook", "https://www.facebook.com/post/create"],
];

async function check(engine, name) {
  const browser = await engine.launch();
  const marks = new Set();
  try {
    for (const colorScheme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, colorScheme });
      await page.goto(process.env.YOKE_MOCK_URL);
      await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
      await page.evaluate(async () => {
        const { openViewer, useViewerBackend } = await import("/src/components/attachmentViewer.ts");
        window.done = [];
        navigator.clipboard.write = async ([item]) => {
          window.done.push(["copied", (await item.getType("image/png")).size > 0]);
        };
        useViewerBackend(async () => ({ call: async (cmd, args) => { window.done.push([cmd, args.url]); }, host: true }));
        const canvas = document.createElement("canvas");
        canvas.width = 640; canvas.height = 360;
        const c = canvas.getContext("2d");
        c.fillStyle = "#4477aa"; c.fillRect(0, 0, 640, 360);
        openViewer({ name: "Screenshot.png", picture: canvas.toDataURL("image/png") });
      });
      const share = page.getByRole("button", { name: "Share", exact: true });
      const options = page.locator(".viewer-share-options");
      for (const [label, url] of SITES) {
        await share.click();
        await options.locator("textarea").fill("Look");
        if (label === SITES[0][0]) await page.screenshot({ path: `${out}/share-sites-${name}-${colorScheme}-${tag}.png` });
        await options.getByRole("button", { name: label }).click();
        await options.waitFor({ state: "hidden" });
        await page.waitForFunction(() => document.querySelector(".viewer-note")?.textContent);
        const done = await page.evaluate(() => window.done.splice(0));
        // Each post opened has a mark of its own, the only one Yoke pastes in.
        const mark = done[1][1].match(/#yoke-[0-9a-f]{8}$/)?.[0] ?? "";
        assert.equal(!!mark && !marks.has(mark), label !== "Open LinkedIn composer", `${name} ${label} mark`);
        marks.add(mark);
        assert.deepEqual(done, [["copied", true], ["open_url", url + mark], ["share_hint", url + mark]], `${name} ${label}`);
      }
      await page.screenshot({ path: `${out}/share-sites-${name}-${colorScheme}-pressed-${tag}.png` });
      await page.close();
    }
    console.log(`${name}: X, LinkedIn and Facebook each copy, open and explain`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([check(chromium, "chromium"), check(webkit, "webkit")]);
for (const r of results) if (r.status === "rejected") console.error(r.reason);
if (results.some((r) => r.status === "rejected")) process.exitCode = 1;
