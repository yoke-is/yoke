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

  it("once Yoke's retries run out, says how many it made and still offers Ask again", async () => {
    const m = await load();
    const now = Date.now();
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: now - 75 * MINUTE, text: "Ship the fix", to: "p", label: "Dragon" },
      ...[1, 2, 3, 4, 5, 6].map((retry) => ({ type: "asked_again" as const, id: "m1", at: now - (17 - retry) * MINUTE, resent: false, ticket: `t${retry}`, retry })),
    ]);
    const el = m.draw();
    expect(lines(el, "m1")[1]).toBe("No answer from Dragon despite 6 retries.Ask again");
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.disabled).toBe(false);
  });

  it("isn't offered to an invited person, whose Yoke can't have the agent reminded instead of sent a second copy", async () => {
    app.state.role = "guest";
    Object.assign(app.state, { joined: { member: "g", room: "p", name: "Sam", outbox: [], admitted: true, access: "collaborator" } });
    const m = await load();
    m.chat.viewer = { id: "g", name: "Sam", role: "guest" } as never;
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now() - 12 * MINUTE, text: "Ship the fix", to: "p", label: "Dragon", author: { id: "g", name: "Sam", role: "guest" } }] as never);
    const el = m.draw();
    expect(lines(el, "m1")).toEqual(["No answer from Dragon after 10 minutes."]);
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Ask again")).toBe(false);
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
