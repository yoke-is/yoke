// python3 scripts/check-ui.py -- node dev/recordingArea.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
// While a video of a selected area records, rows only the host sees are blank in the window, from the first
// frame that has them: one that arrives, several in a row,
// one in a panel, one scrolled to, one that comes as Stop is pressed. Nothing real is recorded.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
const browser = await (process.env.ENGINE === "webkit" ? webkit : chromium).launch();
const problems = [];
/** A page of the mock whose chat starts with `events`. */
async function opened(colorScheme, events, height = 800) {
  const page = await browser.newPage({ viewport: { width: 1180, height }, colorScheme });
  await page.addInitScript((events) => {
    MediaDevices.prototype.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); };
    localStorage.setItem("yoke-mock-thread-01SEEDLOCAL", JSON.stringify(events));
  }, events);
  await page.goto(`${process.env.YOKE_MOCK_URL}?calm`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.msg[data-msg^="01ORDINARY"]').first().waitFor();
  // Loaded once: Chromium can lose the answer to a call that waits for an import.
  await page.evaluate(async () => { window.yoke = { ...await import("/src/components/chatView.ts"), ...await import("/src/app.ts") }; });
  return page;
}
const record = (page) => page.evaluate(async () => {
  const { startSelectionVideo } = await import("/src/components/selectionVideo.ts");
  window.commands = [];
  await startSelectionVideo((cmd, args) => { window.commands.push(cmd); return cmd === "screen_video_stop" ? new Promise((r) => { window.finish = () => r({ path: "/tmp/Yoke-video-1.mp4", early: false }); }) : window.__TAURI_INTERNALS__.invoke(cmd, args); }, { left: 300, top: 60, right: 1100, bottom: 600 }, () => {});
});
const sentBy = (id, text, only) => ({ type: "sent", id, at: Date.now() - 600_000, to: "01SEEDLOCAL", label: "Concierge", author: { name: "You", role: "host" }, text: `${only ? `<!-- yoke:imessage {"chat":"c","message":"${id}"} Private. -->\n` : ""}${text}` });
const answer = (id, text) => ({ type: "reply", id, at: Date.now() - 500_000, file: `r${id}`, seq: 0, is_final: true, text });
/** How many places in `within` have `words`, and in how many of them the browser really draws them: the
 *  same pixels with the words made transparent mean that they weren't there to see. */
