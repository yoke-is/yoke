// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(async () => null), render: vi.fn(), setMode: vi.fn(), state: { role: "host", joined: [] as unknown[], projects: [] as unknown[], mode: { kind: "view" } } }));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: null as unknown, shared: true }));
vi.mock("../room", () => ({ roomMembers: () => room.members, isShared: () => room.shared }));
const dm = vi.hoisted(() => ({ lists: new Map<string, unknown>(), openDm: vi.fn() }));
vi.mock("../dm", () => ({ dmLists: dm.lists, openDm: dm.openDm }));
vi.mock("../role", () => ({ admittedOwner: () => null, joinedIn: (id: string) => (app.state.joined as { room: string }[]).find((v) => v.room === id), isGuestIn: () => app.state.role === "guest", featuresIn: () => ({ library: false }) }));
vi.mock("../chat", () => ({ chat: { threads: new Map() }, threadTurns: () => [], writableAgents: () => new Set(), beadPriority: () => null }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn(), knownMentions: () => [] }));
vi.mock("./hands", () => ({ handsIn: () => [], handsTaskIds: () => new Set() }));
vi.mock("./libraryView", () => ({ libraryItemsIn: () => [], libraryTile: vi.fn() }));
vi.mock("./beadChip", () => ({ beadChip: vi.fn() }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: () => [] }));
const own = vi.hoisted(() => ({ photo: null as string | null }));
vi.mock("../profile", () => ({ ownPhoto: () => own.photo }));
vi.mock("../ownRing", () => ({ ownRing: () => "own" }));

const { installPersonCard, redrawPersonCard, CARD_OPEN_MS, CARD_LEAVE_MS } = await import("./personCard");
const { personPill } = await import("./personPill");
const { memberAvatar } = await import("../photos");
const { ringFor } = await import("../ringLogic");
const { keepingFocus } = await import("../dom");

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as never;
const sam = { id: "g1", name: "Sam", role: "guest" as const };
const ana = { id: "g2", name: "Ana Diaz", role: "guest" as const };
const me = { name: "", role: "host" as const };

/** happy-dom lays nothing out, so each test says where things are. */
const boxes = new Map<Element, [left: number, top: number, width: number, height: number]>();
const at = (el: Element, ...box: [number, number, number, number]) => void boxes.set(el, box);
vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
  const [x, y, w, h] = this.classList.contains("person-card") ? [parseFloat((this as HTMLElement).style.left) || 0, parseFloat((this as HTMLElement).style.top) || 0, 220, 160] : boxes.get(this) ?? [0, 0, 0, 0];
  return new DOMRect(x, y, w, h);
});

const card = () => document.querySelector<HTMLElement>(".person-card");
const send = (el: Element, type: string, init: PointerEventInit = {}) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "mouse", ...init }));
let x = 0;
const over = (el: Element, init?: PointerEventInit) => send(el, "pointerover", { clientX: ++x, ...init });
/** `el` comes under a pointer that lies still. */
const under = (el: Element) => send(el, "pointerover", { clientX: x });
const key = (el: Element, k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
};
const rest = (ms = CARD_OPEN_MS) => vi.advanceTimersByTime(ms);
const leave = () => { over(document.body); rest(CARD_LEAVE_MS); };

function line(who: { id?: string; name: string; role: "host" | "guest" }, top = 400) {
  const pill = personPill(p, who);
  const face = memberAvatar("SL", "Sam Lee", null, null);
  const words = document.createElement("div");
  const el = document.createElement("div");
  el.className = "msg";
  el.dataset.msg = `m${top}`;
  const head = document.createElement("div");
  head.className = "who";
  head.append(face, pill);
  el.append(head, words);
  document.body.append(el);
  at(face, 260, top, 34, 34);
  at(pill, 300, top, 80, 20);
  return { el, pill, face, words };
}

