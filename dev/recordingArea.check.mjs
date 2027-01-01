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
try {
  for (const colorScheme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 1180, height: 800 }, colorScheme });
    await page.addInitScript(() => {
      MediaDevices.prototype.getUserMedia = async () => { throw new DOMException("", "NotAllowedError"); };
      localStorage.setItem("yoke-mock-thread-01SEEDLOCAL", JSON.stringify([
        { type: "sent", id: "01ORDINARY", at: Date.now() - 600_000, to: "01SEEDLOCAL", label: "Concierge", author: { name: "You", role: "host" }, text: "An ordinary message about the plan." },
      ]));
    });
    await page.goto(`${process.env.YOKE_MOCK_URL}?calm`);
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.locator('.msg[data-msg^="01ORDINARY"]').first().waitFor();
    await page.evaluate(async () => {
      const { startSelectionVideo } = await import("/src/components/selectionVideo.ts");
      window.commands = [];
      await startSelectionVideo((cmd, args) => { window.commands.push(cmd); return cmd === "screen_video_stop" ? new Promise((r) => { window.finish = () => r({ path: "/tmp/Yoke-video-1.mp4", early: false }); }) : window.__TAURI_INTERNALS__.invoke(cmd, args); }, { left: 300, top: 60, right: 1100, bottom: 600 }, () => {});
    });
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
      const visible = (el) => { for (let a = el; a; a = a.parentElement) if (getComputedStyle(a).opacity === "0") return false; return el.getClientRects().length > 0; };
      const add = (...n) => { chat.threads.set("01SEEDLOCAL", [...chat.threads.get("01SEEDLOCAL"), ...n.map(sent)]); render(); };
      if (scene === "arrives") add(1);
      if (scene === "several") add(2, 3, 4);
      if (scene === "panel") {
        const panel = Object.assign(document.createElement("div"), { className: "check-panel" });
        panel.style.cssText = "position:fixed;left:400px;top:150px;width:400px;background:var(--paper);padding:20px;z-index:50";
        panel.innerHTML = "<p>A panel that repeats it: <span></span></p>";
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
    }
    const said = await bar.textContent();
    if (!/are blank in Yoke until this recording ends/.test(said)) problems.push(`${colorScheme}: the bar doesn't say so`);
    await page.screenshot({ path: `${out}/recording-area-${colorScheme}.png` });
    await bar.screenshot({ path: `${out}/recording-area-bar-${colorScheme}.png` });
    assert(!(await page.evaluate(() => window.commands)).includes("screen_video_stop"), "the recording goes on");
    if (await page.getByText("An ordinary message about the plan.").first().evaluate((el) => getComputedStyle(el.closest(".msg")).opacity) !== "1") problems.push("an ordinary message is blank");
    const last = await seen("stopping");
    if (!last.rows || last.shown) problems.push(`${colorScheme} stopping: ${JSON.stringify(last)}`);
    await page.evaluate(() => window.finish());
    await bar.getByRole("button", { name: "Show in Finder", exact: true }).waitFor();
    await bar.screenshot({ path: `${out}/recording-area-saved-${colorScheme}.png` });
    if (await page.evaluate(() => [...document.querySelectorAll(".msg[data-host-only]")].some((el) => getComputedStyle(el).opacity === "0"))) problems.push("still blank after the recording");
    await page.close();
  }
} finally {
  await browser.close();
}
assert.deepEqual(problems, []);
console.log("recording area check passed");
