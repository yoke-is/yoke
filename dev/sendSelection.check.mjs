// Drags a box over the window and sends it to an agent, in light and dark, Chromium and WebKit.
//   python3 scripts/check-ui.py -- node dev/sendSelection.check.mjs [screenshot directory]
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright-core";

const output = process.argv[2];
const url = new URL(process.env.YOKE_MOCK_URL);
url.searchParams.set("update", "none");

async function run(engine, name, colorScheme, size, large = false) {
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: size, colorScheme });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url.href);
    await page.locator("html[data-mock-ready]").waitFor();
    await page.evaluate(() => {
      const card = document.createElement("div");
      card.id = "selected-card";
      card.setAttribute("data-yoke-context", JSON.stringify({ kind: "region", text: "Save is greyed out" }));
      card.style.cssText = "position: fixed; left: 300px; top: 300px; width: 160px; height: 60px; background: #ddd; z-index: 20";
      document.body.append(card);
    });
    await page.mouse.move(304, 304);
    await page.mouse.down();
    await page.mouse.move(450, 350, { steps: 5 });
    await page.mouse.up();
    const viewer = page.getByRole("dialog", { name: "Selection" });
    await viewer.getByRole("button", { name: "Send to agent" }).click();
    // The mock's picture is small; a real one can be as large as the window.
    if (large) await viewer.locator("img").evaluate(async (img, [w, h]) => {
      const c = Object.assign(document.createElement("canvas"), { width: w, height: h });
      c.getContext("2d").fillRect(0, 0, w, h);
      img.src = c.toDataURL("image/png");
      await img.decode();
    }, [size.width, size.height]);
    const panel = viewer.getByRole("group", { name: "Send to agent" });
    const options = await panel.locator("option").allTextContents();
    assert.ok(options.some((o) => o.includes("Codex")) && options.some((o) => o.includes("Claude Code")), options.join(", "));
    const picked = options.find((o) => o.includes("Codex"));
    await panel.locator("select").selectOption({ label: picked });
    await panel.locator("textarea").fill("Why is Save greyed out?");
    for (const control of ["select", "textarea", "button"]) {
      const b = await panel.locator(control).boundingBox();
      assert.ok(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= size.width && b.y + b.height <= size.height, `${control} is off screen: ${JSON.stringify(b)}`);
    }
    if (output) await page.screenshot({ path: `${output}/${name}-panel.png` });
    await panel.getByRole("button", { name: "Send", exact: true }).click();
    const agent = picked.split(" · ")[0];
    await page.waitForFunction((a) => document.querySelector(".viewer-note")?.textContent.startsWith(`Queued for ${a}`), agent);
    if (output) await page.screenshot({ path: `${output}/${name}-sent.png` });
    const sent = await page.evaluate(() => window.__yokeTickets.filter((t) => t.body.includes("Why is Save greyed out?")));
    assert.equal(sent.length, 1);
    assert.ok(sent[0].cook, "it went to an agent, not the Concierge");
    assert.match(sent[0].body, /^\[Sent from a selection in Yoke\]\n/);
    assert.match(sent[0].body, /Save is greyed out/);
    assert.match(sent[0].body, /Attached:\n- \/.*\.png/);
    await page.keyboard.press("Escape");
    // The chat keeps it, with what was selected.
    await page.locator(".msg.me").filter({ hasText: "Why is Save greyed out?" }).filter({ hasText: "Save is greyed out" }).first().waitFor();
    if (output) await page.screenshot({ path: `${output}/${name}-chat.png` });
    assert.deepEqual(errors, []);
    console.log(`${name} passed`);
  } catch (e) {
    throw new Error(`${name}: ${e.message}`);
  } finally {
    await browser.close();
  }
}

