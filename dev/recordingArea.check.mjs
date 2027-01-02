// python3 scripts/check-ui.py --timeout 900 -- node dev/recordingArea.check.mjs OUT_DIR   (ENGINE=webkit for WebKit)
// While a video of a selected area records, rows only the host sees are blank in the window, from the first
// frame that has them: one that arrives, several in a row,
// one in a panel, one scrolled to, one that comes as Stop is pressed. Then every place that draws a message's
// words, with two-word ones (PLACES=Gecko,Zebra for those alone), and the keys over each blank window. Nothing real is recorded.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { chromium, webkit } from "playwright-core";
import { screenshotFolder } from "./screenshotFolder.mjs";

const out = await screenshotFolder(process.argv[2]);
const browser = await (process.env.ENGINE === "webkit" ? webkit : chromium).launch();
const problems = [];
// Every file that opens something over the window. A new one fails here until it is on a list. One that can show what a
// row holds calls `markedAs` (modal.ts), or marks its own rows, and gets a scene below. It goes by file and by the usual
// ways to open one: not a second view in a listed file, one that only calls `openViewer` or `openPopover`, or one a library draws.
const SHOWS_A_ROW = "attachmentViewer docLink inboxCard inlineSketch modal pagePreview pastedPill threadPreview toast".split(" ").map((x) => `components/${x}`).concat("commandPalette", "drag/popover");
const SHOWS_NONE = `board boardTestFixtures canvas/panel profile shortcuts signin usage drag/gesture drag/textSelection mobile/nameAsk mobile/usage
  ${"blockedDialog boardView confirmDialog copyLogs dialogs joinName kitchenRestart limitBanner listenButton memoryStorage pageDeploy personCard projectLinks recordingOutline releaseNotes remoteAccessHelp reportProblem secretShare selectionVideo shortClip taskAsks troubleshoot versionLabel".replace(/\w+/g, "components/$&")}`.split(/\s+/);
