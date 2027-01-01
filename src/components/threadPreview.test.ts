// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeReply } from "../replyLogic";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const app = {
  call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(), selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), rooms: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const png = "data:image/png;base64,iVBORw0KGgo=";
const sent = (id: string, at: number, text: string, over: object = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...over });
const answer = (id: string, at: number, text: string, over: object = {}) => ({ type: "reply", id, at, file: `${id}-${at}.md`, seq: null, is_final: true, text, ...over });
const under = (id: string) => ({ context: encodeReply({ id, source: `message|${id}`, from: "Owner", text: "x" }) });
// A day ahead, so that a run slowed by a busy computer never catches up with it: a reply from before now counts as read.
const later = Date.now() + 86_400_000;
const base = [
  sent("a", 1, "Which logo?"), answer("a", 2, `<!-- yoke:needs-answer -->\n**This** one.\n\n![Logo](${png})`),
  sent("b", 3, "Nice", { ...under("a"), author: { role: "guest", id: "m1", name: "Sam Lee" } }), answer("b", later, "Thanks."),
  sent("z", 5, "Something else"), answer("z", 6, "Looking.", { is_final: false }),
];

async function start(events: unknown[] = base) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { threadPanel } = await import("./threadPanel");
  const threads = await import("../threadOpen");
  const { keepingFocus } = await import("../dom");
  chat.threads.set("p", events as never);
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  const draw = () => keepingFocus(() => root.replaceChildren(...[chatView(p as never), threadPanel(p as never, "")].filter((x) => x !== null)));
  app.render.mockImplementation(draw);
  draw();
  return { chat, draw, root, ...threads };
}
const bar = (root = "a") => document.querySelector<HTMLButtonElement>(`.thread .thread-bar[data-thread="${root}"]`)!;
const card = () => document.querySelector<HTMLElement>(".thread-preview");
const rows = () => [...document.querySelectorAll<HTMLElement>(".thread-preview-row")].map((r) => [r.querySelector("b")!.textContent, r.querySelector("p")!.textContent]);
const pointer = (type: string, on: EventTarget, more: object = {}) => on.dispatchEvent(new PointerEvent(type, { bubbles: type !== "pointerleave" && type !== "pointerenter", pointerType: "mouse", ...more }));
/** The pointer leaves the line, for elsewhere on the page. */
const leave = () => { pointer("pointerleave", bar()); pointer("pointerover", document.body, { clientX: 500, clientY: 500 }); };
const key = (k: string, on: EventTarget = document.body) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
  on.dispatchEvent(e);
  return e;
};
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const rest = async (root = "a") => { pointer("pointerover", bar(root), { clientY: 1 }); pointer("pointerenter", bar(root)); pointer("pointermove", bar(root)); await wait(600); };
const tabTo = async (root = "a") => { key("Tab"); bar(root).focus(); await wait(600); };

/** Lay the replies out, which happy-dom doesn't: each `tall(text)` high, in a list `room` high. */
const layOut = (room: number, tall: (text: string) => number) => {
  const heightOf = (row: Element) => tall(row.querySelector("p")!.textContent!);
  const isList = (el: Element) => el.matches(".thread-preview-list");
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isList(this) ? room : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return isList(this) ? [...this.children].reduce((sum, row) => sum + heightOf(row), 0) : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".thread-preview-row") ? heightOf(this) : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    if (!this.matches(".thread-preview-row")) return 0;
    const before = [...this.parentElement!.children];
    return before.slice(0, before.indexOf(this)).reduce((sum, row) => sum + heightOf(row), 0);
  });
  // As a browser does, never past either end.
  const at = new WeakMap<Element, number>();
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) { return at.get(this) ?? 0; });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, to: number) { at.set(this, Math.max(0, Math.min(to, this.scrollHeight - this.clientHeight))); });
};
const list = () => card()!.querySelector<HTMLElement>(".thread-preview-list")!;
const scrollTo = (to: number) => { list().scrollTop = to; list().dispatchEvent(new Event("scroll")); };
const fades = () => ["more-above", "more-below"].filter((c) => list().classList.contains(c));

