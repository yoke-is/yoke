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
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>([["p", status]]), beads: new Map(), mode: { kind: "view" }, joined: [] as unknown[] },
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const MINUTE = 60_000;

async function load() {
  const chat = await import("../chat");
  chat.chat.stillAsking.set("p", new Set());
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
    app.state.joined = [];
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
    expect(note.getAttribute("title")).toBe("Dragon may not have had it, so it was sent again");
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
    expect(note.textContent).toBe("Retry 2 of 13 at 2:07 PM");
    expect(note.getAttribute("title")).toBe("Yoke asked again on its own: Dragon still had it, so it was reminded of it");
    vi.useRealTimers();
  });

  it("says nothing of a message that went again from the waiting list, and still says the retry before it", async () => {
    const m = await load();
    const askedAt = new Date(2026, 11, 21, 14, 7).getTime();
    vi.setSystemTime(askedAt + 30_000);
    const sent = { type: "sent", id: "m1", at: askedAt - 3 * MINUTE, text: "Ship the fix", to: "p", label: "Dragon" } as const;
    const fromList = { type: "asked_again", id: "m1", at: askedAt, resent: true, ticket: "t2", retry: 0 } as const;
    m.chat.threads.set("p", [sent, fromList]);
    expect(m.draw().querySelector(".asked-again")).toBeNull();
    m.chat.threads.set("p", [sent, { ...fromList, at: askedAt - MINUTE, retry: 1 }, fromList]);
    expect(m.draw().querySelector(".asked-again")!.textContent).toBe("Retry 1 of 13 at 2:06 PM");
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
  const told = "Dragon hasn't answered. Yoke has asked again 5 times, last at 2:07 PM.Ask again";

  it("says plainly after five of Yoke's own tries that there is no answer, above the wait, and offers the press", async () => {
    const four = await retried(4, 1000);
    expect(lines(four.draw(), "m1")).toEqual(["Retry 4 of 13 at 2:07 PM", "Waiting for Dragon, who is busy, 1 s"]);

    // The gaps grow past ten minutes: the wait, and its Cancel, last as long as Yoke keeps asking.
    const late = (await retried(5, 10 * MINUTE)).draw();
    // By then the lead may have ended its turn on it with no word, so nothing says it has it.
    const waits = [told, "Waiting for Dragon, who is busy, 10 min 0 s"];
    expect(lines(late, "m1")).toEqual(waits);
    expect(late.querySelector(".working .cancel")).not.toBeNull();
    // Nor does a fresh count of the tickets behind its turn.
    const counted = await retried(5, 10 * MINUTE);
    const was = app.state.status;
    app.state.status = new Map([["p", { ...status, agents: [{ ...status.agents[0], queued: 1 }] }]]);
    Object.assign(app.state, { statusReadAt: new Map([["p", Date.now()]]) });
    expect(lines(counted.draw(), "m1")).toEqual(waits);
    app.state.status = was;
    Object.assign(app.state, { statusReadAt: undefined });

    const m = await retried(5, 1000);
    const el = m.draw();
    expect(lines(el, "m1")).toEqual([told, "Waiting for Dragon, who is busy, 1 s"]);
    // The message can still be taken back.
    expect(el.querySelector(".working .cancel")).not.toBeNull();
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!.click();
    await vi.waitFor(() => expect(answer).not.toBeNull());
    expect(lines(m.draw(), "m1")).toEqual(["Asking again…", "Waiting for Dragon, who is busy, 1 s"]);
    vi.useRealTimers();
  });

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

  it("says an agent that wrote a progress note hasn't finished answering", async () => {
    const note = (at: number) => [{ type: "reply", id: "m1", at: at - MINUTE, file: "m1.1.md", seq: 1, is_final: false, text: "Looking into it" }];
    // The note is drawn between the message and its wait.
    const first = (el: HTMLElement) => el.querySelector(".working")!.textContent;
    const m = await retried(5, 1000, note);
    expect(first(m.draw())).toBe("Dragon hasn't finished answering. Yoke has asked again 5 times, last at 2:07 PM.Ask again");
    const last = await retried(13, 1000, note);
    expect(first(last.draw())).toBe("When Yoke stopped asking: no finished answer from Dragon despite 13 retries.Ask again");
    vi.useRealTimers();
  });

  it("doesn't take a researcher's findings for the lead's own words", async () => {
    const found = (at: number) => [{ type: "reply", id: "m1", at: at - MINUTE, file: "found.md", seq: null, is_final: false, text: "A test timed out.", from: "researcher-1" }];
    const el = (await retried(5, 1000, found)).draw();
    expect(el.textContent).toContain("Dragon hasn't answered. Yoke has asked again 5 times");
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

  it("puts one red mark on the rail once Yoke has stopped asking and ten more minutes have passed", async () => {
    const note = (at: number) => [{ type: "reply", id: "m1", at: at - MINUTE, file: "m1.1.md", seq: 1, is_final: false, text: "Looking into it" }];
    const marks = (el: HTMLElement) => [...el.querySelectorAll(".rail-answer.unanswered")].map((b) => b.getAttribute("aria-label"));
    expect(marks((await retried(13, 10 * MINUTE - 1)).draw())).toEqual([]);
    expect(marks((await retried(12, 10 * MINUTE)).draw())).toEqual([]);
    expect(marks((await retried(13, 10 * MINUTE)).draw())).toEqual(["No answer when Yoke stopped asking, despite 13 retries: Ship the fix"]);
    expect(marks((await retried(13, 10 * MINUTE, note)).draw())).toEqual(["No finished answer when Yoke stopped asking, despite 13 retries: Ship the fix"]);
    // A day after the message Yoke has stopped too, however few tries went.
    expect(marks((await retried(5, 24 * 60 * MINUTE)).draw())).toEqual(["No answer when Yoke stopped asking, despite 5 retries: Ship the fix"]);

    // A researcher has it: Yoke waits on that one, not on the agent it stopped asking.
    const passed = (at: number) => [{ type: "reply", id: "m1", at: at - MINUTE, file: "m1.1.md", seq: 1, is_final: false, text: "<!-- yoke:front-desk-receipt -->@researcher-1 is on it." }];
    expect(marks((await retried(13, 10 * MINUTE, passed)).draw())).toEqual([]);

    // One sent to two agents is one mark.
    const group = await retried(13, 10 * MINUTE);
    const events = group.chat.threads.get("p")!.map((e) => ({ ...e, ...(e.type === "sent" ? { group_id: "g" } : {}) }));
    group.chat.threads.set("p", [...events, ...events.map((e) => ({ ...e, id: "m2" }))] as never);
    expect(marks(group.draw())).toHaveLength(1);

    const guest = await retried(13, 10 * MINUTE);
    app.state.role = "guest";
    Object.assign(app.state, { joined: [{ member: "g", room: "p", name: "Sam", outbox: [], admitted: true, access: "collaborator" }] });
    expect(marks(guest.draw())).toEqual([]);
    vi.useRealTimers();
  });

  it("only says it is still trying while Yoke goes on asking by itself, however long that takes", async () => {
    // Five tries in; one reminder waiting two hours behind a busy agent's work; one that joined a queued message.
    for (const [n, after, want] of [
      [5, 1000, ["Still trying: retry 5 of 13 at 2:07 PM", "Waiting for Dragon, who is busy, 1 s"]],
      [1, 120 * MINUTE, ["Still trying: retry 1 of 13 at 2:07 PM", "Waiting for Dragon, who is busy, 2 h 0 min"]],
      [0, 120 * MINUTE, ["Waiting for Dragon, who is busy, 2 h 0 min"]],
    ] as const) {
      const m = await retried(n, after);
      if (!n) m.chat.threads.set("p", m.chat.threads.get("p")!.slice(0, 1));
      m.chat.stillAsking.set("p", new Set(["m1"]));
      const el = m.draw();
      expect(lines(el, "m1")).toEqual(want);
      expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Ask again")).toBe(false);
      expect(el.querySelector(".working .cancel")).not.toBeNull();
      // Yoke can't go on by itself any more: the person is told, and can ask.
      m.chat.stillAsking.set("p", new Set());
      expect(lines(m.draw(), "m1").some((l) => /^(Dragon hasn't answered|No answer from Dragon).*Ask again$/.test(l))).toBe(true);
      // Nor does a list left from the last poll of its day hold that back.
      m.chat.stillAsking.set("p", new Set(["m1"]));
      vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
      expect(lines(m.draw(), "m1").at(-1)).toMatch(/Ask again$/);
    }
    vi.useRealTimers();
  });

  it("doesn't say that no answer came before Yoke has said whether it goes on asking", async () => {
    for (const [n, after, want] of [
      [5, 1000, ["Retry 5 of 13 at 2:07 PM", "Waiting for Dragon, who is busy, 1 s"]],
      [0, 120 * MINUTE, ["Waiting for Dragon, who is busy, 2 h 0 min"]],
    ] as const) {
      const m = await retried(n, after);
      if (!n) m.chat.threads.set("p", m.chat.threads.get("p")!.slice(0, 1));
      m.chat.stillAsking.delete("p");
      expect(lines(m.draw(), "m1")).toEqual(want);
      m.chat.stillAsking.set("p", new Set());
      expect(lines(m.draw(), "m1").some((l) => l.endsWith("Ask again"))).toBe(true);
    }
    // After the last try, or its day, nothing Yoke says could change that.
    for (const [n, after] of [[13, 1000], [5, 25 * 60 * MINUTE]] as const) {
      const m = await retried(n, after);
      m.chat.stillAsking.delete("p");
      expect(lines(m.draw(), "m1")[0]).toMatch(/Ask again$/);
    }
    vi.useRealTimers();
  });

  it("names the prompt its agent is stopped at, with nothing to press that could decline it", async () => {
    const m = await retried(5, 20 * MINUTE);
    m.chat.stillAsking.set("p", new Set(["m1"]));
    m.chat.atPrompt.set("p", new Set(["m1"]));
    expect(lines(m.draw(), "m1")).toEqual(["Still trying: retry 5 of 13 at 2:07 PM", "Waiting for Dragon, who is stopped at a prompt, 20 min 0 s"]);
    m.chat.atPrompt.set("p", new Set());
    expect(lines(m.draw(), "m1")[1]).toBe("Waiting for Dragon, who is busy, 20 min 0 s");
    vi.useRealTimers();
  });

  it("shows no count of Yoke's tries while the agent is at work on the message", async () => {
    for (const [n, after] of [[1, 1000], [5, 20 * MINUTE]] as const) {
      const m = await retried(n, after);
      m.chat.stillAsking.set("p", new Set(["m1"]));
      m.chat.atWork.set("p", new Set(["m1"]));
      const el = m.draw();
      expect(lines(el, "m1")).toHaveLength(1);
      expect(lines(el, "m1")[0]).toMatch(/^Waiting for Dragon, who is busy, /);
      expect(el.textContent).not.toMatch(/retry|of 13/i);
      expect(el.querySelector<HTMLElement>(".working")!.title).toBe("Yoke last asked again on its own at 2:07 PM. It won't while Dragon is on this.");
      // Gone quiet, Yoke asks on, and says so.
      m.chat.atWork.set("p", new Set());
      expect(lines(m.draw(), "m1")[0]).toBe(`${n === 1 ? "Retry" : "Still trying: retry"} ${n} of 13 at 2:07 PM`);
      // The tries run out: that is said whatever the last poll listed.
      m.chat.atWork.set("p", new Set(["m1"]));
      m.chat.stillAsking.set("p", new Set());
      expect(lines(m.draw(), "m1").some((l) => l.endsWith("Ask again"))).toBe(n === 5);
    }
    vi.useRealTimers();
  });

  it("keeps the line for a person's own Ask again while the agent is at work", async () => {
    const m = await retried(1, 1000, (at) => [{ type: "asked_again", id: "m1", at: at + 500, resent: false, ticket: "t2" }]);
    m.chat.threads.set("p", [...m.chat.threads.get("p")!].sort((a, b) => a.at - b.at));
    m.chat.stillAsking.set("p", new Set(["m1"]));
    m.chat.atWork.set("p", new Set(["m1"]));
    expect(lines(m.draw(), "m1")[0]).toBe("Asked again at 2:07 PM");
    vi.useRealTimers();
  });

  it("counts as many retries as the core makes", async () => {
    const { AUTO_RETRIES } = await import("../thread");
    const core = readFileSync("src-tauri/src/chat/ask_again.rs", "utf8");
    expect(core).toContain(`const RETRIES: u8 = ${AUTO_RETRIES};`);
  });

  it("counts Yoke's tries since the person last asked", async () => {
    const m = await retried(5, 1000, (at) => [{ type: "asked_again", id: "m1", at: at - 310_000, resent: false, ticket: "t2" }]);
    expect(lines(m.draw(), "m1")[0]).toBe("Dragon hasn't answered. Yoke has asked again 5 times since you did, last at 2:07 PM.Ask again");
    const last = await retried(13, 1000, (at) => [{ type: "asked_again", id: "m1", at: at - 23 * 60 * MINUTE, resent: false, ticket: "t2" }]);
    expect(lines(last.draw(), "m1")[0]).toBe("When Yoke stopped asking: no answer from Dragon despite 13 retries since you asked.Ask again");
    vi.useRealTimers();
  });

  it("says Yoke has stopped after its last try, and a day after the message when tries came late", async () => {
    const last = await retried(13, 1000);
    // Its answer is looked for until the day is over, and it can still be taken back till then.
    expect(lines(last.draw(), "m1")).toEqual(["When Yoke stopped asking: no answer from Dragon despite 13 retries.Ask again", "Waiting for Dragon, who is busy, 1 s"]);
    expect(last.draw().querySelector(".working .cancel")).not.toBeNull();
    const day = 24 * 60 * MINUTE;
    const before = await retried(5, day - 311_000);
    expect(lines(before.draw(), "m1")[0]).toBe(told);
    const after = await retried(5, day - 310_000);
    expect(lines(after.draw(), "m1")).toEqual(["When Yoke stopped asking: no answer from Dragon despite 5 retries.Ask again"]);
    // A press since then starts another day.
    const pressed = await retried(5, day - 310_000, (at) => [{ type: "asked_again", id: "m1", at: at - 1000, resent: false, ticket: "t2" }]);
    expect(lines(pressed.draw(), "m1")[0]).toContain("hasn't answered");
    vi.useRealTimers();
  });

  /** Sam, let into the project as `access`, with their own message and Kim's both unanswered. */
  const asSam = async (room: object) => {
    app.state.role = "guest";
    Object.assign(app.state, { joined: [{ member: "g", room: "p", name: "Sam", outbox: [], admitted: true, removed: false, access: "collaborator", ...room }] });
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