async function pixels(page, within, words, again = 20) {
  const places = await page.evaluate(([within, words]) => {
    const nodes = [...document.querySelectorAll(within)].flatMap((root) => {
      const found = [], walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) if (walk.currentNode.textContent.includes(words)) found.push(walk.currentNode);
      return found;
    });
    document.querySelectorAll("[data-measured]").forEach((el) => el.removeAttribute("data-measured"));
    return nodes.map((node, i) => {
      node.parentElement.setAttribute("data-measured", i);
      const range = document.createRange();
      range.selectNodeContents(node);
      const { x, y, width, height } = range.getBoundingClientRect();
      return { x, y, width, height };
    });
  }, [within, words]);
  let inView = 0, drawn = 0;
  for (const [i, clip] of places.entries()) {
    if (!clip.width || clip.y < 0 || clip.y + clip.height > page.viewportSize().height) continue;
    inView++;
    const as = () => page.screenshot({ clip, animations: "disabled" });
    // Twice each way: a counter that ticks under them isn't the words.
    for (let tries = 0; ; tries++) {
      const shots = [];
      for (const clear of [false, true, false, true]) {
        const style = clear && await page.addStyleTag({ content: `[data-measured="${i}"] { -webkit-text-fill-color: transparent !important }` });
        shots.push(await as());
        if (style) await style.evaluate((el) => el.remove());
      }
      // Drawn anew, put away or moved meanwhile: what was measured isn't there any more.
      const there = await page.evaluate(({ i, x, y }) => {
        const range = document.createRange();
        return [...document.querySelectorAll(`[data-measured="${i}"]`)].some((el) => {
          range.selectNodeContents(el);
          const b = range.getBoundingClientRect();
          return b.width > 0 && b.left <= x + 1 && b.right >= x && b.top <= y + 1 && b.bottom >= y;
        });
      }, { i, x: clip.x, y: clip.y });
      if (!there) {
        assert(again, `"${words}" is always drawn anew`);
        return pixels(page, within, words, again - 1);
      }
      const [a, b, c, d] = shots;
      if (a.equals(c) && b.equals(d)) { drawn += a.equals(b) ? 0 : 1; break; }
      assert(tries < 20, `"${words}" never holds still`);
    }
  }
  return { inView, drawn };
}
try {
  for (const colorScheme of ["light", "dark"]) {
    const page = await opened(colorScheme, [sentBy("01ORDINARY", "An ordinary message about the plan.")]);
    await record(page);
    const bar = page.locator(".screen-video-bar");
    await bar.getByRole("button", { name: "Stop", exact: true }).waitFor();
    // Whether a row can be seen in each frame from the one it comes in, read after everything else the frame does.
    const seen = (scene) => page.evaluate(async (scene) => {
      let up = () => {};
      const { chat } = await import("/src/chat.ts");
      const { render } = await import("/src/app.ts");
      const words = (n) => `Made up private words number ${n} for this check`;
      const sent = (n) => ({ type: "sent", id: `01PRIVATE${n}`, at: Date.now(), to: "01SEEDLOCAL", label: "Concierge", author: { name: "You", role: "host" }, text: `<!-- yoke:imessage {"chat":"c","message":"m${n}"} Private. -->\n${words(n)}` });
      const find = () => [...document.querySelectorAll("#app *, body > .check-panel *")].filter((el) => !el.children.length && el.textContent.includes("Made up private words"));
      const visible = (el) => { for (let a = el; a; a = a.parentElement) if (getComputedStyle(a).opacity === "0" && getComputedStyle(a).display !== "contents") return false; return getComputedStyle(el).visibility !== "hidden" && el.getClientRects().length > 0; };
      const add = (...n) => { chat.threads.set("01SEEDLOCAL", [...chat.threads.get("01SEEDLOCAL"), ...n.map(sent)]); render(); };
      if (scene === "arrives") add(1);
      if (scene === "several") add(2, 3, 4);
      if (scene === "panel") {
        const panel = Object.assign(document.createElement("div"), { className: "check-panel" });
        panel.style.cssText = "position:fixed;left:400px;top:150px;width:400px;background:var(--paper);padding:20px;z-index:50";
        // The words sit right in an element without a box of its own, which opacity does nothing for.
        panel.innerHTML = '<p>A panel that repeats it: <span style="display: contents"></span></p>';
        panel.querySelector("span").textContent = words(1);
        document.body.append(panel);
      }
      if (scene === "scrolled") {
        // Past a long stretch of ordinary messages, then back up to the private ones at once.
        chat.threads.set("01SEEDLOCAL", [...chat.threads.get("01SEEDLOCAL"), ...Array.from({ length: 12 }, (_, i) => ({ ...sent(i), id: `01AFTER${i}`, text: `Ordinary message ${i}, after the others.\n\n${"A line of it.\n\n".repeat(4)}` }))]);
        render();
        await new Promise((r) => setTimeout(r, 300));
        let list = document.querySelector(".msg");
        while (list.scrollHeight <= list.clientHeight || getComputedStyle(list).overflowY === "visible") list = list.parentElement;
        // On as rows above are drawn, until the private ones are in the list's view.
        up = () => { list.scrollTop = Math.max(0, list.scrollTop - 700); };
      }
      // Stop is pressed in the same moment as one comes in, and the recorder takes a while to finish.
      if (scene === "stopping") { document.querySelector(".screen-video-stop").click(); add(5); }
      let shown = 0, most = 0, inView = 0;
      for (let frame = 0; frame < 30; frame++) {
        up();
        await new Promise((r) => requestAnimationFrame(r));
        const rows = find();
        inView += rows.filter((el) => { const b = el.getBoundingClientRect(); return b.bottom > 100 && b.top < 700; }).length;
        most = Math.max(most, rows.length);
        shown += rows.filter(visible).length;
      }
      return { rows: most, inView, shown };
    }, scene);
    for (const scene of ["arrives", "several", "panel", "scrolled"]) {
      const got = await seen(scene);
      console.log(process.env.ENGINE ?? "chromium", colorScheme, scene, JSON.stringify(got));
      if (!got.rows || !got.inView) problems.push(`${scene}: the row never came into view`);
      if (got.shown) problems.push(`${colorScheme} ${scene}: seen in ${got.shown} frames`);
      const { inView, drawn } = await pixels(page, "#app, .check-panel", "Made up private words");
      if (!inView || drawn) problems.push(`${colorScheme} ${scene}: ${drawn} of ${inView} drawn`);
    }
    const said = await bar.textContent();
    if (!/are blank in Yoke until this recording ends/.test(said)) problems.push(`${colorScheme}: the bar doesn't say so`);
    await page.screenshot({ path: `${out}/recording-area-${colorScheme}.png` });
    await bar.screenshot({ path: `${out}/recording-area-bar-${colorScheme}.png` });
    assert(!(await page.evaluate(() => window.commands)).includes("screen_video_stop"), "the recording goes on");
    if (await page.getByText("An ordinary message about the plan.").first().evaluate((el) => !!el.closest("[data-host-only], [data-repeats-host-only]"))) problems.push("an ordinary message is blank");
    const last = await seen("stopping");
    if (!last.rows || last.shown) problems.push(`${colorScheme} stopping: ${JSON.stringify(last)}`);
    await page.evaluate(() => window.finish());
    await bar.getByRole("button", { name: "Show in Finder", exact: true }).waitFor();
    await bar.screenshot({ path: `${out}/recording-area-saved-${colorScheme}.png` });
    if (await page.evaluate(() => [...document.querySelectorAll(".msg[data-host-only]")].some((el) => getComputedStyle(el).opacity === "0"))) problems.push("still blank after the recording");
    await page.close();
  }
  // Other places that draw one, with too few words to go by, and copies that the page splits up.
  const split = "Flat twelve behind tower\n\nGate code is blue", plan = "Meet Priya at the harbour gate by nine tonight.";
  const events = [
    sentBy("01SPLIT", split, true), sentBy("01PLAN", plan, true),
    sentBy("01ORDINARY", "An ordinary message about the plan."), answer("01ORDINARY", split),
    sentBy("01ANOTHER", "Another ordinary message."), answer("01ANOTHER", "So: **meet Priya at the harbour gate** by nine tonight.\n\nAn ordinary paragraph after it."),
    // Last, as a question passed by isn't in the Inbox.
    sentBy("01SHORT", "Zebra xylophone", true), answer("01SHORT", "<!-- yoke:needs-answer -->\nQuokka umbrella?"),
  ];
  // All of it is drawn with nothing recording, so the check can tell; and then only what is ordinary.
  for (const recording of [false, true]) {
    const page = await opened("light", events, 1600);
    if (recording) await record(page);
    const see = async (place, within, words, ordinary = false) => {
      const got = await pixels(page, within, words);
      console.log(process.env.ENGINE ?? "chromium", recording ? "recording" : "before", place, JSON.stringify({ words, ...got }));
      if (!got.inView || got.drawn !== (recording && !ordinary ? 0 : got.inView)) problems.push(`${place}, ${recording ? "recording" : "before"}: "${words}" ${got.drawn} of ${got.inView} drawn`);
    };
    // A redraw can put the card away as the pointer gets there.
    await page.waitForTimeout(600);
    const card = page.locator(".rail-card:not([hidden])", { hasText: "Zebra" });
    for (let tries = 0; tries < 10 && !(await card.count()); tries++) {
      const rail = await page.locator(".rail:has(> .rail-card)").first().boundingBox();
      for (let y = rail.y + rail.height - 2; y > rail.y && !(await card.count()); y -= 4) await page.mouse.move(rail.x + rail.width / 2, y);
    }
    await see("the line beside the chat", ".rail-card", "Zebra");
    await page.mouse.move(700, 20);
    // By its words in the open thread: the mock's agents answer too, and change which answer is first.
    const thread = async (id, words) => {
      await page.evaluate((id) => { window.yoke.showInChat("01SEEDLOCAL", `${id}#0`); }, id);
      await page.locator(".side-panel .msg, .side-panel [data-msg]").filter({ hasText: words }).first().waitFor({ state: "attached" });
      await page.waitForTimeout(600);
      return ".side-panel";
    };
    const two = await thread("01ORDINARY", "Flat twelve");
    await see("two paragraphs", two, "Flat twelve");
    await see("two paragraphs", two, "Gate code");
    const bold = await thread("01ANOTHER", "harbour gate");
    await see("a bold phrase", bold, "harbour gate");
    await see("beside a bold phrase", bold, "by nine tonight");
    await see("an ordinary paragraph", bold, "An ordinary paragraph", true);
    await page.keyboard.press("Meta+k");
    await page.locator('.command-palette [role="combobox"]').fill("zebra");
    await page.locator(".command-snippet").first().waitFor({ state: "attached" });
    // Its list is drawn again once the tasks have loaded.
    await page.waitForTimeout(900);
    await see("search results", ".command-palette", "Zebra");
    await page.keyboard.press("Escape");
    await page.evaluate(() => { window.yoke.setMode({ kind: "inbox" }); });
    await page.locator(".inbox-text", { hasText: "Quokka" }).first().waitFor({ state: "attached" });
    await page.waitForTimeout(600);
    await see("the Inbox", ".inbox-items", "Quokka");
    await page.close();
  }
} finally {
  await browser.close();
}
assert.deepEqual(problems, []);
console.log("recording area check passed");
