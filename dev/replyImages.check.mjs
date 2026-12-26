// python3 scripts/check-ui.py -- node dev/replyImages.check.mjs OUT_DIR
// An agent's reply with images: each shows under its caption with the bytes the agent wrote, again
// after a reload, and Enlarge opens it. One whose bytes aren't a picture, or that names another
// project's thread, says it can't be shown instead of leaving an empty box.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { openReplies } from "./threadFixture.mjs";

const out = process.argv[2] ?? ".";
const tag = process.env.SHOT_TAG ?? "after";
mkdirSync(out, { recursive: true });
const HERE = "01SEEDLOCAL";
// A 1x1 PNG, and bytes that aren't any picture.
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const BROKEN = "data:image/png;base64,aGVsbG8gdGhlcmU=";
const now = Date.now();
const thread = [
  { type: "sent", id: "01VISUALASK", at: now - 3 * 60_000, to: HERE, label: "AD", text: "Mock up the header two ways" },
  { type: "reply", id: "01VISUALASK", at: now - 2 * 60_000, file: "a.md", seq: null, is_final: true, text: [
    "Option A keeps the title.",
    "",
    `![Option A: tighter header](${PNG})`,
    "",
    `![Option B: wide header](${BROKEN})`,
    "",
    "![Option C: from elsewhere](yoke-image:01OTHERPROJECT.0.0.100)",
  ].join("\n") },
];

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(([id, events]) => localStorage.setItem(`yoke-mock-thread-${id}`, JSON.stringify(events)), [HERE, thread]);
  const media = (caption) => page.locator(".thread-panel .message-media", { has: page.locator(".media-caption", { hasText: caption }) });
  const state = async (caption) => {
    const m = media(caption);
    await m.waitFor();
    // Each image settles: loaded, or marked as one that can't be shown.
    const settled = await page.waitForFunction((el) => {
      const img = el.querySelector("img");
      return el.querySelector(".message-image:not(.loading)") && img && (img.complete || el.querySelector(".missing"));
    }, await m.elementHandle(), { timeout: 10_000 }).then(() => true, () => false);
    return m.evaluate((el, settled) => ({ settled, ...(() => {
      const img = el.querySelector("img");
      const button = el.querySelector("button.message-image");
      return {
        src: img.getAttribute("src"),
        // Painted from its own bytes: a box that can't show one hides its blank stand-in.
        drawn: img.complete && img.naturalWidth > 0 && getComputedStyle(img).visibility === "visible",
        // What follows the picture, in order: the caption, then the note when there is one.
        after: [...el.querySelectorAll(":scope > .media-caption, :scope > .media-missing")].map((n) => n.className),
        enlarge: !button.disabled,
        missing: button.classList.contains("missing"),
        // What a person reads in the box, besides its caption.
        says: [...el.querySelectorAll(".media-missing")].filter((n) => n.checkVisibility()).map((n) => n.textContent).join(" "),
      };
    })() }), settled);
  };
  const read = async () => ({
    a: await state("Option A: tighter header"),
    b: await state("Option B: wide header"),
    c: await state("Option C: from elsewhere"),
  });

  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await openReplies(page, "Option A keeps the title.");
  const first = await read();
  console.log(JSON.stringify(first));
  // Drawn again (here by leaving the chat and coming back), a box that can't be shown is drawn
  // that way at once, never first as a broken or loading picture.
  const redraw = await page.evaluate(() => new Promise((done) => {
    const seen = [];
    let drawn = 0;
    const watch = new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) {
        if (!(n instanceof HTMLElement)) continue;
        for (const m of [n, ...n.querySelectorAll(".message-media")].filter((e) => e.matches(".message-media"))) {
          const caption = m.querySelector(".media-caption")?.textContent ?? "";
          if (!/Option [BC]/.test(caption)) continue;
          drawn += 1;
          if (!m.querySelector(".message-image.missing")) seen.push(caption);
        }
      }
    });
    watch.observe(document.body, { childList: true, subtree: true });
    Promise.all([import("/src/app.ts"), import("/src/threadOpen.ts")]).then(async ([{ setView, render }, { setThread }]) => {
      setView("board");
      await new Promise((r) => setTimeout(r, 200));
      setView("chat");
      // Leaving the chat closed its thread.
      setThread("01SEEDLOCAL", "01VISUALASK");
      render();
      setTimeout(() => { watch.disconnect(); done({ drawn, seen }); }, 1500);
    });
  }));
  console.log(`redrawn: ${redraw.drawn}, not as missing: ${JSON.stringify(redraw.seen)}`);
  await page.locator(".thread-panel .msg").filter({ hasText: "Option A keeps the title." }).last().screenshot({ path: `${out}/reply-images-${tag}.png` });
  await page.reload();
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await openReplies(page, "Option A keeps the title.");
  const again = await read();
  console.log(JSON.stringify(again));

  assert.ok(redraw.drawn >= 2, "B and C were drawn again");
  assert.deepEqual(redraw.seen, []);
  for (const r of [first, again]) {
    assert.deepEqual([r.a.settled, r.b.settled, r.c.settled], [true, true, true]);
    // The agent's own bytes, drawn, under its caption, and enlarged on a press.
    assert.deepEqual([r.a.src, r.a.drawn, r.a.enlarge, r.a.missing, r.a.says, r.a.after], [PNG, true, true, false, "", ["media-caption"]]);
    // Neither empty box is offered for enlarging, and each says why it is empty.
    assert.deepEqual([r.b.drawn, r.b.enlarge, r.b.missing, r.b.says, r.b.after], [false, false, true, "This image can't be shown.", ["media-caption", "media-missing"]]);
    assert.deepEqual([r.c.drawn, r.c.enlarge, r.c.missing, r.c.says], [false, false, true, "This image can't be shown."]);
  }
  // A screen reader hears that the picture couldn't load, with the note after the caption.
  const spoken = await media("Option B: wide header").ariaSnapshot();
  console.log(spoken);
  // Nothing to react with, annotate or choose: the picture isn't there. Option A, which shows, can be chosen.
  assert.doesNotMatch(spoken, /Thumbs up|Thumbs down|Annotate|Choose/);
  assert.doesNotMatch(await media("Option C: from elsewhere").ariaSnapshot(), /Choose/);
  assert.match(await media("Option A: tighter header").ariaSnapshot(), /button "Choose option A"/);
  assert.match(spoken, /button "Option B: wide header \(couldn'?'t load\)" \[disabled\]/);
  assert.match(spoken, /text: "Option B: wide header This image can't be shown\."/);
  await media("Option A: tighter header").locator("button.message-image").click();
  const viewer = page.locator(".viewer-head").locator("xpath=..").getByRole("img", { name: "Option A: tighter header", exact: true });
  await viewer.waitFor();
  assert.equal(await viewer.getAttribute("src"), PNG);
  assert.deepEqual(errors, []);
  console.log("ok reply images");
} finally {
  await browser.close();
}
