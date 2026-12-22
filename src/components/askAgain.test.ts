// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The core's answer to Ask again, held until a test lets it go. */
let answer: { resolve: (e: unknown) => void; reject: (e: unknown) => void } | null = null;
const call = vi.fn(
  (cmd: string, a?: Record<string, unknown>): Promise<unknown> =>
    cmd === "chat_ask_again" ? new Promise((resolve, reject) => void (answer = { resolve, reject })) : Promise.resolve(a ? null : null),
);
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "Dragon" };
const status = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: null }] };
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
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>([["p", status]]), beads: new Map(), mode: { kind: "view" }, joined: null as unknown },
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const MINUTE = 60_000;

async function load() {
  const chat = await import("../chat");
  const view = await import("./chatView");
  return { ...chat, draw: () => view.chatView(p as never) };
}

/** The lines under message `id`, as the person reads them. */
function lines(el: HTMLElement, id: string): string[] {
  const out: string[] = [];
  let at = el.querySelector(`[data-msg="${id}"]`)?.nextElementSibling;
  for (; at && !at.hasAttribute("data-msg"); at = at.nextElementSibling) {
    for (const w of at.querySelectorAll(".working")) out.push(w.textContent ?? "");
    if (at.classList.contains("working")) out.push(at.textContent ?? "");
  }
  return out;
}

