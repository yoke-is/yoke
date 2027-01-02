// @vitest-environment happy-dom
import { memoryId } from "../memoryIdLogic";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import type { Project } from "../logic";

const calls: [string, Record<string, unknown> | undefined][] = [];
let memory: unknown = { state: "off" };
let holdFeedback: Promise<void> | null = null;
let feedbackFails = false;
let allowFails = false;
let listFails = false;
let holdSave: Promise<void> | null = null;
let saveFails = false;
let forgetFails = false;
/** When set, the next save, delete or undo is made ("made") or not ("lost"), and answers that nobody can tell. */
let unsure: "made" | "lost" | null = null;
const cantTell = { kind: "unconfirmed", message: "Yoke couldn't read the project server's answer, so it can't tell whether that change was made." };
/** memory_restore answers with an error. */
let restoreFails = false;
/** When set, memory_forget, memory_restore, allow_memory_agents and change_memory_provider wait for it before answering. */
let holdForget: Promise<void> | null = null;
/** When set, each memory_save waits here until the test lets it finish. */
let gated: (() => void)[] | null = null;
/** When set, each memories_list has read the list already and waits here for the test to let it answer, or fail. */
let heldLists: ((fails?: boolean) => void)[] | null = null;
type Said = { by: string; at: number; message: string | null } | null;
let saved: { key: string; text: string; priority: number | null; said: Said }[] = [
  { key: "crawl-cap", text: "Cap srch-44 at 4x", priority: 1, said: { by: "Lena Ortiz", at: 1_000, message: "m1" } },
  { key: "never-idle", text: "No agent is idle", priority: null, said: null },
];
/** Who signedInPerson() says is signed in, by user id; null is signed out. */
let account: string | null = "ana";
let keepFails: boolean | typeof cantTell = false;
/** What an earlier launch read of the saved memories, and what a new read of them waits for. */
let kept: typeof saved | null = null;
let holdLast: Promise<void> | null = null;
let holdList: Promise<void> | null = null;
/** When set, memory_read waits for it, then answers what `memory` was when the read began. */
let holdRead: Promise<void> | null = null;
/** Each account's own Memory, as the core keeps one file per user id; `memory` for any other. */
const byAccount = new Map<string, unknown>();
const memoryOf = () => (account !== null && byAccount.has(account) ? byAccount.get(account) : memory);
vi.mock("../signin", async (original) => ({
  ...(await original<typeof import("../signin")>()),
  signedInPerson: () => (account ? { user_id: account, email: `${account}@example.test`, name: account } : null),
}));
const setView = vi.fn();
const setMode = vi.fn();
const openBead = vi.fn();
vi.mock("../board", () => ({ openBead }));
vi.mock("../app", () => ({
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
    calls.push([cmd, a]);
    if (cmd === "memory_read" || cmd === "room_memory") {
      const answer = structuredClone(memoryOf());
      if (holdRead) await holdRead;
      return answer;
    }
    if (cmd === "change_memory_provider" && holdForget) await holdForget;
    if (cmd === "allow_memory_agents") {
      if (holdForget) await holdForget;
      if (allowFails) throw { kind: "failed", message: "Couldn't save Settings" };
      memory = { ...(memory as object), ask_agents: false };
      return null;
    }
    if (cmd === "memory_feedback") {
      const current = memoryOf() as { feedback?: unknown[] };
      if (holdFeedback) await holdFeedback;
      if (feedbackFails) throw { kind: "failed", message: "Could not keep feedback" };
      current.feedback = a?.dismissed ? [{ action: 1, moment: a.moment, dismissed: true, actor: "Ada", at: 1000 }] : [];
      return current.feedback;
    }
    if (cmd === "memories_last") {
      if (holdLast) await holdLast;
      return kept;
    }
    if (cmd === "memories_list") {
      const read = saved;
      if (holdList) await holdList;
      const fails = heldLists ? await new Promise<boolean | undefined>((done) => heldLists!.push(done)) : listFails;
      if (fails) throw { kind: "failed", message: "bd is busy" };
      return read;
    }
    if (cmd === "memory_save") {
      if (holdSave) await holdSave;
      if (gated) await new Promise<void>((done) => gated!.push(done));
      if (saveFails) throw { kind: "failed", message: "bd is locked" };
      if (unsure === "lost") throw cantTell;
      saved = saved.map((m) => (m.key === a?.key ? { ...m, text: String(a?.text), priority: (a?.priority as number | null) ?? null } : m));
      // As the core does: a key that isn't there is saved as new.
      if (!saved.some((m) => m.key === a?.key)) saved = [...saved, { key: String(a?.key), text: String(a?.text), priority: (a?.priority as number | null) ?? null, said: null }];
      if (unsure) throw cantTell;
      return null;
    }
    if (cmd === "memory_forget") {
      if (holdForget) await holdForget;
      if (forgetFails) throw { kind: "failed", message: "bd is locked" };
      if (unsure === "lost") throw cantTell;
      const was = saved.find((m) => m.key === a?.key)!;
      saved = saved.filter((m) => m !== was);
      if (unsure) throw cantTell;
      return was;
    }
    if (cmd === "memory_keep") {
      if (holdForget) await holdForget;
      if (keepFails) throw keepFails === true ? { kind: "failed", message: "bd is locked" } : keepFails;
      const m = { key: String(a?.key), text: String(a?.text), priority: null, said: { by: "Pat", at: 1_000, message: null } };
      saved = [...saved, m];
      return m;
    }
    if (cmd === "memory_restore") {
      if (holdForget) await holdForget;
      if (restoreFails) throw { message: "bd is locked" };
      if (unsure === "lost") throw cantTell;
      const m = a?.memory as (typeof saved)[number];
      if (saved.some((x) => x.key === m.key)) throw { kind: "invalid", message: `mem:${m.key} was saved again after it was deleted` };
      saved = [...saved, m];
      if (unsure) throw cantTell;
      return null;
    }
    if (cmd === "beads_list") return [{ id: "srch-44", title: "Raise the crawl rate", issue_type: "task", parent: "srch-41", description: "", status: "open", priority: 2, assignee: null, labels: [], dependencies: [], created_at: null, updated_at: null, closed_at: null }, { id: "srch-41", title: "Fresher results", issue_type: "epic", parent: null, description: "", status: "open", priority: 2, assignee: null, labels: [], dependencies: [], created_at: null, updated_at: null, closed_at: null }];
    return null;
  }),
  render: vi.fn(),
  loadProjects: vi.fn(),
  setMode: (m: unknown) => setMode(m),
  setView: (v: unknown) => setView(v),
  state: { projects: [], role: "host", selected: "p1", mode: { kind: "view" }, view: "memory" },
}));

const { focusMemory, memoryView, memoryViewSwitch, resetMemory, leaveMemory, memoryBlocksRestart } = await import("./memoryView");
const p: Project = { id: "p1", name: "Search", folder: "/x", kitchen: { host: "local", name: "search" } };
const { savedMemory, savedMemoryList } = await import("./memoryView");
const flush = () => new Promise((r) => setTimeout(r, 0));
const moment = (id: string, kind: string, text: string, key: string, at: number, human?: string | null, message?: string) => ({ id, kind, title: null, text, speaker: { key, name: key.split(":")[1] }, at, turn_ids: [], human, message });

/** Pick who created what shows. */
function by(el: HTMLElement, who: string) {
  const select = el.querySelector<HTMLSelectElement>("select.mem-who-filter")!;
  select.value = who;
  select.dispatchEvent(new Event("change"));
}
const show = (name: "Timeline" | "Graph") => [...memoryViewSwitch().querySelectorAll("button")].find((b) => b.textContent === name)!.click();

/** Draw, let the reads land, draw again (as the app's render would). */
async function drawn(): Promise<HTMLElement> {
  memoryView(p);
  await flush();
  const el = memoryView(p);
  document.body.replaceChildren(el);
  return el;
}

afterEach(async () => {
  (await import("./chatTaskPanel")).clearChatTask();
  resetMemory();
  account = "ana";
  holdRead = null;
  holdForget = null;
  saveFails = false;
  holdSave = null;
  allowFails = false;
  restoreFails = false;
  byAccount.clear();
  forgetFails = false;
  holdFeedback = null;
  feedbackFails = false;
  allowFails = false;
  calls.length = 0;
  document.body.replaceChildren();
});

