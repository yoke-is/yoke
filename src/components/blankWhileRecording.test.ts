// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chat } from "../chat";
import type { ChatEvent } from "../thread";
import { startSelectionVideo } from "./selectionVideo";

const mine = (id: string, words: string, only = true) => ({ type: "sent", id, at: 1, to: "p", label: "Concierge", author: { name: "You", role: "host" }, text: `${only ? '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\n' : ""}${words}` }) as unknown as ChatEvent;
const WORDS = "made up words for this one test";

let stopped: (saved: { path: string; early: boolean } | null) => void;
const commands: string[] = [];
const call = vi.fn((cmd: string): Promise<unknown> => {
  commands.push(cmd);
  if (cmd === "screen_video_start") return Promise.resolve({ cap: 600, sound: true, x: 0, y: 0 });
  if (cmd === "screen_video_stop") return new Promise((r) => (stopped = r));
  return Promise.resolve(cmd === "screen_video_recording");
});
const app = () => document.querySelector<HTMLElement>("#app")!;
const bar = () => document.querySelector<HTMLElement>(".screen-video-bar")!;
const SAID = "Your private iMessages, and words that repeat them, are blank in Yoke until this recording ends.";
/** Whether `el` is blank, or in something that is. */
const blank = (el: Element | null) => !!document.documentElement.closest("[data-blank-host-only]") && !!el!.closest("[data-host-only], [data-repeats-host-only]");
/** All that runs before a browser paints a change: no timer, no frame. */
const beforePaint = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
const record = () => startSelectionVideo(call as never, { left: 10, top: 10, right: 300, bottom: 200 }, () => {});
const press = (name: string) => [...bar().querySelectorAll("button")].find((b) => b.textContent === name)!.click();
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  commands.length = 0;
  document.body.innerHTML = '<div id="app"><div class="list"><p id="plain">An ordinary line about the plan</p></div></div>';
  // No layout here: whatever is in the page counts as drawn.
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  chat.threads.set("p", [mine("A", WORDS), mine("B", "an ordinary message with enough words in it", false)]);
});
afterEach(async () => {
  if (commands.at(-1) !== "screen_video_stop") press("Stop");
  stopped(null);
  await settle();
  press("Close");
  chat.threads.clear();
  vi.restoreAllMocks();
});

it("a row that arrives, and several in a row, are blank before they are painted; the recording goes on and says so once", async () => {
  await record();
  expect(bar().textContent).not.toContain("private iMessages");
  for (const n of [1, 2, 3]) {
    app().querySelector(".list")!.insertAdjacentHTML("beforeend", `<div class="msg" data-host-only id="row${n}"><p>short</p></div>`);
    await beforePaint();
    expect(blank(document.querySelector(`#row${n} p`))).toBe(true);
    expect(bar().textContent!.split(SAID)).toHaveLength(2);
  }
  expect(blank(document.querySelector("#plain"))).toBe(false);
  expect(commands).not.toContain("screen_video_stop");
});

it("words that repeat one are blank wherever they come, and what is beside them isn't", async () => {
  await record();
  app().insertAdjacentHTML("beforeend", `
    <section id="panel"><h2>A panel</h2><p id="repeat">He wrote: made up <b>words for this</b> one test.</p></section>
    <p id="hover" title="${WORDS}">made up…</p><input id="field"><p id="other">An ordinary message with enough words in it</p>
    <span class="msg-pill" data-cites="A">message</span><span class="msg-pill" id="plain-pill" data-cites="B">message</span>`);
  await beforePaint();
  for (const id of ["#repeat", "#hover", "[data-cites=A]"]) expect(blank(document.querySelector(id)), id).toBe(true);
  for (const id of ["#panel h2", "#other", "#plain", "#field", "#plain-pill"]) expect(blank(document.querySelector(id)), id).toBe(false);
  // Typed, which changes nothing in the page itself.
  const field = document.querySelector<HTMLInputElement>("#field")!;
  field.value = `so, ${WORDS}`;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  expect(blank(field)).toBe(true);
  // The same place with other words shows again.
  document.querySelector("#repeat")!.textContent = "Something else entirely now";
  await beforePaint();
  expect(blank(document.querySelector("#repeat"))).toBe(false);
});

