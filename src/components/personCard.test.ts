// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), setMode: vi.fn(), state: { role: "host", joined: null as unknown, projects: [] as unknown[], mode: { kind: "view" } } }));
vi.mock("../app", () => app);
const room = vi.hoisted(() => ({ members: null as unknown, shared: true }));
vi.mock("../room", () => ({ roomMembers: () => room.members, isShared: () => room.shared }));
const dm = vi.hoisted(() => ({ lists: new Map<string, unknown>(), openDm: vi.fn() }));
vi.mock("../dm", () => ({ dmLists: dm.lists, openDm: dm.openDm }));
vi.mock("../role", () => ({ admittedOwner: () => null, isGuestIn: () => app.state.role === "guest", featuresIn: () => ({ library: false }) }));
vi.mock("../chat", () => ({ chat: { threads: new Map() }, threadTurns: () => [], writableAgents: () => new Set(), beadPriority: () => null }));
vi.mock("./chatView", () => ({ showInChat: vi.fn(), showAnswerInChat: vi.fn(), knownMentions: () => [] }));
vi.mock("./hands", () => ({ handsIn: () => [], handsTaskIds: () => new Set() }));
vi.mock("./libraryView", () => ({ libraryItemsIn: () => [], libraryTile: vi.fn() }));
vi.mock("./beadChip", () => ({ beadChip: vi.fn() }));
vi.mock("./needsYouTasks", () => ({ needsYouTasks: () => [] }));
const own = vi.hoisted(() => ({ photo: null as string | null }));
vi.mock("../profile", () => ({ ownPhoto: () => own.photo }));

const { installPersonCard, redrawPersonCard, CARD_OPEN_MS, CARD_LEAVE_MS } = await import("./personCard");
const { personPill } = await import("./personPill");
const { memberAvatar } = await import("../photos");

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
const over = (el: Element, init?: PointerEventInit) => send(el, "pointerover", init);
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
  app.state.joined = null;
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
  });

  it("is an invited person's own picture too, never the picture's of whoever runs the project", () => {
    app.state.role = "guest";
    app.state.joined = { member: "g1", host_id: "h1", access: "collaborator", host: { name: "Mo", photo: null } };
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

  it("keeps the name's own tooltip out of its way, and gives it back", () => {
    const { pill } = line(sam);
    expect(pill.title).toBe("About Sam Lee");
    over(pill);
    rest();
    expect(pill.hasAttribute("title")).toBe(false);
    leave();
    expect(pill.title).toBe("About Sam Lee");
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
    expect(again.pill.hasAttribute("title")).toBe(false);
    again.el.remove();
    redrawPersonCard();
    expect(card()).toBeNull();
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
