// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { TextBox } from "../voice/textBox";
import type { VoiceEvent } from "../voice/backend";

const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_interrupt") return { type: "interrupted", id: "i1", at: Date.now(), to: a!.to, label: "Builder", cook: a!.cook };
  if (cmd === "chat_send" && a!.steer) return { type: "steered", id: "s1", at: Date.now(), text: a!.text, to: "p", label: "Builder", cook: a!.cook, entered: true };
  // Refused, so no reply is waited for.
  if (cmd === "bot_send") throw new Error("offline");
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: a!.cook ? "Builder" : "AD", ...(a!.cook ? { cook: a!.cook } : {}) };
  return null;
});
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const status = {
  kitchen_id: "k",
  agents: [
    { name: "sous", role: "sous", state: "idle", active: null },
    { name: "codex-1", role: "eng", state: "busy", active: "t9" },
    { name: "claude-1", role: "eng", state: "idle", active: null },
  ],
};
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
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
const openFiles = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openFiles }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const idle = (name: string) => ({ ...status, agents: status.agents.map((a) => (a.name === name ? { ...a, state: "idle", active: null } : a)) });

async function load() {
  const chat = await import("../chat");
  const { agents } = await import("../agents");
  agents.aliases = { p: { "codex-1": "Builder" } };
  const view = await import("./threadTestHelpers");
  return { ...chat, draw: () => view.chatView(p as never) };
}

// A message box refreshes its "Goes to" line until another box replaces it, which a test's last box
// never sees: left running, it would read the state a later test sets.
const intervals = vi.spyOn(globalThis, "setInterval");

