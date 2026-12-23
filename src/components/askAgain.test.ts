// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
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
  // As the app reads at launch: nothing is stopped.
  (await import("../stopSignal")).observeStop(false);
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
    m.chat.stillAsking.set("p", new Set());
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
    expect(note.textContent).toBe("Still trying: retry 2 of 13 at 2:07 PM");
    expect(note.getAttribute("title")).toBe("Yoke asked again on its own: Dragon still had it, so it was reminded of it");
    vi.useRealTimers();
  });

  /** `m1` with Yoke's own retry `n` at 2:07 PM, after `more`, seen `after` ms later. */
  async function retried(n: number, after: number, more: (askedAt: number) => object[] = () => []) {
    const m = await load();
    const askedAt = new Date(2026, 11, 21, 14, 7).getTime();
    vi.setSystemTime(askedAt + after);
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: askedAt - (10_000 * 2 ** n - 10_000), text: "Ship the fix", to: "p", label: "Dragon" },
      ...more(askedAt),
      { type: "asked_again", id: "m1", at: askedAt, resent: false, ticket: "t3", retry: n },
    ] as never);
    return m;
  }
  it("doesn't say an agent has yet to pick the message up, or is on it, once a wait has lasted ten minutes", async () => {
    const sous = status.agents[0];
    const note = (at: number) => [{ type: "reply", id: "m1", at: at - MINUTE, file: "m1.1.md", seq: 1, is_final: false, text: "Looking into it" }];
    const wait = (el: HTMLElement) => [...el.querySelectorAll(".working")].at(-1)!.textContent;
    try {
      sous.state = "idle";
      expect(wait((await retried(6, 1000)).draw())).toBe("Waiting for Dragon to pick it up, 1 s");
      expect(wait((await retried(6, 11 * MINUTE)).draw())).toBe("Waiting for Dragon, 11 min 0 s");
      sous.state = "busy";
      expect(wait((await retried(6, 1000, note)).draw())).toBe("Dragon is working on it, 1 s");
      expect(wait((await retried(6, 11 * MINUTE, note)).draw())).toBe("Waiting for Dragon, 11 min 0 s");
    } finally {
      sous.state = "busy";
      vi.useRealTimers();
    }
  });

  it("says at the end whether the agent wrote a progress note, and doesn't take a researcher's findings for one", async () => {
    const note = (from?: string) => (at: number) => [{ type: "reply", id: "m1", at: at - MINUTE, file: "m1.1.md", seq: from ? null : 1, is_final: false, text: "Looking into it", ...(from ? { from } : {}) }];
    // The note is drawn between the message and its line.
    const end = async (more: (at: number) => object[]) => (await retried(13, 24 * 60 * MINUTE, more)).draw().querySelector(".working")!.textContent;
    expect(await end(note())).toBe("Dragon hadn't finished answering when Yoke stopped asking. It asked again 13 times.Ask again");
    expect(await end(note("researcher-1"))).toBe("Dragon hadn't answered when Yoke stopped asking. It asked again 13 times.Ask again");
    vi.useRealTimers();
  });

  it("says only what is known of a named agent once a wait has lasted ten minutes", async () => {
    status.agents.push({ name: "eng1", role: "eng", state: "idle", active: null });
    try {
      const wait = async (after: number) => {
        const m = await retried(6, after);
        const [sent, ...rest] = m.chat.threads.get("p")!;
        m.chat.threads.set("p", [{ ...sent, cook: "eng1" }, ...rest] as never);
        return [...m.draw().querySelectorAll(".working")].at(-1)!.textContent;
      };
      expect(await wait(1000)).toBe("Waiting for Dragon to pick it up, 1 s");
      expect(await wait(11 * MINUTE)).toBe("Waiting for Dragon, 11 min 0 s");
    } finally {
      status.agents.pop();
      vi.useRealTimers();
    }
  });

  it("says nothing of it under a message answered or cancelled after five tries, also a day later", async () => {
    const ends = [
      { type: "reply", id: "m1", file: "m1.md", seq: null, is_final: true, text: "Shipped" },
      { type: "cancelled", id: "m1" },
    ];
    for (const end of ends)
      for (const after of [2 * MINUTE, 25 * 60 * MINUTE]) {
        const m = await retried(5, after);
        const events = m.chat.threads.get("p")! as { at: number }[];
        m.chat.threads.set("p", [...events, { ...end, at: events.at(-1)!.at + MINUTE }] as never);
        const text = m.draw().textContent;
        expect(text).not.toContain("answered");
        expect(text).not.toContain("Ask again");
      }
    vi.useRealTimers();
  });

  const asks = (el: HTMLElement) => [...el.querySelectorAll("button")].some((b) => b.textContent === "Ask again");

  it("only says it is still trying, with nothing to press but Cancel, until the message is a day old", async () => {
    const day = 24 * 60 * MINUTE;
    const end = (times: string) => `Dragon hadn't answered when Yoke stopped asking. It asked again ${times}.Ask again`;
    // The first reminder waiting behind a busy lead's work all day; five tries; the last; one that joined a queued message.
    for (const [n, note, over] of [
      [1, "Still trying: retry 1 of 13 at 2:07 PM", end("once")],
      [5, "Still trying: retry 5 of 13 at 2:07 PM", end("5 times")],
      [13, "Retry 13 of 13 at 2:07 PM", end("13 times")],
      [0, null, "No answer from Dragon after 24 hours.Ask again"],
    ] as const)
      // As the core's poll says, and before a first poll has said anything.
      for (const said of [true, false]) {
        const m = await retried(n, 1000);
        if (!n) m.chat.threads.set("p", m.chat.threads.get("p")!.slice(0, 1));
        if (said) m.chat.stillAsking.set("p", new Set(["m1"]));
        const sent = (m.chat.threads.get("p")![0] as { at: number }).at;
        for (const after of [11 * MINUTE, 45 * MINUTE, 12 * 60 * MINUTE, day - 1]) {
          if (sent + after < Date.now()) continue;
          vi.setSystemTime(sent + after);
          const el = m.draw();
          const under = lines(el, "m1");
          expect(under.slice(0, -1)).toEqual(note ? [note] : []);
          expect(under.at(-1)).toMatch(/^Waiting for Dragon, who is busy, /);
          expect(asks(el)).toBe(false);
          expect(el.querySelector(".working .cancel")).not.toBeNull();
        }
        // Nor does a list left from the last poll of its day hold the notice back.
        vi.setSystemTime(sent + day);
        expect(lines(m.draw(), "m1")).toEqual([over]);
      }
    vi.useRealTimers();
  });

  it("tells the person at once, and lets them ask, when Yoke can't go on by itself", async () => {
    const m = await retried(5, 11 * MINUTE);
    m.chat.stillAsking.set("p", new Set());
    expect(lines(m.draw(), "m1")).toEqual(["Retry 5 of 13 at 2:07 PM", "No answer from Dragon after 10 minutes.Ask again"]);
    vi.useRealTimers();
  });

  it("doesn't say it is trying while everything is stopped", async () => {
    const m = await retried(5, 11 * MINUTE);
    m.chat.stillAsking.set("p", new Set(["m1"]));
    const { observeStop } = await import("../stopSignal");
    observeStop(true);
    const el = m.draw();
    expect(lines(el, "m1")[0]).toBe("Retry 5 of 13 at 2:07 PM");
    expect(asks(el)).toBe(false);
    observeStop(false);
    expect(lines(m.draw(), "m1")[0]).toBe("Still trying: retry 5 of 13 at 2:07 PM");
    vi.useRealTimers();
  });

  it("counts as many retries as the core makes", async () => {
    const { AUTO_RETRIES } = await import("../thread");
    const core = readFileSync("src-tauri/src/chat/ask_again.rs", "utf8");
    expect(core).toContain(`const RETRIES: u8 = ${AUTO_RETRIES};`);
  });

  it("starts another day, and counts Yoke's tries afresh, when the person asks again", async () => {
    const day = 24 * 60 * MINUTE;
    const by = (at: number) => [{ type: "asked_again", id: "m1", at: at - 310_000, resent: false, ticket: "t2" }];
    const m = await retried(5, day - 310_000 - 1, by);
    expect(lines(m.draw(), "m1")[0]).toBe("Still trying: retry 5 of 13 at 2:07 PM");
    vi.setSystemTime(Date.now() + 1);
    expect(lines(m.draw(), "m1")).toEqual(["Dragon hadn't answered when Yoke stopped asking. It asked again 5 times since you did.Ask again"]);
    vi.useRealTimers();
  });

  it("says Yoke stopped as soon as the day is over, also right after a late try", async () => {
    const m = await retried(5, 24 * 60 * MINUTE - 310_000, () => []);
    m.chat.threads.set("p", [...m.chat.threads.get("p")!, { type: "asked_again", id: "m1", at: Date.now() - 1000, resent: false, ticket: "t4", retry: 6 }] as never);
    expect(lines(m.draw(), "m1")).toEqual(["Dragon hadn't answered when Yoke stopped asking. It asked again 6 times.Ask again"]);
    vi.useRealTimers();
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
    m.chat.stillAsking.set("p", new Set());
    [...m.draw().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.click();
    await vi.waitFor(() => expect(answer).not.toBeNull());
    answer!.reject({ kind: "unreachable", message: "the Mac didn't answer" });
    await vi.waitFor(() => expect(m.chat.sendError.get("p")).toBe("couldn't ask again: the Mac didn't answer"));
    const el = m.draw();
    expect(el.querySelector(".asked-again")).toBeNull();
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.disabled).toBe(false);
  });
});