/** Moves focus as the Tab key does: the browser rings what it lands on. */
function tabTo(el: HTMLElement) {
  const was = el.matches.bind(el);
  el.matches = (s: string) => (s === ":focus-visible" ? document.activeElement === el : was(s));
  el.focus();
}

beforeEach(() => {
  vi.useFakeTimers();
  installPersonCard();
  window.innerWidth = 1000;
  window.innerHeight = 700;
  app.state.role = "host";
  app.state.joined = [];
  room.shared = true;
  room.members = [
    { id: "g1", name: "Sam Lee", admitted: true, role: "collaborator" },
    { id: "g2", name: "Ana Diaz", admitted: false, role: "collaborator" },
  ];
  own.photo = null;
});
afterEach(() => {
  send(document.body, "pointerdown");
  leave();
  document.body.replaceChildren();
  boxes.clear();
  dm.openDm.mockClear();
  vi.useRealTimers();
});

describe("a person's card", () => {
  it("opens once the pointer rests on their name, with their picture, name and Message", () => {
    const { pill } = line(sam);
    over(pill.querySelector("b")!);
    rest(CARD_OPEN_MS - 1);
    expect(card()).toBeNull();
    rest(1);
    expect(card()!.getAttribute("aria-label")).toBe("About Sam Lee");
    expect(card()!.querySelector(".member-avatar")!.textContent).toBe("SL");
    expect(card()!.querySelector<HTMLElement>(".member-avatar")!.style.getPropertyValue("--ring")).toBe(ringFor({ id: "g1", name: "Sam Lee" }));
    expect(card()!.querySelector(".person-card-name")!.textContent).toBe("Sam Lee");
    expect([...card()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Message Sam"]);
  });

  it("opens from the picture beside the name, and stays the same card from one to the other", () => {
    const { pill, face } = line(sam);
    over(face);
    rest();
    const first = card();
    expect(first).not.toBeNull();
    over(pill);
    rest(5000);
    expect(card()).toBe(first);
  });

  it("doesn't open for a pointer passing over, a touch, or a press being dragged", () => {
    const { pill, words } = line(sam);
    over(pill);
    rest(100);
    over(words);
    rest();
    expect(card()).toBeNull();
    over(pill, { pointerType: "touch" });
    rest();
    expect(card()).toBeNull();
    over(words);
    over(pill, { buttons: 1 });
    rest();
    expect(card()).toBeNull();
  });

  it("waits for the pointer to move when the name came under it, unless it was only drawn again", () => {
    const { pill, words } = line(sam);
    over(words);
    under(pill);
    rest();
    expect(card()).toBeNull();
    send(pill, "pointermove", { clientX: ++x });
    const again = line(sam).pill;
    under(again);
    rest();
    under(again);
    rest();
    expect(card()).not.toBeNull();
    under(line(ana, 300).pill);
    rest();
    expect(card()).toBeNull();
  });

  it("stays while the pointer moves onto it, and closes once it leaves", () => {
    const { pill, words } = line(sam);
    over(pill);
    rest();
    over(words);
    rest(CARD_LEAVE_MS - 1);
    over(card()!);
    rest(5000);
    expect(card()).not.toBeNull();
    over(words);
    rest(CARD_LEAVE_MS);
    expect(card()).toBeNull();
  });

  it("stays theirs when the pointer only brushes another name", () => {
    const one = line(sam, 400);
    const two = line(ana, 300);
    over(one.pill);
    rest();
    over(two.pill);
    rest(100);
    over(one.pill);
    rest(5000);
    expect(card()!.getAttribute("aria-label")).toBe("About Sam Lee");
    over(two.pill);
    rest();
    expect(card()!.getAttribute("aria-label")).toBe("About Ana Diaz");
    expect(document.querySelectorAll(".person-card")).toHaveLength(1);
  });

  it("opens the same conversation as the panel's Message, and closes", () => {
    const { pill } = line(sam);
    over(pill);
    rest();
    card()!.querySelector("button")!.click();
    expect(dm.openDm).toHaveBeenCalledWith("p", "g1");
    expect(card()).toBeNull();
  });

  it("closes on Escape, which goes no further, and stays closed until the pointer has been elsewhere", () => {
    const { pill, face, words } = line(sam);
    const heard = vi.fn();
    document.addEventListener("keydown", heard);
    over(pill);
    rest();
    expect(key(document.body, "Escape").defaultPrevented).toBe(true);
    expect(card()).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    over(face);
    rest();
    expect(card()).toBeNull();
    over(words);
    over(pill);
    rest();
    expect(card()).not.toBeNull();
    leave();
    // With no card, Escape is everyone else's.
    expect(key(document.body, "Escape").defaultPrevented).toBe(false);
    expect(heard).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", heard);
  });

  it("doesn't open after an Escape pressed while the pointer rests, which is still everyone else's", () => {
    const { pill } = line(sam);
    over(pill);
    rest(100);
    expect(key(document.body, "Escape").defaultPrevented).toBe(false);
    over(pill.querySelector("b")!);
    rest(5000);
    expect(card()).toBeNull();
  });

  it("opens again after Escape once the pointer has been on someone else, or the keyboard has", () => {
    const one = line(sam, 400);
    const two = line(ana, 300);
    over(one.pill);
    rest();
    key(document.body, "Escape");
    over(two.pill);
    over(one.pill);
    rest();
    expect(card()!.getAttribute("aria-label")).toBe("About Sam Lee");
    leave();
    tabTo(one.pill);
    rest();
    key(one.pill, "Escape");
    tabTo(two.pill);
    tabTo(one.pill);
    rest();
    expect(card()!.getAttribute("aria-label")).toBe("About Sam Lee");
  });

  it("leaves an Escape that ends a composition to the text being written", () => {
    const { pill } = line(sam);
    over(pill);
    rest();
    key(document.body, "Escape", { isComposing: true });
    expect(card()).not.toBeNull();
  });

  it("closes when the name is pressed, which opens their panel as before", () => {
    const { pill } = line(sam);
    over(pill);
    rest();
    send(pill, "pointerdown", { buttons: 1 });
    pill.click();
    over(pill);
    rest();
    expect(card()).toBeNull();
    expect(app.render).toHaveBeenCalled();
    pill.click();
  });

  it("leaves Message out where the panel does, and says why when there is a reason", () => {
    const waiting = line(ana, 400);
    over(waiting.pill);
    rest();
    expect(card()!.querySelector("button")).toBeNull();
    expect(card()!.textContent).toContain("Waiting to be let in.");
    leave();
    room.shared = false;
    const s = line(sam, 300);
    over(s.pill);
    rest();
    expect(card()!.querySelector("button")).toBeNull();
  });

  it("is your own picture with no Message on your own name", () => {
    own.photo = "data:image/png;base64,AAAA";
    const { pill } = line(me);
    over(pill);
    rest();
    expect(card()!.querySelector("button")).toBeNull();
    expect(card()!.querySelector("img")!.getAttribute("src")).toBe(own.photo);
    expect(card()!.querySelector<HTMLElement>(".member-avatar")!.style.getPropertyValue("--ring")).toBe("own");
  });

  it("is an invited person's own picture too, never the picture's of whoever runs the project", () => {
    app.state.role = "guest";
    app.state.joined = [{ room: "p", member: "g1", host_id: "h1", access: "collaborator", host: { name: "Mo", photo: null } }];
    own.photo = "data:image/png;base64,AAAA";
    const mine = line(sam, 400);
    over(mine.pill);
    rest();
    expect(card()!.querySelector("img")).not.toBeNull();
    expect(card()!.querySelector("button")).toBeNull();
    leave();
    const theirs = line(me, 300);
    over(theirs.pill);
    rest();
    expect(card()!.querySelector("img")).toBeNull();
    expect(card()!.querySelector("button")!.textContent).toBe("Message Mo");
  });

  it("goes by the project the name is in when this Mac joined several", () => {
    app.state.role = "guest";
    // Joined first, and neither the person nor the host of this one.
    app.state.joined = [
      { room: "q", member: "g2", host_id: "h2", access: "viewer", host: { name: "Kay", photo: null } },
      { room: "p", member: "g1", host_id: "h1", access: "collaborator", host: { name: "Mo", photo: null } },
    ];
    own.photo = "data:image/png;base64,AAAA";
    const mine = line(sam, 400);
    over(mine.pill);
    rest();
    expect(card()!.querySelector("img")!.getAttribute("src")).toBe(own.photo);
    expect(card()!.querySelector("button")).toBeNull();
    leave();
    const theirs = line(me, 300);
    over(theirs.pill);
    rest();
    const message = card()!.querySelector("button")!;
    expect(message.textContent).toBe("Message Mo");
    message.click();
    expect(dm.openDm).toHaveBeenLastCalledWith("p", "h1");
    leave();
    // This person's id in the other project is someone else here.
    const other = line(ana, 200);
    over(other.pill);
    rest();
    expect(card()!.querySelector("img")).toBeNull();
    expect(card()!.querySelector("button")!.textContent).toBe("Message Ana");
  });

  it("never covers the message box, and moves off it when it grows", () => {
    const { pill } = line(sam, 60);
    const box = document.createElement("div");
    box.className = "composer-wrap";
    document.body.append(box);
    at(box, 200, 500, 800, 200);
    over(pill);
    rest();
    expect(card()!.style.top).toBe("86px");
    // Grown over where the card is: there is room beside the name only.
    at(box, 200, 90, 180, 610);
    box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(card()!.style.left).toBe("386px");
    // Nowhere left: the card goes.
    at(box, 0, 90, 1000, 610);
    box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(card()).toBeNull();
  });

  /** A message's actions, with its More menu. */
  function toolsOn(el: HTMLElement, ...box: [number, number, number, number]) {
    const tools = document.createElement("div");
    tools.className = "who-tools";
    const more = document.createElement("details");
    more.className = "msg-menu";
    tools.append(more);
    el.querySelector(".who")!.append(tools);
    at(tools, ...box);
    return more;
  }

  it("opens below the name when the message's own actions are above it", () => {
    const { el, pill } = line(sam);
    toolsOn(el, 400, 377, 160, 22);
    over(pill);
    rest();
    expect(card()!.style.top).toBe("426px");
  });

  it("opens above the message's own actions when the message box is close below", () => {
    const { el, pill } = line(sam);
    toolsOn(el, 400, 377, 160, 22);
    const box = document.createElement("div");
    box.className = "composer-wrap";
    document.body.append(box);
    at(box, 200, 480, 800, 220);
    over(pill);
    rest();
    expect(card()!.style.top).toBe("211px");
  });

  it("moves off the message's own actions when they come under it, though the pointer is on it", () => {
    const { el, pill } = line(sam);
    const tools = toolsOn(el, 600, 377, 160, 22).parentElement!;
    over(pill);
    rest();
    expect(card()!.style.top).toBe("234px");
    over(card()!);
    at(tools, 400, 377, 160, 22);
    redrawPersonCard();
    expect(card()!.style.top).toBe("426px");
  });

  it("opens over the message's own actions when nowhere else is free, and never over the message box", () => {
    const { el, pill, words } = line(sam);
    // A mention under the name, two lines below the actions.
    words.append(pill);
    at(pill, 300, 428, 80, 20);
    toolsOn(el, 400, 377, 160, 22);
    const box = document.createElement("div");
    box.className = "composer-wrap";
    document.body.append(box);
    at(box, 200, 480, 800, 220);
    over(pill);
    rest();
    expect(card()!.style.top).toBe("262px");
    // With the pointer on it, it stays where it is as the message moves, until the message box reaches it.
    over(card()!);
    at(pill, 300, 418, 80, 20);
    redrawPersonCard();
    expect(card()!.style.top).toBe("262px");
    at(box, 200, 415, 800, 285);
    redrawPersonCard();
    expect(card()!.style.top).toBe("211px");
    leave();
    // At the top of the screen there is only the message box to cover.
    at(pill, 300, 100, 80, 20);
    at(el.querySelector(".who-tools")!, 400, 49, 160, 22);
    at(box, 200, 152, 800, 220);
    over(words);
    over(pill);
    rest();
    expect(card()).toBeNull();
  });

  it("stays above the name when only another message's actions are there", () => {
    const { pill } = line(sam);
    toolsOn(line(ana, 300).el, 400, 377, 160, 22);
    over(pill);
    rest();
    expect(card()!.style.top).toBe("234px");
  });

  it("doesn't open while a message's More is open, and opens once it is closed", () => {
    const { pill, words } = line(sam);
    const more = toolsOn(line(ana, 300).el, 600, 300, 160, 22);
    more.open = true;
    over(pill);
    rest();
    expect(card()).toBeNull();
    more.open = false;
    over(words);
    over(pill);
    rest();
    expect(card()).not.toBeNull();
  });

  it("minds the actions of a row that has no group for them, as an opened line between agents", () => {
    const { el, pill, words } = line(sam);
    const copy = document.createElement("button");
    copy.className = "copy";
    const more = document.createElement("details");
    more.className = "msg-menu";
    const body = document.createElement("div");
    const bar = document.createElement("div");
    bar.className = "who";
    bar.append(copy, more);
    body.append(bar);
    el.append(body);
    at(copy, 420, 360, 24, 24);
    over(pill);
    rest();
    expect(card()!.style.top).toBe("426px");
    leave();
    more.open = true;
    over(words);
    over(pill);
    rest();
    expect(card()).toBeNull();
  });

  it("goes when a message's More opens", () => {
    const { pill } = line(sam);
    const more = toolsOn(line(ana, 300).el, 600, 300, 160, 22);
    over(pill);
    rest();
    expect(card()).not.toBeNull();
    more.open = true;
    more.dispatchEvent(new Event("toggle"));
    expect(card()).toBeNull();
  });

  it.each([["the names an @ offers", "mentions"], ["the emoji a colon offers", "emoji-suggestions"], ["the emoji picker", "emoji-picker"]])("moves off %s above the message box", (_, menu) => {
    const { pill } = line(sam, 400);
    const names = document.createElement("div");
    names.className = menu;
    document.body.append(names);
    over(pill);
    rest();
    expect(card()!.style.top).toBe("234px");
    at(names, 200, 200, 600, 180);
    names.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(card()!.style.top).toBe("426px");
  });

  it("moves when those names, or the box, grow with nothing typed", () => {
    const watched = new Set<Element>();
    let grown = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(run: () => void) { grown = run; }
      observe(el: Element) { watched.add(el); }
      disconnect() { watched.clear(); }
    });
    const { pill } = line(sam, 400);
    const names = document.createElement("ul");
    names.className = "mentions";
    document.body.append(names);
    over(pill);
    rest();
    expect(watched.has(names)).toBe(true);
    at(names, 200, 200, 600, 180);
    grown();
    expect(card()!.style.top).toBe("426px");
    leave();
    expect(watched.size).toBe(0);
    vi.unstubAllGlobals();
  });

  it.each(["menu", "dialog"])("closes when a %s opens from the keyboard, but not for the message box", (role) => {
    const { pill } = line(sam);
    const box = document.createElement("textarea");
    const popup = document.createElement("div");
    const item = document.createElement("button");
    popup.setAttribute("role", role);
    popup.append(item);
    document.body.append(box, popup);
    over(pill);
    rest();
    box.focus();
    expect(card()).not.toBeNull();
    item.focus();
    expect(card()).toBeNull();
  });

  it("leaves the name itself as it was drawn, with no tooltip to show over the card", () => {
    const { pill } = line(sam);
    const drawn = pill.cloneNode(true);
    expect(pill.hasAttribute("title")).toBe(false);
    expect(pill.getAttribute("aria-description")).toBe("About Sam Lee");
    over(pill);
    rest();
    expect(card()).not.toBeNull();
    expect(pill.isEqualNode(drawn)).toBe(true);
  });

  it("isn't a dialog: Back and the update check take those for something open to finish", () => {
    const { pill } = line(sam);
    over(pill);
    rest();
    expect(document.querySelector("[role=dialog], dialog[open]")).toBeNull();
    expect(card()!.getAttribute("role")).toBe("group");
  });

  it("on Escape between two people, doesn't open the next one's either", () => {
    const one = line(sam, 400);
    const two = line(ana, 300);
    over(one.pill);
    rest();
    over(two.face);
    rest(100);
    key(document.body, "Escape");
    expect(card()).toBeNull();
    over(two.pill);
    rest();
    expect(card()).toBeNull();
  });
});