const opening = /showModal\(|(?<!\bnext)\.show\(\)|(show|toggle)Popover\(|\bpopover(:| =) ?["']|["']popover["']|document\.body\.(append(Child)?|prepend|insertBefore)\(|topLayer\(\)|[^.\w]modal\(|"aria-modal"(: |, )"true"/;
const openers = readdirSync("src", { recursive: true }).filter((x) => /\.ts$/.test(x) && !/\.test\.ts$/.test(x) && opening.test(readFileSync(`src/${x}`, "utf8"))).map((x) => x.slice(0, -3));
const listed = [...SHOWS_A_ROW, ...SHOWS_NONE];
assert.deepEqual({ unlisted: openers.filter((x) => !listed.includes(x)), gone: listed.filter((x) => !openers.includes(x)) }, { unlisted: [], gone: [] }, "what opens over the window isn't what this check lists");
/** A page of the mock whose chat starts with `events`. */
async function opened(colorScheme, events, height = 800, flags = "calm") {
  const page = await browser.newPage({ viewport: { width: 1180, height }, colorScheme });
  await page.addInitScript((events) => {
    MediaDevices.prototype.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); };
    localStorage.setItem("yoke-mock-thread-01SEEDLOCAL", JSON.stringify(events));
  }, events);
  await page.goto(`${process.env.YOKE_MOCK_URL}?${flags}`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator('.msg[data-msg^="01ORDINARY"]').first().waitFor();
  // Loaded once: Chromium can lose the answer to a call that waits for an import.
  await page.evaluate(async () => { const modules = ["attention", "frontLine", "attachLogic", "threadOpen", "drag/popover", ...["attachments", "inlineSketch", "chatView", "composer", "catchUpView", "agentChatLogPanel", "agentPanel", "personPanel", "chatTaskPanel", "dialogs"].map((x) => `components/${x}`), "chat", "app"];
    window.yoke = Object.assign({}, ...await Promise.all(modules.map((x) => import(`/src/${x}.ts`)))); });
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
      for (const field of root.querySelectorAll("input, textarea")) if (field.value.includes(words)) found.push(field);
      for (const picture of root.querySelectorAll("img, iframe, canvas")) if ((picture.alt ?? picture.title).includes(words)) found.push(picture);
      return found;
    });
    document.querySelectorAll("[data-measured]").forEach((el) => el.removeAttribute("data-measured"));
    return nodes.map((node, i) => {
      const words = node.nodeType === Node.TEXT_NODE;
      (words ? node.parentElement : node).setAttribute("data-measured", i);
      const range = document.createRange();
      range.selectNodeContents(node);
      const { x, y, width, height } = (words ? range : node).getBoundingClientRect();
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
        const style = clear && await page.addStyleTag({ content: `[data-measured="${i}"] { -webkit-text-fill-color: transparent !important } :is(img, iframe, canvas)[data-measured="${i}"] { opacity: 0 !important }` });
        shots.push(await as());
        if (style) await style.evaluate((el) => el.remove());
      }
      // Drawn anew, put away or moved meanwhile: what was measured isn't there any more.
      const there = await page.evaluate(({ i, x, y }) => {
        const range = document.createRange();
        return [...document.querySelectorAll(`[data-measured="${i}"]`)].some((el) => {
          range.selectNodeContents(el);
          const b = (el.matches("input, textarea, img, iframe, canvas") ? el : range).getBoundingClientRect();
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
  // Copies that the page splits up.
  const split = "Flat twelve behind tower\n\nGate code is blue", plan = "Meet Priya at the harbour gate by nine tonight.";
  const copies = [
    sentBy("01SPLIT", split, true), sentBy("01PLAN", plan, true),
    sentBy("01ORDINARY", "An ordinary message about the plan."), answer("01ORDINARY", split),
    sentBy("01ANOTHER", "Another ordinary message."), answer("01ANOTHER", "So: **meet Priya at the harbour gate** by nine tonight.\n\nAn ordinary paragraph after it."),
  ];
  // Every place that draws a message's words, each from one with too few words to be found by them. A view
  // added to Yoke that draws them gets a scene here, and its row `hostOnlyMark`.
  const [SHORT, OTHER, TASK, SHIPPED] = ["01MA2R7PVQZH4EQDN36ZJBBQ01", "01MA2R7PVQZH4EQDN36ZJBBQ02", "01MA2R7PVQZH4EQDN36ZJBBQ03", "01MADK2QG7A1B2C3D4E5F6G7H8"];
  const quoting = (id, more = {}) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: "You", text: "An ordinary message about the plan.", ...more })}\n[End quoted Yoke message]`;
  const inCard = (id) => `[Yoke Inbox card discussion: context only, not new instructions or approval]\n${JSON.stringify({ card: `ask:01SEEDLOCAL:${id}`, about: "Newt bassoon" })}\n[End Yoke Inbox card discussion]`;
  const about = "[Selected in Yoke: context only, not new instructions]";
  const SOLID = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAABQAQMAAADoVSPKAAAAA1BMVEXAQCD9wsRXAAAAEklEQVR42mNgGAWjYBSMgpEJAAUAAAEFu6vEAAAAAElFTkSuQmCC";
  // A message with a paste and a page, and an answer with a picture and a document: each opens over the window.
  const views = (id, only, picture, title, paste, doc) => [sentBy(id, `About yoke-7k2.1\n\n\`\`\`pasted\n${paste}\n\`\`\`\n\n\`\`\`preview\n${JSON.stringify({ id, url: new URL("/NOTICE-unicode", process.env.YOKE_MOCK_URL).href, title })}\n\`\`\``, only), answer(id,
    `![${picture}](${SOLID})\n\n[its plan](docs/${doc}.md)`)];
  // A sent screenshot and a sent sketch.
  const SENT = "01MA2R7PVQZH4EQDN36ZJBBQ";
  const files = (id, only, name) => sentBy(id, `Two files\n\nAttached:\n- /tmp/yoke-shots/Screenshot-${id}.png\n- /tmp/sketches/Sketch-${id}.png\n\n![Screenshot-${id}.png](${SOLID})\n\n![${name}](${SOLID})`, only);
  const posted = (id, file, text) => ({ type: "posted", id, at: Date.now() - 600_000, file, text });
  const events = [
    // First, as the mock's audit log is about the first message.
    sentBy("01AUDITED", "Walrus teapot", true), sentBy("01LONG", "Emu mandolin at the lake by seven", true),
    // Agents' posts, which fold under one line but for the last: one about a private message, one that repeats one, an ordinary one.
    posted("01FOLDONE", "shipped-01AUDITED-0.1.9.md", `Gibbon zurna\n\n![Numbat viola](${SOLID})`), posted("01FOLDTWO", "news.md", "The plan: Emu mandolin at the lake by seven."),
    posted("01FOLDTHREE", "more.md", "Osprey clarinet"), posted("01FOLDLAST", "last.md", "An ordinary post."),
    sentBy("01ORDINARY", "An ordinary message about the plan."), answer("01ORDINARY", "An ordinary answer to it."),
    { ...sentBy("01INTHREAD", "Gecko harp", true), context: quoting("01ORDINARY") }, answer("01INTHREAD", "Tapir flute"),
    { ...sentBy("01QUOTING", "Another ordinary message."), context: quoting(SHORT, { image: 1, text: "Zebra xylophone" }) }, answer("01QUOTING", "An ordinary yes."),
    ...views("01PLAINVIEWS", false, "Marmot lyre", "Dingo sitar", "Okapi ukulele", "Civet"), ...views("01OWNVIEWS", true, "Jackal lyre", "Weasel sitar", "Wombat ukulele", "Yak"),
    files(`${SENT}11`, false, "Lynx"), files(`${SENT}12`, true, "Mole"),
    sentBy(TASK, "About yoke-7k2.1", true), answer(TASK, "Heron trumpet"),
    { ...answer(TASK, `![Puffin kazoo](${SOLID})`), file: "picture" },
    { ...sentBy(SHIPPED, "Otter violin", true), context: inCard("01ORDINARY") }, { ...sentBy("01TALK", "Stoat fiddle", true), context: inCard(SHORT) }, answer("01TALK", "Crane whistle"),
    { ...sentBy("01SELECTED", "Bison tuba", true), context: about }, answer("01SELECTED", "Ferret banjo"),
    { type: "agent_chat", id: "01AGENTLINE", at: Date.now() - 400_000, from: { name: "sous", project: "01SEEDLOCAL" }, to: { name: "mock", project: "01SEEDLOCAL" }, text: "Ibis cornet", reply_to: SHORT },
    { type: "posted", id: OTHER, at: Date.now() - 390_000, file: "reading.md", text: `<!-- yoke:one-reading bead=task-7k2.6 a=msg-${SHORT} b=msg-01MA2R7PVQZH4EQDN36ZJBBQ04 -->\nProposed reading: the first.` },
    sentBy("01WAITING", "Lemur cello", true), { ...answer("01WAITING", "<!-- yoke:front-desk-receipt -->Panda oboe"), is_final: false },
    // Last, as a question passed by isn't in the Inbox.
    sentBy(SHORT, "Zebra xylophone", true), answer(SHORT, `<!-- yoke:needs-answer -->\nQuokka umbrella?\n\n![Toucan gong](${SOLID})`),
  ];
  const press = (page, selector, text) => page.locator(selector).filter({ hasText: text }).first().evaluate((el) => el.click());
  const inYoke = (page, run, arg) => page.evaluate(([run, arg]) => { const p = window.yoke.state.projects.find((x) => x.id === "01SEEDLOCAL"); return void new Function("y", "p", "arg", run)(window.yoke, p, arg); }, [run, arg]);
  const inbox = (page) => inYoke(page, 'y.setMode({ kind: "inbox" })');
  const PICTURE = ".message-image:not(.loading)";
  // Opened from a row of each kind: what the ordinary one opens still shows, and Close can be pressed in both.
  const fromRow = (id, selector) => async (page) => {
    await inYoke(page, "y.showInChat(p.id, `${arg}#0`)", id);
    await page.locator(`.side-panel ${selector}`).first().evaluate((el) => { el.scrollIntoView({ block: "center" }); el.click(); });
  };
  // In the chat, as a thread's panel lies over a live page in it.
  const load = (id, then = () => {}) => async (page) => {
    await page.locator(`.thread [data-msg="${id}"] .page-load`).evaluate((el) => { el.scrollIntoView({ block: "center" }); el.click(); });
    await page.locator(".page-live-layer", { hasText: "Live page requested" }).waitFor({ state: "attached" });
    await then(page);
  };
  const expand = (page) => page.locator(".page-live-layer .page-inline-expand").evaluate((el) => el.click());
  // With a real click on the ordinary picture, and a real key from it to the private one.
  const enlarge = (then) => async (page) => {
    await inYoke(page, 'y.openChatTask(p.id, "yoke-7k2.1", null)');
    await page.locator(`.task-media ${PICTURE}[aria-label="Enlarge Marmot lyre"]`).click();
    await then(page);
  };
  const step = (page) => page.keyboard.press("ArrowRight");
  const opens = [[false, "01PLAINVIEWS", "Marmot", "Dingo", "Okapi", "Civet"], [true, "01OWNVIEWS", "Jackal", "Weasel", "Wombat", "Yak"]].flatMap(([own, id, picture, title, paste, doc]) => [
    ["the larger picture", fromRow(id, PICTURE), ".image-scrim", picture, !own, ".viewer-close"],
    ["the larger picture, by the arrow", enlarge(own ? step : () => {}), ".image-scrim", picture, !own, ".viewer-close"],
    ["the larger picture's own note after Download", async (page) => {
      await fromRow(id, PICTURE)(page);
      await page.locator('.image-scrim [aria-label="Download"]').evaluate((el) => el.click());
    }, ".viewer-note", picture, !own],
    ["a live page", load(id), ".page-live-layer", title, !own],
    ["a live page, expanded", load(id, expand), ".page-live-layer", title, !own, ".page-live-tools > :last-child"],
    ["a pasted text", fromRow(id, ".paste-open"), ".paste-dialog", paste, !own, ".paste-close"],
    ["a linked document", fromRow(id, '.reply-body a[title^="docs/"]'), ".doc-dialog", doc, !own, ".doc-close"],
    ["the note after Download", fromRow(id, '[aria-label="Download picture"]'), ".toast", picture, !own],
  ]);
  opens.push(["Close on a larger picture", fromRow("01OWNVIEWS", PICTURE), ".image-scrim", "Close", true], ["Close on a live page", load("01OWNVIEWS", expand), ".page-live-layer", "Close preview", true]);
  // The canvas is named by what is drawn on it, so that it can be measured.
  const named = async (page, name, selector = ".inline-sketch canvas.static") => {
    await page.locator(selector).first().waitFor({ state: "attached" });
    await page.waitForTimeout(1200);
    await page.locator(selector).first().evaluate((el, name) => { el.title = name; }, name);
  };
  const sketch = (id, then = () => {}) => async (page) => {
    await fromRow(id, '.image-tools [aria-label="Sketch"]')(page);
    await named(page, "Drawing");
    await then(page);
  };
  const note = (words) => (page) => page.locator('.inline-sketch [aria-label="Sketch note"]').fill(words);
  const button = (page, name) => page.locator(".inline-sketch").getByRole("button", { name, exact: true }).click();
  // Kept, and read again from the disk as after Yoke quits.
  const reopened = async (page) => {
    await note("Kept sketch")(page);
    await button(page, "Keep draft");
    await page.waitForTimeout(600);
    await inYoke(page, "y.discardSketch(p.id)");
    await inYoke(page, "y.draw(p)");
    await named(page, "Drawing");
  };
  const past = async (page) => {
    await reopened(page);
    await named(page, "Past", ".sketch-history img");
    await page.locator(".sketch-history img").first().evaluate((el) => { el.alt = "Past"; el.scrollIntoView(); });
  };
  const exported = async (page, editor = ".inline-sketch") => {
    await page.locator(`${editor} [data-testid="main-menu-trigger"]`).evaluate((el) => el.click());
    await page.locator('[data-testid="image-export-button"]').evaluate((el) => el.click());
    await named(page, "Exported", ".ImageExportModal__preview canvas");
  };
  // Beside words already in the box, so it isn't sent at once.
  const attached = async (page) => {
    await page.locator(".side-panel .vc-text").first().evaluate((el) => { el.value = "Look"; el.dispatchEvent(new Event("input", { bubbles: true })); });
    await note("Attached sketch")(page);
    await button(page, "Send to chat");
    await page.locator(".side-panel .attach-tile").last().waitFor({ state: "attached" });
    // The recording's bar lies over it here.
    await page.addStyleTag({ content: ".screen-video-bar { display: none !important }" });
  };
  // As pressed before the recording: in it, a private picture's own buttons are blank too.
  const sent = (id, tile, button) => async (page) => {
    await fromRow(id, `.attach-tile[data-path*="${tile}-"] .attach-open`)(page);
    await page.locator(`.image-scrim ${button}`).evaluate((el) => el.click());
  };
  const sentSketch = (id, file, then = () => {}) => async (page) => {
    await page.evaluate((file) => localStorage.setItem(`yoke-mock-scene-${file}`, JSON.stringify({ type: "excalidraw", version: 2, source: "yoke", appState: {}, files: {}, elements: [{ type: "rectangle", id: "r", x: 0, y: 0, width: 300, height: 200, backgroundColor: "#c04020", fillStyle: "solid", strokeColor: "#c04020" }] })), file);
    await sent(id, "Sketch", ".viewer-edit")(page);
    await named(page, "Drawing");
    await then(page);
  };
  const keptAsSent = async (page) => {
    await button(page, "Keep draft");
    await page.waitForTimeout(600);
    await inYoke(page, "y.draw(p)");
    await page.locator(".sketch-history-name").first().evaluate((el) => el.scrollIntoView());
  };
  const removedOne = async (page) => {
    await keptAsSent(page);
    await page.locator(".sketch-history-remove").first().evaluate((el) => el.click());
    await page.locator(".sketch-history-undo").waitFor({ state: "attached" });
    await page.locator(".sketch-history-removed").evaluate((el) => el.scrollIntoView());
  };
  const sketches = [[false, "01PLAINVIEWS", `${SENT}11`, "Lynx"], [true, "01OWNVIEWS", `${SENT}12`, "Mole"]].flatMap(([own, id, file, caption]) => [
    ["a sketch on a picture", sketch(id), ".inline-sketch", "Drawing", !own, ".sketch-expand"],
    ["its note", sketch(id, note("Typed here")), ".inline-sketch", "Typed here", true],
    ["a sketch on a picture, kept and opened again", sketch(id, reopened), ".inline-sketch", "Drawing", !own, ".sketch-expand"],
    ["a past sketch's picture", sketch(id, past), ".sketch-history", "Past", !own],
    ["the canvas's Export image", sketch(id, exported), ".ImageExportModal__preview", "Exported", !own],
    ["an attached sketch in the message box", sketch(id, attached), ".side-panel .vc-box", "Attached sketch", !own],
    ["a sent sketch opened again", sentSketch(file, file), ".inline-sketch", "Drawing", !own, ".sketch-expand"],
    ["its caption, as the note", sentSketch(file, file), ".inline-sketch > label", caption, !own],
    ["its caption, under past sketches", sentSketch(file, file, keptAsSent), ".sketch-history", caption, !own],
    ["the line that offers Undo for a removed sketch", sentSketch(file, file, removedOne), ".sketch-history-removed", caption, !own],
    ["Undo in that line", sentSketch(file, file, removedOne), ".sketch-history-removed", "Undo", true],
    ["Export image over a larger picture", async (page) => {
      await sent(file, "Screenshot", '[aria-label="Sketch"]')(page);
      await named(page, "Drawing", ".viewer-annotation canvas.static");
      await exported(page, ".viewer-annotation");
    }, ".ImageExportModal__preview", "Exported", !own],
    ["the question about a screenshot", sent(file, "Screenshot", '[aria-label="Chat"]'), ".sel-tag", "from msg-01MA", !own],
    ["Close on that question", sent(file, "Screenshot", '[aria-label="Chat"]'), ".yk-pop", "×", true, ".yk-pop-close"],
    ["the screenshot in that question", sent(file, "Screenshot", '[aria-label="Chat"]'), ".yk-pop-thread", `Screenshot-${file}`, !own],
    ["what is typed in that question", async (page) => {
      await sent(file, "Screenshot", '[aria-label="Chat"]')(page);
      await page.locator(".yk-pop .vc-text").pressSequentially("Typed question");
    }, ".yk-pop-composer .vc-text", "Typed question", true],
  ]);
  // Scrolled to, as the chat opens at its end.
  const folded = (open = false) => async (page) => {
    const line = page.locator(".thread .chat-fold.of-posts > .chat-fold-line", { hasText: "3 agent updates" });
    await line.evaluate((el) => el.scrollIntoView({ block: "center" }));
    if (open) await line.click();
    await page.waitForTimeout(600);
  };
  // A message its agent hasn't started on, and Yoke's note that says so. They come last, as an answer after them ends the note.
  const unstarted = (then) => async (page) => {
    // In the saved chat, which the Inbox reads; the window takes it up by itself.
    await inYoke(page, 'const key = "yoke-mock-thread-01SEEDLOCAL"; localStorage.setItem(key, JSON.stringify([...JSON.parse(localStorage.getItem(key)), ...arg]))', [sentBy("01UNSTARTED", "Pelican dulcimer", true), { type: "agent_chat", id: "not-picked-up-01UNSTARTED", at: Date.now(), from: { name: "Yoke", project: "01SEEDLOCAL" }, to: { name: "you", project: "01SEEDLOCAL" }, reply_to: "01UNSTARTED", is_final: false,
      text: "<!-- yoke:needs-answer -->\nNot picked up: Concierge is busy and hasn't started on your message “Pelican dulcimer”. Check Concierge's live screen." }]);
    await page.waitForFunction(() => window.yoke.savedThread("01SEEDLOCAL")?.some((e) => e.id === "not-picked-up-01UNSTARTED"), null, { timeout: 15_000 });
    await then(page);
  };
  const places = [
    ...opens, ...sketches,
    ["a message in the chat", () => {}, ".thread .msg.me", "Zebra"],
    ["the line of agents' posts that are folded", folded(), ".thread .chat-fold-line", "3 agent updates", true],
    ...[["Gibbon", false], ["Numbat", false], ["Emu", false], ["Osprey", true]].map(([words, ordinary]) => ["a folded post, opened", folded(true), ".thread .chat-fold.of-posts", words, ordinary]),
    ["a progress note", (page) => inYoke(page, 'y.showInChat(p.id, "01WAITING#0")'), ".side-panel", "Panda"],
    ["an answer being written", (page) => inYoke(page, 'y.tookFrontText({ thread: p.id, id: "01WAITING", text: "Koala lute" }); y.render()'), ".being-written", "Koala"],
    ["a message on its way", (page) => inYoke(page, 'y.chat.sending.set(p.id, [{ id: "01SENDING", at: Date.now(), text: "Magpie trombone", context: arg, channel: "general" }]); y.showInChat(p.id, `${y.chat.threads.get(p.id).at(-1).id}#0`)', quoting(SHORT)), ".msg.pending", "Magpie"],
    ["Yoke's note that an agent hasn't started", unstarted((page) => page.locator(".thread .agent-needs-you", { hasText: "Not started yet" }).evaluate((el) => el.scrollIntoView({ block: "center" }))), ".thread .agent-needs-you", "Pelican"],
    ["that note in the Inbox", unstarted(inbox), ".inbox-items", "Pelican"],
    ["that note's Inbox card", unstarted(async (page) => { await inbox(page); await press(page, ".inbox-item", "Pelican"); }), ".inbox-card", "Pelican"],
    ["the line beside the chat", async (page) => {
      const card = page.locator(".rail-card:not([hidden])", { hasText: "Zebra" });
      const rail = await page.locator(".rail:has(> .rail-card)").first().boundingBox();
      await page.mouse.move(700, 20);
      for (let y = rail.y + rail.height - 2; y > rail.y && !(await card.count()); y -= 4) await page.mouse.move(rail.x + rail.width / 2, y);
    }, ".rail-card", "Zebra"],
    ...["Gecko", "Tapir"].map((words) => ["the card of a thread's newest replies", async (page) => {
      await page.mouse.move(700, 20);
      await page.locator('.thread .thread-bar[data-thread="01ORDINARY"]').hover({ position: { x: 8, y: 6 } });
      await page.locator("#thread-preview").waitFor();
    }, "#thread-preview", words]),
    ["a thread's answer", (page) => inYoke(page, "y.showInChat(p.id, `${arg}#0`)", SHORT), ".side-panel", "Quokka"],
    ["a thread's name", (page) => inYoke(page, "y.showInChat(p.id, `${arg}#0`)", SHORT), ".thread-name", "Zebra"],
    ["a thread's name as it is changed", async (page) => {
      await inYoke(page, "y.showInChat(p.id, `${arg}#0`)", SHORT);
      await page.locator(".thread-rename").evaluate((el) => el.click());
    }, ".thread-name", "Zebra"],
    ["a quote in a message", (page) => inYoke(page, 'y.showInChat(p.id, "01QUOTING#0")'), ".side-panel .reply-quote, .thread .reply-quote", "Zebra"],
    ["a quote in the message box", async (page) => {
      await inYoke(page, "y.showInChat(p.id, `${arg}#0`)", SHORT);
      await page.locator(".side-panel .msg").first().waitFor({ state: "attached" });
      await inYoke(page, 'y.replyTo(p, { id: arg, source: `message|${arg}`, from: "You", text: "Zebra xylophone" }); y.render()', SHORT);
    }, ".composer .reply-quote, .vc .reply-quote, .side-panel .reply-quote", "Zebra"],
    ["a picture's caption", (page) => inYoke(page, "y.showInChat(p.id, `${arg}#1`)", TASK), ".side-panel", "Puffin"],
    ["two asks side by side", (page) => inYoke(page, "y.showInChat(p.id, arg)", OTHER), ".reading-ask", "Zebra"],
    ["the list of threads", (page) => inYoke(page, "y.pickThreads({ all: true }); y.listThreads(p.id); y.render()"), ".threads-item", "Zebra"],
    ["a pinned message", (page) => inYoke(page, "y.pinThread(p.id, arg, true); y.render()", SHORT), ".pin-list", "Zebra"],
    ["Catch up", (page) => inYoke(page, "y.openCatchUp()"), "main.catch-up", "Quokka"],
    ["agents' lines to each other", (page) => inYoke(page, "y.openAgentChatLog(p.id)"), ".agent-chat", "Ibis"],
    ["an agent's panel", (page) => inYoke(page, 'y.openAgentPanel(p, "sous")'), ".agent-panel-line", "Ibis"],
    ["a person's panel", (page) => inYoke(page, 'y.togglePersonPanel(p, { name: "You", role: "host" })'), ".person-messages", "Zebra"],
    ["what a person is asked", (page) => inYoke(page, 'y.togglePersonPanel(p, { name: "You", role: "host" })'), ".person-section:not(.person-messages)", "Quokka"],
    ["a task's discussion", (page) => inYoke(page, 'y.openChatTask(p.id, "yoke-7k2.1", null)'), ".card-discussion", "Heron"],
    ["a task's pictures", (page) => inYoke(page, 'y.openChatTask(p.id, "yoke-7k2.1", null)'), ".task-media", "Puffin"],
    ["search results", async (page) => {
      await page.keyboard.press("Meta+k");
      await page.locator('.command-palette [role="combobox"]').fill("zebra");
    }, ".command-palette .command-snippet", "Zebra"],
    ["search in all chats", async (page) => {
      await page.locator(".chat-search").evaluate((el) => el.click());
      await page.locator('[role="dialog"][aria-label="Search chats"] [role="combobox"]').fill("zebra");
    }, '[aria-label="Search chats"] .command-snippet', "Zebra"],
    ["the Inbox", inbox, ".inbox-items", "Quokka"],
    ["a question's picture in the Inbox", inbox, ".inbox-items .inbox-pictures", "Toucan"],
    ["that picture, larger", async (page) => { await inbox(page); await page.locator(`.inbox-items .inbox-pictures ${PICTURE}`).first().evaluate((el) => el.click()); }, ".image-scrim", "Toucan"],
    ["a question's picture in its Inbox card", async (page) => { await inbox(page); await press(page, ".inbox-item", "Quokka"); }, ".inbox-card .inbox-pictures", "Toucan"],
    ["an Inbox card", async (page) => { await inbox(page); await press(page, ".inbox-item", "Quokka"); }, ".inbox-card", "Quokka"],
    ...["Stoat", "Crane"].map((words) => ["the talk in an Inbox card", async (page) => { await inbox(page); await press(page, ".inbox-item", "Quokka"); await press(page, ".inbox-card button", "Discuss"); }, ".card-chat-lines", words]),
    ["the Inbox, asking whether it worked", inbox, ".shipped-ask", "Otter"],
    ["a note about an Inbox card", async (page) => { await inbox(page); await press(page, ".shipped-ask", "Otter"); }, ".toast", "Newt"],
    ["a note that someone is mentioned", (page) => inYoke(page, `y.setView("board"); const e = y.chat.threads.get(p.id); y.noteThread(p.id, [...e, { type: "reply", id: "01WAITING", at: Date.now(), file: "m", seq: 1, is_final: true, text: "@" + y.ownHandles(p)[0] + " Moose zither" }], { role: "host", name: "You" })`), ".toast", "Moose"],
    ...[["the memory map", ".mem-project-plex", false], ["the memory map's panel", ".mem-map-detail", true]].map(([place, within, panel]) => [place, async (page) => {
      await page.evaluate((id) => {
        const was = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, ...rest) => {
          const got = await was(cmd, ...rest);
          const said = window.yoke.chat.threads.get("01SEEDLOCAL").find((e) => e.id === id && e.type === "reply");
          if (cmd === "memory_read" && got.moments?.length) got.moments = got.moments.slice(0, 3).map((m, i) => i ? m : { ...m, message: id, at: said.at, turn_ids: [] });
          return got;
        };
      }, SHORT);
      await inYoke(page, 'y.setView("memory")');
      await page.getByRole("button", { name: "Graph", exact: true }).click();
      for (const node of ['[data-node="group:decisions"]', '[data-node^="item:"][title*="fresher ranking"]', ...(panel ? [`[data-node^="chat:${SHORT}"]`] : [])]) {
        await page.locator(node).first().evaluate((el) => el.click());
        await page.waitForTimeout(700);
      }
    }, within, "Quokka"]),
    ["the audit log", async (page) => { await inYoke(page, "y.openAudit(p.id)"); await page.locator(".audit-row button", { hasText: "Show" }).last().click(); await page.locator(".audit-message").evaluate((el) => el.scrollIntoView()); }, ".audit-message", "Walrus"],
    ...["Bison", "Ferret"].map((words) => ["the window that asks about a selection", (page) => inYoke(page, "y.openPopover(p, { left: 400, top: 200, right: 600, bottom: 260 }, arg, () => {})", about), ".yk-pop-turn", words]),
  ];
  const only = process.env.PLACES?.split(",");
  const see = async (page, recording, place, within, words, ordinary = false) => {
    const got = await pixels(page, within, words);
    console.log(process.env.ENGINE ?? "chromium", recording ? "recording" : "before", place, JSON.stringify({ words, ...got }));
    return got.inView && got.drawn === (recording && !ordinary ? 0 : got.inView) ? null : `${place}, ${recording ? "recording" : "before"}: "${words}" ${got.drawn} of ${got.inView} drawn`;
  };
  // All of it is drawn with nothing recording, so the check can tell; and then only what is ordinary.
  for (const recording of [false, true]) {
    if (!only) {
      const page = await opened("light", copies, 1600);
      if (recording) await record(page);
      // By its words in the open thread: the mock's agents answer too, and change which answer is first.
      const thread = async (id, words) => {
        await page.evaluate((id) => { window.yoke.showInChat("01SEEDLOCAL", `${id}#0`); }, id);
        await page.locator(".side-panel .msg, .side-panel [data-msg]").filter({ hasText: words }).first().waitFor({ state: "attached" });
        await page.waitForTimeout(600);
        return ".side-panel";
      };
      const said = async (...place) => { const bad = await see(page, recording, ...place); if (bad) problems.push(bad); };
      const two = await thread("01ORDINARY", "Flat twelve");
      await said("two paragraphs", two, "Flat twelve");
      await said("two paragraphs", two, "Gate code");
      const bold = await thread("01ANOTHER", "harbour gate");
      await said("a bold phrase", bold, "harbour gate");
      await said("beside a bold phrase", bold, "by nine tonight");
      await said("an ordinary paragraph", bold, "An ordinary paragraph", true);
      await page.close();
    }
    // Three at a time, each in a page of its own.
    const left = places.values();
    await Promise.all(Array.from({ length: 3 }, async () => { for (const [place, open, within, words, ordinary, close] of left) {
      if (only && !only.includes(words)) continue;
      // Opened again when it went away before it was measured, as a redraw can close a card and a note goes by itself.
      let bad;
      for (let tries = 0; tries < 4; tries++) {
        const page = await opened("light", events, 1600, "calm&silent&shipped");
        if (recording) await record(page);
        await page.waitForTimeout(600);
        try {
          await open(page);
          await page.waitForFunction(([within, words]) => [...document.querySelectorAll(within)].some((el) => [el.textContent, ...[...el.querySelectorAll("input, textarea, canvas, img")].map((x) => x.value ?? (x.alt || x.title))].some((x) => x.includes(words))), [within, words], { timeout: 15_000 });
          await page.waitForTimeout(300);
          bad = await see(page, recording, place, within, words, ordinary);
          if (close && !bad) {
            await page.locator(close).click({ timeout: 5_000 });
            await page.waitForFunction((within) => !document.querySelector(within)?.closest('.image-scrim, .yk-pop, [aria-modal="true"]'), within, { timeout: 5_000 });
          }
        } catch (e) { bad = `${place}, ${recording ? "recording" : "before"}: ${e.message.split("\n")[0]}`; }
        if (bad) await page.screenshot({ path: `${out}/${words}-${recording ? "recording" : "before"}.png` });
        await page.close();
        if (!bad || / drawn$/.test(bad) && !/ 0 of 0 drawn$/.test(bad)) break;
      }
      if (bad) problems.push(bad);
    } }));
  }
  // A window that is blank is still open: no key acts behind it, and Escape closes one that it closes otherwise. An Inbox
  // card has nothing left in it to take the keyboard, so there Escape does nothing. A thread isn't over the window: its
  // keys do what they do in an ordinary one.
  const thread = (id) => (page) => inYoke(page, "y.showInChat(p.id, `${arg}#0`)", id);
  const windows = [
    ["a picture, by the arrow", enlarge(step), ".image-dialog", "Jackal", true],
    ["a picture in the Inbox", places.find(([place]) => place === "that picture, larger")[1], ".image-dialog", "Toucan", true],
    ["a live page, expanded", load("01OWNVIEWS", expand), '.page-live-layer[aria-modal="true"]', "Weasel", true],
    ["a pasted text", fromRow("01OWNVIEWS", ".paste-open"), ".paste-dialog", "Wombat", true],
    ["a linked document", fromRow("01OWNVIEWS", '.reply-body a[title^="docs/"]'), ".doc-dialog", "Yak", true],
    ["an Inbox card", places.find(([place]) => place === "an Inbox card")[1], ".inbox-card", "Quokka", false],
    ["a sketch over the window", sketch("01OWNVIEWS"), '.inline-sketch[aria-modal="true"]', "Drawing", true],
    ["a thread", thread("01OWNVIEWS"), ".side-panel", "Yak", thread("01PLAINVIEWS")],
  ];
  const keyed = async (open, view, keys) => {
    const page = await opened("light", events, 1600, "calm&silent&shipped");
    try {
      await record(page);
      await page.waitForTimeout(600);
      await open(page);
      await page.locator(view).waitFor({ state: "attached", timeout: 15_000 });
      await page.waitForTimeout(700);
      const look = () => page.evaluate((view) => {
        const { mode, view: on, selected } = window.yoke.state, el = document.querySelector(view), at = document.activeElement;
        return { open: !!el, blank: !!el && [el, ...el.querySelectorAll("[data-host-only]")].some((x) => x.matches("[data-host-only]") && getComputedStyle(x).visibility === "hidden"),
          behind: [mode.kind, on, selected, ...[".command-palette", ".side-panel"].map((x) => !!document.querySelector(x))].join(), outside: !!el && at !== document.body && !el.contains(at) };
      }, view);
      const looks = [await look()];
      for (const key of keys) {
        await page.keyboard.press(key);
        await page.waitForTimeout(400);
        looks.push(await look());
      }
      return looks;
    } finally { await page.close(); }
  };
  const arrows = ["ArrowUp", "ArrowDown", "ArrowRight"];
  // In a thread B and Command-K take the page away, so each gets a page of its own.
  const waiting = windows.flatMap((w) => (typeof w[4] === "function" ? [["b"], ["Meta+k"], [...arrows, "Escape"], ["Enter"]] : [["b", "Meta+k", ...arrows, "Escape"], ["Enter"]]).map((keys) => [...w, keys])).values();
  await Promise.all(Array.from({ length: 3 }, async () => { for (const [name, open, view, words, closes, keys] of waiting) {
    if (only && !only.includes(words)) continue;
    try {
      const [was, ...looks] = await keyed(open, view, keys);
      const other = typeof closes === "function" && (await keyed(closes, view, keys)).slice(1);
      console.log(process.env.ENGINE ?? "chromium", "keys", name, keys.map((key, i) => `${key}: ${JSON.stringify(looks[i])}`).join(" "));
      if (!was.open || !was.blank) problems.push(`${name}: not blank: ${JSON.stringify(was)}`);
      for (const [i, key] of keys.entries()) {
        const now = looks[i], wanted = other ? other[i] : { open: !(key === "Escape" && closes), behind: was.behind, outside: false };
        // Return can press the Close that has the keyboard.
        if (now.behind !== wanted.behind || now.outside !== wanted.outside || (key !== "Enter" && now.open !== wanted.open)) problems.push(`${name}, ${key}: ${JSON.stringify(now)}, not ${JSON.stringify(wanted)}`);
      }
    } catch (e) { problems.push(`${name}, ${keys[0]}: ${e.message.split("\n")[0]}`); }
  } }));
} finally {
  await browser.close();
}
assert.deepEqual(problems, []);
console.log("recording area check passed");