describe("the Memory view", () => {
  it("calls the owner by name to someone they invited", async () => {
    const { state } = await import("../app");
    Object.assign(state, { role: "guest", joined: [{ room: "p1", host: { name: "Dana Ito" } }] });
    memory = { state: "ready", moments: [] };
    try {
      const el = await drawn();
      expect(el.querySelector(".mem-host-note")!.textContent).toBe("What Dana Ito's Memory has found in this chat. Saved memories, and dismissing a find, stay on Dana Ito's Mac.");
      expect(el.querySelector(".mem-note")!.textContent).toBe("Dana Ito's Memory hasn't found anything in this chat yet.");
    } finally {
      Object.assign(state, { role: "host", joined: undefined });
    }
  });

  it("never sends an invited Owner to a Settings switch that is the host's", async () => {
    const { state } = await import("../app");
    (state as { role: string }).role = "guest";
    try {
      // "off" and "no_key" describe this Mac's own Memory, which a room answer never carries.
      for (const shown of [
        { state: "off" },
        { state: "no_key" },
        { state: "ready", moments: [] },
        { state: "error", message: "The owner hasn't turned on Memory for this project." },
      ]) {
        resetMemory();
        memory = shown;
        const el = await drawn();
        expect(calls.some(([cmd]) => cmd === "room_memory"), shown.state).toBe(true);
        const note = el.querySelector(".mem-notice")?.textContent ?? "";
        expect(note, shown.state).not.toContain("Settings");
        expect([...el.querySelectorAll("button")].map((b) => b.textContent), shown.state).not.toContain("Open Settings");
        if (shown.state === "error") expect(note).toBe("The owner hasn't turned on Memory for this project.Try again");
        else expect(note).toBe("");
      }
    } finally {
      (state as { role: string }).role = "host";
    }
  });
  it("shows the credit pause while keeping previously found moments", async () => {
    memory = { state: "ready", moments: [moment("kept-credit", "memory", "Kept while paused", "person:Pat", 1000, "Pat")], notice: "AI Enabled is off on this Mac." };
    const el = await drawn();
    expect(el.textContent).toContain("AI Enabled is off on this Mac.");
    expect(el.textContent).toContain("Kept while paused");
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Open Settings")).toBe(true);
  });
  it("opens a saved memory's task over Memory and jumps to its source message in Chat", async () => {
    const { chat } = await import("../chat");
    const { chatTask } = await import("./chatTaskPanel");
    chat.threads.set("p1", [{ type: "sent", id: "m1", at: 1000, text: "Cap srch-44", to: "p1", label: "AD" }] as never);
    try {
      const el = await drawn();
      const row = el.querySelector('[data-id="mem:crawl-cap"]')!;
      const task = row.querySelector<HTMLButtonElement>(".bead-pill")!;
      expect(task.textContent).toContain("task-44");
      setView.mockClear();
      task.click();
      expect(chatTask(p.id)).toBe("srch-44");
      expect(setView).not.toHaveBeenCalled();
      const epic = [...row.querySelectorAll<HTMLButtonElement>(".bead-pill")].find((pill) => pill.textContent?.includes("epic-41"))!;
      expect(epic).toBeDefined();
      epic.click();
      expect(chatTask(p.id)).toBe("srch-41");
      const message = row.querySelector<HTMLButtonElement>(".msg-pill")!;
      expect(message.textContent).toBe("msg-m1");
      message.click();
      expect(setView).toHaveBeenLastCalledWith("chat");
    } finally { chat.threads.delete("p1"); }
  });

  it("keeps focus on the same task pill when a message pill arrives before it", async () => {
    const { chat } = await import("../chat");
    const { keepingFocus } = await import("../dom");
    document.body.replaceChildren(await drawn());
    const row = () => document.querySelector<HTMLElement>('[data-id="mem:crawl-cap"]')!;
    const task = () => row().querySelector<HTMLElement>('[data-bead-id="srch-44"] .pill-open')!;
    const was = task();
    was.focus();
    expect(document.activeElement).toBe(was);
    chat.threads.set("p1", [{ type: "sent", id: "m1", at: 1000, text: "Cap srch-44", to: "p1", label: "AD" }] as never);
    try {
      keepingFocus(() => document.body.replaceChildren(memoryView(p)));
      expect(row().querySelector(".msg-pill")!.compareDocumentPosition(task()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(task()).not.toBe(was);
      expect(document.activeElement).toBe(task());
      // A memory's own pill opens the same memory whatever its text now says.
      const own = () => row().querySelector<HTMLElement>(".mem-pill")!;
      own().focus();
      expect(document.activeElement).toBe(own());
      const before = saved;
      saved = saved.map((m) => ({ ...m, text: `${m.text} now` }));
      try {
        leaveMemory();
        memoryView(p);
        await flush();
        keepingFocus(() => document.body.replaceChildren(memoryView(p)));
        expect(own().title).toContain("now");
        expect(document.activeElement).toBe(own());
      } finally { saved = before; }
    } finally { chat.threads.delete("p1"); }
  });

  it("labels saved and found memories with brain pills and opens a saved pill", async () => {
    memory = { state: "ready", moments: [moment("crawl-cap", "memory", "A found memory", "person:Pat", 1000, "Pat"), moment("decision", "decision", "A decision", "person:Pat", 2000, "Pat")] };
    const el = await drawn();
    const pill = el.querySelector<HTMLButtonElement>('.mem-history .saved .mem-pill')!;
    expect(pill.textContent).toBe(memoryId({ project: p.id, source: "saved", storageId: "crawl-cap" }));
    expect(pill.querySelector("svg path")?.getAttribute("d")).toContain("M19.5 4.7832V7.6709");
    expect(el.querySelector(".mem-timeline .mem-pill")?.textContent).toBe(memoryId({ project: p.id, source: "sparkle", storageId: "crawl-cap" }));
    el.querySelector<HTMLButtonElement>(".mem-timeline .mem-pill")!.click();
    expect(memoryView(p).querySelector('.mem-row[data-id="crawl-cap"]')?.classList.contains("on")).toBe(true);
    expect(memoryView(p).querySelector(".mem-edit")).toBeNull();
    expect(memoryView(p).querySelector('[data-id="decision"] .mem-pill')).toBeNull();
    expect(memoryView(p).querySelector('.mem-history [data-id="mem:crawl-cap"]')?.classList.contains("on")).toBe(false);
    pill.click();
    expect(memoryView(p).querySelector('.mem-edit[data-id="mem:crawl-cap"]')).not.toBeNull();
    expect(memoryView(p).querySelector('.mem-timeline [data-id="crawl-cap"]')?.classList.contains("on")).toBe(false);
  });

  it("reveals and selects the full found-memory id requested from another tab", async () => {
    const id = "m03-full-found-memory-id";
    memory = { state: "ready", moments: [moment(id, "memory", "A found memory below the viewport", "person:Pat", 1000, "Pat")] };
    const { render } = await import("../app");
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    vi.mocked(render).mockImplementation(() => document.body.replaceChildren(memoryView(p)));
    try {
      focusMemory(id);
      document.body.replaceChildren(memoryView(p));
      await flush();
      expect(document.querySelector(`.mem-timeline [data-id="${id}"].on`)).not.toBeNull();
      expect(scroll.mock.contexts.some((row) => (row as HTMLElement).dataset.id === id)).toBe(true);
      expect(document.querySelector(".mem-edit")).toBeNull();
      scroll.mockClear();
      const { leaveMemory } = await import("./memoryView");
      leaveMemory();
      document.body.replaceChildren(memoryView(p));
      await flush();
      expect(scroll).not.toHaveBeenCalled();
    } finally { vi.mocked(render).mockReset(); scroll.mockRestore(); }
  });

  it("explains the redaction of what is sent and its limits", async () => {
    memory = { state: "ready", moments: [] };
    const el = await drawn();
    expect(el.textContent).toContain("Passwords, API keys and invite links are hidden before chat is sent to Sparkle, though Yoke can miss one.");
  });

  it("says when Memory read with the person's own Sparkle key, without offering Try again", async () => {
    memory = { state: "ready", moments: [], key: "own" };
    let el = await drawn();
    const note = el.querySelector(".mem-notice")!;
    expect(note.textContent).toBe("Using your own Sparkle key instead of Yoke credits.");
    expect(note.querySelector("button")).toBeNull();
    document.body.replaceChildren();
    resetMemory();
    memory = { state: "ready", moments: [] };
    el = await drawn();
    expect(el.querySelector(".mem-notice")).toBeNull();
  });

  it("says when agents' sessions can't be kept, beside what else it says", async () => {
    memory = { state: "ready", moments: [], reading: true, sessions_unkept: true };
    let el = await drawn();
    const note = el.querySelector(".mem-notice")!;
    expect(note.textContent).toContain("Agents' sessions can't be kept for this project right now.");
    expect(note.textContent).toContain("Sparkle is still reading the newest lines");
    document.body.replaceChildren();
    resetMemory();
    memory = { state: "ready", moments: [], sessions_unkept: false };
    el = await drawn();
    expect(el.querySelector(".mem-notice")).toBeNull();
  });

  it("says Sparkle is still reading lines just sent, and says nothing once it isn't", async () => {
    memory = { state: "ready", moments: [], reading: true };
    let el = await drawn();
    expect(el.querySelector(".mem-notice")!.textContent).toContain("Sparkle is still reading the newest lines");
    document.body.replaceChildren();
    resetMemory();
    memory = { state: "ready", moments: [], reading: false };
    el = await drawn();
    expect(el.querySelector(".mem-notice")).toBeNull();
  });

  it("asks once before sending a project's agent conversations, and stops asking once allowed", async () => {
    memory = { state: "ready", moments: [], ask_agents: true };
    const { render } = await import("../app");
    vi.mocked(render).mockImplementation(() => document.body.replaceChildren(memoryView(p)));
    try {
      const el = await drawn();
      const ask = el.querySelector<HTMLElement>('[aria-label="Agent conversations"]')!;
      expect(ask.textContent).toContain("and their terminal sessions, with passwords, API keys and invite links hidden first.");
      expect(ask.textContent).toContain("Until you allow it, Memory sends this project's chat as before, without those.");
      allowFails = true;
      [...ask.querySelectorAll("button")].find((b) => b.textContent === "Send agent conversations too")!.click();
      await flush();
      expect(document.querySelector('[aria-label="Agent conversations"] [role="alert"]')!.textContent).toBe("Couldn't save Settings");
      allowFails = false;
      [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Agent conversations"] button')].find((b) => b.textContent === "Send agent conversations too")!.click();
      await flush();
      await flush();
      expect(calls.filter(([c]) => c === "allow_memory_agents")).toEqual([["allow_memory_agents", { id: "p1" }], ["allow_memory_agents", { id: "p1" }]]);
      expect(calls.filter(([c]) => c === "memory_read")).toHaveLength(2);
      expect(document.querySelector('[aria-label="Agent conversations"]')).toBeNull();
    } finally { vi.mocked(render).mockReset(); }
  });

  it("asks once about agents' terminal sessions for a project whose agent conversations were already allowed", async () => {
    memory = { state: "ready", moments: [], ask_transcripts: true };
    const el = await drawn();
    const ask = el.querySelector<HTMLElement>('[aria-label="Agent conversations"]')!;
    expect(ask.textContent).toContain("terminal sessions to Sparkle, with passwords, API keys and invite links hidden first.");
    expect(ask.textContent).toContain("Until you allow it, Memory sends this project's chat and agent conversations as before, without those.");
    [...ask.querySelectorAll("button")].find((b) => b.textContent === "Send terminal sessions too")!.click();
    await flush();
    expect(calls.filter(([c]) => c === "allow_memory_agents")).toEqual([["allow_memory_agents", { id: "p1" }]]);
  });

  it("asks nothing about agent conversations for a project already allowed", async () => {
    memory = { state: "ready", moments: [] };
    const el = await drawn();
    expect(el.querySelector('[aria-label="Agent conversations"]')).toBeNull();
  });

  it("says Sparkle is off and points to Settings, and still shows saved memories", async () => {
    memory = { state: "off" };
    const el = await drawn();
    expect(el.querySelector(".mem-notice")!.textContent).toContain("Sparkle is off for this project");
    expect(el.querySelector(".mem-notice")!.textContent).toContain("Turn it on in Settings, under Memory");
    expect([...el.querySelectorAll(".mem-history .saved .mem-text")].map((t) => t.textContent)).toEqual(["Cap srch-44 at 4x", "No agent is idle"]);
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Open Settings")!.click();
    expect(setMode).toHaveBeenCalledWith({ kind: "settings" });
  });

  it("says what would fill it when Sparkle found nothing and nothing is saved", async () => {
    const was = saved;
    saved = [];
    memory = { state: "ready", moments: [] };
    try {
      const el = await drawn();
      expect(el.querySelector(".mem-notice")).toBeNull();
      expect(el.querySelector(".mem-note")!.textContent).toContain("in the chat, Sparkle finds it and it shows here");
      expect(el.querySelector(".mem-saved-notes .mem-empty")!.textContent).toBe("None yet. Ask in the chat to remember something, and it's saved here.");
    } finally {
      saved = was;
    }
  });

  it("guides an older no-key response to sign-in and funded AI settings", async () => {
    memory = { state: "no_key" };
    const el = await drawn();
    expect(el.querySelector(".mem-notice")!.textContent).toContain("Sign up or log in to Yoke, then check AI Enabled and your credits");
  });

  it("labels each moment kind with its own name and icon, and filters History by kind", async () => {
    memory = {
      state: "ready",
      moments: [
        moment("g", "gotcha", "Retries skip robots.txt", "person:Lena Ortiz", 3_000, "Lena Ortiz", "m1"),
        moment("c", "coding_rule", "Ranking changes ship behind a flag", "person:Priya Raman", 2_000, "Priya Raman", "m2"),
        moment("b", "bug_report", "Freshness boost doubles on reload", "person:Dev Okafor", 1_000, "Dev Okafor", "m3"),
      ],
    };
    const el = await drawn();
    const kinds = (root: HTMLElement) => [...root.querySelectorAll(".mem-timeline .mem-row:not(.saved) .mem-kind")].map((k) => k.textContent);
    // A bug report is work: the Board's, not Memory's.
    expect(kinds(el)).toEqual(["Gotcha", "Coding rule"]);
    const icons = [...el.querySelectorAll(".mem-timeline .mem-row:not(.saved) .mem-kind svg")].map((s) => s.outerHTML);
    expect(new Set(icons).size).toBe(2);
    const picker = el.querySelector<HTMLSelectElement>("select.mem-kind-filter")!;
    expect([...picker.options].map((o) => o.textContent)).toEqual(["All kinds", "Gotcha", "Coding rule", "Memory"]);
    picker.value = "gotcha";
    picker.dispatchEvent(new Event("change"));
    const gotchas = memoryView(p);
    expect([...gotchas.querySelectorAll(".mem-timeline .mem-row .mem-text")].map((t) => t.textContent)).toEqual(["Retries skip robots.txt"]);
    expect(gotchas.querySelector<HTMLSelectElement>("select.mem-kind-filter")!.value).toBe("gotcha");
    by(gotchas, "person:Priya Raman");
    expect(memoryView(p).querySelector(".mem-note")!.textContent).toBe("Nothing matches these filters.");
  });

  it("lists decisions and memories, each credited to its human, without tasks, and filters by who created them", async () => {
    memory = {
      state: "ready",
      moments: [
        moment("d", "decision", "Start srch-44 with 500 sites", "person:Marcus Webb", 2_000, "Marcus Webb", "m2"),
        moment("a", "request.do", "I'll start srch-44 once approved", "agent:crawler", 3_000, "Marcus Webb", "m2"),
        moment("m", "memory", "Infra caps the crawl at 4x", "person:Marcus Webb", 1_000, "Marcus Webb", "m1"),
        moment("n", "memory", "Crawls stall on Fridays", "agent:crawler", 3_500, null, "o1"),
        moment("q", "question.open", "Why?", "person:Dev Okafor", 4_000, "Dev Okafor", "m3"),
      ],
    };
    const el = await drawn();
    const rows = () => [...el.querySelectorAll(".mem-timeline .mem-row:not(.saved)")].map((r) => [r.querySelector(".mem-text")!.textContent, r.querySelector(".mem-who")!.textContent]);
    expect(rows()).toEqual([
      ["Crawls stall on Fridays", "crawler, unasked"],
      ["Start srch-44 with 500 sites", "Marcus Webb"],
      ["Infra caps the crawl at 4x", "Marcus Webb"],
    ]);
    expect(el.querySelector('.mem-timeline [data-id="m"] .mem-origin')!.textContent).toBe("Found");
    expect(el.querySelector('.mem-history [data-id="mem:crawl-cap"] .mem-origin')!.textContent).toBe("Saved");
    // Saved memories name their human and when too, or say nobody is on record.
    expect([...el.querySelectorAll(".mem-history .mem-row.saved .mem-who")].map((w) => w.textContent)).toEqual(["Lena Ortiz", "Not recorded"]);
    const who = el.querySelector<HTMLSelectElement>("select.mem-who-filter")!;
    expect([...who.options].map((o) => o.textContent)).toEqual(["Everyone", "All people", "Lena Ortiz", "Marcus Webb", "All agents", "crawler", "Not recorded"]);
    by(el, "agent:crawler");
    const agents = memoryView(p);
    // An agent's answer to Marcus is his; only what an agent raised unasked is the agents'.
    expect([...agents.querySelectorAll(".mem-timeline .mem-row .mem-text")].map((t) => t.textContent)).toEqual(["Crawls stall on Fridays"]);
    expect(agents.querySelectorAll(".mem-history .mem-row.saved")).toHaveLength(0);
    // The timeline shows an agent's find, so it never also says there are none.
    expect(agents.querySelector(".mem-saved-notes .mem-empty")).toBeNull();
    by(agents, "people");
    const people = memoryView(p);
    expect(people.querySelectorAll(".mem-timeline .mem-row:not(.saved)")).toHaveLength(2);
    // A memory with nobody on record isn't a person's.
    expect([...people.querySelectorAll(".mem-history .mem-row.saved")].map((r) => r.getAttribute("data-id"))).toEqual(["mem:crawl-cap"]);
    const ids = () => [...memoryView(p).querySelectorAll(".mem-timeline .mem-row")].map((r) => r.getAttribute("data-id"));
    by(people, "person:Lena Ortiz");
    expect(ids()).toEqual(["mem:crawl-cap"]);
    by(people, "unknown");
    expect(ids()).toEqual(["mem:never-idle"]);
  });

  it("shows the timeline or the graph, one at a time, with the same filter", async () => {
    memory = { state: "ready", moments: [
      moment("old", "memory", "Older memory", "person:Pat", 1_000, "Pat"),
      moment("new", "decision", "Newest decision", "person:Kim", 3_000, "Kim"),
    ] };
    const el = await drawn();
    expect(el.querySelector(".mem-map")).toBeNull();
    const cards = [...el.querySelectorAll(".mem-timeline .mem-card")];
    expect(cards.map((card) => card.querySelector(".mem-text")!.textContent)).toEqual(["Newest decision", "Older memory"]);
    expect(cards.every((card) => card.querySelector("time") && card.querySelector(".mem-credit"))).toBe(true);
    show("Graph");
    let graph = memoryView(p);
    expect(graph.querySelector(".mem-timeline")).toBeNull();
    expect(graph.querySelector(".mem-map")!.textContent).toContain("Newest decision");
    expect(graph.querySelector(".mem-map")!.textContent).not.toMatch(/Work in flight|Raise the crawl rate/);
    expect(memoryViewSwitch().querySelector('[aria-pressed="true"]')!.textContent).toBe("Graph");
    by(graph, "person:Pat");
    graph = memoryView(p);
    expect(graph.querySelector(".mem-map")!.textContent).toContain("Older memory");
    expect(graph.querySelector(".mem-map")!.textContent).not.toContain("Newest decision");
    show("Timeline");
    const back = memoryView(p);
    expect(back.querySelector(".mem-map")).toBeNull();
    expect([...back.querySelectorAll(".mem-timeline .mem-text")].map((t) => t.textContent)).toEqual(["Older memory"]);
  });

  it("shows what Memory had on a later visit, and replaces it when the new read lands", async () => {
    memory = { state: "ready", moments: [moment("first", "memory", "Read last time", "person:Pat", 1_000, "Pat")] };
    await drawn();
    leaveMemory();
    let answer = () => {};
    holdRead = new Promise<void>((done) => { answer = done; });
    memory = { state: "ready", moments: [moment("second", "memory", "Found since", "person:Pat", 2_000, "Pat")] };
    const texts = (el: HTMLElement) => [...el.querySelectorAll(".mem-timeline .mem-card .mem-text")].map((t) => t.textContent);
    const again = await drawn();
    expect(texts(again)).toEqual(["Read last time"]);
    expect(again.textContent).not.toContain("Reading the chat");
    expect(again.querySelector(".mem-refreshing")!.textContent).toBe("Refreshing…");
    answer();
    await flush();
    const after = memoryView(p);
    expect(texts(after)).toEqual(["Found since"]);
    expect(after.querySelector(".mem-refreshing")!.textContent).toBe("");
  });

  it("keeps the saved memories it had when they can't be read again, and says so", async () => {
    memory = { state: "ready", moments: [] };
    await drawn();
    leaveMemory();
    listFails = true;
    try {
      const el = await drawn();
      expect([...el.querySelectorAll(".mem-timeline .mem-row.saved")]).toHaveLength(2);
      expect(el.querySelector(".mem-saved-notes")!.textContent).toBe("Couldn't refresh saved memories: bd is busy");
    } finally { listFails = false; }
  });

  it("shows saved memories without waiting for Sparkle's answer", async () => {
    let answer = () => {};
    holdRead = new Promise<void>((done) => { answer = done; });
    memory = { state: "ready", moments: [] };
    const el = await drawn();
    expect(el.querySelectorAll(".mem-timeline .mem-row.saved")).toHaveLength(2);
    answer();
    await flush();
  });

  describe("keeping a find", () => {
    const before = saved;
    let land = () => {};
    beforeEach(() => {
      calls.length = 0;
      memory = { state: "ready", moments: [moment("mom_A", "decision", "Ship at 5%", "person:Pat", 1_000, "Pat")] };
      holdForget = new Promise<void>((done) => { land = done; });
    });
    afterEach(() => { land(); holdForget = null; keepFails = false; saved = before; });
    const keep = () => memoryView(p).querySelector<HTMLButtonElement>('[data-id="mom_A"] .mem-keep');
    const savedRow = () => memoryView(p).querySelector('[data-id="mem:find-mom-a"]');

    it("saves it only when someone presses Keep, then shows it once, as saved, until it is deleted", async () => {
      await drawn();
      expect(calls.some(([c]) => c === "memory_keep")).toBe(false);
      keep()!.click();
      expect([keep()!.textContent, keep()!.disabled]).toEqual(["Keeping…", true]);
      land();
      await flush();
      expect(calls.filter(([c]) => c === "memory_keep")).toEqual([["memory_keep", { id: "p1", provider: "beads", moment: "mom_A", key: "find-mom-a", text: "Ship at 5%" }]]);
      expect(keep()).toBeNull();
      expect(savedRow()!.textContent).toContain("Ship at 5%");
      savedRow()!.querySelector<HTMLButtonElement>(".mem-delete")!.click();
      await flush();
      expect(savedRow()).toBeNull();
      expect(keep()!.disabled).toBe(false);
    });

    it("says why when it can't be saved, and leaves the find to try again", async () => {
      keepFails = true;
      await drawn();
      keep()!.click();
      land();
      await flush();
      expect(memoryView(p).textContent).toContain('Couldn\'t keep "Ship at 5%": bd is locked');
      expect([keep()!.textContent, keep()!.disabled]).toEqual(["Keep", false]);
    });

    it("waits for the saved memories, which may hold it already", async () => {
      let answer = () => {};
      holdList = new Promise<void>((done) => { answer = done; });
      try {
        await drawn();
        expect(keep()!.disabled).toBe(true);
        answer();
        await flush();
        expect(keep()!.disabled).toBe(false);
      } finally { answer(); holdList = null; }
    });

    it("isn't undone by a list read from before it was kept", async () => {
      await drawn();
      const { leaveMemory, savedMemoryList } = await import("./memoryView");
      leaveMemory();
      let answer = () => {};
      holdList = new Promise<void>((done) => { answer = done; });
      try {
        memoryView(p);
        await flush();
        // Only the read already running is held: the one after Keep answers at once.
        holdList = null;
        keep()!.click();
        land();
        await flush();
        answer();
        await flush();
        expect(savedRow()).not.toBeNull();
        expect(savedMemoryList("p1")!.map((m) => m.key)).toContain("find-mom-a");
      } finally { answer(); holdList = null; }
    });

    it("stays on screen when a list read from before it lands ahead of the reload, which then fails", async () => {
      await drawn();
      const { leaveMemory } = await import("./memoryView");
      leaveMemory();
      heldLists = [];
      try {
        memoryView(p);
        await flush();
        keep()!.click();
        land();
        await flush();
        expect(heldLists).toHaveLength(2);
        heldLists[0]();
        await flush();
        expect(savedRow()).not.toBeNull();
        heldLists[1](true);
        await flush();
        expect(savedRow()).not.toBeNull();
      } finally { heldLists = null; }
    });

    it("moves the keyboard and the open detail to the saved memory", async () => {
      const { render } = await import("../app");
      const { keepingFocus } = await import("../dom");
      vi.mocked(render).mockImplementation(() => keepingFocus(() => document.body.replaceChildren(memoryView(p))));
      try {
        document.body.replaceChildren(memoryView(p));
        await flush();
        document.querySelector<HTMLButtonElement>('[data-id="mom_A"] .mem-history-select')!.click();
        const button = document.querySelector<HTMLButtonElement>('[data-id="mom_A"] .mem-keep')!;
        button.focus();
        button.click();
        land();
        await flush();
        expect(document.activeElement?.closest("[data-id]")?.getAttribute("data-id")).toBe("mem:find-mom-a");
        expect(document.querySelector('[data-id="mem:find-mom-a"]')!.classList.contains("on")).toBe(true);
      } finally { vi.mocked(render).mockReset(); }
    });

    it("says it can't tell, when the server may have kept the find", async () => {
      keepFails = cantTell;
      await drawn();
      keep()!.click();
      land();
      await flush();
      const said = memoryView(p).textContent;
      expect(said).toContain('Yoke can\'t tell whether "Ship at 5%" was kept.');
      expect(said).not.toContain("Couldn't keep");
      expect(keep()!.disabled).toBe(false);
    });

    it("shows a find that was saved all the same, though Keep said it failed", async () => {
      keepFails = true;
      await drawn();
      saved = [...saved, { key: "find-mom-a", text: "Ship at 5%, then 50%", priority: null, said: null }];
      keep()!.click();
      land();
      await flush();
      expect(savedRow()!.textContent).toContain("Ship at 5%, then 50%");
      expect(memoryView(p).textContent).not.toContain("Couldn't keep");
      expect(keep()).toBeNull();
    });

    const choose = (list: string, value: string) => {
      const pick = memoryView(p).querySelector<HTMLSelectElement>(list)!;
      pick.value = value;
      pick.dispatchEvent(new Event("change"));
      expect(memoryView(p).querySelector<HTMLSelectElement>(list)!.value).toBe(value);
    };
    const others = (...more: unknown[]) => (memory as { moments: unknown[] }).moments.push(...more);

    it.each([[".mem-kind-filter", "decision"], [".mem-who-filter", "agent:Eng"]])("clears %s when it would hide the memory the find became", async (list, value) => {
      memory = { state: "ready", moments: [] };
      others(moment("mom_A", "decision", "Ship at 5%", "agent:Eng", 1_000, undefined, "m1"), moment("mom_B", "decision", "Launch on Friday", "agent:Eng", 2_000, undefined, "m2"));
      await drawn();
      choose(list, value);
      expect(memoryView(p).querySelector('[data-id="mem:crawl-cap"]')).toBeNull();
      keep()!.click();
      land();
      await flush();
      expect(savedRow()).not.toBeNull();
    });

    it("leaves alone a filter picked while it was being kept", async () => {
      others(moment("mom_B", "gotcha", "Book the room", "person:Pat", 2_000, "Pat"));
      await drawn();
      keep()!.click();
      choose(".mem-kind-filter", "gotcha");
      land();
      await flush();
      expect(memoryView(p).querySelector<HTMLSelectElement>(".mem-kind-filter")!.value).toBe("gotcha");
      choose(".mem-kind-filter", "");
    });

    it("stays in the pills' list when a pill's own read began before it", async () => {
      await drawn();
      const { savedMemory, savedMemoryList } = await import("./memoryView");
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
      let answer = () => {};
      holdList = new Promise<void>((done) => { answer = done; });
      try {
        const reads = calls.filter(([c]) => c === "memories_list").length;
        savedMemory("p1", "not-there");
        expect(calls.filter(([c]) => c === "memories_list")).toHaveLength(reads + 1);
        keep()!.click();
        land();
        await flush();
        answer();
        await flush();
        expect(savedMemoryList("p1")!.map((m) => m.key)).toContain("find-mom-a");
      } finally { later.mockRestore(); answer(); holdList = null; }
    });

    describe("when Ben signs in before it ends", () => {
      const anaKeeps = async () => {
        account = "ana";
        await drawn();
        keep()!.click();
        await flush();
        account = "ben";
      };
      afterEach(() => { account = null; heldLists = null; });

      it("shows for both, though Ben's list was read from before it", async () => {
        await anaKeeps();
        heldLists = [];
        memoryView(p);
        await flush();
        land();
        await flush();
        expect(heldLists).toHaveLength(2);
        heldLists[0]();
        await flush();
        expect(savedRow()).toBeNull();
        heldLists[1]();
        await flush();
        expect(savedRow()).not.toBeNull();
      });

      it.each([["had no list yet", null], ["had one from an earlier launch", "Cap it at 9x"]])("says why to Ben, who %s, when the read after it fails", async (_, last) => {
        await anaKeeps();
        heldLists = [];
        kept = last === null ? null : [{ key: "crawl-cap", text: last, priority: 2, said: null }];
        try {
          memoryView(p);
          await flush();
          land();
          await flush();
          heldLists[0]();
          heldLists[1](true);
          await flush();
          const text = memoryView(p).textContent;
          expect(text).toContain("bd is busy");
          expect(text).not.toContain("Loading…");
          expect(text).not.toContain("Kept, but");
          if (last) expect(text).toContain(last);
        } finally { kept = null; }
      });

      it("says nothing to Ben, whose later read has it, when the read after it fails", async () => {
        await anaKeeps();
        heldLists = [];
        memoryView(p);
        await flush();
        land();
        await flush();
        leaveMemory();
        memoryView(p);
        await flush();
        heldLists[2]();
        await flush();
        heldLists[1](true);
        await flush();
        expect(savedRow()).not.toBeNull();
        expect(memoryView(p).textContent).not.toContain("bd is busy");
      });

      it("shows in the list Ana had, before it is read again", async () => {
        await anaKeeps();
        await drawn();
        land();
        await flush();
        expect(savedRow()).not.toBeNull();
        heldLists = [];
        account = "ana";
        memoryView(p);
        await flush();
        expect(savedRow()).not.toBeNull();
      });

      it("tells Ana, once back, why it couldn't be saved, and never Ben", async () => {
        const why = 'Couldn\'t keep "Ship at 5%": bd is locked';
        keepFails = true;
        await anaKeeps();
        await drawn();
        land();
        await flush();
        expect(memoryView(p).textContent).not.toContain(why);
        account = "ana";
        await drawn();
        expect(memoryView(p).textContent).toContain(why);
      });
    });

    it("saves an agent's words without the markup Yoke put around them", async () => {
      memory = { state: "ready", moments: [moment("mom_A", "decision", "<!-- yoke:quiet --> Ship at 5%", "agent:ranker", 1_000)] };
      await drawn();
      keep()!.click();
      land();
      await flush();
      expect(calls.find(([c]) => c === "memory_keep")![1]).toMatchObject({ text: "Ship at 5%" });
    });

    it("is the host's: an invited Owner sees the find without Keep", async () => {
      const { state } = await import("../app");
      const as = state as { role: string };
      const was = as.role;
      as.role = "guest";
      try {
        await drawn();
        expect(memoryView(p).querySelector('[data-id="mom_A"]')).not.toBeNull();
        expect(keep()).toBeNull();
      } finally { as.role = was; }
    });
  });

  describe("the first read after Yoke opens", () => {
    let answer = () => {};
    beforeEach(() => {
      kept = [{ key: "crawl-cap", text: "Cap it at 9x", priority: 2, said: null }];
      holdList = new Promise<void>((done) => { answer = done; });
    });
    afterEach(() => { answer(); kept = holdList = null; });
    const row = () => memoryView(p).querySelector('[data-id="mem:crawl-cap"]')!;
    const button = (name: string) => row().querySelector<HTMLButtonElement>(name)!;

    it("shows what was last read at once, and lets it be changed once it is read again", async () => {
      await drawn();
      expect(row().textContent).toContain("Cap it at 9x");
      expect(memoryView(p).textContent).toContain("These are from the last time Yoke read them.");
      expect([button(".mem-edit-open").disabled, button(".mem-delete").disabled]).toEqual([true, true]);
      button(".mem-open").click();
      expect(memoryView(p).querySelector(".mem-edit")).toBeNull();
      answer();
      await flush();
      expect(row().textContent).not.toContain("Cap it at 9x");
      expect(memoryView(p).textContent).not.toContain("These are from the last time");
      expect([button(".mem-edit-open").disabled, button(".mem-delete").disabled]).toEqual([false, false]);
      expect(memoryView(p).querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe(saved[0].text);
    });

    it("scrolls to a pill's memory once while it is old, then opens it for editing", async () => {
      const { render } = await import("../app");
      const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
      vi.mocked(render).mockImplementation(() => document.body.replaceChildren(memoryView(p)));
      try {
        focusMemory("crawl-cap");
        document.body.replaceChildren(memoryView(p));
        await flush();
        expect(document.querySelector('[data-id="mem:crawl-cap"]')!.textContent).toContain("Cap it at 9x");
        expect(scroll).toHaveBeenCalledTimes(1);
        answer();
        await flush();
        expect(document.querySelector('.mem-edit[data-id="mem:crawl-cap"] textarea')).not.toBeNull();
        expect(scroll).toHaveBeenCalledTimes(2);
      } finally { vi.mocked(render).mockReset(); scroll.mockRestore(); }
    });

    it("says nothing about what isn't in it, even once the new read has failed", async () => {
      listFails = true;
      try {
        focusMemory("saved-since");
        await drawn();
        answer();
        await flush();
        expect(memoryView(p).textContent).toContain("Couldn't refresh saved memories: bd is busy");
        expect(memoryView(p).textContent).not.toContain("Nothing is saved as");
      } finally { listFails = false; }
    });

    it("isn't shown when it is empty", async () => {
      kept = [];
      listFails = true;
      try {
        await drawn();
        expect(memoryView(p).querySelector(".mem-saved-notes")!.textContent).toBe("Loading…");
        answer();
        await flush();
        expect(memoryView(p).querySelector(".mem-saved-notes")!.textContent).toBe("Can't read saved memories: bd is busy");
      } finally { listFails = false; }
    });

    it.each([[false], [true]])("comes in after the new read has answered (failed: %s)", async (failed) => {
      let last = () => {};
      holdLast = new Promise<void>((done) => { last = done; });
      listFails = failed;
      try {
        await drawn();
        answer();
        await flush();
        last();
        await flush();
        expect(row().textContent!.includes("Cap it at 9x")).toBe(failed);
        expect(button(".mem-edit-open").disabled).toBe(failed);
        expect(memoryView(p).textContent!.includes("Couldn't refresh saved memories: bd is busy")).toBe(failed);
      } finally { last(); holdLast = null; listFails = false; }
    });

    it("keeps showing it, and says why, when the new read fails", async () => {
      listFails = true;
      try {
        await drawn();
        answer();
        await flush();
        expect(row().textContent).toContain("Cap it at 9x");
        expect(memoryView(p).textContent).toContain("Couldn't refresh saved memories: bd is busy");
        expect(button(".mem-delete").disabled).toBe(true);
      } finally { listFails = false; }
    });
  });

  it("keeps the caret where the person is typing when Sparkle's part lands", async () => {
    const { render } = await import("../app");
    const { keepingFocus } = await import("../dom");
    vi.mocked(render).mockImplementation(() => keepingFocus(() => document.body.replaceChildren(memoryView(p))));
    let answer = () => {};
    holdRead = new Promise<void>((done) => { answer = done; });
    memory = { state: "ready", moments: [] };
    try {
      focusMemory("crawl-cap");
      document.body.replaceChildren(memoryView(p));
      await flush();
      const text = document.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!;
      expect(document.activeElement).toBe(text);
      text.value = "Cap it at 3x";
      text.dispatchEvent(new Event("input"));
      text.setSelectionRange(4, 4);
      answer();
      await flush();
      const now = document.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!;
      expect(now).not.toBe(text);
      expect(document.activeElement).toBe(now);
      expect([now.value, now.selectionStart]).toEqual(["Cap it at 3x", 4]);
    } finally { vi.mocked(render).mockReset(); }
  });

  it("offers Dismiss find only once Sparkle's read is over, as the core takes none during it", async () => {
    memory = { state: "ready", moments: [moment("a", "memory", "A find", "person:Pat", 1_000, "Pat"), moment("b", "memory", "Gone", "person:Pat", 900, "Pat")], feedback: [{ action: 1, moment: "b", dismissed: true, actor: "Ada", at: 1_000 }] };
    await drawn();
    leaveMemory();
    let answer = () => {};
    holdRead = new Promise<void>((done) => { answer = done; });
    const dismiss = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".mem-dismiss")!;
    const undo = (el: HTMLElement) => [...el.querySelectorAll("button")].find((b) => b.textContent === "Undo dismissal")!;
    const el = await drawn();
    expect([dismiss(el).disabled, undo(el).disabled]).toEqual([true, true]);
    answer();
    await flush();
    const after = memoryView(p);
    expect([dismiss(after).disabled, undo(after).disabled]).toEqual([false, false]);
  });

  it("keeps keyboard focus on every control while the page redraws", async () => {
    const { keepingFocus } = await import("../dom");
    memory = { state: "ready", moments: [moment("a", "memory", "A find", "person:Pat", 1_000, "Pat"), moment("b", "memory", "Gone", "person:Pat", 900, "Pat"), moment("c", "decision", "Chosen", "person:Pat", 800, "Pat")], feedback: [{ action: 1, moment: "b", dismissed: true, actor: "Ada", at: 1_000 }] };
    focusMemory("crawl-cap");
    await drawn();
    document.body.replaceChildren(memoryView(p));
    const details = document.querySelector<HTMLDetailsElement>(".mem-feedback details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    for (const control of [".mem-feedback summary", ".mem-feedback details[open] button", ".mem-edit .primary", ".mem-edit .primary + button", "select.mem-who-filter", "select.mem-kind-filter", ".mem-edit textarea", '.mem-edit select[aria-label="Priority"]', '[data-id="a"] .mem-history-select', '[data-id="a"] .mem-dismiss', '[data-id="mem:never-idle"] .mem-open', '[data-id="mem:never-idle"] .mem-edit-open', '[data-id="mem:never-idle"] .mem-delete']) {
      const was = document.querySelector<HTMLElement>(control)!;
      was.focus();
      keepingFocus(() => document.body.replaceChildren(memoryView(p)));
      expect(was.isConnected, control).toBe(false);
      expect(document.activeElement, control).toBe(document.querySelector(control));
    }
    const controls = [...document.querySelectorAll<HTMLElement>(".mem-timeline :is(button, a, select)")];
    expect(controls.filter((x) => !x.dataset.focusKey).map((x) => x.outerHTML)).toEqual([]);
    expect(new Set(controls.map((x) => x.dataset.focusKey)).size).toBe(controls.length);
    // Delete is off while it runs, and Dismiss find during a read, so the row takes the keyboard.
    const remove = document.querySelector<HTMLButtonElement>('[data-id="mem:never-idle"] .mem-delete')!;
    const before = saved;
    remove.focus();
    remove.click();
    keepingFocus(() => document.body.replaceChildren(memoryView(p)));
    expect(document.activeElement).toBe(document.querySelector('[data-id="mem:never-idle"] .mem-open'));
    await flush();
    document.body.replaceChildren(memoryView(p));
    expect(document.querySelector<HTMLElement>(".mem-undo")!.dataset.focusKey).toBe("mem-undo");
    saved = before;
    leaveMemory();
    holdRead = new Promise<void>(() => {});
    document.querySelector<HTMLElement>('[data-id="a"] .mem-dismiss')!.focus();
    keepingFocus(() => document.body.replaceChildren(memoryView(p)));
    expect(document.activeElement).toBe(document.querySelector('[data-id="a"] .mem-history-select'));
  });

  it("keeps an open person on the graph when a filter hides their memories", async () => {
    memory = { state: "ready", moments: [moment("a", "memory", "A find", "person:Pat", 1_000, "Pat"), moment("b", "memory", "Another", "person:Kim", 2_000, "Kim")] };
    show("Graph");
    const el = await drawn();
    el.querySelector<HTMLButtonElement>('[data-node="person:Pat"]')!.click();
    by(memoryView(p), "person:Kim");
    expect(memoryView(p).querySelector<HTMLElement>('[aria-current="true"]')?.dataset.node).toBe("person:Pat");
  });

  it("lets a later visit's read win over an earlier one that lands after it", async () => {
    let first = () => {};
    holdRead = new Promise<void>((done) => { first = done; });
    memory = { state: "ready", moments: [moment("stale", "memory", "Asked first", "person:Pat", 1_000, "Pat")] };
    memoryView(p);
    await flush();
    leaveMemory();
    holdRead = null;
    memory = { state: "ready", moments: [moment("fresh", "memory", "Asked last", "person:Pat", 2_000, "Pat")] };
    await drawn();
    first();
    await flush();
    expect([...memoryView(p).querySelectorAll(".mem-timeline .mem-card .mem-text")].map((t) => t.textContent)).toEqual(["Asked last"]);
  });

  it("keeps rendering a moment whose timestamp is invalid", async () => {
    memory = { state: "ready", moments: [moment("bad", "memory", "Timestamp unavailable", "person:Pat", NaN, "Pat")] };
    const el = await drawn();
    expect(el.querySelector(".mem-card .mem-text")!.textContent).toBe("Timestamp unavailable");
  });

  it("credits Sparkle with a link to sparkle.ai, opened outside the app", async () => {
    memory = { state: "ready", moments: [] };
    const el = await drawn();
    const by = el.querySelector<HTMLAnchorElement>(".mem-by")!;
    expect(by.textContent).toBe("Powered by Sparkle");
    by.click();
    expect(calls).toContainEqual(["open_url", { url: "https://sparkle.ai" }]);
  });

  it("asks the core again each time the view is entered, not on every redraw", async () => {
    memory = { state: "no_key" };
    await drawn();
    memoryView(p);
    expect(calls.filter(([c]) => c === "memory_read")).toHaveLength(1);
    const { leaveMemory } = await import("./memoryView");
    leaveMemory();
    await drawn();
    expect(calls.filter(([c]) => c === "memory_read")).toHaveLength(2);
  });

  it("opens a saved memory clicked in the timeline in the side panel, not inline in the list", async () => {
    memory = { state: "no_key" };
    const el = await drawn();
    el.querySelector<HTMLButtonElement>('.mem-timeline [data-id="mem:never-idle"] .mem-open')!.click();
    const after = memoryView(p);
    const panel = after.querySelector<HTMLElement>('.side-panel[data-panel="memory"]')!;
    expect(panel).not.toBeNull();
    const editor = panel.querySelector<HTMLElement>('.mem-edit[data-id="mem:never-idle"]')!;
    expect(editor.querySelector("textarea")!.value).toBe("No agent is idle");
    expect(editor.querySelector("select")).not.toBeNull();
    expect(editor.querySelector(".mem-pill")).not.toBeNull();
    expect(editor.querySelector(".mem-who")).not.toBeNull();
    expect(after.querySelector(".mem-timeline .mem-edit")).toBeNull();
    expect(after.querySelector('.mem-timeline [data-id="mem:never-idle"]')?.classList.contains("on")).toBe(true);
  });

  it("opens a memory a chat pill asked for, ready to edit, and saves its text and priority", async () => {
    memory = { state: "no_key" };
    focusMemory("never-idle");
    const el = await drawn();
    const editor = el.querySelector<HTMLElement>('.mem-edit[data-id="mem:never-idle"]')!;
    expect(editor).not.toBeNull();
    const text = editor.querySelector("textarea")!;
    expect(text.value).toBe("No agent is idle");
    text.value = "No agent is ever idle";
    editor.querySelector("select")!.value = "0";
    [...editor.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
    await flush();
    expect(calls).toContainEqual(["memory_save", { id: "p1", provider: "beads", key: "never-idle", text: "No agent is ever idle", priority: 0 }]);
    const after = memoryView(p);
    expect(after.querySelector(".mem-edit")).toBeNull();
    expect(after.querySelector('.mem-history [data-id="mem:never-idle"]')!.textContent).toContain("P0");
  });

  it("offers no Memory Stack to a project that isn't on it", async () => {
    expect((await drawn()).textContent).not.toMatch(/memory ?stack/i);
  });

  it.each([["memorystack", "self-hosted MemoryStack"], ["postgres", "Postgres"]] as const)("says that a project's memories go to %s", async (memories, name) => {
    const before = p.storage;
    p.storage = { tasks: "beads", memories, chat: "jsonl" };
    try { expect((await drawn()).querySelector(".board-tracker")!.textContent).toBe(`Saved memories in ${name}`); }
    finally { p.storage = before; }
  });

  it("waits for the local save and its reload before switching memory providers", async () => {
    gated = [];
    const before = p.storage;
    p.storage = { tasks: "beads", memories: "memorycloud", chat: "jsonl" };
    try {
      focusMemory("never-idle");
      const el = await drawn();
      const editor = el.querySelector<HTMLElement>(".mem-edit")!;
      editor.querySelector("textarea")!.value = "Updated locally";
      [...editor.querySelectorAll("button")].find(b => b.textContent === "Save")!.click();
      await flush();
      [...el.querySelectorAll("button")].find(b => b.textContent === "Use local memories")!.click();
      const dialog = document.querySelector("dialog.project-dialog")!;
      dialog.querySelector<HTMLButtonElement>("button.primary")!.click();
      await flush();
      expect(calls.some(([c]) => c === "change_memory_provider")).toBe(false);
      gated.shift()!();
      await flush();
      expect(calls.filter(([c]) => c === "change_memory_provider")).toEqual([
        ["change_memory_provider", { id: "p1", provider: "memorycloud", choice: { provider: "beads" } }],
      ]);
      expect(calls.map(([c]) => c).slice(-3)).toEqual(["memory_save", "memories_list", "change_memory_provider"]);
    } finally { gated = null; p.storage = before; }
  });

  it("keeps the last text saved when an earlier save of the same memory would finish after it", async () => {
    memory = { state: "no_key" };
    gated = [];
    try {
      focusMemory("never-idle");
      const el = await drawn();
      const editor = el.querySelector<HTMLElement>('.mem-edit[data-id="mem:never-idle"]')!;
      const text = editor.querySelector("textarea")!;
      const save = () => [...editor.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
      text.value = "first";
      save();
      text.value = "latest";
      save();
      // Each write finishes in the reverse of the order it was asked for, as far as it can.
      for (let i = 0; i < 10; i++) {
        await flush();
        gated.pop()?.();
      }
      await flush();
      expect(calls.filter(([c]) => c === "memory_save").map(([, a]) => a?.text)).toEqual(["first", "latest"]);
      expect(saved.find((m) => m.key === "never-idle")?.text).toBe("latest");
      expect(memoryView(p).querySelector('.mem-history [data-id="mem:never-idle"]')!.textContent).toContain("latest");
    } finally {
      gated = null;
    }
  });

  describe("a list read that started before a save", () => {
    const row = () => memoryView(p).querySelector('.mem-history [data-id="mem:never-idle"]')?.textContent;
    const pill = () => savedMemoryList("p1")?.find((m) => m.key === "never-idle")?.text;
    const before = saved;
    /** Leave Memory and open it again on the memory, so a read of the list starts and is held. */
    const reopen = () => {
      leaveMemory();
      focusMemory("never-idle");
      return memoryView(p);
    };
    const saveIn = async (el: HTMLElement, text: string) => {
      const editor = el.querySelector<HTMLElement>('.mem-edit[data-id="mem:never-idle"]')!;
      editor.querySelector("textarea")!.value = text;
      [...editor.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click();
      await flush();
    };
    const answer = async (at: number, fails?: boolean) => {
      heldLists![at](fails);
      await flush();
    };
    afterEach(() => { heldLists = null; saved = before; });

    it("doesn't put the old text back when it lands last", async () => {
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      await saveIn(el, "Newly saved");
      expect(heldLists).toHaveLength(2);
      await answer(1);
      expect(row()).toContain("Newly saved");
      await answer(0);
      expect(row()).toContain("Newly saved");
      expect(pill()).toBe("Newly saved");
    });

    it("doesn't put the old text back while Memory is reading again", async () => {
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      await saveIn(el, "Newly saved");
      await answer(1);
      reopen();
      await flush();
      await answer(0);
      expect(heldLists).toHaveLength(3);
      expect(row()).toContain("Newly saved");
    });

    it("keeps the note that the list shown is from before the save", async () => {
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      await saveIn(el, "Newly saved");
      await answer(1, true);
      const note = "Saved, but couldn't reload the list: bd is busy";
      expect(memoryView(p).textContent).toContain(note);
      await answer(0);
      expect(memoryView(p).textContent).toContain(note);
    });

    it("is still shown, with that note, when it is newer than the list on screen", async () => {
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      saved = saved.map((m) => (m.key === "never-idle" ? { ...m, text: "Changed by an agent" } : m));
      reopen();
      await flush();
      await answer(0, true);
      expect(row()).toContain("No agent is idle");
      await saveIn(el, "Newly saved");
      await answer(2, true);
      expect(row()).toContain("No agent is idle");
      await answer(1);
      expect(row()).toContain("Changed by an agent");
      expect(memoryView(p).textContent).toContain("Saved, but couldn't reload the list: bd is busy");
    });

    it("lets the saved list in when a later read of it failed", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      reopen();
      await flush();
      await answer(1, true);
      await answer(0);
      expect(row()).toContain("Newly saved");
    });

    it("says nothing of a failed reload once a later read has the saved text", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      reopen();
      await flush();
      await answer(1);
      await answer(0, true);
      expect(row()).toContain("Newly saved");
      expect(memoryView(p).textContent).not.toContain("couldn't reload the list");
    });

    it("stays out when it is the one a later read overtook", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      saved = saved.map((m) => (m.key === "never-idle" ? { ...m, text: "Changed by an agent" } : m));
      reopen();
      await flush();
      await answer(1);
      await answer(0);
      expect(row()).toContain("Changed by an agent");
      expect(pill()).toBe("Changed by an agent");
    });

    describe("from a memory's pill, clicked while another memory is being saved", () => {
      /** The page's list is from before an agent saved brand-new; its pill's read (0) starts before the save's reload (1). */
      const clicked = async () => {
        memory = { state: "no_key" };
        const el = (focusMemory("never-idle"), await drawn());
        gated = [];
        heldLists = [];
        await saveIn(el, "Newly saved");
        saved = [...saved, { key: "brand-new", text: "Just saved by an agent", priority: null, said: null }];
        leaveMemory();
        focusMemory("brand-new");
        memoryView(p);
        await flush();
        gated[0]();
        await flush();
        expect(heldLists).toHaveLength(2);
      };
      const page = () => memoryView(p).textContent;
      afterEach(() => { gated = null; });

      it("opens the memory clicked", async () => {
        await clicked();
        await answer(0);
        expect(page()).not.toContain("Nothing is saved as mem:brand-new");
        await answer(1);
        expect(memoryView(p).querySelector(".mem-history .on")?.getAttribute("data-id")).toBe("mem:brand-new");
        expect(row()).toContain("Newly saved");
      });

      it.each([[[0, 1]], [[1, 0]]])("shows it, with the note, when the save's reload fails (answers in order %j)", async (order) => {
        await clicked();
        for (const at of order) await answer(at, at === 1);
        expect(page()).toContain("Just saved by an agent");
        expect(page()).toContain("Saved, but couldn't reload the list: bd is busy");
      });
    });

    it("keeps the note through a reopening whose own read fails", async () => {
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      await saveIn(el, "Newly saved");
      await answer(1, true);
      reopen();
      await flush();
      await answer(2, true);
      await answer(0);
      expect(row()).toContain("No agent is idle");
      expect(memoryView(p).textContent).toContain("Saved, but couldn't reload the list: bd is busy");
    });

    it("keeps the saved text, not the old one, and says the last read failed, after a reopening whose own read fails", async () => {
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      await saveIn(el, "Newly saved");
      await answer(1);
      reopen();
      await flush();
      await answer(2, true);
      expect(row()).toContain("Newly saved");
      await answer(0);
      expect(row()).toContain("Newly saved");
      expect(memoryView(p).textContent).toContain("Couldn't refresh saved memories: bd is busy");
    });

    it("leaves the saved text on screen when it fails", async () => {
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      await saveIn(el, "Newly saved");
      await answer(1);
      await answer(0, true);
      expect(row()).toContain("Newly saved");
      expect(memoryView(p).textContent).not.toContain("Couldn't refresh saved memories");
    });

    it("stays out of chat pills when storage was switched meanwhile", async () => {
      const before = p.storage;
      p.storage = { tasks: "beads", memories: "memorycloud", chat: "jsonl" };
      onTestFinished(() => { p.storage = before; });
      memory = { state: "no_key" };
      await drawn();
      heldLists = [];
      const el = reopen();
      await flush();
      expect(heldLists).toHaveLength(1);
      leaveMemory();
      [...el.querySelectorAll("button")].find((b) => b.textContent === "Use local memories")!.click();
      const dialog = document.querySelector("dialog.project-dialog")!;
      dialog.querySelector<HTMLButtonElement>("button.primary")!.click();
      await flush();
      expect(calls.some(([c]) => c === "change_memory_provider")).toBe(true);
      await answer(0);
      expect(savedMemoryList("p1")).toBeUndefined();
    });

    it("gives chat pills no list in a project the person was invited to", async () => {
      const { state } = await import("../app");
      (state as { role: string }).role = "guest";
      try {
        memory = { state: "ready", moments: [] };
        await drawn();
        expect(savedMemoryList("p1")).toBeUndefined();
      } finally {
        (state as { role: string }).role = "host";
      }
    });

    it("drops the note once a read from after the save lands", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      await answer(0, true);
      reopen();
      await flush();
      expect(memoryView(p).textContent).toContain("couldn't reload the list");
      await answer(1);
      expect(row()).toContain("Newly saved");
      expect(memoryView(p).textContent).not.toContain("couldn't reload the list");
    });

    const agentSaves = () => { saved = [...saved, { key: "brand-new", text: "Just saved by an agent", priority: null, said: null }]; };
    /** Ask for a memory the pills haven't got, once they may read again. */
    const askPill = () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      try { expect(savedMemory("p1", "not-there")).toBeUndefined(); } finally { vi.restoreAllMocks(); }
    };

    it("leaves chat pills a newer list when the save's reload lands after it", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      agentSaves();
      askPill();
      await answer(1);
      await answer(0);
      expect(savedMemoryList("p1")?.some((m) => m.key === "brand-new")).toBe(true);
    });

    it("still reaches chat pills when the save's reload failed", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      agentSaves();
      askPill();
      await saveIn(el, "Newly saved");
      await answer(1, true);
      await answer(0);
      expect(savedMemoryList("p1")?.some((m) => m.key === "brand-new")).toBe(true);
    });

    it("doesn't put the old text back in chat pills", async () => {
      memory = { state: "no_key" };
      focusMemory("never-idle");
      const el = await drawn();
      heldLists = [];
      askPill();
      await saveIn(el, "Newly saved");
      expect(heldLists).toHaveLength(2);
      await answer(1);
      await answer(0);
      expect(pill()).toBe("Newly saved");
    });

    it("shows the saved text on the page when a later pill read lands first", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      askPill();
      await answer(1);
      await answer(0);
      expect(row()).toContain("Newly saved");
    });

    it("leaves chat pills the saved text when a later pill read fails", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      askPill();
      expect(heldLists).toHaveLength(2);
      await answer(0);
      await answer(1, true);
      expect(pill()).toBe("Newly saved");
    });

    it("still reaches chat pills when a later pill read has already failed", async () => {
      memory = { state: "no_key" };
      const el = (focusMemory("never-idle"), await drawn());
      heldLists = [];
      await saveIn(el, "Newly saved");
      askPill();
      await answer(1, true);
      await answer(0);
      expect(pill()).toBe("Newly saved");
    });

    it("leaves chat pills the saved text when it fails last", async () => {
      memory = { state: "no_key" };
      focusMemory("never-idle");
      const el = await drawn();
      heldLists = [];
      askPill();
      await saveIn(el, "Newly saved");
      await answer(1);
      await answer(0, true);
      expect(pill()).toBe("Newly saved");
    });
  });

  it("says so when a pill names a memory the project doesn't have", async () => {
    memory = { state: "no_key" };
    focusMemory("gone");
    const el = await drawn();
    expect(el.textContent).toContain("Nothing is saved as mem:gone in this project.");
  });

  it("keeps what's typed in the editor when the window redraws", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    const text = el.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!;
    text.value = "Cap srch-44 at 3x";
    text.dispatchEvent(new Event("input"));
    const select = el.querySelector<HTMLSelectElement>(".mem-edit select")!;
    select.value = "2";
    select.dispatchEvent(new Event("change"));
    const again = memoryView(p);
    expect(again.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Cap srch-44 at 3x");
    expect(again.querySelector<HTMLSelectElement>(".mem-edit select")!.value).toBe("2");
  });

  it("closes the editor after a save whose list reload fails, keeping the list and saying so", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    listFails = true;
    try {
      [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      const after = memoryView(p);
      expect(after.querySelector(".mem-edit")).toBeNull();
      expect(after.querySelectorAll(".mem-history .mem-row.saved")).toHaveLength(2);
      expect(after.textContent).toContain("Saved, but couldn't reload the list: bd is busy");
    } finally {
      listFails = false;
    }
  });

  it("a save that lands late leaves the editor the person has moved on to open", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    let land = () => {};
    holdSave = new Promise((r) => (land = r));
    try {
      [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      focusMemory("never-idle");
      const next = memoryView(p);
      const text = next.querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:never-idle"] textarea')!;
      text.value = "Half typed";
      text.dispatchEvent(new Event("input"));
      land();
      await flush();
      expect(calls.filter(([c]) => c === "memories_list")).toHaveLength(2);
      const after = memoryView(p);
      expect(after.querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:never-idle"] textarea')!.value).toBe("Half typed");
    } finally {
      holdSave = null;
    }
  });

  it("a save that fails after the person moved on says so on the list, not in the editor they're in", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    let land = () => {};
    holdSave = new Promise((r) => (land = r));
    saveFails = true;
    try {
      [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      focusMemory("never-idle");
      land();
      await flush();
      const after = memoryView(p);
      expect(after.querySelector(".mem-edit .mem-error")).toBeNull();
      expect(after.querySelector(".mem-history")!.textContent).toContain(`Couldn't save mem:crawl-cap ("Cap srch-44 at 4x"): bd is locked`);
      // Saving another memory doesn't clear it: only crawl-cap saving does.
      saveFails = false;
      holdSave = null;
      [...after.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      expect(memoryView(p).querySelector(".mem-history")!.textContent).toContain("Couldn't save mem:crawl-cap");
    } finally {
      holdSave = null;
      saveFails = false;
    }
  });

  it("links an item back to the message it came from, when the thread still has it", async () => {
    const { chat } = await import("../chat");
    chat.threads.set("p1", [
      { type: "sent", id: "m1", at: 1_000, text: "Cap the crawl at 4x", to: "p1", label: "AD" },
      { type: "reply", id: "m1", at: 1_500, file: "m1.md", seq: null, is_final: true, text: "Noted." },
    ] as never);
    try {
      memory = { state: "ready", moments: [moment("r", "memory", "Crawl capped at 4x", "agent:Concierge", 1_500, "Lena Ortiz", "m1"), moment("x", "decision", "Old one", "person:Pat", 900, "Pat", "gone")] };
      const el = await drawn();
      const link = (id: string) => el.querySelector<HTMLButtonElement>(`.mem-history [data-id="${id}"] .mem-link`);
      // The agent's line is the first reply to m1; a message the thread lost has no link.
      expect(link("x")).toBeNull();
      link("r")!.click();
      expect(setView).toHaveBeenLastCalledWith("chat");
      // The saved memory goes to its message itself.
      expect(link("mem:crawl-cap")).not.toBeNull();
      expect(link("mem:never-idle")).toBeNull();
    } finally {
      chat.threads.delete("p1");
    }
  });

  it("gives a chat pill's detail who saved the memory for, and when", async () => {
    const { savedMemory, savedTrail } = await import("./memoryView");
    expect(savedMemory("p1", "crawl-cap")).toBeUndefined();
    await flush();
    const m = savedMemory("p1", "crawl-cap")!;
    expect(savedTrail(m)).toMatch(/^Lena Ortiz, /);
    expect(savedTrail({ ...m, said: { ...m.said!, by: "drodio" } })).toMatch(/^DROdio, /);
    expect(savedTrail(savedMemory("p1", "never-idle")!)).toBeNull();
    // An unknown key doesn't read the list again right away.
    savedMemory("p1", "nope");
    expect(calls.filter(([c]) => c === "memories_list")).toHaveLength(1);
  });

  it("redraws after a pill's background read only when the saved list changed", async () => {
    const { savedMemory, PILL_MS } = await import("./memoryView");
    const { render } = await import("../app");
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      vi.mocked(render).mockClear();
      savedMemory("p9", "gone");
      await flush();
      expect(render).toHaveBeenCalledTimes(1);
      // The pill still names a memory that isn't there: a later read finds the same list.
      now.mockReturnValue(1_000_000 + PILL_MS + 1);
      savedMemory("p9", "gone");
      await flush();
      expect(calls.filter(([c, a]) => c === "memories_list" && a?.id === "p9")).toHaveLength(2);
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });
});

