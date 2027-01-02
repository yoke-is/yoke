// python3 scripts/check-ui.py -- node dev/videoShare.check.mjs OUT_DIR
// Share on a saved screen video: project members only until changed, its upload, then its link;
// Share this Project lists it afterwards, where it can be revoked. `videofull` says why it can't, in
// a narrow window in the dark theme.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
const errors = [];

/** The mock page with a video just saved, and its Share dialog open. */
async function saved(query, viewport = { width: 1024, height: 900 }, colorScheme = "light") {
  const url = new URL(process.env.YOKE_MOCK_URL);
  url.searchParams.set("update", "none");
  url.searchParams.set("signedin", "");
  if (query === "signedout") url.searchParams.delete("signedin");
  url.searchParams.set("relay", "up");
  if (query) url.searchParams.set(query, "");
  // Record from the visible sidebar, then exercise the saved/share panels at the requested width.
  const page = await browser.newPage({ viewport: { ...viewport, width: Math.max(1024, viewport.width) }, deviceScaleFactor: 2, colorScheme });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url.href);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  const target = page.locator("nav.side .side-home img");
  await target.waitFor();
  const { x, y, width, height } = await target.boundingBox();
  await page.mouse.move(x + 2, y + 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 2, y + height - 2, { steps: 5 });
  await page.mouse.up();
  await page.getByRole("dialog", { name: "Selection" }).getByRole("button", { name: "Video", exact: true }).click();
  await page.locator(".screen-video-bar").getByRole("button", { name: "Stop", exact: true }).click();
  const bar = page.locator(".saved-video-dialog");
  await bar.getByRole("button", { name: "Share", exact: true }).waitFor();
  await page.setViewportSize(viewport);
  return { page, bar, dialog: page.getByRole("dialog", { name: "Share this video" }) };
}

try {
  const { page, bar, dialog } = await saved();
  await bar.screenshot({ path: `${out}/video-saved-bar.png` });
  await bar.getByRole("button", { name: "Share", exact: true }).click();
  await bar.getByRole("button", { name: "Create a project link", exact: true }).click();
  await dialog.waitFor();
  await dialog.getByRole("img", { name: "First frame of the video" }).waitFor();
  assert.equal(await dialog.getByLabel("Visibility").inputValue(), "members");
  assert.match(await dialog.innerText(), /shows whatever was on screen/);
  assert.equal(await dialog.getByRole("button", { name: "Copy link" }).count(), 0, "no link before it is shared");
  await dialog.screenshot({ path: `${out}/video-share-new.png` });
  await dialog.getByLabel("Title", { exact: true }).fill("How the board works");
  await dialog.getByRole("button", { name: "Share video", exact: true }).click();
  await dialog.getByRole("status").filter({ hasText: /Uploading: \d+%/ }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Copy link" }).count(), 0, "no link while it uploads");
  await dialog.screenshot({ path: `${out}/video-share-uploading.png` });
  await dialog.getByRole("button", { name: "Copy link" }).waitFor({ timeout: 10_000 });
  assert.match(await dialog.getByLabel("Secret link").inputValue(), /\/s\/v\/\w+\/\w+#k=/);
  await dialog.screenshot({ path: `${out}/video-share-link.png` });
  await dialog.getByLabel("Visibility").selectOption("anyone");
  await dialog.getByText("without signing in").waitFor();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await bar.getByRole("button", { name: "Close", exact: true }).click();

  // The bar is gone; the project's Share dialog still reaches the video.
  await page.evaluate(async () => (await import("/src/app.ts")).setView("chat"));
  await page.getByRole("button", { name: /invite people/i }).first().click();
  const card = page.locator(".share-card").filter({ hasText: "Shared videos" });
  await card.getByText("Anyone with the link").waitFor();
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: `${out}/video-share-list.png` });
  await card.getByRole("button", { name: "Manage" }).click();
  await dialog.getByRole("button", { name: "Revoke link", exact: true }).click();
  await dialog.getByRole("button", { name: "Revoke: it stops opening for everyone" }).click();
  await dialog.getByRole("button", { name: "Share video", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await card.waitFor({ state: "detached" });

  const signedout = await saved("signedout");
  await signedout.bar.getByLabel("Caption", { exact: true }).fill("Keep this draft");
  await signedout.bar.getByRole("button", { name: "Share", exact: true }).click();
  await signedout.bar.getByRole("button", { name: "Create a project link", exact: true }).click();
  const signin = signedout.page.getByRole("dialog", { name: "Sign up or log in" });
  await signin.waitFor();
  assert.equal(await signedout.bar.evaluate((d) => d.open), false, "preview gives the sign-in step the top layer");
  await signin.getByRole("button", { name: "Close", exact: true }).click();
  await signedout.bar.waitFor({ state: "visible" });
  const visibleDraft = async () => {
    assert.ok(await signedout.bar.evaluate((d) => {
      const b = d.getBoundingClientRect();
      return d.matches(":modal") && b.top >= 0 && b.left >= 0 && b.bottom <= innerHeight && b.right <= innerWidth;
    }), "the draft returns modal and fully inside the viewport");
  };
  await visibleDraft();
  await signedout.bar.getByRole("button", { name: "Share", exact: true }).click();
  await signedout.bar.getByRole("button", { name: "Create a project link", exact: true }).click();
  await signin.waitFor();
  await signin.getByRole("button", { name: "Log in", exact: true }).click();
  await signedout.dialog.waitFor();
  await signedout.dialog.getByRole("button", { name: "Close", exact: true }).click();
  await signedout.bar.waitFor({ state: "visible" });
  await visibleDraft();
  assert.equal(await signedout.bar.getByLabel("Caption", { exact: true }).inputValue(), "Keep this draft");
  await signedout.page.keyboard.press("Escape");
  await signedout.bar.waitFor({ state: "detached" });

  const narrow = await saved("videofull", { width: 480, height: 800 }, "dark");
  await narrow.bar.getByRole("button", { name: "Share", exact: true }).click();
  await narrow.bar.getByRole("button", { name: "Create a project link", exact: true }).click();
  await narrow.dialog.getByRole("button", { name: "Share video", exact: true }).click();
  await narrow.dialog.getByRole("status").filter({ hasText: "5 GB, or 500 videos" }).waitFor();
  assert.ok(await narrow.dialog.evaluate((d) => d.scrollWidth <= d.clientWidth), "fits a narrow window");
  await narrow.dialog.screenshot({ path: `${out}/video-share-full.png` });
  assert.deepEqual(errors, []);
  console.log(`Screenshots in ${out}`);
} finally {
  await browser.close();
}