describe("Ask again", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    answer = null;
    store.clear();
    document.body.replaceChildren();
    app.state.role = "host";
    app.state.joined = null;
  });

  it("shows at once that it is asking, then when it asked, and the wait starts over under that message", async () => {
    const m = await load();
    // Sent at 1:53 PM and asked again at 2:05 PM, whatever the day or zone the test runs in.
    vi.setSystemTime(new Date(2026, 11, 21, 14, 5));
    const sentAt = Date.now() - 12 * MINUTE;
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: sentAt, text: "Ship the fix", to: "p", label: "Dragon" }]);
    const before = m.draw();
    expect(lines(before, "m1")).toEqual(["No answer from Dragon after 10 minutes.Ask again"]);
    [...before.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.click();

    // Before the core answers, the press already shows, and can't be pressed twice.
    await vi.waitFor(() => expect(answer).not.toBeNull());
    const asking = m.draw();
    expect(lines(asking, "m1")).toEqual(["Asking again…", "No answer from Dragon after 10 minutes.Ask again"]);
    expect([...asking.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.disabled).toBe(true);
    expect(call).toHaveBeenCalledWith("chat_ask_again", { id: "p", message: "m1", text: "Ship the fix" });

    const askedAt = new Date(2026, 11, 21, 14, 5).getTime();
    vi.setSystemTime(askedAt + 3000);
    answer!.resolve({ type: "asked_again", id: "m1", at: askedAt, resent: false });
    await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
    await vi.waitFor(() => expect(lines(m.draw(), "m1")[0]).toBe("Asked again at 2:05 PM"));
    // The same message, still the only one: nothing new was sent.
    const after = m.draw();
    expect(after.querySelectorAll("[data-msg]").length).toBe(1);
    expect(lines(after, "m1")).toEqual(["Asked again at 2:05 PM", "Waiting for Dragon, who is busy, 3 s"]);
    expect(after.querySelector(".asked-again")!.getAttribute("title")).toBe("Dragon still had it, so it was reminded of it");
    vi.useRealTimers();
  });

  it("says when the words went again because the agent no longer had them", async () => {
    const m = await load();
    const askedAt = Date.now() - 2 * MINUTE;
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: askedAt - 20 * MINUTE, text: "Ship the fix", to: "p", label: "Dragon" },
      { type: "asked_again", id: "m1", at: askedAt, resent: true, ticket: "t2" },
    ]);
    const note = m.draw().querySelector(".asked-again")!;
    expect(note.textContent).toMatch(/^Asked again at /);
    expect(note.getAttribute("title")).toBe("Dragon no longer had it, so it was sent again");
  });

  it("says which of Yoke's own retries it is on, and how it asked", async () => {
    const m = await load();
    const askedAt = new Date(2026, 11, 21, 14, 7).getTime();
    vi.setSystemTime(askedAt + 30_000);
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: askedAt - 3 * MINUTE, text: "Ship the fix", to: "p", label: "Dragon" },
      { type: "asked_again", id: "m1", at: askedAt - 2 * MINUTE, resent: true, ticket: "t2", retry: 1 },
      { type: "asked_again", id: "m1", at: askedAt, resent: false, ticket: "t3", retry: 2 },
    ]);
    const note = m.draw().querySelector(".asked-again")!;
    expect(note.textContent).toBe("Retry 2 of 6 at 2:07 PM");
    expect(note.getAttribute("title")).toBe("Yoke asked again on its own: Dragon still had it, so it was reminded of it");
    vi.useRealTimers();
  });

  /** Sam, let into the project as `access`, with their own message and Kim's both unanswered. */
  const asSam = async (room: object) => {
    app.state.role = "guest";
    Object.assign(app.state, { joined: { member: "g", room: "p", name: "Sam", outbox: [], admitted: true, removed: false, access: "collaborator", ...room } });
    const m = await load();
    m.chat.viewer = { id: "g", name: "Sam", role: "guest" } as never;
    const sent = (id: string, by: string, name: string) => ({ type: "sent", id, at: Date.now() - 12 * MINUTE, text: `Ship the fix ![shot](/tmp/${id}.png)`, to: "p", label: "Dragon", author: { id: by, name, role: "guest" } });
    m.chat.threads.set("p", [sent("m1", "g", "Sam"), sent("m2", "k", "Kim")] as never);
    return m;
  };
  const buttons = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent === "Ask again");

  it.each(["owner", "lead", "collaborator"])("is an invited %s's to press on their own message, and only its id goes", async (access) => {
    const m = await asSam({ access });
    const el = m.draw();
    expect(lines(el, "m1")).toEqual(["No answer from Dragon after 10 minutes.Ask again"]);
    expect(lines(el, "m2")).toEqual(["No answer from Dragon after 10 minutes."]);
    expect(buttons(el)).toHaveLength(1);
    buttons(el)[0].click();
    await vi.waitFor(() => expect(answer).not.toBeNull());
    expect(lines(m.draw(), "m1")[0]).toBe("Asking again…");
    // The host's app has the words: none are read here, or sent.
    expect(call.mock.calls.filter(([cmd]) => cmd === "chat_ask_again")).toEqual([["chat_ask_again", { id: "p", message: "m1", text: "" }]]);
    expect(JSON.stringify(call.mock.calls)).not.toContain("m1.png");
    answer!.resolve({ type: "asked_again", id: "m1", at: Date.now(), resent: false, author: { id: "g", name: "Sam", role: "guest" } });
    await vi.waitFor(() => expect(lines(m.draw(), "m1")[0]).toMatch(/^Asked again at /));
  });

  it.each([["the host", null, "Ask again"], ["an invited person", { access: "collaborator" }, "To ask again, send it as a new message."], ["a Viewer", { access: "viewer" }, ""]])("offers %s after an interrupt only what the host's app would take", async (_, room, offered) => {
    const m = room ? await asSam(room) : await load();
    const author = room ? { id: "g", name: "Sam", role: "guest" } : undefined;
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: Date.now() - 12 * MINUTE, text: "Ship the fix", to: "p", label: "App", cook: "app", author },
      { type: "interrupted", id: "i1", at: Date.now() - MINUTE, to: "p", label: "App", cook: "app", author: { id: "h", name: "Dana", role: "host" } },
    ] as never);
    const wait = m.draw().querySelector<HTMLElement>(".interrupted-wait")!;
    expect(wait.textContent!.split("told to go on. ")[1].replace("Tell it to go on", "").trim()).toBe(offered);
    expect(buttons(wait)).toHaveLength(room ? 0 : 1);

    // Told to go on since, it is waited on as before, but the interrupt still counts.
    m.chat.threads.set("p", [...m.chat.threads.get("p")!, { type: "steered", id: "s1", at: Date.now() - 1000, text: "Go on", to: "p", label: "App", cook: "app", entered: true, author: { id: "h", name: "Dana", role: "host" } }] as never);
    const el = m.draw();
    expect(el.querySelector(".interrupted-wait")).toBeNull();
    expect(lines(el, "m1")).toEqual([`No answer from App after 10 minutes.${offered}`]);
  });

  it("says when nobody could confirm that the agent was asked, and doesn't offer another press yet", async () => {
    const m = await asSam({});
    const askedAt = Date.now() - 2 * MINUTE;
    m.chat.threads.set("p", [...m.chat.threads.get("p")!, { type: "asked_again", id: "m1", at: askedAt, resent: true, unconfirmed: true, author: { id: "g", name: "Sam", role: "guest" } }] as never);
    const el = m.draw();
    expect(lines(el, "m1")[0]).toMatch(/^Asked again at .+, but Yoke couldn't confirm that Dragon got it$/);
    expect(el.querySelector(".asked-again")!.hasAttribute("title")).toBe(false);
    expect(buttons(el)).toHaveLength(0);
  });

  it.each([["a Viewer", { access: "viewer" }], ["someone not let in yet", { admitted: false }], ["someone removed", { removed: true }]])("isn't offered to %s", async (_, room) => {
    const el = (await asSam(room)).draw();
    expect(buttons(el)).toHaveLength(0);
  });

  it("puts its failure where sends fail, and offers the press again", async () => {
    const m = await load();
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now() - 12 * MINUTE, text: "Ship the fix", to: "p", label: "Dragon" }]);
    [...m.draw().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.click();
    await vi.waitFor(() => expect(answer).not.toBeNull());
    answer!.reject({ kind: "unreachable", message: "the Mac didn't answer" });
    await vi.waitFor(() => expect(m.chat.sendError.get("p")).toBe("couldn't ask again: the Mac didn't answer"));
    const el = m.draw();
    expect(el.querySelector(".asked-again")).toBeNull();
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.disabled).toBe(false);
  });
});