describe("a person's card by keyboard", () => {
  it("opens when Tab lands on the name; Tab goes to Message, Shift+Tab back, Escape returns to the name", () => {
    const { pill } = line(sam);
    tabTo(pill);
    rest();
    const message = card()!.querySelector("button")!;
    expect(key(pill, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(message);
    rest(5000);
    expect(card()).not.toBeNull();
    expect(key(message, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(pill);
    key(pill, "Tab");
    key(message, "Escape");
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(pill);
    rest(5000);
    expect(card()).toBeNull();
  });

  it("Tab from Message goes on from the name, to what follows it", () => {
    const { pill } = line(sam);
    tabTo(pill);
    rest();
    key(pill, "Tab");
    const e = key(card()!.querySelector("button")!, "Tab");
    // The browser moves on from where focus is now.
    expect(document.activeElement).toBe(pill);
    expect(e.defaultPrevented).toBe(false);
    expect(card()).toBeNull();
  });

  it("stays away after a press elsewhere, though the name has focus again", () => {
    const { pill, words } = line(sam);
    tabTo(pill);
    rest();
    key(pill, "Tab");
    send(words, "pointerdown", { buttons: 1 });
    expect(card()).toBeNull();
    rest(5000);
    expect(card()).toBeNull();
  });

  it("takes Option+Tab too, which is how a Mac's web view reaches buttons", () => {
    const { pill } = line(sam);
    tabTo(pill);
    rest();
    const message = card()!.querySelector("button")!;
    expect(key(pill, "Tab", { altKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(message);
    key(message, "Tab", { altKey: true, shiftKey: true });
    expect(document.activeElement).toBe(pill);
    // ⌘Tab and ⌃Tab are the system's and the app's.
    expect(key(pill, "Tab", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(key(pill, "Tab", { metaKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(pill);
  });

  it("still opens when the pointer moves elsewhere meanwhile", () => {
    const { pill, words } = line(sam);
    tabTo(pill);
    rest(100);
    over(words);
    rest();
    expect(card()).not.toBeNull();
  });

  it("isn't closed by a pointer moving elsewhere, but is by focus moving on", () => {
    const { pill, words } = line(sam);
    const next = document.createElement("button");
    document.body.append(next);
    tabTo(pill);
    rest();
    over(words);
    rest(5000);
    expect(card()).not.toBeNull();
    next.focus();
    expect(card()).toBeNull();
  });

  it("doesn't open when a click gives the name focus", () => {
    const { pill } = line(sam);
    pill.matches = ((s: string) => s !== ":focus-visible" && HTMLElement.prototype.matches.call(pill, s)) as never;
    pill.focus();
    rest();
    expect(card()).toBeNull();
  });
});

describe("a person's card across redraws", () => {
  it("shows what is known now, and keeps the keyboard on Message", () => {
    const { pill } = line(sam);
    tabTo(pill);
    rest();
    key(pill, "Tab");
    const was = card();
    room.members = [{ id: "g1", name: "Sam Lee-Park", admitted: true, role: "collaborator" }];
    redrawPersonCard();
    expect(card()).toBe(was);
    expect(card()!.querySelector(".person-card-name")!.textContent).toBe("Sam Lee-Park");
    expect(document.activeElement).toBe(card()!.querySelector("button"));
    // Taken out of the project meanwhile: no Message any more, and focus isn't lost with it.
    room.members = [];
    redrawPersonCard();
    expect(card()!.querySelector("button")).toBeNull();
    expect(card()!.textContent).toContain("No longer in this project.");
    expect(document.activeElement).toBe(pill);
  });

  it("goes on from the name's new copy when its message is drawn again, and closes when it is gone", () => {
    const { el, pill } = line(sam);
    over(pill);
    rest();
    el.remove();
    const again = line(sam);
    redrawPersonCard();
    expect(card()).not.toBeNull();
    again.el.remove();
    redrawPersonCard();
    expect(card()).toBeNull();
  });

  it("goes on from the same place of several: their second name in a message, in the thread panel", () => {
    const thread = document.createElement("aside");
    thread.className = "thread-panel";
    const draw = (id: string, top: number) => {
      const l = line(sam, top);
      l.el.dataset.msg = id;
      const second = personPill(p, sam);
      l.words.append(second);
      at(second, 500, top, 80, 20);
      return { ...l, second };
    };
    const inChat = draw("m1", 300);
    const was = draw("m1", 500);
    document.body.append(thread);
    thread.append(was.el);
    over(was.second);
    rest();
    expect(card()!.style.left).toBe("500px");
    was.el.remove();
    const now = draw("m1", 480);
    thread.append(now.el);
    redrawPersonCard();
    expect(card()!.style.left).toBe("500px");
    expect(card()!.style.top).toBe("314px");
    // The chat no longer shows its own copy: the thread's is still the same one.
    now.el.remove();
    inChat.el.remove();
    const last = draw("m1", 460);
    thread.append(last.el);
    redrawPersonCard();
    expect(card()!.style.top).toBe("294px");
    // Nor is the chat's copy the thread's: with the thread's gone, so is the card.
    last.el.remove();
    draw("m1", 300);
    redrawPersonCard();
    expect(card()).toBeNull();
  });

  it.each(["chat", "thread panel"].flatMap((where) => ["with their card", "after Escape", "after a click"].map((how) => [where, how])))("keeps the keyboard on their second name in the %s when its message is drawn again in both places, %s", (where, how) => {
    const thread = document.createElement("aside");
    thread.className = "thread-panel";
    document.body.append(thread);
    const draw = () => {
      const [inChat, inThread] = [line(sam, 300), line(sam, 500)];
      for (const [i, l] of [inChat, inThread].entries()) {
        l.el.dataset.msg = "m1";
        l.words.append(l.pill = personPill(p, sam));
        at(l.pill, 300, 330 + 200 * i, 80, 20);
      }
      thread.append(inThread.el);
      return { chat: inChat, "thread panel": inThread } as Record<string, ReturnType<typeof line>>;
    };
    let now = draw();
    tabTo(now[where].pill);
    rest();
    if (how === "after Escape") key(now[where].pill, "Escape");
    if (how === "after a click") {
      for (const type of ["pointerdown", "pointerup"]) send(now[where].pill, type);
      over(document.body);
      over(now[where].pill);
      rest();
    }
    const was = card();
    expect(was === null).toBe(how === "after Escape");
    const silent = (e: Event) => e.stopImmediatePropagation();
    for (let i = 0; i < 3; i++) {
      keepingFocus(() => {
        for (const l of Object.values(now)) l.el.remove();
        now = draw();
        redrawPersonCard();
      });
      expect(document.activeElement).toBe(now[where].pill);
      // A window in the back hears of no focus until it is in front again.
      window.addEventListener("focusin", silent, true);
      rest(5000);
      expect(card()).toBe(was);
    }
    window.removeEventListener("focusin", silent, true);
    if (!was) return;
    key(now[where].pill, "Tab");
    expect(document.activeElement).toBe(card()!.querySelector("button"));
    key(document.activeElement!, "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(now[where].pill);
  });

  it.each([["closes the card it left", false], ["opens the next one", true]])("gives the name its focus back while the pointer's wait goes on, which %s", (_, next) => {
    const [was, other] = [line(sam), line(ana, 200)];
    tabTo(was.pill);
    key(was.pill, "Escape");
    over(document.body);
    over(was.pill);
    rest();
    over(next ? other.pill : document.body);
    was.el.remove();
    const now = line(sam).pill;
    now.matches = () => true;
    redrawPersonCard();
    expect(document.activeElement).toBe(now);
    rest();
    expect(card()?.querySelector(".person-card-name")!.textContent).toBe(next ? "Ana Diaz" : undefined);
  });

  it("opens for the keyboard though the message is drawn again first", () => {
    const { el, pill } = line(sam);
    tabTo(pill);
    el.remove();
    line(sam);
    redrawPersonCard();
    rest();
    expect(card()).not.toBeNull();
  });

  it("leaves focus alone that has moved on from the name, though the redraw takes that off the page a moment", () => {
    const was = line(sam);
    const box = document.createElement("input");
    document.body.append(box);
    // Focus from a click, so the card is the pointer's and stays when focus moves on.
    was.pill.matches = ((s: string) => s !== ":focus-visible" && HTMLElement.prototype.matches.call(was.pill, s)) as never;
    was.pill.focus();
    over(was.pill);
    rest();
    box.focus();
    expect(card()).not.toBeNull();
    let again!: ReturnType<typeof line>;
    const took = vi.fn();
    keepingFocus(() => {
      was.el.remove();
      box.remove();
      again = line(sam);
      again.pill.addEventListener("focus", took);
      document.body.append(box);
      redrawPersonCard();
    });
    expect(card()).not.toBeNull();
    expect(took).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box);
  });

  it("takes no focus that has gone elsewhere unheard, as in a window in the back", () => {
    const was = line(sam);
    const box = document.createElement("input");
    document.body.append(box);
    tabTo(was.pill);
    rest();
    const silent = (e: Event) => e.stopImmediatePropagation();
    window.addEventListener("focusin", silent, true);
    box.focus();
    window.removeEventListener("focusin", silent, true);
    was.el.remove();
    line(sam);
    redrawPersonCard();
    expect(card()).not.toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it("gives the name no focus back that a click on plain text took from it", () => {
    const was = line(sam);
    tabTo(was.pill);
    rest();
    send(was.words, "pointerdown");
    was.pill.blur();
    over(document.body);
    over(was.pill);
    rest();
    expect(card()).not.toBeNull();
    was.el.remove();
    line(sam);
    redrawPersonCard();
    expect(document.activeElement).toBe(document.body);
  });

  it("scrolls nothing to the name it gives the focus to", () => {
    const was = line(sam);
    tabTo(was.pill);
    rest();
    was.el.remove();
    const now = line(sam);
    const focus = vi.spyOn(now.pill, "focus");
    redrawPersonCard();
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  });

  it("stays beside the picture when it was opened from the picture", () => {
    const was = line(sam);
    over(was.face);
    rest();
    was.el.remove();
    line(sam);
    redrawPersonCard();
    expect(card()!.style.left).toBe("260px");
  });

  it("closes when the name scrolls away from it, unless the pointer is on the card", () => {
    const { pill, words } = line(sam);
    over(pill);
    rest();
    document.body.dispatchEvent(new Event("scroll"));
    expect(card()).not.toBeNull();
    over(card()!);
    at(pill, 300, 380, 80, 20);
    document.body.dispatchEvent(new Event("scroll"));
    expect(card()).not.toBeNull();
    over(words);
    over(pill);
    at(pill, 300, 350, 80, 20);
    document.body.dispatchEvent(new Event("scroll"));
    expect(card()).toBeNull();
  });
});