/** Boxes `from` to `to`, sends the box to the first agent and gives the viewer's last word on it. */
async function sendBox(page, from, to = from) {
  // A redraw can take a row away between finding it and measuring it.
  const box = async (el) => (await el.boundingBox()) ?? box(el);
  const [a, b] = [await box(from), await box(to)];
  await page.keyboard.down("Alt");
  await page.mouse.move(a.x + 8, a.y + 4);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width - 8, b.y + b.height - 4, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await page.getByRole("dialog", { name: "Selection" }).getByRole("button", { name: "Send to agent" }).click();
  await page.locator(".viewer-send-options").getByRole("button", { name: "Send", exact: true }).click();
  const note = page.locator(".viewer-note").filter({ hasText: /Queued|Couldn't/ });
  const said = await note.innerText();
  await page.keyboard.press("Escape");
  if (said.startsWith("Couldn't")) await page.keyboard.press("Escape");
  return said;
}

/** What a private channel says stays there from the Inbox and Threads; a guest's held picture is drawn. */
async function channels(engine, guest) {
  const name = `${engine.name()}-${guest ? "guest" : "private"}`;
  const browser = await engine.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.setDefaultTimeout(10_000);
    await page.goto(`${url.href}&demochannels&calm&silent&relay=up&${guest ? "mode=guest&held" : "members=3"}`);
    await page.locator("html[data-mock-ready]").waitFor();
    if (guest) {
      await page.locator('[data-channel="c-launch"]').click();
      assert.match(await sendBox(page, page.locator('[data-msg="01MSGLAUNCH1"]')), /^Queued for /);
      const bubble = page.locator(".msg.pending .bubble");
      await bubble.locator("img").waitFor();
      assert.doesNotMatch(await bubble.innerText(), /base64/);
      const [b, chat] = [await bubble.boundingBox(), await page.locator("main.chat").boundingBox()];
      assert.ok(b.x >= chat.x && b.x + b.width <= chat.x + chat.width, "the bubble fits the chat");
    } else {
      const app = (f, ...args) => page.evaluate(async ([f, args]) => (await import("/src/app.ts"))[f](...args), [f, args]);
      const id = "01SEEDLOCAL";
      for (const [msg, text] of [["01MSGDESIGN1", "Is the round icon final?"], ["01MSGLAUNCH1", "Is Thursday final?"]])
        await app("call", "chat_record", { id, event: { type: "reply", id: msg, at: Date.now(), file: `${msg}.md`, seq: null, is_final: true, text: `<!-- yoke:needs-answer -->\n${text}` } });
      const sent = async () => Object.entries((await app("call", "channels_list", { id })).placed).filter(([m]) => !/^01MSG(DESIGN|LAUNCH|HIRING)/.test(m)).map(([, c]) => c);
      await app("setMode", { kind: "inbox" });
      const row = (text) => page.locator(".inbox-item").filter({ hasText: text });
      await row("round icon").waitFor();
      await row("Thursday final").waitFor();
      // Before one goes: a question answered leaves the Inbox.
      const rows = page.locator(".inbox-items").filter({ hasText: "round icon" }).locator(".inbox-item");
      assert.match(await sendBox(page, rows.first(), rows.last()), /more than one channel/);
      assert.match(await sendBox(page, row("round icon")), /^Queued for /);
      assert.deepEqual(await sent(), ["c-design"], "from the Inbox");
      await app("setMode", { kind: "view" });
      await app("setView", "chat");
      await page.locator(".threads-row").click();
      assert.match(await sendBox(page, page.locator('.threads-item[data-thread="01MSGDESIGN1"]')), /^Queued for /);
      assert.deepEqual(await sent(), ["c-design", "c-design"], "from Threads");
    }
    if (output) await page.screenshot({ path: `${output}/${name}.png` });
    console.log(`${name} passed`);
  } catch (e) {
    throw new Error(`${name}: ${e.message}`);
  } finally {
    await browser.close();
  }
}

const results = await Promise.allSettled([
  channels(chromium, false),
  channels(webkit, false),
  channels(chromium, true),
  run(chromium, "chromium-light", "light", { width: 1280, height: 860 }),
  run(webkit, "webkit-dark", "dark", { width: 1280, height: 860 }, true),
  run(chromium, "chromium-short", "light", { width: 760, height: 520 }, true),
]);
const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
if (failed.length) throw new AggregateError(failed, failed.map((e) => e.message).join("\n"));
