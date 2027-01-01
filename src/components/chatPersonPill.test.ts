// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const members = [
  { id: "m1", name: "Mark Smith", admitted: true, role: "owner" },
  { id: "m2", name: "Mary", admitted: true, role: "viewer" },
  { id: "m3", name: "Wren Ito", admitted: false, role: "collaborator" },
];
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
  if (cmd === "room_view") return { online: true, members, held: [] };
  if (cmd === "host_name") return "Ana Lee";
  if (cmd === "room_accountable") return { host: "Ana Lee", people: ["Ana Lee", "Mark Smith", "Sam"] };
  return null;
});
const app = {
  call,
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: {
    role: "host",
    relayUp: true,
    joined: [] as unknown[],
    projects: [p],
    selected: "p" as string | null,
    status: new Map<string, unknown>(),
    beads: new Map(),
    mode: { kind: "view" },
  },
};
vi.mock("../app", () => app);
const openLive = vi.hoisted(() => vi.fn());
vi.mock("./liveView", async (actual) => ({ ...(await actual<typeof import("./liveView")>()), openLive }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const settle = () => new Promise((r) => setTimeout(r, 0));

/** Where the pointer has moved to: a card opens only for one that moves. */
let x = 0;

describe("a person's name on a kept message", () => {
  beforeEach(async () => {
    vi.resetModules();
    // The fresh modules don't have the test setup's: a redraw waits for no pause in the scrolling.
    (await import("../scrollStill")).STILL.ms = 0;
    store.clear();
    document.body.replaceChildren();
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }] });
  });

  it("says whether their side panel is open after each redraw, though the message is drawn once", async () => {
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [
      { type: "sent", id: "s1", at: 1, text: "can you check the copy?", to: "p", label: "AD", author: { id: "m1", name: "Mark Smith", role: "guest" } },
      { type: "reply", id: "s1", at: 2, file: "s1.md", seq: null, is_final: true, text: "Done." },
    ] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const pill = () => document.querySelector<HTMLElement>(".msg .who .person-pill")!;
    const first = pill();
    expect(first.getAttribute("aria-pressed")).toBe("false");
    first.click();
    draw();
    // The message is kept from the last draw, not built again.
    expect(pill()).toBe(first);
    expect(pill().getAttribute("aria-pressed")).toBe("true");
    pill().click();
    draw();
    expect(pill().getAttribute("aria-pressed")).toBe("false");
  }, 20_000);

  it("keeps the message as it is while their card is open and the chat is drawn anew", async () => {
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    const { installPersonCard, redrawPersonCard, CARD_OPEN_MS } = await import("./personCard");
    installPersonCard();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.classList.contains("person-pill") ? new DOMRect(300, 400, 80, 20) : new DOMRect(0, 0, 0, 0);
    });
    const draw = () => {
      document.querySelector("main.chat")?.remove();
      document.body.prepend(view.chatView(p as never));
      redrawPersonCard();
    };
    const sent = { type: "sent", id: "s1", at: 1, text: "can you check the copy?", to: "p", label: "AD", author: { id: "m1", name: "Mark Smith", role: "guest" } };
    chat.threads.set("p", [sent] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const msg = () => document.querySelector(".msg .who .person-pill")!;
    const first = msg();
    first.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: ++x }));
    await new Promise((r) => setTimeout(r, CARD_OPEN_MS + 50));
    expect(document.querySelector(".person-card")).not.toBeNull();
    // A changed roster draws every message again.
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "new", role: "eng" }] });
    draw();
    expect(msg()).toBe(first);
    expect(document.querySelector(".person-card")).not.toBeNull();
    vi.restoreAllMocks();
  }, 20_000);

  it.each([".thread", ".thread-panel"])("keeps the keyboard on it in %s, with their card, when the message changes while its thread is open", async (place) => {
    const { chat } = await import("../chat");
    const { keepingFocus } = await import("../dom");
    const view = await import("./chatView");
    const { threadPanel } = await import("./threadPanel");
    const { setThread } = await import("../threadOpen");
    const { installPersonCard, redrawPersonCard, CARD_OPEN_MS } = await import("./personCard");
    installPersonCard();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.classList.contains("person-pill") ? new DOMRect(300, 400, 80, 20) : new DOMRect(0, 0, 0, 0);
    });
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, s: string) {
      return s === ":focus-visible" ? document.activeElement === this : matches.call(this, s);
    });
    const draw = () => keepingFocus(() => {
      document.querySelector("main.chat")?.remove();
      document.querySelector(".thread-panel")?.remove();
      document.body.prepend(...[view.chatView(p as never), threadPanel(p as never, "")].filter((x) => x !== null));
      redrawPersonCard();
    });
    const sent = { type: "sent", id: "s1", at: 1, text: "can you check the copy?", to: "p", label: "AD", author: { id: "m1", name: "Mark Smith", role: "guest" } };
    chat.threads.set("p", [sent] as never);
    setThread("p", "s1");
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const name = () => document.querySelector<HTMLElement>(`${place} [data-msg="s1"] .who .person-pill`)!;
    const first = name();
    first.focus();
    await new Promise((r) => setTimeout(r, CARD_OPEN_MS + 50));
    const card = document.querySelector(".person-card");
    expect(card).not.toBeNull();
    chat.threads.set("p", [{ ...sent, text: "can you check the copy now?" }] as never);
    draw();
    expect(first.isConnected).toBe(false);
    expect(document.querySelector(".person-card")).toBe(card);
    expect(document.activeElement).toBe(name());
    vi.restoreAllMocks();
  }, 20_000);

  it.each([
    ["the keyboard's card follows their name", true, 60, true],
    ["the pointer's card stays while their name does", false, 0, true],
    ["the pointer's card goes once their name has moved from under it", false, 60, false],
  ])("when the chat puts the changed message on the page a moment after the redraw, %s", async (_, keys, moves, stays) => {
    const { STILL } = await import("../scrollStill");
    const { chat } = await import("../chat");
    const { keepingFocus, mount } = await import("../dom");
    const view = await import("./chatView");
    const { installPersonCard, redrawPersonCard, CARD_OPEN_MS } = await import("./personCard");
    installPersonCard();
    let first: HTMLElement | undefined;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.isConnected && this.classList.contains("person-pill") ? new DOMRect(300, this === first ? 400 : 400 - moves, 80, 20) : new DOMRect(0, 0, 0, 0);
    });
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, s: string) {
      return s === ":focus-visible" ? document.activeElement === this : matches.call(this, s);
    });
    const root = document.createElement("div");
    document.body.append(root);
    const draw = () => keepingFocus(() => {
      mount(root, [view.chatView(p as never)]);
      redrawPersonCard();
    });
    const sent = { type: "sent", id: "s1", at: 1, text: "can you check the copy?", to: "p", label: "AD", author: { id: "m1", name: "Mark Smith", role: "guest" } };
    chat.threads.set("p", [sent] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    STILL.ms = 10;
    const name = () => document.querySelector<HTMLElement>(".msg .who .person-pill")!;
    first = name();
    if (keys) first.focus();
    else first.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", clientX: ++x }));
    await new Promise((r) => setTimeout(r, CARD_OPEN_MS + 50));
    const card = document.querySelector(".person-card");
    expect(card).not.toBeNull();
    chat.threads.set("p", [{ ...sent, text: "can you check the copy now?" }] as never);
    draw();
    // The window's redraw is over, and the message is still the old one.
    expect(name()).toBe(first);
    await vi.waitFor(() => expect(first!.isConnected).toBe(false));
    expect(document.activeElement).toBe(keys ? name() : document.body);
    document.dispatchEvent(new Event("scroll"));
    expect(document.querySelector(".person-card")).toBe(stays ? card : null);
    vi.restoreAllMocks();
  }, 20_000);

  it("an @mention of them in a kept reply says the same, and follows a panel opened from elsewhere", async () => {
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const { togglePersonPanel } = await import("./personPanel");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [
      { type: "sent", id: "s1", at: 1, text: "who can check the copy?", to: "p", label: "AD" },
      { type: "reply", id: "s1", at: 2, file: "s1.md", seq: null, is_final: true, text: "I asked @Mark Smith and @Ana." },
    ] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const pills = () => [...document.querySelectorAll<HTMLElement>(".reply-body .person-mention")];
    const pressed = () => pills().map((m) => [m.textContent, m.getAttribute("aria-pressed")]);
    const first = pills();
    expect(pressed()).toEqual([
      ["MS@Mark Smith", "false"],
      ["AL@Ana", "false"],
    ]);
    first[0].click();
    draw();
    // The reply is kept from the last draw, not built again.
    expect(pills()[0]).toBe(first[0]);
    expect(pressed()).toEqual([
      ["MS@Mark Smith", "true"],
      ["AL@Ana", "false"],
    ]);
    // Opened from another place (their name pill, the toolbar): the mention follows it.
    togglePersonPanel(p as never, { name: "Ana Lee", role: "host" });
    draw();
    expect(pills()[1]).toBe(first[1]);
    expect(pressed()).toEqual([
      ["MS@Mark Smith", "false"],
      ["AL@Ana", "true"],
    ]);
    pills()[1].click();
    draw();
    expect(pressed()).toEqual([
      ["MS@Mark Smith", "false"],
      ["AL@Ana", "false"],
    ]);
  }, 20_000);
});