it("words that come one at a time are blank by the one that makes them a copy", async () => {
  await record();
  const line = app().appendChild(document.createElement("p"));
  for (const [i, word] of WORDS.split(" ").entries()) {
    line.append(Object.assign(document.createElement("span"), { textContent: `${word} ` }));
    await beforePaint();
    expect(blank(line)).toBe(i >= 4);
  }
});

it("a copy that goes on past a bold phrase, a link or a paragraph is blank whole", async () => {
  await record();
  const copies = {
    bold: "So: <b>made up words for this</b> one test",
    before: "made up <a>words for this one test</a>",
    hover: 'made up <a title="A page about it">words</a> for this',
    paragraphs: "<p>made up words for</p><p>this one test</p>",
    parts: "<p>made up words for this</p><p>one test</p>",
  };
  app().insertAdjacentHTML("beforeend", Object.entries(copies).map(([id, html]) => `<section><div id="${id}">${html}</div><p>What comes after it</p></section>`).join(""));
  await beforePaint();
  for (const id in copies) {
    const copy = document.querySelector(`#${id}`)!;
    expect([id, blank(copy), blank(copy.nextElementSibling)]).toEqual([id, true, false]);
  }
});

it("says so for a row that is the host's alone, with no such message in a thread read so far", async () => {
  chat.threads.clear();
  await record();
  app().insertAdjacentHTML("beforeend", "<div data-host-only>short</div>");
  await beforePaint();
  expect(bar().textContent).toContain(SAID);
});

it("what is out of sight, scrolled away or in a closed panel, is blank before it can show", async () => {
  app().insertAdjacentHTML("beforeend", `<div style="height:50px;overflow:auto"><p style="margin-top:900px" id="far">${WORDS}</p></div><aside hidden><p id="closed">${WORDS}</p></aside>`);
  await record();
  expect([blank(document.querySelector("#far")), blank(document.querySelector("#closed"))]).toEqual([true, true]);
});

it("words already in the page are blank once a message with them comes", async () => {
  await record();
  chat.threads.set("p", [...chat.threads.get("p")!, mine("C", "ordinary line about the plan")]);
  app().append("a redraw");
  await beforePaint();
  expect(blank(document.querySelector("#plain"))).toBe(true);
});

it("the same with nothing else changing, also while the recorder is stopping", async () => {
  await record();
  press("Stop");
  await settle();
  chat.threads.set("p", [...chat.threads.get("p")!, mine("C", "ordinary line about the plan")]);
  await vi.waitFor(() => expect(blank(document.querySelector("#plain"))).toBe(true), { timeout: 1500 });
});

it("stays blank after Stop until the recorder has stopped, also for one that comes in the same moment", async () => {
  await record();
  app().insertAdjacentHTML("beforeend", `<p id="late">${WORDS}</p>`);
  press("Stop");
  await beforePaint();
  expect(blank(document.querySelector("#late"))).toBe(true);
  app().insertAdjacentHTML("beforeend", `<p id="later">${WORDS}</p>`);
  await settle();
  expect(blank(document.querySelector("#later"))).toBe(true);
  stopped({ path: "/tmp/Yoke-video-1.mp4", early: false });
  await settle();
  expect(bar().textContent).toContain("Video saved: Yoke-video-1.mp4");
  expect(bar().textContent).toContain("Parts of Yoke were blank while it recorded, to leave out private iMessages. Watch the video before you share it.");
  expect(document.querySelector("[data-blank-host-only], [data-repeats-host-only]")).toBeNull();
});

it("an ordinary recording says nothing of it, and a refused start leaves nothing blank", async () => {
  chat.threads.set("p", [mine("B", WORDS, false)]);
  call.mockImplementationOnce(async () => { throw { kind: "failed" }; });
  await record();
  expect(document.querySelector("[data-blank-host-only]")).toBeNull();
  await record();
  app().insertAdjacentHTML("beforeend", `<p id="fine">${WORDS}</p>`);
  await beforePaint();
  expect(blank(document.querySelector("#fine"))).toBe(false);
  press("Stop");
  stopped({ path: "/tmp/Yoke-video-1.mp4", early: false });
  await settle();
  expect(bar().textContent).not.toContain("private iMessages");
});