describe("unsaved memory drafts", () => {
  function select(key: string) {
    memoryView(p).querySelector<HTMLButtonElement>(`.mem-history [data-id="mem:${key}"] .mem-pill`)!.click();
    return memoryView(p);
  }
  function type(el: HTMLElement, value: string, priority = "2") {
    const text = el.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!;
    text.value = value; text.dispatchEvent(new Event("input"));
    const select = el.querySelector<HTMLSelectElement>(".mem-edit select")!;
    select.value = priority; select.dispatchEvent(new Event("change"));
  }
  it("keeps both text and priority through selecting saved and found memories", async () => {
    memory = { state: "ready", moments: [moment("found-draft-test", "memory", "Found thought", "person:Pat", 1000, "Pat")] };
    focusMemory("crawl-cap"); type(await drawn(), "First unsaved draft", "0");
    type(select("never-idle"), "Second unsaved draft", "3");
    memoryView(p).querySelector<HTMLButtonElement>(".mem-timeline .mem-pill")!.click();
    expect(memoryView(p).querySelector(".mem-edit")).toBeNull();
    const first = select("crawl-cap");
    expect(first.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("First unsaved draft");
    expect(first.querySelector<HTMLSelectElement>(".mem-edit select")!.value).toBe("0");
    const second = select("never-idle");
    expect(second.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Second unsaved draft");
    expect(second.querySelector<HTMLSelectElement>(".mem-edit select")!.value).toBe("3");
  });
  it("isolates drafts for the same memory key in different projects", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap"); type(await drawn(), "Search draft");
    const other = { ...p, id: "p2", name: "Other" };
    memoryView(other); await flush(); focusMemory("crawl-cap");
    const next = memoryView(other);
    expect(next.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).not.toBe("Search draft");
    type(next, "Other project draft");
    memoryView(p); await flush(); focusMemory("crawl-cap");
    expect(memoryView(p).querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Search draft");
  });
  it("Cancel discards only the selected draft and a late save keeps newer typing", async () => {
    memory = { state: "no_key" };
    const before = saved.map((m) => ({ ...m }));
    let land = () => {};
    try {
      focusMemory("crawl-cap"); const el = await drawn();
      const original = el.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value;
      type(el, "Discard this draft"); type(select("never-idle"), "Keep this draft");
      const again = select("crawl-cap");
      [...again.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Cancel")!.click();
      expect(select("crawl-cap").querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe(original);
      const kept = select("never-idle");
      expect(kept.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Keep this draft");
      holdSave = new Promise((r) => (land = r));
      [...kept.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      await flush();
      type(kept, "Typed after clicking Save", "1");
      land(); await flush();
      const current = memoryView(p);
      expect(current.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Typed after clicking Save");
      expect(current.querySelector<HTMLSelectElement>(".mem-edit select")!.value).toBe("1");
      expect(saved.find((m) => m.key === "never-idle")!.text).toBe("Keep this draft");
    } finally { land(); holdSave = null; saved = before; }
  });
});

it("shows updated saved values when an untouched editor is reopened", async () => {
  const before = saved.map((m) => ({ ...m }));
  try {
    memory = { state: "no_key" };
    focusMemory("crawl-cap"); await drawn();
    focusMemory("never-idle"); memoryView(p);
    saved = saved.map((m) => m.key === "crawl-cap" ? { ...m, text: "Updated elsewhere", priority: 3 } : m);
    const { leaveMemory } = await import("./memoryView");
    leaveMemory(); focusMemory("crawl-cap");
    const next = await drawn();
    expect(next.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Updated elsewhere");
    expect(next.querySelector<HTMLSelectElement>(".mem-edit select")!.value).toBe("3");
  } finally { saved = before; }
});

it("keeps newer typing back to the original value while a save is pending", async () => {
  const before = saved.map((m) => ({ ...m }));
  let land = () => {};
  try {
    memory = { state: "no_key" };
    focusMemory("crawl-cap"); const el = await drawn();
    const text = el.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!;
    const original = text.value;
    text.value = "Submitted change"; text.dispatchEvent(new Event("input"));
    holdSave = new Promise((r) => (land = r));
    [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
    await flush();
    text.value = original; text.dispatchEvent(new Event("input"));
    land(); await flush();
    const after = memoryView(p).querySelector<HTMLTextAreaElement>(".mem-edit textarea");
    expect(after).not.toBeNull();
    expect(after!.value).toBe(original);
    expect(saved.find((m) => m.key === "crawl-cap")!.text).toBe("Submitted change");
  } finally { land(); holdSave = null; saved = before; }
});

describe("Memory navigation", () => {
  it("opens thoughts beside the graph and the timeline, routes their pills, and closes back to the project", async () => {
    const { chat } = await import("../chat");
    const before = saved;
    saved = [{ key: "cap", text: "Cap srch-44", priority: 1, said: { by: "Pat", at: 1000, message: "source" } }];
    memory = { state: "ready", moments: [moment("connected", "memory", "Check srch-44", "person:Pat", 2000, "Pat", "source"), moment("unlinked", "decision", "Unrelated", "person:Pat", 3000, "Pat")] };
    chat.threads.set("p1", [{ type: "sent", id: "source", at: 1000, text: "Cap the crawl", to: "p1", label: "AD" }] as never);
    const draw = () => { const el = memoryView(p); document.body.replaceChildren(el); return el; };
    const active = (el: HTMLElement) => el.querySelector('[aria-current="true"]')?.closest<HTMLElement>("[data-node]")?.dataset.node;
    try {
      show("Graph");
      let el = await drawn();
      expect(active(el)).toBe("project");
      el.querySelector<HTMLButtonElement>('[data-node="item:mem:cap"]')!.click();
      el = draw();
      expect(active(el)).toBe("item:mem:cap");
      expect(el.querySelector('[data-node^="bead:"]')).toBeNull();
      leaveMemory();
      el = await drawn();
      expect(active(el)).toBe("item:mem:cap");
      el.querySelector<HTMLButtonElement>('[aria-label="Close Thought detail"]')!.click();
      el = draw();
      expect(active(el)).toBe("project");
      expect(el.querySelector(".side-panel")).toBeNull();
      el.querySelector<HTMLButtonElement>('[data-node="item:mem:cap"]')!.click();
      el = draw();
      el.querySelector<HTMLButtonElement>('[data-node="chat:source"]')!.click();
      el = draw();
      el.querySelector<HTMLButtonElement>('.mem-map-detail .msg-pill')!.click();
      expect(setView).toHaveBeenLastCalledWith("chat");
      show("Timeline");
      el = draw();
      el.querySelector<HTMLButtonElement>('[data-id="connected"] .mem-history-select')!.click();
      el = draw();
      expect(el.querySelector(".side-panel .mem-detail-text")?.textContent).toBe("Check srch-44");
      el.querySelector<HTMLButtonElement>('.mem-map-detail .mem-pill')!.click();
      expect(setView).toHaveBeenLastCalledWith("memory");
      el = draw();
      el.querySelector<HTMLButtonElement>('[aria-label="Close Thought detail"]')!.click();
      el = draw();
      expect(el.querySelector(".side-panel")).toBeNull();
      expect(el.querySelector(".mem-timeline .on")).toBeNull();
    } finally { saved = before; chat.threads.delete("p1"); }
  });

  it("puts keyboard focus back on the timeline row when its panel closes", async () => {
    memory = { state: "ready", moments: [moment("row", "memory", "A thought", "person:Pat", 1000, "Pat")] };
    const { render } = await import("../app");
    vi.mocked(render).mockImplementation(() => document.body.replaceChildren(memoryView(p)));
    try {
      await drawn();
      document.querySelector<HTMLButtonElement>('[data-id="row"] .mem-history-select')!.click();
      document.querySelector<HTMLButtonElement>('[aria-label="Close Thought detail"]')!.click();
      expect(document.activeElement).toBe(document.querySelector('[data-id="row"] .mem-history-select'));
    } finally { vi.mocked(render).mockReset(); }
  });
});

it("keeps the open thought while the creator filter changes", async () => {
  memory = { state: "ready", moments: [moment("filter-person", "memory", "A person's thought", "person:Pat", 1000, "Pat", "ask"), moment("filter-agent", "memory", "An unasked thought", "agent:Builder", 2000, null, "unasked")] };
  const draw = () => { const pane = memoryView(p); document.body.replaceChildren(pane); return pane; };
  let pane = await drawn();
  pane.querySelector<HTMLButtonElement>('[data-id="filter-person"] .mem-history-select')!.click();
  by(draw(), "agents");
  pane = draw();
  expect(pane.querySelector(".side-panel .mem-detail-text")?.textContent).toBe("A person's thought");
  expect(pane.querySelector('[data-id="filter-person"]')).toBeNull();
  expect(pane.querySelector('[data-id="filter-agent"]')).not.toBeNull();
  show("Graph");
  expect(draw().querySelector<HTMLElement>('[aria-current="true"]')?.dataset.node).toBe("item:filter-person");
  show("Timeline");
  by(draw(), "all");
  expect(draw().querySelector('[data-id="filter-person"]')?.classList.contains("on")).toBe(true);
});

it("dismisses a found moment and restores persistent Undo after reopening Memory", async () => {
  memory = { state: "ready", moments: [moment("found-a", "memory", "<!-- yoke:quiet --> Keep release receipts", "agent:ranker", 1000)], feedback: [] };
  let el = await drawn();
  const dismiss = [...el.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Dismiss find");
  expect(dismiss).toBeDefined();
  dismiss!.click();
  await flush();
  el = memoryView(p);
  expect(el.querySelector('[data-id="found-a"]')).toBeNull();
  resetMemory();
  el = await drawn();
  expect(el.textContent).toContain("Dismissed finds (1)");
  expect(el.textContent).toContain("Keep release receipts — dismissed by Ada");
  (memory as { feedback: { actor: string }[] }).feedback[0].actor = "drodio";
  resetMemory();
  expect((await drawn()).textContent).toContain("dismissed by DROdio on ");
  expect(el.textContent).not.toContain("yoke:quiet");
  const undo = [...el.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Undo dismissal");
  expect(undo).toBeDefined();
  undo!.click();
  await flush();
  el = memoryView(p);
  expect(el.querySelector('[data-id="found-a"]')).not.toBeNull();
  expect(calls).toContainEqual(["memory_feedback", { id: "p1", moment: "found-a", dismissed: false, expected: 1 }]);
});

it("waits for pending feedback before reopening and keeps failed dismissals visible", async () => {
  memory = { state: "ready", moments: [moment("found-a", "memory", "Keep release receipts", "person:Ada", 1000)], feedback: [] };
  let el = await drawn();
  feedbackFails = true;
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Dismiss find")!.click();
  await flush();
  el = memoryView(p);
  expect(el.querySelector('[data-id="found-a"]')).not.toBeNull();
  expect(el.textContent).toContain("Could not keep feedback");
  feedbackFails = false;
  let release!: () => void;
  holdFeedback = new Promise<void>((resolve) => { release = resolve; });
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Dismiss find")!.click();
  await flush();
  const reads = calls.filter(([cmd]) => cmd === "memory_read").length;
  leaveMemory();
  memoryView(p);
  await flush();
  expect(calls.filter(([cmd]) => cmd === "memory_read")).toHaveLength(reads);
  release();
  await flush();
  await flush();
  el = memoryView(p);
  expect(el.querySelector('[data-id="found-a"]')).toBeNull();
  expect(el.textContent).toContain("Dismissed finds (1)");
});

describe("editing and deleting a saved memory from its card", () => {
  it("opens the editor from the card's Edit button", async () => {
    memory = { state: "no_key" };
    const el = await drawn();
    el.querySelector<HTMLButtonElement>('[aria-label="Edit mem:never-idle"]')!.click();
    expect(memoryView(p).querySelector('.mem-edit[data-id="mem:never-idle"] textarea')).not.toBeNull();
  });

  it("deletes from the card and Undo puts it back with the human it came from", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      expect(calls).toContainEqual(["memory_forget", { id: "p1", provider: "beads", key: "crawl-cap" }]);
      let after = memoryView(p);
      expect(after.querySelector('[data-id="mem:crawl-cap"]')).toBeNull();
      expect(after.querySelector(".mem-deleted")?.textContent).toContain("Deleted mem:crawl-cap.");
      [...after.querySelectorAll<HTMLButtonElement>(".mem-deleted button")].find((b) => b.textContent === "Undo")!.click();
      await flush(); await flush();
      expect(calls).toContainEqual(["memory_restore", { id: "p1", provider: "beads", memory: before[0] }]);
      after = memoryView(p);
      expect(after.querySelector(".mem-deleted")).toBeNull();
      expect(after.querySelector('[data-id="mem:crawl-cap"]')?.textContent).toContain("Lena Ortiz");
    } finally { saved = before; }
  });

  it("deletes once on a double click and keeps Undo through a reload during the delete", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      const remove = el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!;
      remove.click(); remove.click();
      leaveMemory();
      memoryView(p);
      await flush(); await flush(); await flush();
      expect(calls.filter(([c]) => c === "memory_forget")).toHaveLength(1);
      const after = memoryView(p);
      expect(after.querySelector('[role="alert"]')).toBeNull();
      expect(after.querySelector(".mem-deleted")?.textContent).toContain("Deleted mem:crawl-cap.");
    } finally { saved = before; }
  });

  it("says why a delete failed and keeps the memory", async () => {
    memory = { state: "no_key" };
    forgetFails = true;
    const el = await drawn();
    el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:never-idle"]')!.click();
    await flush();
    const after = memoryView(p);
    expect(after.querySelector('[role="alert"]')?.textContent).toBe("Couldn't delete mem:never-idle: bd is locked");
    expect(after.querySelector('[data-id="mem:never-idle"]')).not.toBeNull();
  });

  describe("a change whose answer couldn't be read", () => {
    const before = saved;
    beforeEach(() => { memory = { state: "no_key" }; });
    afterEach(() => { saved = before; unsure = null; listFails = false; });
    const press = (el: Element, word: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === word)!.click();
    const settle = async () => { for (let i = 0; i < 4; i++) await flush(); return memoryView(p); };
    const reads = () => calls.filter(([c]) => c === "memories_list").length;
    const remove = (el: Element) => el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
    const saveEdit = async () => {
      focusMemory("crawl-cap");
      const el = await drawn();
      const box = el.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!;
      box.value = "Cap srch-44 at 8x";
      box.dispatchEvent(new Event("input"));
      const was = reads();
      press(el.querySelector(".mem-edit")!, "Save");
      return was;
    };

    it("a save the list then shows is saved", async () => {
      unsure = "made";
      const was = await saveEdit();
      const after = await settle();
      expect(reads()).toBe(was + 1);
      expect(after.querySelector(".mem-edit")).toBeNull();
      expect(after.querySelector('.mem-history [data-id="mem:crawl-cap"]')!.textContent).toContain("Cap srch-44 at 8x");
      expect(after.textContent).not.toMatch(/Couldn't|can't tell/);
    });

    it("a save the list doesn't show can't be told, and what was typed stays", async () => {
      unsure = "lost";
      const was = await saveEdit();
      const after = await settle();
      expect(reads()).toBe(was + 1);
      expect(after.querySelector(".mem-edit .mem-error")!.textContent).toBe("Yoke can't tell whether this was saved.");
      expect(after.querySelector<HTMLTextAreaElement>(".mem-edit textarea")!.value).toBe("Cap srch-44 at 8x");
      expect(after.textContent).not.toContain("Couldn't");
    });

    it("a save that can't be told after the person moved on says so on the list, with what they typed", async () => {
      unsure = "lost";
      await saveEdit();
      focusMemory("never-idle");
      const after = await settle();
      expect(after.querySelector(".mem-edit .mem-error")).toBeNull();
      expect(after.querySelector(".mem-history")!.textContent).toContain(`Yoke can't tell whether mem:crawl-cap ("Cap srch-44 at 8x") was saved.`);
      expect(after.textContent).not.toContain("Couldn't");
    });

    describe("when the list no longer has the memory", () => {
      const note = "mem:crawl-cap isn't in the saved list now. What you typed is still here.";
      const lose = async () => {
        unsure = "lost";
        await saveEdit();
        saved = before.filter((m) => m.key !== "crawl-cap");
        return settle();
      };

      it("keeps what was typed in an editor that says it can't tell", async () => {
        const after = await lose();
        const box = after.querySelector(".mem-saved-notes .mem-edit")!;
        expect(box.querySelector("textarea")!.value).toBe("Cap srch-44 at 8x");
        expect(box.querySelector(".mem-error")!.textContent).toBe("Yoke can't tell whether this was saved.");
        expect(after.textContent).toContain(note);
        expect(after.textContent).not.toMatch(/Couldn't|Nothing is saved as/);
        // Saving it from there works, and leaves one row and no editor.
        unsure = null;
        press(box, "Save");
        const again = await settle();
        expect(again.querySelector(".mem-edit")).toBeNull();
        expect(again.querySelector('.mem-history [data-id="mem:crawl-cap"]')!.textContent).toContain("Cap srch-44 at 8x");
        expect(again.textContent).not.toContain(note);
      });

      it("still has it after Memory was closed and opened again, until Cancel", async () => {
        await lose();
        const { leaveMemory } = await import("./memoryView");
        leaveMemory();
        await drawn();
        const after = await settle();
        const box = after.querySelector(".mem-saved-notes .mem-edit")!;
        expect(box.querySelector("textarea")!.value).toBe("Cap srch-44 at 8x");
        expect(box.querySelector(".mem-error")).toBeNull();
        press(box, "Cancel");
        const closed = await settle();
        expect(closed.querySelector(".mem-edit")).toBeNull();
        expect(closed.textContent).not.toContain(note);
      });

      it("keeps the words of a memory saved without a change", async () => {
        focusMemory("crawl-cap");
        const el = await drawn();
        const words = before.find((m) => m.key === "crawl-cap")!.text;
        unsure = "lost";
        press(el.querySelector(".mem-edit")!, "Save");
        saved = before.filter((m) => m.key !== "crawl-cap");
        const after = await settle();
        expect(after.querySelector<HTMLTextAreaElement>(".mem-saved-notes .mem-edit textarea")!.value).toBe(words);
      });

      it("shows a failure of the one saved, not in another open editor", async () => {
        await lose();
        focusMemory("never-idle");
        let after = await settle();
        press(after.querySelector(".mem-saved-notes .mem-edit")!, "Save");
        after = await settle();
        const errors = [...after.querySelectorAll(".mem-edit .mem-error")];
        expect(errors.map((e) => e.closest<HTMLElement>(".mem-edit")!.dataset.id)).toEqual(["mem:crawl-cap"]);
      });
    });

    it.each([["words", { text: "Someone else's words" }], ["priority", { priority: 4 }]])("an Undo isn't counted as made when the list has the key with another %s", async (_what, other) => {
      remove(await drawn());
      let after = await settle();
      unsure = "lost";
      saved = [...saved, { ...before.find((m) => m.key === "crawl-cap")!, ...other }];
      press(after.querySelector(".mem-deleted")!, "Undo");
      after = await settle();
      expect(after.querySelector(".mem-deleted")!.textContent).toBe("Deleted mem:crawl-cap. Undo Yoke can't tell whether mem:crawl-cap was restored.");
    });

    it("a delete the list then shows keeps its Undo", async () => {
      unsure = "made";
      const el = await drawn();
      const was = reads();
      remove(el);
      let after = await settle();
      expect(reads()).toBe(was + 1);
      expect(after.querySelector('[data-id="mem:crawl-cap"]')).toBeNull();
      expect(after.querySelector(".mem-deleted")!.textContent).toBe("Deleted mem:crawl-cap. Undo");
      expect(after.textContent).not.toMatch(/Couldn't|can't tell/);
      // The Undo's own answer can't be read either; the list shows it was made.
      press(after.querySelector(".mem-deleted")!, "Undo");
      after = await settle();
      expect(reads()).toBe(was + 2);
      expect(calls).toContainEqual(["memory_restore", { id: "p1", provider: "beads", memory: before[0] }]);
      expect(after.querySelector(".mem-deleted")).toBeNull();
      expect(after.querySelector('[data-id="mem:crawl-cap"]')!.textContent).toContain("Lena Ortiz");
      expect(after.textContent).not.toMatch(/Couldn't|can't tell/);
    });

    it("a delete the list doesn't show can't be told, and offers no Undo", async () => {
      unsure = "lost";
      const el = await drawn();
      const was = reads();
      remove(el);
      const after = await settle();
      expect(reads()).toBe(was + 1);
      expect(after.querySelector('[role="alert"]')!.textContent).toBe("Yoke can't tell whether mem:crawl-cap was deleted.");
      expect(after.querySelector('[data-id="mem:crawl-cap"]')).not.toBeNull();
      expect(after.querySelector(".mem-deleted")).toBeNull();
      expect(after.textContent).not.toContain("Couldn't");
    });

    it("an Undo the list doesn't show can't be told, and can be pressed again", async () => {
      remove(await drawn());
      let after = await settle();
      const was = reads();
      unsure = "lost";
      press(after.querySelector(".mem-deleted")!, "Undo");
      after = await settle();
      expect(reads()).toBe(was + 1);
      expect(after.querySelector(".mem-deleted")!.textContent).toBe("Deleted mem:crawl-cap. Undo Yoke can't tell whether mem:crawl-cap was restored.");
      expect(after.textContent).not.toContain("Couldn't");
      unsure = null;
      press(after.querySelector(".mem-deleted")!, "Undo");
      after = await settle();
      expect(after.querySelector('[data-id="mem:crawl-cap"]')).not.toBeNull();
    });

    describe("that lands while the person who made it is signed out", () => {
      const signedOut = async (hold: (wait: Promise<void>) => void, act: () => Promise<unknown>) => {
        let land!: () => void;
        hold(new Promise((r) => (land = r)));
        await act();
        account = null;
        await settle();
        land();
        const out = (await settle()).textContent;
        account = "ana";
        await drawn();
        return { out, back: await settle() };
      };

      it("a save that can't be told is said to them alone, with what they typed", async () => {
        unsure = "lost";
        const { out, back } = await signedOut((w) => (holdSave = w), saveEdit);
        expect(out).not.toMatch(/can't tell|Cap srch-44 at 8x/);
        expect(back.querySelector(".mem-history")!.textContent).toContain(`Yoke can't tell whether mem:crawl-cap ("Cap srch-44 at 8x") was saved.`);
      });

      it("a delete the list then shows keeps its Undo for them alone", async () => {
        unsure = "made";
        const { out, back } = await signedOut((w) => (holdForget = w), async () => remove(await drawn()));
        expect(out).not.toContain("Deleted mem:crawl-cap");
        expect(back.querySelector(".mem-deleted")!.textContent).toBe("Deleted mem:crawl-cap. Undo");
      });
    });

    it("says the list couldn't be read again without saying the delete was made", async () => {
      unsure = "made";
      const el = await drawn();
      listFails = true;
      remove(el);
      const after = await settle();
      expect(after.querySelector('[role="alert"]')!.textContent).toBe("Yoke can't tell whether mem:crawl-cap was deleted.");
      expect(after.textContent).toContain("Couldn't reload the list: bd is busy");
      expect(after.querySelector(".mem-deleted")).toBeNull();
    });
  });
});

describe("Memory left open while the account changes", () => {
  const anas = { state: "ready", moments: [moment("ana-find", "memory", "Ana's private find", "person:Ana", 1000, "Ana")] };
  const bens = { state: "ready", moments: [moment("ben-find", "memory", "Ben's own find", "person:Ben", 2000, "Ben")] };

  it.each([
    ["signs out", null, { state: "off" }, null],
    ["signs out and Ben signs in", "ben", bens, "Ben's own find"],
  ] as const)("shows none of Ana's finds once she %s", async (_what, next, after, shows) => {
    memory = anas;
    expect((await drawn()).textContent).toContain("Ana's private find");
    account = next;
    memory = after;
    // The view stays on screen: signin.ts draws it again with the new person.
    const el = await drawn();
    expect(el.textContent).not.toContain("Ana's private find");
    if (shows) expect(el.textContent).toContain(shows);
    expect(calls.filter(([cmd]) => cmd === "memory_read").length).toBe(2);
  });

  it("drops a read that was asked for Ana and answers after Ben signs in", async () => {
    memory = anas;
    let release!: () => void;
    holdRead = new Promise<void>((done) => { release = done; });
    memoryView(p);
    await flush();
    account = "ben";
    memory = bens;
    holdRead = null;
    memoryView(p);
    await flush();
    release();
    await flush();
    const el = memoryView(p);
    document.body.replaceChildren(el);
    expect(el.textContent).not.toContain("Ana's private find");
    expect(el.textContent).toContain("Ben's own find");
  });

  it("never shows Ana, back again, what a read of hers was answered with once Ben had signed in", async () => {
    // The app answers for whoever is signed in by then.
    memory = bens;
    let release!: () => void;
    holdRead = new Promise<void>((done) => { release = done; });
    memoryView(p);
    await flush();
    leaveMemory();
    account = "ben";
    release();
    await flush();
    account = "ana";
    memory = anas;
    // Her new read is still out, so what is kept for her is on screen.
    holdRead = new Promise<void>((done) => { release = done; });
    expect(memoryView(p).textContent).not.toContain("Ben's own find");
    await flush();
    release();
    await flush();
    expect(memoryView(p).textContent).toContain("Ana's private find");
  });

  it("keeps a dismissal Ana made just before Ben signed in out of Ben's view", async () => {
    byAccount.set("ana", { ...anas, feedback: [] });
    byAccount.set("ben", { ...bens, feedback: [] });
    let el = await drawn();
    let release!: () => void;
    holdFeedback = new Promise<void>((done) => { release = done; });
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Dismiss find")!.click();
    await flush();
    account = "ben";
    memoryView(p);
    await flush();
    release();
    await flush();
    await flush();
    el = memoryView(p);
    document.body.replaceChildren(el);
    expect(el.textContent).not.toContain("Dismissed finds");
    expect(el.textContent).not.toContain("Ana's private find");
    expect(el.textContent).toContain("Ben's own find");
  });

  it("leaves Ana's Undo of a delete with Ana when Ben signs in", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      let el = await drawn();
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      expect(memoryView(p).querySelector(".mem-deleted")?.textContent).toContain("Deleted mem:crawl-cap.");
      account = "ben";
      el = await drawn();
      expect(el.querySelector(".mem-deleted")).toBeNull();
    } finally { saved = before; }
  });

  it("leaves the error of Ana's failed dismissal with Ana when Ben signs in", async () => {
    byAccount.set("ana", { ...anas, feedback: [] });
    byAccount.set("ben", { ...bens, feedback: [] });
    let el = await drawn();
    feedbackFails = true;
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Dismiss find")!.click();
    await flush();
    expect(memoryView(p).textContent).toContain("Could not keep feedback");
    account = "ben";
    el = await drawn();
    expect(el.textContent).not.toContain("Could not keep feedback");
  });

  it("closes the editor Ana had open when Ben signs in with Memory on screen", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector('.mem-edit[data-id="mem:crawl-cap"]')).not.toBeNull();
    account = "ben";
    expect((await drawn()).querySelector(".mem-edit")).toBeNull();
  });

  it("opens the memory a pill asks for after the account changed while Memory was closed", async () => {
    memory = { state: "no_key" };
    await drawn();
    leaveMemory();
    account = "ben";
    focusMemory("never-idle");
    const el = await drawn();
    expect(el.querySelector('.mem-edit[data-id="mem:never-idle"] textarea')).not.toBeNull();
  });

  it("keeps the error of Ana's dismissal that fails after Ben signed in out of Ben's view", async () => {
    byAccount.set("ana", { ...anas, feedback: [] });
    byAccount.set("ben", { ...bens, feedback: [] });
    const el = await drawn();
    let release!: () => void;
    holdFeedback = new Promise<void>((done) => { release = done; });
    feedbackFails = true;
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Dismiss find")!.click();
    await flush();
    account = "ben";
    memoryView(p);
    await flush();
    release();
    await flush(); await flush();
    const after = memoryView(p);
    expect(after.textContent).toContain("Ben's own find");
    expect(after.textContent).not.toContain("Could not keep feedback");
  });

  it.each([
    ["it goes through", false, false],
    ["it fails", true, false],
    ["the list can't be read again after it", false, true],
  ])("keeps Ana's delete that settles after Ben signed in out of Ben's view, when %s", async (_when, fails, listAfter) => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      let release!: () => void;
      holdForget = new Promise<void>((done) => { release = done; });
      forgetFails = fails;
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      // Before the queued delete starts: it is still Ana's.
      account = "ben";
      memoryView(p);
      await flush();
      listFails = listAfter;
      release();
      await flush(); await flush();
      const after = memoryView(p);
      expect(after.querySelector(".mem-deleted")).toBeNull();
      expect(after.textContent).not.toContain("Couldn't delete mem:crawl-cap");
      expect(after.textContent).not.toContain("Deleted, but couldn't reload the list");
    } finally { saved = before; listFails = false; }
  });

  it("keeps Ana's save that fails after Ben signed in out of Ben's view", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    let land!: () => void;
    holdSave = new Promise((r) => (land = r));
    saveFails = true;
    [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
    account = "ben";
    memoryView(p);
    await flush();
    land();
    await flush(); await flush();
    const after = memoryView(p);
    expect(after.textContent).not.toContain("Couldn't save mem:crawl-cap");
    expect(after.querySelector(".mem-edit .mem-error")).toBeNull();
  });

  it("keeps the note of Ana's Undo that settles after Ben signed in out of Ben's view", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      let release!: () => void;
      holdForget = new Promise<void>((done) => { release = done; });
      [...memoryView(p).querySelectorAll<HTMLButtonElement>(".mem-deleted button")].find((b) => b.textContent === "Undo")!.click();
      await flush();
      expect(calls.some(([cmd]) => cmd === "memory_restore")).toBe(true);
      account = "ben";
      memoryView(p);
      await flush();
      listFails = true;
      release();
      await flush(); await flush();
      expect(memoryView(p).textContent).not.toContain("Restored, but couldn't reload the list");
    } finally { saved = before; listFails = false; }
  });

  it("keeps the memory asked for before anyone was signed in open once the first person signs in", async () => {
    account = null;
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector('.mem-edit[data-id="mem:crawl-cap"]')).not.toBeNull();
    account = "ana";
    expect((await drawn()).querySelector('.mem-edit[data-id="mem:crawl-cap"]')).not.toBeNull();
  });

  it("shows Ben the saved text, not what Ana typed and left unsaved, and drops her edit", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    const box = el.querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!;
    const kept = box.value;
    box.value = "Ana typed this, unsaved";
    box.dispatchEvent(new Event("input"));
    account = "ben";
    await drawn();
    focusMemory("crawl-cap");
    const ben = (await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!;
    expect(ben.value).toBe(kept);
    account = "ana";
    await drawn();
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Cap srch-44 at 4x");
    expect(memoryBlocksRestart()).toBe(false);
  });

  it("keeps Ana's unsaved edit while she is signed out, and gives it back when she signs in again", async () => {
    memory = { state: "no_key" };
    await typeUnsaved("Ana typed this, unsaved");
    account = null;
    await drawn();
    expect(memoryBlocksRestart()).toBe(true);
    account = "ana";
    await drawn();
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Ana typed this, unsaved");
  });

  it("drops Ana's unsaved edit when Ben signs in after she signed out", async () => {
    memory = { state: "no_key" };
    await typeUnsaved("Ana typed this, unsaved");
    account = null;
    await drawn();
    account = "ben";
    expect(memoryBlocksRestart()).toBe(false);
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Cap srch-44 at 4x");
  });

  it("gives an edit typed while nobody was signed in to the first person who signs in", async () => {
    account = null;
    memory = { state: "no_key" };
    await typeUnsaved("Typed before signing in");
    account = "ana";
    await drawn();
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Typed before signing in");
  });

  it.each([false, true])("keeps B's Undo when the Undo of A pressed during B's delete settles after it (restore fails: %s)", async (fails) => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      let release!: () => void;
      holdForget = new Promise<void>((done) => { release = done; });
      restoreFails = fails;
      memoryView(p).querySelector<HTMLButtonElement>('[aria-label="Delete mem:never-idle"]')!.click();
      [...memoryView(p).querySelectorAll<HTMLButtonElement>(".mem-deleted button")].find((b) => b.textContent === "Undo")!.click();
      await flush();
      release();
      await flush(); await flush(); await flush();
      const after = memoryView(p);
      expect(after.querySelector(".mem-deleted")!.textContent).toContain("mem:never-idle");
      expect(after.querySelector(".mem-deleted")!.textContent).not.toContain("bd is locked");
      expect(calls.filter(([cmd]) => cmd === "memory_restore").map(([, a]) => (a as { memory: { key: string } }).memory.key)).toEqual(["crawl-cap"]);
      if (fails) expect(after.textContent).toContain(`Couldn't restore mem:crawl-cap ("Cap srch-44 at 4x"): bd is locked`);
      else expect(after.querySelector('.mem-history [data-id="mem:crawl-cap"]')).not.toBeNull();
    } finally { saved = before; }
  });

  it("carries out Ana's Undo that was still queued when Ben signed in", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      // A save ahead of the Undo holds the project's queue.
      let land!: () => void;
      holdSave = new Promise((r) => (land = r));
      focusMemory("never-idle");
      const open = await drawn();
      [...open.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
      [...memoryView(p).querySelectorAll<HTMLButtonElement>(".mem-deleted button")].find((b) => b.textContent === "Undo")!.click();
      account = "ben";
      memoryView(p);
      await flush();
      land();
      await flush(); await flush(); await flush();
      expect(calls.filter(([cmd]) => cmd === "memory_restore")).toHaveLength(1);
    } finally { saved = before; }
  });

  it("restores once on a double click of Undo", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      const undo = [...memoryView(p).querySelectorAll<HTMLButtonElement>(".mem-deleted button")].find((b) => b.textContent === "Undo")!;
      undo.click();
      undo.click();
      await flush(); await flush(); await flush();
      expect(calls.filter(([cmd]) => cmd === "memory_restore")).toHaveLength(1);
      expect(memoryView(p).querySelector(".mem-deleted")).toBeNull();
    } finally { saved = before; }
  });

  it("keeps the error of Ana's agent-conversations switch that fails after Ben signed in out of Ben's view", async () => {
    const ask = { state: "ready", moments: [], ask_agents: true };
    byAccount.set("ana", ask);
    byAccount.set("ben", ask);
    const el = await drawn();
    let release!: () => void;
    holdForget = new Promise<void>((done) => { release = done; });
    allowFails = true;
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send agent conversations too")!.click();
    account = "ben";
    memoryView(p);
    await flush();
    release();
    await flush(); await flush();
    expect(memoryView(p).textContent).not.toContain("Couldn't save Settings");
  });

  const typeUnsaved = async (words: string) => {
    focusMemory("crawl-cap");
    const box = (await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!;
    box.value = words;
    box.dispatchEvent(new Event("input"));
  };

  /** The one storage switch left: from the Memory Stack an earlier version connected. */
  const keptInMemoryStack = () => {
    const before = p.storage;
    p.storage = { tasks: "beads", memories: "memorycloud", chat: "jsonl" };
    onTestFinished(() => { p.storage = before; });
  };
  const useLocalMemories = (el: HTMLElement) => {
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Use local memories")!.click();
    const dialog = document.querySelector("dialog.project-dialog")!;
    dialog.querySelector<HTMLButtonElement>("button.primary")!.click();
    return dialog;
  };

  it("drops Ana's unsaved edit when Ben signs in, so Ben can switch storage", async () => {
    keptInMemoryStack();
    memory = { state: "no_key" };
    await typeUnsaved("Ana typed this, unsaved");
    expect(memoryBlocksRestart()).toBe(true);
    account = "ben";
    const el = await drawn();
    expect(memoryBlocksRestart()).toBe(false);
    const dialog = useLocalMemories(el);
    await flush(); await flush();
    expect(calls.filter(([c]) => c === "change_memory_provider")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("Save or cancel your memory edits");
    dialog.remove();
  });

  it.each([
    ["while she is signed in", "ana"],
    ["while she is signed out", null],
  ])("drops Ana's unsaved edit of a memory deleted %s, so it holds up no restart", async (_when, deleter) => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      await typeUnsaved("Ana typed this, unsaved");
      account = deleter;
      const el = await drawn();
      expect(memoryBlocksRestart()).toBe(true);
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      account = "ana";
      await drawn();
      expect(memoryBlocksRestart()).toBe(false);
    } finally { saved = before; }
  });

  it("shows nobody Ana's unsaved edit while she is signed out", async () => {
    memory = { state: "no_key" };
    await typeUnsaved("Ana typed this, unsaved");
    account = null;
    await drawn();
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Cap srch-44 at 4x");
  });

  it("gives Ben what he typed while signed out after Ana had signed out", async () => {
    memory = { state: "no_key" };
    await typeUnsaved("Ana typed this, unsaved");
    account = null;
    await drawn();
    await typeUnsaved("Ben typed this before signing in");
    account = "ben";
    await drawn();
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Ben typed this before signing in");
  });

  it("waits for the new list, not an old copy, to say what was typed signed out isn't in it", async () => {
    account = null;
    await typeUnsaved("Typed before signing in");
    let answer = () => {};
    holdList = new Promise<void>((done) => { answer = done; });
    kept = [{ key: "other", text: "Another", priority: null, said: null }];
    const before = saved;
    saved = before.filter((m) => m.key !== "crawl-cap");
    account = "ana";
    try {
      const old = await drawn();
      expect(old.textContent).toContain("These are from the last time Yoke read them.");
      expect(old.textContent).not.toContain("isn't in the saved list now");
      expect(old.querySelector(".mem-edit")).toBeNull();
      answer();
      await flush();
      const now = memoryView(p);
      expect(now.textContent).toContain("mem:crawl-cap isn't in the saved list now.");
      expect(now.querySelector<HTMLTextAreaElement>(".mem-saved-notes .mem-edit textarea")!.value).toBe("Typed before signing in");
    } finally { answer(); kept = holdList = null; saved = before; }
  });

  it("keeps what Ana typed while signed out over her set-aside edit when she signs in again", async () => {
    memory = { state: "no_key" };
    await typeUnsaved("Ana's first words");
    account = null;
    await drawn();
    await typeUnsaved("Ana's later words");
    account = "ana";
    await drawn();
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Ana's later words");
  });

  it("keeps no unsaved edit for Ana once her save lands after she signed out", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    const box = el.querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!;
    box.value = "Ana saved this";
    box.dispatchEvent(new Event("input"));
    let land!: () => void;
    holdSave = new Promise((r) => (land = r));
    [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
    account = null;
    await drawn();
    land();
    await flush(); await flush(); await flush();
    account = "ana";
    await drawn();
    expect(memoryBlocksRestart()).toBe(false);
  });

  it("keeps what Ana typed after pressing Save when the save lands after she signed out", async () => {
    memory = { state: "no_key" };
    focusMemory("crawl-cap");
    const el = await drawn();
    const box = el.querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!;
    box.value = "Ana saved this";
    box.dispatchEvent(new Event("input"));
    let land!: () => void;
    holdSave = new Promise((r) => (land = r));
    [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
    box.value = "Ana kept typing";
    box.dispatchEvent(new Event("input"));
    account = null;
    await drawn();
    land();
    await flush(); await flush(); await flush();
    account = "ana";
    await drawn();
    focusMemory("crawl-cap");
    expect((await drawn()).querySelector<HTMLTextAreaElement>('.mem-edit[data-id="mem:crawl-cap"] textarea')!.value).toBe("Ana kept typing");
  });

  it("drops Ana's set-aside edit when she signs in again while a storage switch runs", async () => {
    keptInMemoryStack();
    memory = { state: "no_key" };
    await typeUnsaved("Ana typed this, unsaved");
    account = null;
    const el = await drawn();
    let release!: () => void;
    holdForget = new Promise<void>((done) => { release = done; });
    const dialog = useLocalMemories(el);
    await flush();
    account = "ana";
    memoryView(p);
    release();
    await flush(); await flush(); await flush();
    dialog.remove();
    expect(calls.filter(([c]) => c === "change_memory_provider")).toHaveLength(1);
    expect(memoryBlocksRestart()).toBe(false);
  });

  it("drops Ana's set-aside edit when the project's storage is switched while she is signed out", async () => {
    keptInMemoryStack();
    memory = { state: "no_key" };
    await typeUnsaved("Ana typed this, unsaved");
    account = null;
    const el = await drawn();
    const dialog = useLocalMemories(el);
    await flush(); await flush();
    dialog.remove();
    expect(calls.filter(([c]) => c === "change_memory_provider")).toHaveLength(1);
    account = "ana";
    await drawn();
    expect(memoryBlocksRestart()).toBe(false);
  });

  it("keeps the deleted memory and error of Ana's Undo that fails after Ben signed in out of Ben's view", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      let release!: () => void;
      holdForget = new Promise<void>((done) => { release = done; });
      restoreFails = true;
      [...memoryView(p).querySelectorAll<HTMLButtonElement>(".mem-deleted button")].find((b) => b.textContent === "Undo")!.click();
      account = "ben";
      memoryView(p);
      await flush();
      release();
      await flush(); await flush();
      const after = memoryView(p);
      expect(after.querySelector(".mem-deleted")).toBeNull();
      expect(after.textContent).not.toContain("bd is locked");
    } finally { saved = before; }
  });

  it("drops a read asked for Ana that answers after she signs out, before anything draws again", async () => {
    memory = anas;
    let release!: () => void;
    holdRead = new Promise<void>((done) => { release = done; });
    memoryView(p);
    await flush();
    account = null;
    release();
    await flush();
    const el = memoryView(p);
    document.body.replaceChildren(el);
    expect(el.textContent).not.toContain("Ana's private find");
  });

  describe("the Undo of a delete across a sign-out", () => {
    const undoText = (q = p) => memoryView(q).querySelector(".mem-deleted")?.textContent ?? null;
    const deleteIn = async (key: string, q = p) => {
      memoryView(q).querySelector<HTMLButtonElement>(`[aria-label="Delete mem:${key}"]`)!.click();
      await flush(); await flush();
    };
    const pressUndo = (q = p) => [...memoryView(q).querySelectorAll<HTMLButtonElement>(".mem-deleted button")].find((b) => b.textContent === "Undo")!.click();
    const held = () => {
      let release!: () => void;
      holdForget = new Promise<void>((done) => { release = done; });
      return () => release();
    };
    let before: typeof saved;
    const keep = () => { before = saved; memory = { state: "no_key" }; };
    afterEach(() => { saved = before; });

    it.each([
      ["she signs in again", "ana", "Deleted mem:crawl-cap. Undo"],
      ["Ben signs in", "ben", null],
    ])("comes back only when %s", async (_when, next, shown) => {
      keep();
      await drawn();
      await deleteIn("crawl-cap");
      account = null;
      await drawn();
      expect(undoText()).toBeNull();
      account = next;
      await drawn();
      expect(undoText()).toBe(shown);
    });

    it("is there when Ana's delete lands while she is signed out", async () => {
      keep();
      await drawn();
      const land = held();
      memoryView(p).querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      account = null;
      await drawn();
      land();
      await flush(); await flush();
      expect(undoText()).toBeNull();
      account = "ana";
      await drawn();
      expect(undoText()).toBe("Deleted mem:crawl-cap. Undo");
    });

    it("is gone once Ana's Undo, pressed before she signed out, puts the memory back", async () => {
      keep();
      await drawn();
      await deleteIn("crawl-cap");
      const land = held();
      pressUndo();
      account = null;
      await drawn();
      land();
      await flush(); await flush(); await flush();
      account = "ana";
      const el = await drawn();
      expect(undoText()).toBeNull();
      expect(el.querySelector('.mem-history [data-id="mem:crawl-cap"]')).not.toBeNull();
    });

    it("stays, with its error, when Ana's Undo fails while she is signed out", async () => {
      keep();
      await drawn();
      await deleteIn("crawl-cap");
      const land = held();
      restoreFails = true;
      pressUndo();
      account = null;
      await drawn();
      land();
      await flush(); await flush();
      expect(memoryView(p).textContent).not.toContain("bd is locked");
      account = "ana";
      await drawn();
      expect(undoText()).toContain("Deleted mem:crawl-cap.");
      expect(memoryView(p).textContent).toContain("bd is locked");
    });

    it("stays when its Undo had failed before she signed out", async () => {
      keep();
      await drawn();
      await deleteIn("crawl-cap");
      restoreFails = true;
      pressUndo();
      await flush(); await flush();
      account = null;
      await drawn();
      account = "ana";
      await drawn();
      expect(undoText()).toContain("Deleted mem:crawl-cap.");
    });

    it("is dropped when the project's storage is switched while Ana is signed out", async () => {
      keptInMemoryStack();
      keep();
      await drawn();
      await deleteIn("crawl-cap");
      account = null;
      const el = await drawn();
      const dialog = useLocalMemories(el);
      await flush(); await flush();
      dialog.remove();
      expect(calls.filter(([c]) => c === "change_memory_provider")).toHaveLength(1);
      account = "ana";
      await drawn();
      expect(undoText()).toBeNull();
    });

    it("comes back in each project Ana had one in, after two sign-outs", async () => {
      const q: Project = { ...p, id: "p2", name: "Crawl" };
      keep();
      await drawn();
      await deleteIn("crawl-cap");
      memoryView(q);
      await flush(); await flush();
      await deleteIn("never-idle", q);
      account = null; memoryView(p); await flush();
      account = "ana"; memoryView(p); await flush(); await flush();
      account = null; memoryView(p); await flush();
      account = "ana";
      memoryView(q);
      await flush(); await flush();
      expect(undoText(q)).toBe("Deleted mem:never-idle. Undo");
      memoryView(p);
      await flush(); await flush();
      expect(undoText(p)).toBe("Deleted mem:crawl-cap. Undo");
    });

    it("is not handed on from one time signed out to the next", async () => {
      keep();
      account = null;
      await drawn();
      await deleteIn("crawl-cap");
      expect(undoText()).toBe("Deleted mem:crawl-cap. Undo");
      account = "ana";
      await drawn();
      account = null;
      await drawn();
      expect(undoText()).toBeNull();
    });
  });

  it("takes Ana's memory off Ben's list once her delete, which Ben's read came before, goes through", async () => {
    const before = saved;
    memory = { state: "no_key" };
    try {
      const el = await drawn();
      let release!: () => void;
      holdForget = new Promise<void>((done) => { release = done; });
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      account = "ben";
      await drawn();
      expect(memoryView(p).querySelector('.mem-history [data-id="mem:crawl-cap"]')).not.toBeNull();
      release();
      await flush(); await flush();
      expect(memoryView(p).querySelector('.mem-history [data-id="mem:crawl-cap"]')).toBeNull();
    } finally { saved = before; }
  });

  describe("a delete's reload that lands after another person's read", () => {
    let before: typeof saved;
    const row = (key: string) => memoryView(p).querySelector(`.mem-history [data-id="mem:${key}"]`);
    const note = "couldn't reload the list";
    const answer = async (n: number, fails = false) => { heldLists![n](fails); await flush(); await flush(); };
    /** Ana has the list on screen and deletes mem:crawl-cap; the reload after it is held as list 0. */
    const anaDeletes = async () => {
      before = saved;
      memory = { state: "no_key" };
      const el = await drawn();
      heldLists = [];
      el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
      await flush(); await flush();
      expect(heldLists).toHaveLength(1);
    };
    const signIn = async (who: string) => { account = who; memoryView(p); await flush(); };
    afterEach(() => { saved = before; heldLists = null; });

    it("leaves Ben's newer list and still updates Ana's older one", async () => {
      await anaDeletes();
      saved = [...saved, { key: "brand-new", text: "Just saved by an agent", priority: null, said: null }];
      await signIn("ben");
      await answer(1);
      expect(row("brand-new")).not.toBeNull();
      await answer(0);
      expect(row("brand-new")).not.toBeNull();
      // Ana's own new read is still held, so this is the copy she had.
      await signIn("ana");
      expect(row("never-idle")).not.toBeNull();
      expect(row("crawl-cap")).toBeNull();
    });

    it("tells Ana, whose list is older, when it fails, and not Ben", async () => {
      await anaDeletes();
      await signIn("ben");
      await answer(1);
      await answer(0, true);
      expect(memoryView(p).textContent).not.toContain(note);
      await signIn("ana");
      expect(row("crawl-cap")).not.toBeNull();
      expect(memoryView(p).textContent).toContain(note);
      await answer(2);
      expect(row("crawl-cap")).toBeNull();
      expect(memoryView(p).textContent).not.toContain(note);
    });

    it("updates Ben's older list though Ana's own is newer", async () => {
      before = saved;
      memory = { state: "no_key" };
      account = "ben";
      await drawn();
      account = "ana";
      await anaDeletes();
      leaveMemory();
      await signIn("ana");
      await answer(1);
      await answer(0);
      await signIn("ben");
      expect(row("never-idle")).not.toBeNull();
      expect(row("crawl-cap")).toBeNull();
    });

    it("lets Ben change a list Ben had only from an earlier launch, once Ana's reload replaced it", async () => {
      before = saved;
      memory = { state: "no_key" };
      kept = structuredClone(saved);
      heldLists = [];
      try {
        account = "ben";
        await drawn();
        const remove = () => row("never-idle")!.querySelector<HTMLButtonElement>(".mem-delete")!;
        expect(remove().disabled).toBe(true);
        await signIn("ana");
        await answer(1);
        memoryView(p).querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
        await flush(); await flush();
        await answer(2);
        // Ben's own new read is still held, so this is the copy from before.
        await signIn("ben");
        expect(row("crawl-cap")).toBeNull();
        expect(remove().disabled).toBe(false);
        expect(memoryView(p).textContent).not.toContain("These are from the last time");
      } finally { kept = null; }
    });
  });

  it("shows Ana, back after signing out, the save of hers that failed meanwhile", async () => {
    memory = { state: "no_key" };
    await typeUnsaved("Cap at 3x");
    const el = memoryView(p);
    let land!: () => void;
    holdSave = new Promise((r) => (land = r));
    saveFails = true;
    [...el.querySelectorAll<HTMLButtonElement>(".mem-edit button")].find((b) => b.textContent === "Save")!.click();
    account = null;
    memoryView(p);
    await flush();
    land();
    await flush(); await flush();
    expect(memoryView(p).textContent).not.toContain("Couldn't save mem:crawl-cap");
    account = "ana";
    await drawn();
    expect(memoryView(p).querySelector(".mem-history")!.textContent).toContain(`Couldn't save mem:crawl-cap ("Cap at 3x"): bd is locked`);
  });

  it("shows Ana, back after signing out, why a delete of hers failed meanwhile", async () => {
    const why = "Couldn't delete mem:crawl-cap: bd is locked";
    memory = { state: "no_key" };
    const el = await drawn();
    let land!: () => void;
    holdForget = new Promise((r) => (land = r));
    forgetFails = true;
    el.querySelector<HTMLButtonElement>('[aria-label="Delete mem:crawl-cap"]')!.click();
    account = null;
    await drawn();
    land();
    await flush(); await flush();
    expect(memoryView(p).textContent).not.toContain(why);
    account = "ana";
    memoryView(p);
    expect(memoryView(p).textContent).toContain(why);
    await flush();
    expect(memoryView(p).textContent).toContain(why);
  });

  it("shows Ana, back after signing out, why her agent-conversations switch failed", async () => {
    const ask = { state: "ready", moments: [], ask_agents: true };
    byAccount.set("ana", ask);
    const el = await drawn();
    allowFails = true;
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send agent conversations too")!.click();
    await flush(); await flush();
    expect(memoryView(p).textContent).toContain("Couldn't save Settings");
    account = null;
    await drawn();
    expect(memoryView(p).textContent).not.toContain("Couldn't save Settings");
    account = "ana";
    await drawn();
    expect(memoryView(p).textContent).toContain("Couldn't save Settings");
  });

  it("drops the error of a failed agent-conversations switch once a second try goes through", async () => {
    byAccount.set("ana", { state: "ready", moments: [], ask_agents: true });
    const press = () => [...memoryView(p).querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send agent conversations too")!.click();
    await drawn();
    allowFails = true;
    press();
    await flush(); await flush();
    expect(memoryView(p).textContent).toContain("Couldn't save Settings");
    allowFails = false;
    press();
    await flush(); await flush();
    expect(memoryView(p).textContent).not.toContain("Couldn't save Settings");
  });

  it("drops the error of a failed dismissal once a second try goes through", async () => {
    byAccount.set("ana", { ...anas, feedback: [] });
    const dismiss = () => [...memoryView(p).querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Dismiss find")!.click();
    await drawn();
    feedbackFails = true;
    dismiss();
    await flush(); await flush();
    expect(memoryView(p).textContent).toContain("Could not keep feedback");
    feedbackFails = false;
    dismiss();
    await flush(); await flush();
    expect(memoryView(p).textContent).not.toContain("Could not keep feedback");
  });

  it("shows Ben why his agent-conversations switch failed after Ana used Memory in between", async () => {
    const ask = { state: "ready", moments: [], ask_agents: true };
    byAccount.set("ana", ask);
    byAccount.set("ben", ask);
    account = "ben";
    const el = await drawn();
    allowFails = true;
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send agent conversations too")!.click();
    await flush(); await flush();
    account = null;
    await drawn();
    account = "ana";
    await drawn();
    expect(memoryView(p).textContent).not.toContain("Couldn't save Settings");
    account = "ben";
    await drawn();
    expect(memoryView(p).textContent).toContain("Couldn't save Settings");
  });

  it("shows Ana, back after signing out, why her agent-conversations switch failed while she was out", async () => {
    const ask = { state: "ready", moments: [], ask_agents: true };
    byAccount.set("ana", ask);
    const el = await drawn();
    let release!: () => void;
    holdForget = new Promise<void>((done) => { release = done; });
    allowFails = true;
    [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Send agent conversations too")!.click();
    account = null;
    await drawn();
    release();
    await flush(); await flush();
    expect(memoryView(p).textContent).not.toContain("Couldn't save Settings");
    account = "ana";
    await drawn();
    expect(memoryView(p).textContent).toContain("Couldn't save Settings");
  });
});