describe("@ a cook", () => {
  afterEach(() => {
    for (const r of intervals.mock.results) if (r.type === "return") clearInterval(r.value);
    intervals.mockClear();
  });

  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    app.state.role = "host";
    Object.assign(app.state, { joined: [] });
    app.state.status = new Map([["p", status]]);
    document.body.replaceChildren();
  });

  it.each(["paste", "file", "task", "mention"])("names nobody for the empty box while a %s is being sent", async (kind) => {
    const m = await load();
    const now = Date.now();
    m.chat.threads.set("p", [
      { type: "sent", id: "q1", at: now - 2, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1", author: { name: "", role: "host" } },
      { type: "reply", id: "q1", at: now - 1, file: "q1.md", seq: null, is_final: true, text: "Which branch should I use?" },
    ]);
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    const to = document.querySelector<HTMLElement>(".composer-to")!;
    const usual = call.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "chat_send") return new Promise((resolve) => { finish = resolve; });
      if (cmd === "chat_attach") return { path: a!.path, name: "notes.txt" };
      return usual(cmd, a);
    });
    try {
      if (kind === "paste") {
        const paste = new Event("paste", { bubbles: true, cancelable: true });
        const long = Array.from({ length: 30 }, (_, i) => `Log line ${i}: the test timed out.`).join("\n");
        Object.defineProperty(paste, "clipboardData", { value: { getData: () => long } });
        text.dispatchEvent(paste);
        expect(paste.defaultPrevented).toBe(true);
      } else if (kind === "file") {
        openFiles.mockResolvedValue(["/tmp/notes.txt"]);
        const { attachFile } = await import("./attachments");
        await attachFile(p as never);
      } else if (kind === "task") {
        const { referTo } = await import("./composer");
        referTo(p as never, "yoke-draft");
      } else {
        m.chat.beadIds.set("p", new Set(["yoke-draft"]));
        m.chat.beadMarks.set("p", new Map([["yoke-draft", { epic: false, color: "gray", words: "Draft" }]]));
        text.value = "@task-draft";
        text.setSelectionRange(text.value.length, text.value.length);
        text.dispatchEvent(new Event("input"));
        expect(document.querySelectorAll('.mentions [role="option"]')).toHaveLength(1);
        text.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
        expect(document.querySelector(".task-mentions .bead-pill")).not.toBeNull();
      }
      text.value = "claude-1, look at this";
      text.dispatchEvent(new Event("input"));
      expect(to.textContent).toBe("Goes to claude-1");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(call.mock.calls.filter(([c]) => c === "chat_send").at(-1)?.[1]).toEqual(expect.objectContaining({ cook: "claude-1", text: expect.stringContaining(kind === "paste" ? "Log line 0" : kind === "file" ? "/tmp/notes.txt" : "re: yoke-draft") }));
      expect(text.value).toBe("");
      expect(to.textContent).toBe("");
      expect(to.hidden).toBe(true);
      text.value = "@claude-1";
      text.dispatchEvent(new Event("input"));
      expect(to.textContent).toBe("");
      expect(to.hidden).toBe(true);
    } finally {
      finish?.(null);
      await new Promise((r) => setTimeout(r, 0));
      call.mockImplementation(usual);
      app.render.mockReset();
    }
  });

  it.each([false, true])("previews the next reply while an earlier quote is being sent (new quote: %s)", async (chooseNext) => {
    const m = await load();
    const now = Date.now();
    m.chat.threads.set("p", [
      { type: "sent", id: "old", at: now - 4, text: "@codex-1 build it", to: "p", label: "Builder", cook: "codex-1" },
      { type: "reply", id: "old", at: now - 3, file: "old.md", seq: null, is_final: true, text: "Finished the build." },
      { type: "sent", id: "next", at: now - 2, text: "@claude-1 check it", to: "p", label: "claude-1", cook: "claude-1" },
      { type: "reply", id: "next", at: now - 1, file: "next.md", seq: null, is_final: true, text: "Finished the checks." },
    ]);
    const { composer } = await import("./composer");
    const { chooseReply } = await import("../replyDrafts");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    chooseReply(p.id, { id: "old", source: "reply|old|old.md", from: "codex-1", text: "Finished the build." });
    const text = document.querySelector<TextBox>(".vc-text")!;
    const to = document.querySelector<HTMLElement>(".composer-to")!;
    const usual = call.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "chat_send" && !finish) return new Promise((resolve) => { finish = resolve; });
      return usual(cmd, a);
    });
    try {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { getData: () => Array.from({ length: 30 }, () => "Build output.").join("\n") } });
      text.dispatchEvent(paste);
      expect(paste.defaultPrevented).toBe(true);
      text.value = "Please check this output.";
      text.dispatchEvent(new Event("input"));
      expect(to.textContent).toBe("Goes to Builder");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send").at(-1)?.[1]).toEqual(expect.objectContaining({ cook: "codex-1" }));
      if (chooseNext) chooseReply(p.id, { id: "next", source: "reply|next|next.md", from: "claude-1", text: "Finished the checks." });
      text.value = "Thanks for the update.";
      text.dispatchEvent(new Event("input"));
      expect(to.hidden ? null : to.textContent).toBe(chooseNext ? "Goes to claude-1" : null);
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      finish(null);
      await vi.waitFor(() => expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(2));
      expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send").at(-1)?.[1]?.cook).toBe(chooseNext ? "claude-1" : undefined);
    } finally {
      finish?.(null);
      await new Promise((r) => setTimeout(r, 0));
      call.mockImplementation(usual);
      app.render.mockReset();
    }
  });

  it("sends to the named cook even when the mention is not at the start", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    expect(await m.sendMessage(p as never, "@codex-1 fix the flaky test")).toBe(true);
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "@codex-1 fix the flaky test", cook: "codex-1" });
    await m.sendMessage(p as never, "ask @codex-1 how it's going");
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "ask @codex-1 how it's going", cook: "codex-1" });
    // Something to say, in any script: sent.
    for (const said of ["@codex-1 привет", "@codex-1 日本語でお願い", "@codex-1 👍", "@codex-1 +1", "@codex-1 e\u0301"]) {
      expect(await m.sendMessage(p as never, said)).toBe(true);
      expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: said, cook: "codex-1" });
    }
    // Nothing to say: nothing sent.
    const sends = call.mock.calls.filter(([c]) => c === "chat_send").length;
    for (const bare of ["  @codex-1 ", "@Codex-1", "@codex-1.", "@codex-1:\n", "@codex-1 …?!", "@codex-1 \u200b\u2060", "@codex-1 \u3164\u0000", "@codex-1 \u2800", "@codex-1 \u0301\uFE0F"]) {
      expect(await m.sendMessage(p as never, bare)).toBe(false);
      expect(m.chat.sendError.get("p")).toBe("Say something after @codex-1.");
    }
    expect(call.mock.calls.filter(([c]) => c === "chat_send").length).toBe(sends);
    // The Concierge is reached by its own name, never as a cook.
    await m.sendMessage(p as never, "@sous hi");
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "@sous hi" });
  });

  it("shows the named project agents to a Collaborator", async () => {
    const line = (id: string, role: "host" | "guest") => ({ type: "sent", id, at: Date.now(), text: "@codex-1 and @AD, look", to: "p", label: "AD", author: { id: role, name: role, role } });
    const open = async () => {
      vi.resetModules();
      const m = await load();
      m.chat.threads.set("p", [line("h1", "host"), line("g1", "guest")] as never);
      return m.draw();
    };
    const pills = (view: HTMLElement, id: string) => [...view.querySelectorAll(`[data-msg="${id}"] :is(.mention, .agent-pill)`)].map((x) => x.textContent);
    const asHost = await open();
    expect(asHost.querySelector<TextBox>(".vc-text")!.placeholder).toBe("Message AD in #General — @ to ask several agents");
    expect(pills(asHost, "h1")).toEqual(["@codex-1", "@AD"]);
    expect(pills(asHost, "g1")).toEqual(["@codex-1", "@AD"]);
    Object.assign(app.state, { role: "guest", joined: [{ name: "Sam", member: "guest", room: "p", access: "collaborator", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
    const asCollaborator = await open();
    expect(asCollaborator.querySelector<TextBox>(".vc-text")!.placeholder).toBe("Message AD — @ to ask one agent");
    expect(pills(asCollaborator, "h1")).toEqual(["@codex-1", "@AD"]);
    expect(pills(asCollaborator, "g1")).toEqual(["@codex-1", "@AD"]);
    const { knownMentions } = await import("./threadTestHelpers");
    // Then the groups, and the room's people, here only the guest themself.
    expect(knownMentions(p as never).map((x) => x.handle)).toEqual(["AD", "yoke", "codex-1", "claude-1", "Builder", "all", "all-people", "all-agents", "Sam"]);
  });

  it("shows the cook's reply under the cook's name, and what the cook is doing while it waits", async () => {
    const m = await load();
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now(), text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" }]);
    let el = m.draw();
    expect(el.querySelector(".working")!.textContent).toMatch(/^Waiting for Builder, who is busy, /);
    expect(el.querySelector(".bubble :is(.mention, .agent-pill)")!.textContent).toBe("@codex-1");
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: Date.now(), text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" },
      { type: "reply", id: "m1", at: Date.now(), file: "m1.md", seq: null, is_final: true, text: "Fixed in yoke-42." },
    ]);
    el = m.draw();
    const reply = [...el.querySelectorAll(".msg")].at(-1)!;
    expect(reply.querySelector(".who b")!.textContent).toBe("Builder");
    expect(reply.textContent).toContain("Fixed in yoke-42.");
    expect(el.querySelector(".working")).toBeNull();
  });

  it("says so when the cook left the kitchen before answering", async () => {
    app.state.status = new Map([["p", { ...status, agents: status.agents.filter((a) => a.name !== "codex-1") }]]);
    const m = await load();
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now(), text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" }]);
    expect(m.draw().querySelector(".working")!.textContent).toMatch(/^Builder isn't in this project's swarm any more, /);
  });

  it("moves words out from behind a code block's fence only where that leaves who they go to", async () => {
    await load();
    const { composer } = await import("./composer");
    const wrap = composer(p as never);
    document.body.append(wrap);
    const text = wrap.querySelector<TextBox>(".vc-text")!;
    for (const [draft, goes] of [
      ["```\nnpm ci\n``` then tell me", "```\nnpm ci\n```\nthen tell me"],
      // The chat's box reads no name there, so the message is the Concierge's.
      ["```\nnpm ci\n``` run this, Builder", "```\nnpm ci\n``` run this, Builder"],
      // Nor a person's, a group's or the Concierge's, whom the Goes to line leaves out.
      ["```\nlog\n``` @Dana look", "```\nlog\n``` @Dana look"],
      ["```\nlog\n``` @all-people look", "```\nlog\n``` @all-people look"],
      ["```\nlog\n``` @AD look", "```\nlog\n``` @AD look"],
    ]) {
      call.mockClear();
      text.value = draft;
      text.dispatchEvent(new Event("input", { bubbles: true }));
      expect(wrap.textContent).not.toContain("Goes to");
      text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: goes })));
      expect(call.mock.calls.filter(([c]) => c === "chat_send").map(([, a]) => a!.cook)).toEqual([undefined]);
      await vi.waitFor(() => expect(text.value).toBe(""));
    }
  });

  it("steers a cook with ⌥↩: its words alone, typed in now, while Enter and Send queue", async () => {
    await load();
    const { composer } = await import("./composer");
    const wrap = composer(p as never);
    document.body.append(wrap);
    const text = wrap.querySelector<TextBox>(".vc-text")!;
    const press = (words: string, init: KeyboardEventInit) => {
      text.value = words;
      text.dispatchEvent(new Event("input"));
      text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
    };
    press("@codex-1 use the v2 API", { altKey: true });
    await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "use the v2 API", cook: "codex-1", steer: true }));
    press("@codex-1 then add tests", {});
    await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "@codex-1 then add tests", cook: "codex-1", message: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/) }));
    // ⌥↩ on a message to the Concierge sends nothing and says why; the words stay.
    const sends = call.mock.calls.length;
    press("just a note", { altKey: true });
    await vi.waitFor(() => expect(wrap.textContent).toContain("Steer goes to one of this project's agents"));
    expect(call.mock.calls.length).toBe(sends);
    expect(text.value).toBe("just a note");
  });

  it("where ⌘↩ sends, ⌥↩ still steers and Return alone sends nothing", async () => {
    await load();
    const { setCmdReturnSends } = await import("../sendKey");
    setCmdReturnSends(true);
    const { composer } = await import("./composer");
    const wrap = composer(p as never);
    document.body.append(wrap);
    const text = wrap.querySelector<TextBox>(".vc-text")!;
    const press = (words: string, init: KeyboardEventInit) => {
      text.value = words;
      text.dispatchEvent(new Event("input"));
      text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
    };
    const sends = () => call.mock.calls.filter(([c]) => c === "chat_send").length;
    press("@codex-1 use the v2 API", { altKey: true });
    await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "use the v2 API", cook: "codex-1", steer: true }));
    press("@codex-1 then add tests", {});
    await new Promise((done) => setTimeout(done, 50));
    expect(sends()).toBe(1);
    expect(text.value).toBe("@codex-1 then add tests");
    press("@codex-1 then add tests", { metaKey: true });
    await vi.waitFor(() => expect(sends()).toBe(2));
    expect(call.mock.calls.filter(([c]) => c === "chat_send").at(-1)![1]).not.toHaveProperty("steer");
  });

  it("⌥↩ pressed while an earlier send is on its way leaves the next keys to the box", async () => {
    await load();
    const { setCmdReturnSends } = await import("../sendKey");
    const { composer } = await import("./composer");
    const wrap = composer(p as never);
    document.body.append(wrap);
    const text = wrap.querySelector<TextBox>(".vc-text")!;
    const key = (init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      text.dispatchEvent(e);
      return e.defaultPrevented;
    };
    const type = (words: string) => {
      text.value = words;
      text.dispatchEvent(new Event("input"));
    };
    let land = () => {};
    const held = new Promise<void>((done) => (land = done));
    const answer = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => {
      if (cmd === "chat_send") await held;
      return answer(cmd, a);
    });
    const sends = () => call.mock.calls.filter(([c]) => c === "chat_send").length;
    try {
      type("@codex-1 the first");
      key({ key: "Enter" });
      await vi.waitFor(() => expect(sends()).toBe(1));
      type("@codex-1 the second");
      key({ key: "Enter", altKey: true });
      for (const k of ["a", "Shift", "Backspace"]) expect(key({ key: k })).toBe(false);
      setCmdReturnSends(true);
      expect(key({ key: "Enter", altKey: true })).toBe(true);
      for (const k of ["a", "Shift", "Backspace"]) expect(key({ key: k })).toBe(false);
      expect(key({ key: "Enter", shiftKey: true })).toBe(false);
      expect(sends()).toBe(1);
      // It still steers once the first is through.
      land();
      await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "the second", cook: "codex-1", steer: true }));
    } finally {
      call.mockImplementation(answer);
      land();
    }
  });

  it("lets no guest steer: an Owner is told the host approves their requests first", async () => {
    Object.assign(app.state, { role: "guest", joined: [{ room: "p", access: "collaborator" }] });
    let m = await load();
    expect(await m.steerMessage(p as never, "@codex-1 stop that")).toBe(false);
    expect(m.chat.sendError.get("p")).toMatch(/^Only an Admin can steer/);
    expect(call).not.toHaveBeenCalledWith("chat_send", expect.anything());
    Object.assign(app.state, { joined: [{ room: "p", access: "owner" }] });
    vi.resetModules();
    m = await load();
    expect(await m.steerMessage(p as never, "@codex-1 stop that")).toBe(false);
    expect(m.chat.sendError.get("p")).toMatch(/^The owner approves each request to their agents first/);
    expect(call).not.toHaveBeenCalledWith("chat_send", expect.anything());
  });

  it("shows a steer as steered, waiting on nothing, and an unfinished one with a way to finish it", async () => {
    const m = await load();
    const steered = (entered: boolean) => ({ type: "steered", id: "s1", at: Date.now(), text: "use the v2 API", to: "p", label: "Builder", cook: "codex-1", entered });
    m.chat.threads.set("p", [steered(true)] as never);
    let el = m.draw();
    expect(el.querySelector(".working")!.textContent).toBe("Steered: typed into Builder's current work");
    expect(el.textContent).not.toContain("Waiting for");
    m.chat.threads.set("p", [steered(false)] as never);
    el = m.draw();
    expect(el.querySelector(".working")!.textContent).toBe("Typed into Builder's input, but Enter didn't go through. Open live view");
  });

  it("interrupts a busy cook only on a second press, and records what Escape cost with a way back", async () => {
    const m = await load();
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now() - 1000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" }]);
    const press = (el: HTMLElement, label: string) => [...el.querySelectorAll<HTMLButtonElement>(".working button")].find((b) => b.textContent === label)!.click();
    press(m.draw(), "Interrupt");
    expect(call).not.toHaveBeenCalledWith("chat_interrupt", expect.anything());
    let el = m.draw();
    expect(el.querySelector(".interrupt.confirm")!.textContent).toBe("Escape ends Builder's current turn mid-step, and the step under way is lost. Interrupt Keep working");
    press(el, "Keep working");
    expect(m.draw().querySelector(".interrupt.confirm")).toBeNull();
    press(m.draw(), "Interrupt");
    // Escape leaves it idle at its prompt, which the first status read after it can be too early to say.
    app.refreshProject.mockReset();
    app.refreshProject.mockImplementationOnce(() => {}).mockImplementation((id: string) => void (app.state.status = new Map([[id, idle("codex-1")]])));
    onTestFinished(() => void app.refreshProject.mockReset());
    press(m.draw(), "Interrupt");
    expect(app.refreshProject).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("chat_interrupt", { id: "p", to: "p", cook: "codex-1" }));
    await vi.waitFor(() => expect(m.draw().querySelector(".interrupted")).not.toBeNull());
    await vi.waitFor(() => expect(app.refreshProject).toHaveBeenCalledTimes(2), { timeout: 3000 });
    // The message it was on waits for nothing now.
    el = m.draw();
    const waiting = el.querySelector(".interrupted-wait")!;
    expect(waiting.textContent).toBe("Builder was interrupted, so no answer will come until it's told to go on. Tell it to go on");
    // The record says what Escape cost and offers nothing to press: it's history.
    const note = el.querySelector(".interrupted")!;
    expect(note.textContent).toMatch(/^You interrupted Builder at .+\. Escape ended its turn mid-step: what it was doing right then stopped unfinished, and it won't report on its task until it's told to go on\. Changes it had already made stay\.$/);
    expect(note.querySelector("button")).toBeNull();
    waiting.querySelector("button")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: m.GO_ON, cook: "codex-1", steer: true }));
    // A steer whose Enter failed told it nothing yet.
    const sent = m.chat.threads.get("p")!;
    m.chat.threads.set("p", [...sent.slice(0, -1), { ...(sent.at(-1) as object), entered: false }] as never);
    expect(m.draw().querySelector(".interrupted-wait")!.textContent).toBe("Builder was interrupted, so no answer will come until it's told to go on. Tell it to go on");
    m.chat.threads.set("p", sent);
    // Told to go on, it owes the message an answer again.
    await vi.waitFor(() => expect(m.draw().querySelector(".working")!.textContent).toMatch(/^Waiting for Builder to pick it up, /));
  });

  it("forgets a first press of Interrupt after a while: a late second press only asks again", async () => {
    const m = await load();
    // When the ask runs out, the window redraws it as the plain button.
    vi.useFakeTimers();
    try {
      m.askInterrupt("m1", true);
      app.render.mockClear();
      vi.advanceTimersByTime(m.INTERRUPT_ASK_MS + 50);
      expect(app.render).toHaveBeenCalled();
      expect(m.interruptState("m1")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    m.askInterrupt("m1", true);
    expect(m.interruptState("m1")).toBe("confirm");
    expect(m.interruptState("m1", Date.now() + m.INTERRUPT_ASK_MS)).toBeUndefined();
    vi.useFakeTimers({ now: Date.now() + m.INTERRUPT_ASK_MS });
    try {
      await m.interruptCook(p as never, "p", "codex-1", "m1");
      expect(call).not.toHaveBeenCalledWith("chat_interrupt", expect.anything());
      expect(m.interruptState("m1")).toBe("confirm");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([["once it reads as idle", 2], ["after five reads of an agent that stays busy", 9]])("stops reading the status after an interrupt %s", async (_, idleAt) => {
    const m = await load();
    m.chat.threads.set("p", []);
    app.refreshProject.mockReset();
    app.refreshProject.mockImplementation(() => {
      if (app.refreshProject.mock.calls.length === idleAt) app.state.status = new Map([["p", idle("codex-1")]]);
    });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
      app.refreshProject.mockReset();
    });
    m.askInterrupt("m1", true);
    await m.interruptCook(p as never, "p", "codex-1", "m1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(app.refreshProject).toHaveBeenCalledTimes(Math.min(idleAt, 5));
  });

  it("offers Interrupt only to the host, and only while the cook is busy", async () => {
    const m = await load();
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now(), text: "@claude-1 fix it", to: "p", label: "claude-1", cook: "claude-1" }]);
    expect(m.draw().querySelector(".interrupt")).toBeNull();
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: Date.now() - 1000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" },
      { type: "interrupted", id: "i1", at: Date.now(), to: "p", label: "Builder", cook: "codex-1" },
    ] as never);
    // Busy again, it's on other work: a "go on" would be typed into that.
    let el = m.draw();
    expect(el.querySelector(".interrupt")).toBeNull();
    expect(el.querySelector(".interrupted-wait button")).toBeNull();
    app.state.status = new Map([["p", idle("codex-1")]]);
    el = m.draw();
    expect(el.querySelector(".interrupted-wait button")!.textContent).toBe("Tell it to go on");
    expect(el.querySelector(".interrupted button")).toBeNull();
    app.state.role = "guest";
    Object.assign(app.state, { joined: [{ member: "g", room: "r", name: "Sam", outbox: [] }] });
    m.chat.viewer = { id: "g", name: "Sam", role: "guest" } as never;
    m.chat.threads.set("p", [
      { type: "sent", id: "m2", at: Date.now() - 1000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" },
      { type: "interrupted", id: "i1", at: Date.now(), to: "p", label: "Builder", cook: "codex-1", author: { id: "h", name: "Dana", role: "host" } },
    ] as never);
    el = m.draw();
    expect(el.querySelector(".interrupt")).toBeNull();
    expect(el.querySelector(".interrupted")!.textContent).toMatch(/^Dana interrupted Builder/);
    expect(el.querySelector(".interrupted-wait")).not.toBeNull();
    expect(el.querySelectorAll(".working button").length).toBe(0);
  });

  // "Go on" is a steer: it shows to the host and an admitted Owner, and to no one else.
  it.each([
    ["the owner", null, {}, true],
    ["an Admin", "owner", {}, true],
    ["an Admin not let in yet", "owner", { admitted: false }, false],
    ["a removed Owner", "owner", { removed: true }, false],
    ["an Admin in a browser", "owner", {}, false, true],
    ["a Collaborator", "collaborator", {}, false],
    ["a Viewer", "viewer", {}, false],
  ] as [string, string | null, object, boolean, boolean?][])("offers the way back after an interrupt to %s only if they may steer", async (_, access, room, steers, browser = false) => {
    if (browser) vi.doMock("../platform", () => ({ browserGuest: true }));
    onTestFinished(() => void vi.doUnmock("../platform"));
    app.state.status = new Map([["p", idle("codex-1")]]);
    if (access) {
      app.state.role = "guest";
      Object.assign(app.state, { joined: [{ member: "g", room: "p", name: "Sam", outbox: [], admitted: true, access, ...room }] });
    }
    const m = await load();
    if (access) m.chat.viewer = { id: "g", name: "Sam", role: "guest" } as never;
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: Date.now() - 1000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1", ...(access ? { author: { id: "g", name: "Sam", role: "guest" } } : {}) },
      { type: "interrupted", id: "i1", at: Date.now(), to: "p", label: "Builder", cook: "codex-1", author: { id: "h", name: "Dana", role: "host" } },
    ] as never);
    const waiting = m.draw().querySelector(".interrupted-wait")!;
    expect(waiting.textContent).toBe(`Builder was interrupted, so no answer will come until it's told to go on. ${steers ? "Tell it to go on" : ""}`);
    if (!steers) return;
    waiting.querySelector("button")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("chat_send", { id: "p", to: "p", text: m.GO_ON, cook: "codex-1", steer: true }));
  });

  it("offers one way back after an interrupt, on the latest message, even past 10 minutes, and sends it once", async () => {
    app.state.status = new Map([["p", idle("codex-1")]]);
    const m = await load();
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: Date.now() - 11 * 60_000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" },
      { type: "sent", id: "m2", at: Date.now() - 60_000, text: "@codex-1 and the docs", to: "p", label: "Builder", cook: "codex-1" },
      { type: "interrupted", id: "i1", at: Date.now(), to: "p", label: "Builder", cook: "codex-1" },
    ] as never);
    const el = m.draw();
    // The 11-minute-old message says it was interrupted, not "no answer after 10 minutes".
    expect(el.textContent).not.toContain("No answer from");
    expect(el.querySelectorAll(".interrupted-wait").length).toBe(2);
    const backs = el.querySelectorAll<HTMLButtonElement>(".working button");
    // The old one keeps its Ask again; only the latest offers the way back.
    expect([...backs].map((b) => b.textContent)).toEqual(["Ask again", "Tell it to go on"]);
    backs.forEach((b) => expect(b.textContent === "Tell it to go on").toBe(b.parentElement!.previousElementSibling!.getAttribute("data-msg") === "m2"));
    const back = [...backs].find((b) => b.textContent === "Tell it to go on")!;
    // A later message that was answered waits on nothing, so the way back stays put.
    m.chat.threads.set("p", [...m.chat.threads.get("p")!, { type: "sent", id: "m3", at: Date.now() - 30_000, text: "@codex-1 status?", to: "p", label: "Builder", cook: "codex-1" }, { type: "reply", id: "m3", at: Date.now() - 20_000, file: "m3.md", seq: null, is_final: true, text: "On it." }] as never);
    expect([...m.draw().querySelectorAll(".working button")].map((b) => b.textContent)).toEqual(["Ask again", "Tell it to go on"]);
    back.click();
    back.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: m.GO_ON })));
    expect(call.mock.calls.filter(([c, a]) => c === "chat_send" && (a as { text: string }).text === m.GO_ON).length).toBe(1);
  });

  it("no longer says an interrupted message gets no answer once it was asked again", async () => {
    const m = await load();
    const sent = { type: "sent", id: "m1", at: Date.now() - 30 * 60_000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" };
    const stop = { type: "interrupted", id: "i1", at: Date.now() - 20 * 60_000, to: "p", label: "Builder", cook: "codex-1" };
    const again = { type: "asked_again", id: "m1", at: Date.now() - 15 * 60_000, resent: false, ticket: "t2" };
    m.chat.threads.set("p", [sent, stop, again] as never);
    m.chat.stillAsking.set("p", new Set(["m1"]));
    const el = m.draw();
    expect(el.querySelector(".interrupted-wait")).toBeNull();
    expect(el.textContent).toContain("Waiting for Builder");
    // Interrupted once more, it waits to be told to go on again.
    m.chat.threads.set("p", [sent, stop, again, { ...stop, id: "i2", at: Date.now() - 60_000 }] as never);
    m.chat.stillAsking.set("p", new Set());
    expect(m.draw().querySelector(".interrupted-wait")).not.toBeNull();
  });

  it("still says an interrupted message gets no answer when nothing confirms that the waiting list sent it again", async () => {
    const m = await load();
    const sent = { type: "sent", id: "m1", at: Date.now() - 30 * 60_000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" };
    const stop = { type: "interrupted", id: "i1", at: Date.now() - 20 * 60_000, to: "p", label: "Builder", cook: "codex-1" };
    const again = { type: "asked_again", id: "m1", at: Date.now() - 15 * 60_000, resent: true, retry: 0 };
    m.chat.stillAsking.set("p", new Set());
    m.chat.threads.set("p", [sent, stop, again] as never);
    expect(m.draw().querySelector(".interrupted-wait")).not.toBeNull();
    m.chat.threads.set("p", [sent, stop, { ...again, ticket: "t2" }] as never);
    expect(m.draw().querySelector(".interrupted-wait")).toBeNull();
  });

  it("still says an agent interrupted while it was being asked again gives no answer", async () => {
    const m = await load();
    const sent = Date.now() - 60_000;
    // The retry's line comes after the interrupt but holds when the retry began.
    m.chat.threads.set("p", [
      { type: "sent", id: "m1", at: sent, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" },
      { type: "interrupted", id: "i1", at: sent + 12_000, to: "p", label: "Builder", cook: "codex-1" },
      { type: "asked_again", id: "m1", at: sent + 10_000, resent: false, ticket: "t2", retry: 1 },
    ] as never);
    m.chat.stillAsking.set("p", new Set());
    expect(m.draw().querySelector(".interrupted-wait")).not.toBeNull();
  });

  it("names the prompt an agent is stopped at, though it still looks busy", async () => {
    const m = await load();
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now() - 11 * 60_000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" }]);
    m.chat.stillAsking.set("p", new Set(["m1"]));
    m.chat.atPrompt.set("p", new Set(["m1"]));
    expect(m.draw().querySelector(".working")!.textContent).toContain("Waiting for Builder, who is stopped at a prompt, 11 min");
  });

  it("asks again about the same message, without sending a new one", async () => {
    const m = await load();
    m.chat.stillAsking.set("p", new Set());
    m.chat.threads.set("p", [{ type: "sent", id: "m1", at: Date.now() - 11 * 60_000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1" }]);
    const again = [...m.draw().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Ask again")!;
    again.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("chat_ask_again", { id: "p", message: "m1", text: "@codex-1 fix it" }));
    expect(call.mock.calls.some(([c]) => c === "chat_send")).toBe(false);
  });

  it("offers this project's cooks at the start and middle of a host draft", async () => {
    await load();
    const { composer } = await import("./composer");
    const wrap = composer(p as never);
    document.body.append(wrap);
    const text = wrap.querySelector<TextBox>(".vc-text")!;
    text.value = "@c";
    text.selectionStart = text.selectionEnd = 2;
    text.dispatchEvent(new Event("input"));
    const rows = [...wrap.querySelectorAll(".mentions li")].map((li) => li.textContent);
    expect(rows).toEqual(["@codex-1 Builder, agent here", "@claude-1 Agent here"]);
    text.value = "@s";
    text.selectionStart = text.selectionEnd = 2;
    text.dispatchEvent(new Event("input"));
    expect([...wrap.querySelectorAll(".mentions li")].map((li) => li.textContent)).toEqual([]);
    text.value = "ask @c";
    text.selectionStart = text.selectionEnd = 6;
    text.dispatchEvent(new Event("input"));
    expect([...wrap.querySelectorAll(".mentions li")].map((li) => li.textContent)).toEqual(rows);
  });

  it("sends to a cook spoken to by plain name, or answered after its question, and not one named in passing", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    for (const text of ["Builder, fix the flaky test", "codex-1 can you rerun CI", "Is CI green yet, builder?"]) {
      await m.sendMessage(p as never, text);
      expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text, cook: "codex-1" });
    }
    await m.sendMessage(p as never, "ask Builder how it's going");
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "ask Builder how it's going" });
    const now = Date.now();
    m.chat.threads.set("p", [
      { type: "sent", id: "q1", at: now - 2, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1", author: { name: "", role: "host" } },
      { type: "reply", id: "q1", at: now - 1, file: "q1.md", seq: null, is_final: true, text: "Which branch should I use?" },
    ]);
    await m.sendMessage(p as never, "main");
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "main", cook: "codex-1" });
    // A question asked long ago no longer catches the next message.
    m.chat.threads.set("p", [
      { type: "sent", id: "q1", at: now - 3_600_000, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1", author: { name: "", role: "host" } },
      { type: "reply", id: "q1", at: now - 3_500_000, file: "q1.md", seq: null, is_final: true, text: "Which branch should I use?" },
      { type: "sent", id: "q2", at: now - 2, text: "status?", to: "p", label: "AD", author: { name: "", role: "host" } },
      { type: "reply", id: "q2", at: now - 1, file: "q2.md", seq: null, is_final: true, text: "All green." },
    ]);
    await m.sendMessage(p as never, "release it");
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "release it" });
    // A chosen Reply to the cook's message reaches the cook, whatever came after it.
    const { encodeReply } = await import("../replyLogic");
    const context = encodeReply({ id: "q1", source: "reply|q1|q1.md", from: "Builder", text: "Which branch should I use?" });
    await m.sendMessage(p as never, "main, please", context);
    expect(call).toHaveBeenLastCalledWith("chat_send", expect.objectContaining({ text: "main, please", cook: "codex-1" }));
  });

  it("sends to a researcher only when the host @-mentions it, and to the Concierge what follows its words", async () => {
    const m = await load();
    app.state.status = new Map([["p", { ...status, agents: [...status.agents, { name: "researcher-1", role: "researcher", state: "idle", active: null }] }]]);
    const now = Date.now();
    m.chat.threads.set("p", [
      { type: "sent", id: "q1", at: now - 2, text: "@researcher-1 look into it", to: "p", label: "researcher-1", cook: "researcher-1", author: { name: "", role: "host" } },
      { type: "reply", id: "q1", at: now - 1, file: "q1.md", seq: null, is_final: true, text: "Which branch did you mean?" },
    ]);
    const recipients = () => call.mock.calls.filter(([c]) => c === "chat_send").map(([, a]) => a!.cook ?? "Concierge");
    const { encodeReply } = await import("../replyLogic");
    await m.sendMessage(p as never, "main");
    await m.sendMessage(p as never, "researcher-1, can you look again?");
    await m.sendMessage(p as never, "main, please", encodeReply({ id: "q1", source: "reply|q1|q1.md", from: "researcher-1", text: "Which branch did you mean?" }));
    expect(recipients()).toEqual(["Concierge", "Concierge", "Concierge"]);
    await m.sendMessage(p as never, "@researcher-1 main");
    expect(recipients().at(-1)).toBe("researcher-1");
    // Naming both reaches both.
    await m.sendMessage(p as never, "@AD why is @researcher-1 answering?");
    expect(recipients().slice(-2)).toEqual(["Concierge", "researcher-1"]);
  });

  it("names the agent a draft will reach before it is sent, as the send then reaches it", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    const { composer } = await import("./composer");
    const wrap = composer(p as never);
    document.body.append(wrap);
    const text = wrap.querySelector<TextBox>(".vc-text")!;
    const to = wrap.querySelector<HTMLElement>(".composer-to")!;
    const draft = (words: string) => {
      text.value = words;
      text.dispatchEvent(new Event("input"));
      return to.hidden ? null : to.textContent;
    };
    // The Concierge, Yoke's default, isn't named.
    expect(draft("")).toBeNull();
    expect(draft("ask Builder how it's going")).toBeNull();
    expect(draft("@AD what's next?")).toBeNull();
    // An agent spoken to by name, or @-mentioned, is; so are several.
    expect(draft("Builder, fix the flaky test")).toBe("Goes to Builder");
    expect(draft("@codex-1 @claude-1 pair on this")).toBe("Goes to Builder and claude-1");
    // A bare @name is refused on send, so it names no one yet.
    expect(draft("@codex-1")).toBeNull();
    expect(draft("@codex-1 ")).toBeNull();
    // Each named draft is sent where the line said.
    for (const words of ["Builder, fix the flaky test", "ask Builder how it's going"]) {
      const named = draft(words);
      await m.sendMessage(p as never, words);
      const sent = call.mock.calls.filter(([c]) => c === "chat_send").at(-1)![1] as { cook?: string };
      expect(sent.cook ?? null).toBe(named ? "codex-1" : null);
    }
    // An answer to the question an agent just asked goes to that agent, and the line says so.
    const now = Date.now();
    m.chat.threads.set("p", [
      { type: "sent", id: "q1", at: now - 2, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1", author: { name: "", role: "host" } },
      { type: "reply", id: "q1", at: now - 1, file: "q1.md", seq: null, is_final: true, text: "Which branch should I use?" },
    ]);
    expect(draft("main")).toBe("Goes to Builder");
    // Help keeps the message, whoever it names.
    expect(draft("@help how do I add an agent?")).toBeNull();
  });

  it("names the agent dictated words will reach as soon as they are in the box, and no one once they are sent", async () => {
    let hear!: (e: VoiceEvent) => void;
    vi.doMock("../voice/backend", async (real) => ({
      ...(await real<typeof import("../voice/backend")>()),
      tauriVoiceBackend: () => ({
        status: async () => ({ available: true, mic: "authorized", settings_link: false, model_ready: true, model_loaded: true, listening: false }),
        prepare: async () => {}, start: async () => "Mic", stop: async () => "", openSettings: async () => {},
        onEvent: async (cb: (e: VoiceEvent) => void) => ((hear = cb), () => {}),
      }),
    }));
    onTestFinished(() => void vi.doUnmock("../voice/backend"));
    const m = await load();
    m.chat.threads.set("p", []);
    const { composer } = await import("./composer");
    document.body.replaceChildren(composer(p as never));
    await vi.waitFor(() => expect(hear).toBeTypeOf("function"));
    const text = document.querySelector<TextBox>(".vc-text")!;
    const to = document.querySelector<HTMLElement>(".composer-to")!;
    hear({ type: "partial", text: "Builder, fix the flaky test" });
    expect(text.value).toBe("Builder, fix the flaky test");
    expect(to.hidden ? null : to.textContent).toBe("Goes to Builder");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    // Before the send has ended, which redraws the box.
    expect(text.value).toBe("");
    expect(to.hidden).toBe(true);
    await vi.waitFor(() => expect(call.mock.calls.filter(([c]) => c === "chat_send").at(-1)?.[1]).toEqual(expect.objectContaining({ cook: "codex-1" })));
  });

  it("lets the line go once the agent's question is too old to catch the draft", async () => {
    vi.useFakeTimers({ now: 1_000_000_000 });
    try {
      const m = await load();
      const { ANSWER_WINDOW_MS } = await import("../thread");
      const now = Date.now();
      m.chat.threads.set("p", [
        { type: "sent", id: "q1", at: now - 2, text: "@codex-1 fix it", to: "p", label: "Builder", cook: "codex-1", author: { name: "", role: "host" } },
        { type: "reply", id: "q1", at: now - 1, file: "q1.md", seq: null, is_final: true, text: "Which branch should I use?" },
      ]);
      const { composer } = await import("./composer");
      const wrap = composer(p as never);
      document.body.append(wrap);
      const text = wrap.querySelector<TextBox>(".vc-text")!;
      const to = wrap.querySelector<HTMLElement>(".composer-to")!;
      text.value = "main";
      text.dispatchEvent(new Event("input"));
      expect(to.hidden ? null : to.textContent).toBe("Goes to Builder");
      // No typing and no redraw: the line still follows the send's choice.
      vi.advanceTimersByTime(ANSWER_WINDOW_MS + 60_000);
      expect(to.hidden).toBe(true);
      // Words that change with nothing said of it: the line still catches up.
      text.value = "Builder, fix it";
      text.dispatchEvent(new Event("input"));
      expect(to.hidden).toBe(false);
      text.value = "";
      vi.advanceTimersByTime(20_000);
      expect(to.hidden).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the agent a bare @name reaches once a task is attached, and the send goes there", async () => {
    const m = await load();
    m.chat.threads.set("p", []);
    const { composer, referTo } = await import("./composer");
    document.body.replaceChildren(composer(p as never));
    const text = document.querySelector<TextBox>(".vc-text")!;
    const to = document.querySelector<HTMLElement>(".composer-to")!;
    text.value = "@codex-1";
    text.dispatchEvent(new Event("input"));
    expect(to.hidden).toBe(true);
    // The task goes after the name, so the agent has something to act on.
    referTo(p as never, "yoke-7k2");
    expect(to.hidden ? null : to.textContent).toBe("Goes to Builder");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(call.mock.calls.filter(([c]) => c === "chat_send").at(-1)?.[1]).toEqual(expect.objectContaining({ cook: "codex-1" }));
    // So does a long paste, which waits beside the box rather than in it.
    text.value = "@codex-1";
    text.dispatchEvent(new Event("input"));
    expect(to.hidden).toBe(true);
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    const long = Array.from({ length: 30 }, (_, i) => `Log line ${i + 1}: the test timed out.`).join("\n");
    Object.defineProperty(paste, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? long : "") } });
    text.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    expect(to.hidden ? null : to.textContent).toBe("Goes to Builder");
  });

  /** Write `draft` (`|` at the caret, or `[` and `]` round the selection) in the box, press `format`
   *  and send it with `typed` put in where the caret then is. */
  const pressAndSend = async (draft: string, format: string, typed = "") => {
    const box = document.querySelector<TextBox>(".composer-wrap .vc-text")!;
    const at = draft.search(/[|[]/);
    const words = draft.replace(/[|[\]]/g, "");
    box.focus();
    box.value = words;
    box.dispatchEvent(new Event("input"));
    box.setSelectionRange(at, draft.includes("|") ? at : draft.indexOf("]") - 1);
    document.querySelector<HTMLButtonElement>(`.vc-format [aria-label="${format}"]`)!.click();
    if (typed) box.setRangeText(typed, box.selectionStart, box.selectionEnd, "end");
    box.dispatchEvent(new Event("input"));
    const now = box.value;
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await new Promise((r) => setTimeout(r, 0));
    const sent = call.mock.calls.filter(([c]) => c === "chat_send").at(-1)?.[1];
    return [now, sent?.text === now.trim() ? sent.cook ?? sent.to : "not sent"];
  };
  const drawBox = async () => {
    const m = await load();
    const { composer } = await import("./composer");
    m.chat.threads.set("p", []);
    document.body.replaceChildren(composer(p as never));
    return m;
  };

  it("keeps who a message goes to when a format is pressed on it", async () => {
    await drawBox();
    for (const [draft, format, now, typed] of [
      ["@codex-1 |", "Code block", "@codex-1\n```\nnpm ci\n```", "npm ci"],
      ["@codex-1 run this:|", "Code block", "@codex-1\n```\nrun this:\n```"],
      ["@codex-1 run [npm ci]", "Code block", "@codex-1\n```\nrun npm ci\n```"],
      ["[@codex-1\nnpm ci\nnpm test]", "Code block", "@codex-1\n```\nnpm ci\nnpm test\n```"],
      ["please ask @codex-1 to run npm ci|", "Code block", "please ask @codex-1\n```\nto run npm ci\n```"],
      ["Builder, run npm ci|", "Code block", "Builder,\n```\nrun npm ci\n```"],
      ["Builder can you run npm ci|", "Code block", "Builder can you\n```\nrun npm ci\n```"],
      ["can you please run npm ci on this branch, Builder?|", "Code block", "can you please run npm ci on this branch, Builder?\n```\nls\n```", "ls"],
      // A format the break falls in is closed ahead of it and goes on after it.
      ["**Builder, run npm ci**|", "Code block", "**Builder,**\n```\n**run npm ci**\n```"],
      ["please ***ask** @codex-1 to ~~run~~ npm ci*|", "Code block", "please ***ask** @codex-1*\n```\n*to ~~run~~ npm ci*\n```"],
      ["~~**Builder, ship it**~~|", "Bulleted list", "~~**Builder,**~~\n- ~~**ship it**~~"],
      // Out of the way of the words that ask, code can let them name someone.
      ["Can you run this, Builder?\nnpm ci|", "Code block", "Can you run this, Builder?\n```\nnpm ci\n```"],
      ["Can you run these, Builder?\n[npm ci\nnpm test]", "Code block", "Can you run these, Builder?\n```\nnpm ci\nnpm test\n```"],
      ["Can you run this, Builder?\n[deploy.sh]", "Code", "Can you run this, Builder?\n`deploy.sh`"],
      ["[npm ci]\nBuilder, can you run this?", "Code block", "```\nnpm ci\n```\nBuilder, can you run this?"],
      // WebKit types a space after a name as one that doesn't break.
      ["@codex-1\u00A0npm ci|", "Code block", "@codex-1\n```\nnpm ci\n```"],
      ["[@codex-1 npm ci]", "Code", "@codex-1 `npm ci`"],
      ["[Builder, npm ci]", "Code", "Builder, `npm ci`"],
      ["[Builder, can you ship it]", "Bold", "**Builder, can you ship it**"],
      ["[Builder], can you ship it", "Italic", "*Builder*, can you ship it"],
      ["Builder, can you ship it|", "Bulleted list", "Builder,\n- can you ship it"],
      ["@codex-1 can you ship it|", "Bulleted list", "- @codex-1 can you ship it"],
    ])
      expect(await pressAndSend(draft, format, typed), `${draft} ${format}`).toEqual([now, "codex-1"]);
    // One that goes to the Concierge takes any format, and one in a format comes out of it.
    expect(await pressAndSend("npm i @types/node|", "Code block")).toEqual(["```\nnpm i @types/node\n```", "p"]);
    expect(await pressAndSend("[@types/node]", "Code")).toEqual(["`@types/node`", "p"]);
    expect(await pressAndSend("```\n@codex-1 npm ci|\n```", "Code block")).toEqual(["@codex-1 npm ci", "codex-1"]);
  });

  it("puts a whole command in code where the words then ask another agent than the one being answered", async () => {
    const m = await drawBox();
    const asked = (cook: string) => {
      m.chat.threads.set("p", [
        { type: "sent", id: "q1", at: Date.now() - 2000, text: `@${cook} fix it`, to: "p", label: cook, cook },
        { type: "reply", id: "q1", at: Date.now() - 1000, file: "q1.md", seq: null, is_final: true, text: "Which branch?" },
      ] as never);
    };
    asked("claude-1");
    expect(m.draftRecipients(p as never, "main")).toEqual(["claude-1"]);
    expect(await pressAndSend("Can you run this, Builder?\nnpm ci|", "Code block")).toEqual(["Can you run this, Builder?\n```\nnpm ci\n```", "codex-1"]);
    asked("claude-1");
    expect((await pressAndSend("Can you run this, Builder?\n[deploy.sh]", "Code"))[0]).toBe("Can you run this, Builder?\n`deploy.sh`");
    asked("claude-1");
    expect((await pressAndSend("Builder, run npm ci|", "Code block"))[0]).toBe("Builder,\n```\nrun npm ci\n```");
    // Named in the words, the one being answered is kept as any other is.
    for (const [cook, draft, format, now] of [
      ["claude-1", "@codex-1 fix the tests\n@claude-1 run npm ci|", "Code block", "@codex-1 fix the tests\n@claude-1\n```\nrun npm ci\n```"],
      ["claude-1", "[@claude-1 and] @codex-1 run npm ci", "Code", "@claude-1 `and` @codex-1 run npm ci"],
      ["claude-1", "@claude-1 run npm ci|", "Code block", "@claude-1\n```\nrun npm ci\n```"],
      ["claude-1", "ask @claude-1 to run npm ci|", "Code block", "ask @claude-1\n```\nto run npm ci\n```"],
      ["codex-1", "Builder, run npm ci|", "Code block", "Builder,\n```\nrun npm ci\n```"],
    ]) {
      asked(cook);
      expect((await pressAndSend(draft, format))[0], draft).toBe(now);
    }
  });

  it("leaves a name that has to come first ahead of a list", async () => {
    const m = await drawBox();
    m.chat.bots = { aliases: { ada: "cht_a" }, plow_home: null };
    for (const [draft, now] of [
      ["@ada can you look|", "@ada\n1. can you look"],
      ["[@ada look at\nthe build\nthe docs]", "@ada\n1. look at\n2. the build\n3. the docs"],
      ["@help can you look|", "@help\n1. can you look"],
      ["@help. ask @codex-1 to look|", "@help.\n1. ask @codex-1 to look"],
    ])
      expect((await pressAndSend(draft, "Numbered list"))[0]).toBe(now);
    expect(call.mock.calls.filter(([c]) => c === "bot_send").map(([, a]) => a)).toEqual([
      { alias: "ada", text: "1. can you look" },
      { alias: "ada", text: "1. look at\n2. the build\n3. the docs" },
    ]);
    Object.assign(app.state, { role: "guest", joined: [{ name: "Sam", member: "guest", room: "p", access: "collaborator", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
    await drawBox();
    expect((await pressAndSend("@codex-1 can you look|", "Bulleted list"))[0]).toBe("@codex-1\n- can you look");
    expect((await pressAndSend("@codex-1 |", "Bulleted list", "look"))[0]).toBe("@codex-1\n- look");
  });

  it("names the agent an invited person's draft will reach, and no one for a bare @name", async () => {
    Object.assign(app.state, { role: "guest", joined: [{ name: "Sam", member: "guest", room: "p", access: "collaborator", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
    const m = await load();
    m.chat.threads.set("p", []);
    const { draftRecipients } = m;
    expect(draftRecipients(p as never, "@codex-1 fix the flaky test")).toEqual(["Builder"]);
    expect(draftRecipients(p as never, "@codex-1")).toEqual([]);
    expect(draftRecipients(p as never, "what's next?")).toEqual([]);
  });

  it("sends a message to the agent whose given name it uses, as the draft marks it", async () => {
    const m = await load();
    const { agents } = await import("../agents");
    agents.aliases = { p: { "codex-1": "claude-1 Helper", "claude-1": "Help Desk" } };
    m.chat.threads.set("p", []);
    const { composer } = await import("./composer");
    const wrap = composer(p as never);
    document.body.append(wrap);
    const text = wrap.querySelector<TextBox>(".vc-text")!;
    for (const [words, name, cook] of [
      ["@claude-1 Helper can you look?", "@claude-1 Helper", "codex-1"],
      ["@Help Desk can you look?", "@Help Desk", "claude-1"],
      ["@claude-1 can you look?", "@claude-1", "claude-1"],
    ]) {
      text.value = words;
      text.dispatchEvent(new Event("input"));
      expect([...text.querySelectorAll(".agent-mention")].map((x) => x.textContent)).toEqual([name]);
      expect(await m.sendMessage(p as never, words)).toBe(true);
      expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: words, cook });
    }
    // Its name alone says nothing.
    expect(await m.sendMessage(p as never, "@claude-1 Helper")).toBe(false);
    expect(m.chat.sendError.get("p")).toBe("Say something after @codex-1.");
    // Steering types only the words after the name.
    await m.steerMessage(p as never, "@claude-1 Helper use the v2 API");
    expect(call).toHaveBeenLastCalledWith("chat_send", expect.objectContaining({ steer: true, cook: "codex-1", text: "use the v2 API" }));
  });

  it("sends an invited person's message to the agent whose given name it starts with", async () => {
    Object.assign(app.state, { role: "guest", joined: [{ name: "Sam", member: "guest", room: "p", access: "collaborator", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
    const m = await load();
    const { agents } = await import("../agents");
    agents.aliases = { p: { "codex-1": "claude-1 Helper" } };
    m.chat.threads.set("p", []);
    expect(m.draftRecipients(p as never, "@claude-1 Helper can you look?")).toEqual(["claude-1 Helper"]);
    expect(m.draftRecipients(p as never, "@claude-1 can you look?")).toEqual(["claude-1"]);
  });

  it("never steers an agent here with a name another project's agent has, and marks and sends to that one", async () => {
    const m = await load();
    const { agents } = await import("../agents");
    agents.aliases = { q: { far: "codex-1 Lead" } };
    const q = { id: "q", name: "Other", folder: "/q", kitchen: { host: "local", name: "other" }, chief: "OT" };
    app.state.projects.push(q);
    onTestFinished(() => void app.state.projects.splice(1));
    app.state.status.set("q", { kitchen_id: "k2", agents: [{ name: "far", role: "eng", state: "busy", active: "t1" }] });
    m.chat.threads.set("p", []);
    expect(m.draftRecipients(p as never, "@codex-1 Lead pause")).toEqual(["codex-1 Lead"]);
    for (const words of ["@codex-1 Lead pause", "@far pause"]) {
      expect(await m.steerMessage(p as never, words), words).toBe(false);
      expect(m.chat.sendError.get("p")).toBe("Steer goes to one of this project's agents: start the message with its @name.");
    }
    expect(call).not.toHaveBeenCalledWith("chat_send", expect.anything());
    expect(await m.steerMessage(p as never, "@codex-1 pause")).toBe(true);
    expect(call).toHaveBeenLastCalledWith("chat_send", expect.objectContaining({ steer: true, cook: "codex-1", text: "pause" }));
    await m.sendMessage(p as never, "@codex-1 Lead pause");
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "q", text: "@codex-1 Lead pause", cook: "far" });
  });

  it("sends a name two agents share to the Concierge, not to the one that just asked", async () => {
    const m = await load();
    const { agents } = await import("../agents");
    agents.aliases = { p: { "codex-1": "Ash", "claude-1": "Ash" } };
    const now = Date.now();
    m.chat.threads.set("p", [
      { type: "sent", id: "q1", at: now - 2, text: "@codex-1 fix it", to: "p", label: "Ash", cook: "codex-1", author: { name: "", role: "host" } },
      { type: "reply", id: "q1", at: now - 1, file: "q1.md", seq: null, is_final: true, text: "Ready?" },
    ]);
    // A plain answer goes to the one that asked.
    expect(m.draftRecipients(p as never, "yes")).toEqual(["Ash"]);
    expect(m.draftRecipients(p as never, "@Ash check this")).toEqual([]);
    await m.sendMessage(p as never, "@Ash check this");
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "@Ash check this" });
    // A chosen Reply says which.
    const { encodeReply } = await import("../replyLogic");
    await m.sendMessage(p as never, "@Ash check this", encodeReply({ id: "q1", source: "reply|q1|q1.md", from: "Ash", text: "Ready?" }));
    expect(call).toHaveBeenLastCalledWith("chat_send", expect.objectContaining({ cook: "codex-1" }));
  });

  it("guesses neither of two agents that share a name in a channel without the Concierge", async () => {
    const m = await load();
    const { agents } = await import("../agents");
    agents.aliases = { p: { "codex-1": "Ash", "claude-1": "Ash" } };
    m.chat.threads.set("p", []);
    const panel = await import("./channelsPanel");
    vi.spyOn(panel, "limitedChannel").mockReturnValue({ name: "Two", agents: ["codex-1", "claude-1"] });
    onTestFinished(() => void vi.restoreAllMocks());
    expect(m.draftRecipients(p as never, "check this")).toEqual(["Ash"]);
    expect(m.draftRecipients(p as never, "@Ash check this")).toEqual([]);
    Object.assign(app.state, { role: "guest", joined: [{ name: "Sam", member: "guest", room: "p", access: "collaborator", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [] }] });
    expect(m.draftRecipients(p as never, "check this")).toEqual(["Ash"]);
    expect(m.draftRecipients(p as never, "@Ash check this")).toEqual([]);
  });
});