describe("the preview of a thread", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) });
  });
  afterEach(() => {
    // Listeners on the document outlive a test's modules: an open preview closes first.
    key("Escape");
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("opens once the pointer rests on the line, with the replies in order as plain words", async () => {
    await start();
    pointer("pointerenter", bar());
    await wait(100);
    expect(card(), "not in passing").toBeNull();
    await wait(500);
    expect(rows()).toEqual([["AD", "This one.\n\n[Image: Logo]"], ["Sam Lee", "Nice"], ["AD", "Thanks."]]);
    expect(card()!.querySelector(".thread-preview-count")!.textContent).toBe("3 replies");
    expect(card()!.querySelector("a, button, img, input, [tabindex], [data-msg]"), "read-only, and nothing the chat could take for its own message").toBeNull();
    expect(document.getElementById(bar().getAttribute("aria-describedby")!)).toBe(card());
  });

  it("marks the rows of a message only the host sees and of its answer", async () => {
    await start([base[0], base[1], sent("b", 3, "<!-- yoke:imessage quoted Private. -->\nNice", under("a")), answer("b", later, "Thanks.")]);
    await rest();
    expect([...document.querySelectorAll(".thread-preview-row")].map((r) => r.hasAttribute("data-host-only"))).toEqual([false, true, true]);
  });

  it("leaves out the front line's reply, which the channel shows", async () => {
    const t = await start();
    t.chat.threads.set("p", [base[0], { type: "reply", id: "a", at: 2, file: "front-a", seq: null, is_final: true, text: "Passing it on." }, ...base.slice(1)] as never);
    t.draw();
    pointer("pointerenter", bar());
    await wait(600);
    expect(rows()).toEqual([["AD", "This one.\n\n[Image: Logo]"], ["Sam Lee", "Nice"], ["AD", "Thanks."]]);
  });

  it("doesn't open for a pointer that left, a finger or a press being dragged across", async () => {
    await start();
    pointer("pointerenter", bar());
    await wait(100);
    leave();
    await wait(600);
    expect(card()).toBeNull();
    pointer("pointerenter", bar(), { pointerType: "touch" });
    await wait(600);
    expect(card()).toBeNull();
    pointer("pointerenter", bar(), { buttons: 1 });
    await wait(600);
    expect(card()).toBeNull();
  });

  it("doesn't open on a line that came under a still pointer", async () => {
    await start();
    pointer("pointerover", bar());
    pointer("pointerenter", bar());
    await wait(600);
    expect(card()).toBeNull();
  });

  it("opens on the line that replaced the one rested on, unless the pointer has gone", async () => {
    const t = await start();
    const more = (n: number) => { t.chat.threads.set("p", [...base, ...Array.from({ length: n }, (_, i) => answer("b", later + 1 + i, `More ${i}`))] as never); t.draw(); };
    // The browser may say nothing about a pointer that lies still over the new one.
    const was = bar();
    pointer("pointerenter", was);
    await wait(100);
    more(1);
    expect(bar()).not.toBe(was);
    await wait(600);
    expect(rows().at(-1)).toEqual(["AD", "More 0"]);
    key("Escape");
    leave();
    pointer("pointerenter", bar());
    await wait(100);
    more(2);
    pointer("pointermove", document.body, { clientX: 500, clientY: 500 });
    await wait(600);
    expect(card()).toBeNull();
  });

  it("stays while the pointer is on it, and closes after it leaves both", async () => {
    await start();
    await rest();
    pointer("pointermove", document.body);
    await wait(50);
    pointer("pointermove", card()!.querySelector("p")!);
    await wait(2000);
    expect(card()).not.toBeNull();
    pointer("pointermove", document.body);
    await wait(600);
    expect(card()).toBeNull();
  });

  it("opens the thread when pressed, as the line does, and never beside the open thread", async () => {
    const t = await start();
    await rest();
    card()!.click();
    expect(t.openThread("p")).toMatchObject({ root: "a" });
    expect(card()).toBeNull();
    await rest();
    expect(card(), "that thread is open already").toBeNull();
    t.dropThread();
    t.draw();
    await rest();
    pointer("pointerdown", bar());
    bar().click();
    expect(t.openThread("p")).toMatchObject({ root: "a" });
    expect(card()).toBeNull();
  });

  it("closes on Escape alone, and stays closed until the pointer comes back", async () => {
    await start();
    await rest();
    const others = vi.fn();
    document.body.addEventListener("keydown", others);
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(card()).toBeNull();
    expect(others, "nothing else closes with it").not.toHaveBeenCalled();
    pointer("pointermove", bar());
    await wait(600);
    expect(card()).toBeNull();
    expect(key("Escape").defaultPrevented, "the next one is the app's").toBe(false);
    document.body.removeEventListener("keydown", others);
    leave();
    await rest();
    expect(card()).not.toBeNull();
  });

  it("opens for the line reached with Tab, not when focus is put back there, and closes as focus goes", async () => {
    await start();
    await tabTo();
    expect(rows()).toHaveLength(3);
    pointer("pointermove", document.body);
    await wait(600);
    expect(card(), "the pointer elsewhere doesn't close it").not.toBeNull();
    bar().blur();
    await wait(600);
    expect(card()).toBeNull();
    key("Escape");
    bar().focus();
    await wait(600);
    expect(card(), "as closing a thread does").toBeNull();
  });

  it("closes for a pointer that flicks away after a preview that something else closed", async () => {
    await start();
    await rest();
    pointer("pointermove", document.body);
    await wait(100);
    pointer("pointerdown", document.body);
    expect(card()).toBeNull();
    leave();
    await rest();
    expect(card()).not.toBeNull();
    pointer("pointermove", document.body);
    await wait(600);
    expect(card()).toBeNull();
  });

  it("opens at the next rest on the line after Escape with the pointer on the preview", async () => {
    await start();
    await rest();
    leave();
    pointer("pointermove", card()!);
    key("Escape");
    expect(card()).toBeNull();
    await rest();
    expect(card()).not.toBeNull();
  });

  it("opens at the next rest after Escape on a line that was replaced, which hears of no pointer leaving", async () => {
    const t = await start();
    await rest();
    t.chat.threads.set("p", [...base, answer("b", later + 1, "One more.")] as never);
    t.draw();
    await wait(50);
    pointer("pointermove", bar());
    key("Escape");
    pointer("pointermove", document.body, { clientX: 500, clientY: 500 });
    await rest();
    expect(card()).not.toBeNull();
  });

  it("opens again for a pointer that left the window from the line and came straight back", async () => {
    await start();
    await rest();
    key("Escape");
    pointer("pointerleave", bar());
    await rest();
    expect(card()).not.toBeNull();
  });

  it("still opens for the pointer on a line whose preview the keyboard closed", async () => {
    await start();
    await tabTo();
    key("Escape");
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(bar());
    await rest();
    expect(card()).not.toBeNull();
  });

  it("stays through a redraw that keeps the line's focus, and closes when one loses it", async () => {
    const t = await start();
    await tabTo();
    t.draw();
    await wait(600);
    expect(card()).not.toBeNull();
    t.root.replaceChildren(...t.root.childNodes);
    (document.activeElement as HTMLElement | null)?.blur();
    await wait(600);
    expect(card()).toBeNull();
  });

  it("doesn't mark the thread read", async () => {
    const t = await start();
    expect(bar().classList.contains("unread")).toBe(true);
    await rest();
    expect(card()).not.toBeNull();
    t.draw();
    expect(t.threadUnread("p", "a", later)).toBe(true);
    expect(bar().classList.contains("unread")).toBe(true);
  });

  it("takes in a reply that comes while it is open, and closes when the line goes", async () => {
    const t = await start();
    await rest();
    t.chat.threads.set("p", [...base, answer("b", later + 1, "One more.")] as never);
    t.draw();
    await wait(50);
    expect(rows().at(-1)).toEqual(["AD", "One more."]);
    expect(card()!.querySelector(".thread-preview-count")!.textContent).toBe("4 replies");
    t.chat.threads.set("p", [sent("z", 5, "Something else")] as never);
    t.draw();
    await wait(50);
    expect(card()).toBeNull();
  });

  it("has no line for an answer that only marks its message as room conversation, and never shows one", async () => {
    const room = (id: string, at: number) => answer(id, at, "<!-- yoke:room-conversation -->");
    const t = await start([sent("r", 1, "See you at three"), room("r", later)]);
    expect(bar("r")).toBeNull();
    expect(document.querySelectorAll(".reply-body")).toHaveLength(0);
    // The same answer beside a person's reply.
    t.chat.threads.set("p", [...base.slice(0, 3), room("b", later)] as never);
    t.markThreadRead("p", "a", 3);
    t.draw();
    expect(bar().textContent).toContain("2 replies");
    expect(bar().classList.contains("unread")).toBe(false);
    await rest();
    expect(rows().map(([, text]) => text)).toEqual(["This one.\n\n[Image: Logo]", "Nice"]);
    bar().click();
    expect([...document.querySelectorAll(".thread-panel .msg.spoken .reply-body")].map((b) => b.textContent!.trim())).toEqual(["This one.Logo"]);
  });

  it("shows progress only while there is no answer, and says so", async () => {
    await start([...base, answer("a", 1.5, "Checking.", { is_final: false })]);
    await rest();
    expect(rows().map(([, text]) => text)).not.toContain("Checking.");
    key("Escape");
    await rest("z");
    expect(rows()).toEqual([["AD", "Looking."]]);
    expect(card()!.querySelector(".thread-preview-count")!.textContent).toBe("Progress so far");
  });

  it("closes when a reply comes and the line moves from under the pointer or out of the chat", async () => {
    let top = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.matches(".thread-bar") ? new DOMRect(0, top, 100, 28) : new DOMRect(0, 0, 800, 600);
    });
    const t = await start();
    const more = async (n: number, to: number) => {
      top = to;
      t.chat.threads.set("p", [...base, ...Array.from({ length: n }, (_, i) => answer("b", later + 1 + i, `More ${i}`))] as never);
      t.draw();
      await wait(50);
    };
    pointer("pointermove", bar(), { clientX: 10, clientY: 10 });
    await wait(600);
    await more(1, 5);
    expect(rows().at(-1), "still under the pointer").toEqual(["AD", "More 0"]);
    await more(2, 90);
    expect(card()).toBeNull();
    await tabTo();
    await more(3, 200);
    expect(rows().at(-1), "goes with the line that has focus").toEqual(["AD", "More 2"]);
    await more(4, -300);
    expect(card()).toBeNull();
  });

  it("opens nothing for a line that has left the chat's view or the pointer", async () => {
    let top = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.matches(".thread-bar") ? new DOMRect(0, top, 100, 28) : new DOMRect(0, 0, 800, 600);
    });
    const t = await start();
    await tabTo();
    top = -300;
    document.querySelector(".thread")!.dispatchEvent(new Event("scroll"));
    expect(card()).toBeNull();
    t.chat.threads.set("p", [...base, answer("b", later + 1, "More")] as never);
    t.draw();
    await wait(600);
    expect(document.activeElement, "the focus is still there").toBe(bar());
    expect(card(), "out of view").toBeNull();
    expect(key("Escape").defaultPrevented).toBe(false);
    bar().blur();
    await wait(50);
    top = 0;
    pointer("pointermove", bar(), { clientX: 10, clientY: 10 });
    await wait(200);
    top = 120;
    await wait(600);
    expect(card(), "scrolled from under the pointer").toBeNull();
  });

  it("opens for a line partly scrolled out, by the part still in view", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.matches(".thread-bar") ? new DOMRect(0, -6, 100, 28) : new DOMRect(0, 0, 800, 600);
    });
    await start();
    pointer("pointermove", bar(), { clientX: 10, clientY: 10 });
    await wait(600);
    expect(card()).not.toBeNull();
  });

  it("keeps what is being pressed when a reply comes, so the press still opens the thread", async () => {
    const { installPressHold, pressInProgress } = await import("../pressHold");
    installPressHold(document);
    const t = await start();
    await rest();
    const pressed = card()!.querySelector("p")!;
    pointer("pointerdown", pressed, { button: 0, buttons: 1, isPrimary: true });
    expect(pressInProgress(), "redraws wait for it").toBe(true);
    t.chat.threads.set("p", [...base, answer("b", later + 1, "One more.")] as never);
    t.draw();
    await wait(50);
    expect(pressed.isConnected).toBe(true);
    pointer("pointerup", pressed, { button: 0, isPrimary: true });
    await wait(50);
    expect(rows().at(-1), "once the press has ended without a click").toEqual(["AD", "One more."]);
    card()!.querySelector("p")!.click();
    expect(t.openThread("p")).toMatchObject({ root: "a" });
  });

  it("opens nothing under a press held on the line", async () => {
    await start();
    pointer("pointerenter", bar());
    await wait(100);
    pointer("pointerdown", bar(), { buttons: 1 });
    await wait(600);
    expect(card()).toBeNull();
  });

  it("names people and agents as the thread does", async () => {
    vi.doMock("../room", async (real) => ({ ...(await real<typeof import("../room")>()), roomMembers: () => [{ id: "m1", name: "Samuel Lee", role: "collaborator" }] }));
    const two = { ...under("a"), group_id: "g" };
    const t = await start([sent("a", 1, "Which logo?"), sent("b", 3, "Nice", { ...under("a"), author: { role: "guest", id: "m1", name: "Sam Lee" } }),
      sent("c1", 4, "Both of you?", { ...two, label: "eng", cook: "one" }), sent("c2", 4, "Both of you?", { ...two, label: "eng", cook: "two" }), answer("c1", 5, "First."), answer("c2", 6, "Second.")]);
    await rest();
    const names = rows().map(([who]) => who);
    t.setThread("p", "a");
    t.draw();
    const panel = [...document.querySelectorAll(".thread-panel .thread-list .msg .who")].map((w) => (w.querySelector(".person-pill") ?? w.querySelector("b"))!.textContent);
    vi.doUnmock("../room");
    expect(names).toEqual(["Samuel Lee", "You", "eng (@one)", "eng (@two)"]);
    expect(panel.slice(1)).toEqual(names);
  });

  it("shows what an agent posted in the thread as its reply, and not a posted message the thread hangs from", async () => {
    const post = (id: string, at: number, text: string, answers?: string) => ({ type: "posted", id, at, file: `${id}.md`, text, by_concierge: true, ...(answers && { answers }) });
    await start([...base, post("f", later + 1, "It is live.", "b"), post("t", 7, "Morning."), sent("m", 8, "Hello", { ...under("t"), author: { role: "guest", id: "m1", name: "Sam Lee" } })]);
    await rest();
    expect(rows().at(-1)).toEqual(["AD", "It is live."]);
    expect(rows()).toHaveLength(4);
    expect(card()!.querySelector(".thread-preview-count")!.textContent).toBe("4 replies");
    leave();
    await wait(600);
    await rest("t");
    expect(rows()).toEqual([["Sam Lee", "Hello"]]);
  });

  it("shows the latest progress of each message still unanswered, not every note", async () => {
    await start([...base, sent("c", 7, "And the icon?", under("a")), ...Array.from({ length: 30 }, (_, i) => answer("c", later + i, `Step ${i}`, { is_final: false }))]);
    await rest();
    expect(rows().map(([, text]) => text)).toEqual(["This one.\n\n[Image: Logo]", "Nice", "And the icon?", "Thanks.", "Step 29"]);
    expect(card()!.querySelector(".thread-preview-count")!.textContent).toBe("4 replies");
  });

  it("keeps to the newest of a long thread and says how many there are", async () => {
    await start([sent("a", 1, "Go"), ...Array.from({ length: 60 }, (_, i) => answer("a", 10 + i, `Reply ${i}`))]);
    await rest();
    expect(rows().at(-1)).toEqual(["AD", "Reply 59"]);
    const n = rows().length;
    expect(n).toBeLessThan(60);
    expect(card()!.querySelector(".thread-preview-count")!.textContent).toBe(`Latest ${n} of 60 replies`);
  });

  it("names a page card by its title, never its source or its picture", async () => {
    const page = { id: "pricing", url: "http://localhost:4321/pricing", title: "Pricing page", alt: "Pricing page", snapshot: png };
    await start([sent("a", 1, "Go"), answer("a", 2, "Here it is.\n\n```preview\n" + JSON.stringify(page) + "\n```\n\n```\nnpm test\n```")]);
    await rest();
    const [[, text]] = rows();
    expect(text).toContain("Pricing page");
    expect(text).toContain("npm test");
    expect(text).not.toMatch(/base64|"id"|[{}]/);
  });

  it("keeps the focus on the line while the preview is pressed, so the press opens the thread", async () => {
    await start();
    await tabTo();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    card()!.querySelector("p")!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it("never says it shows none of the replies", async () => {
    const asked = Array.from({ length: 20 }, (_, i) => [sent(`c${i}`, 7 + i, `Ask ${i}`, under("a")), answer(`c${i}`, later + 1 + i, `Drawing ${i}.`, { is_final: false })]).flat();
    await start([...base, ...asked]);
    await rest();
    expect(rows()).toHaveLength(20);
    expect(rows()[0]).toEqual(["AD", "Drawing 0."]);
    expect(card()!.querySelector(".thread-preview-count")!.textContent).toBe("Progress so far, after 23 replies");
  });

  it("opens at the newest reply, with the older ones and all of a long one a scroll away", async () => {
    let newest = 40;
    layOut(100, (text) => (text === "Thanks." ? newest : 60));
    await start();
    await rest();
    expect(rows()).toHaveLength(3);
    expect([list().scrollTop, fades()]).toEqual([60, ["more-above"]]);
    scrollTo(0);
    expect(fades()).toEqual(["more-below"]);
    pointer("pointermove", document.body);
    await wait(600);
    expect(card()).toBeNull();
    newest = 300;
    await rest();
    expect([list().scrollTop, fades()], "a long one from its start").toEqual([100, ["more-above", "more-below"]]);
    scrollTo(320);
    expect(fades()).toEqual(["more-above"]);
    expect(card()).not.toBeNull();
  });

  it("shows a newest reply that just fits to its end, with no fade on who wrote it", async () => {
    layOut(100, (text) => (text === "Thanks." ? 90 : 60));
    await start();
    await rest();
    expect([list().scrollTop, fades(), list().style.getPropertyValue("--fade")]).toEqual([110, ["more-above"], "10px"]);
    scrollTo(20);
    expect(list().style.getPropertyValue("--fade")).toBe("20px");
  });

  it("keeps the replies being read in place when one comes, and shows the new one when none were scrolled to", async () => {
    layOut(100, () => 60);
    const many = Array.from({ length: 20 }, (_, i) => answer("a", 10 + i, `Reply ${i}`));
    const t = await start([sent("a", 1, "Go"), ...many]);
    const come = async (n: number) => {
      t.chat.threads.set("p", [sent("a", 1, "Go"), ...many, ...Array.from({ length: n }, (_, i) => answer("a", 40 + i, `New ${i}`))] as never);
      t.draw();
      await wait(50);
    };
    await rest();
    expect(list().scrollTop).toBe(1100);
    await come(1);
    expect(rows().at(-1)).toEqual(["AD", "New 0"]);
    expect(list().scrollTop, "at the newest still").toBe(1100);
    scrollTo(310);
    const reading = rows()[5];
    await come(3);
    expect(rows().at(-1)).toEqual(["AD", "New 2"]);
    expect(rows()[3]).toEqual(reading);
    expect(list().scrollTop, "10 px into the same reply, two rows higher").toBe(190);
  });

  it("keeps the later of two replies that look the same in place", async () => {
    layOut(100, () => 60);
    const same = [answer("a", 10, "Done."), answer("a", 11, "Checking the rest."), answer("a", 12, "Done."), answer("a", 13, "All good."), answer("a", 14, "Bye.")];
    const t = await start([sent("a", 1, "Go"), ...same]);
    await rest();
    expect(rows()[0], "alike in all that shows").toEqual(rows()[2]);
    scrollTo(130);
    t.chat.threads.set("p", [sent("a", 1, "Go"), ...same, answer("a", 40, "One more.")] as never);
    t.draw();
    await wait(50);
    expect(rows()).toHaveLength(6);
    expect(list().scrollTop, "10 px into the third").toBe(130);
  });

  it("stays where the person scrolled when newer progress replaces what they are reading", async () => {
    layOut(100, (text) => (text.startsWith("Step") ? 400 : 60));
    const step = (n: number) => answer("a", 9 + n, `Step ${n}`, { is_final: false });
    const t = await start([sent("a", 1, "Go"), sent("b", 3, "Nice", under("a")), step(1)]);
    await rest();
    scrollTo(210);
    t.chat.threads.set("p", [sent("a", 1, "Go"), sent("b", 3, "Nice", under("a")), step(1), step(2)] as never);
    t.draw();
    await wait(50);
    expect(rows().at(-1)).toEqual(["AD", "Step 2"]);
    expect(list().scrollTop).toBe(210);
  });

  it("draws the ids of messages, tasks and epics as the chat's pills, which open what they name and not the thread", async () => {
    const msg = "01MADQTHXVTZV6469905F58PJ6";
    const t = await start([sent("a", 1, "Go"), answer("a", 2, `See msg-${msg} (yoke-7k2) and yoke-7k2.1, not yoke-zzz.`), sent(msg, 3, "The plan")]);
    const { chatTask } = await import("./chatTaskPanel");
    t.chat.beadIds.set("p", new Set(["yoke-7k2", "yoke-7k2.1"]));
    t.chat.beadMarks.set("p", new Map([["yoke-7k2", { epic: true, color: "green", words: "Epic" }]]) as never);
    t.draw();
    await rest();
    const pills = (at: Element) => [...at.querySelectorAll<HTMLElement>(".chip")].map((c) => c.outerHTML.replace(/ tabindex="-?\d+"/g, ""));
    const words = card()!.querySelector("p")!;
    expect([...words.querySelectorAll<HTMLElement>(".chip")].map((c) => c.dataset.beadId ?? c.textContent)).toEqual(["msg-5F58PJ6", "yoke-7k2", "yoke-7k2.1"]);
    expect(words.textContent).toContain("not yoke-zzz.");
    expect([...words.querySelectorAll("button")].every((b) => b.tabIndex === -1), "Tab goes on from the line").toBe(true);
    const shown = pills(words);
    words.querySelector<HTMLElement>(".msg-pill")!.click();
    expect(card()).toBeNull();
    expect(t.openThread("p")?.root, "the pill's press isn't the thread's").toBeUndefined();
    t.draw();
    await wait(50);
    expect([...document.querySelectorAll<HTMLElement>(".thread .msg.shown")].map((m) => m.dataset.msg), "the message it names").toEqual([msg]);
    expect(chatTask("p")).toBeNull();
    leave();
    await rest();
    // The whole of a task's pill is its own, its badges and edges too.
    card()!.querySelector<HTMLElement>(".bead-pill")!.click();
    expect(card()).toBeNull();
    expect(t.openThread("p")?.root).toBeUndefined();
    expect(chatTask("p"), "the task it names").toBe("yoke-7k2");
    t.setThread("p", "a");
    t.draw();
    expect(shown).toEqual(pills(document.querySelector('.thread-panel [data-msg="a#0"] .reply-body')!));
  });

  it("opens from a thread's count in the Threads list, whatever channel it is in, and leaves it unread", async () => {
    app.call.mockImplementation((async (cmd: string) => (cmd === "channels_list" ? { channels: [{ id: "general", name: "General", at: 0 }, { id: "bugs", name: "Bugs", at: 1 }], placed: { a: "bugs", b: "bugs" } } : null)) as never);
    const t = await start();
    await wait(0);
    app.call.mockImplementation(async () => null);
    const { threadsView } = await import("./chatView");
    const draw = () => t.root.replaceChildren(threadsView(p as never));
    app.render.mockImplementation(draw);
    draw();
    const row = () => document.querySelector<HTMLElement>('.threads-item[data-thread="a"]')!;
    const count = () => row().querySelector<HTMLElement>(".threads-count")!;
    const hover = async () => { pointer("pointerenter", count()); pointer("pointermove", count()); await wait(600); };
    expect([row().querySelector(".threads-channel")!.textContent, count().textContent]).toEqual(["#Bugs", expect.stringContaining("3 repliesNew")]);
    await hover();
    expect(rows()).toEqual([["AD", "This one.\n\n[Image: Logo]"], ["Sam Lee", "Nice"], ["AD", "Thanks."]]);
    t.chat.threads.set("p", [...base, answer("b", later + 1, "One more.")] as never);
    draw();
    await wait(50);
    expect(rows().at(-1), "with the row that replaced it").toEqual(["AD", "One more."]);
    key("Escape");
    pointer("pointerover", document.body, { clientX: 500, clientY: 500 });
    key("Tab");
    row().focus();
    await wait(600);
    expect(card(), "from the keyboard").not.toBeNull();
    expect(row().classList.contains("unread")).toBe(true);
    card()!.click();
    expect(t.openThread("p")).toMatchObject({ root: "a" });
    expect(card()).toBeNull();
  });

  it("opens for each line that Tab goes to straight from another, and closes with none after it", async () => {
    const t = await start([...base, sent("c", 7, "Which font?"), answer("c", later + 1, "Inter.")]);
    const { threadsView } = await import("./chatView");
    t.root.replaceChildren(threadsView(p as never));
    const tab = async (to: HTMLElement) => { key("Tab"); to.focus(); await wait(600); };
    for (const [root, last] of [["a", "Thanks."], ["c", "Inter."], ["a", "Thanks."]]) {
      await tab(document.querySelector<HTMLElement>(`.threads-item[data-thread="${root}"]`)!);
      expect(rows().at(-1)?.[1], root).toBe(last);
    }
    await tab(document.querySelector<HTMLElement>(".threads-picks button")!);
    expect(card()).toBeNull();
  });

  it("closes under a dialog, which then has Escape", async () => {
    await start();
    await rest();
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    expect(key("Escape").defaultPrevented, "its first Escape too, before the preview has gone").toBe(false);
    dialog.remove();
    leave();
    await rest();
    expect(card()).not.toBeNull();
    document.body.append(dialog);
    await wait(50);
    expect(card(), "with no key pressed").toBeNull();
    leave();
    await rest();
    expect(card(), "and none opens under it").toBeNull();
  });
});
