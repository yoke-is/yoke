// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
  if (cmd === "chat_attach") return { path: a!.path, name: String(a!.path).split("/").pop(), thumb: "data:image/png;base64,AAAA" };
  if (cmd === "screenshot_access") return "granted";
  if (cmd === "screenshot_take") throw { kind: "failed", message: "no screen" };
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
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
const open = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const plain = call.getMockImplementation()!;

describe("@-mentions in the composer", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
    app.state.status.set("p", { agents: [{ name: "improver", role: "eng" }, { name: "reviewer18", role: "eng" }] });
  });
  it("shows a picked agent as the pill the sent message shows, while the draft is still being written", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "@impro";
    text.selectionStart = text.selectionEnd = text.value.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect([...document.querySelectorAll(".mentions li b")].map((b) => b.textContent)).toContain("@improver");
    text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(text.value).toBe("@improver ");
    const marks = () => [...document.querySelectorAll(".vc-ghost-draft .vc-mark")].map((m) => m.textContent);
    expect(marks()).toEqual(["@improver"]);
    text.value = "@improver ask @reviewer18 and @nobody";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect(marks()).toEqual(["@improver", "@reviewer18"]);
    expect(document.querySelector(".vc-ghost-draft")!.textContent).toBe(text.value);
  });
  it("offers an Owner's own agent with whose it is: anywhere to the host, only at the start to a guest, never while it waits to join", async () => {
    const own = (name: string, waiting?: boolean) => ({ member: "m-dana", owner: "Dana", name, runtime: "codex", waiting });
    const offered = async (role: "host" | "guest", words: string) => {
      const { composer } = await import("./composer");
      // The host's list comes with the project's room, the guest's with its agents.
      const { hostOwnerAgents } = await import("../room");
      const state = app.state as unknown as Record<string, unknown>;
      state.role = role;
      state.joined = role === "guest" ? { room: "p", member: "m-kim", name: "Kim", access: "collaborator" } : undefined;
      app.state.status.set("p", { agents: [], owner_agents: [own("finch"), own("finley", true)] });
      state.relayUp = true;
      call.mockImplementation(async (cmd) => (cmd === "room_view" ? { members: [], links: [], held: [], owner_agents: [own("finch"), own("finley", true)] } : null));
      if (role === "host") await vi.waitFor(() => expect(hostOwnerAgents(p as never)).toHaveLength(2));
      document.body.replaceChildren(composer(p as never));
      const text = document.querySelector<TextBox>(".vc-text")!;
      text.value = words;
      text.selectionStart = text.selectionEnd = words.length;
      text.dispatchEvent(new Event("input", { bubbles: true }));
      return [...document.querySelectorAll(".mentions li")].map((li) => li.textContent);
    };
    try {
      expect(await offered("host", "@fin")).toEqual(["@finch Dana's agent"]);
      expect(await offered("host", "ask @fin")).toEqual(["@finch Dana's agent"]);
      expect(await offered("guest", "@fin")).toEqual(["@finch Dana's agent"]);
      expect(await offered("guest", "ask @fin")).toEqual([]);
      // Help keeps its name in a guest's window too.
      const { knownMentions } = await import("./chatView");
      app.state.status.set("p", { agents: [], owner_agents: [own("help")] });
      expect(knownMentions(p as never).filter((m) => m.handle.startsWith("help")).map((m) => m.handle)).toEqual(["help-dana"]);
    } finally {
      Object.assign(app.state, { role: "host", joined: undefined, relayUp: undefined });
      call.mockImplementation(plain);
    }
  });
  it("takes a whole pill away with one Backspace, and sends the words as typed", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    const type = (value: string, caret = value.length) => {
      text.value = value;
      text.selectionStart = text.selectionEnd = caret;
      text.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const backspace = () => text.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    const marks = () => [...document.querySelectorAll(".vc-ghost-draft .vc-mark")].map((m) => m.textContent);
    // Right after the pill, or with the caret inside it: the whole name goes.
    type("ask @improver now", "ask @improver".length);
    backspace();
    expect(text.value).toBe("ask  now");
    expect(text.selectionStart).toBe(4);
    expect(marks()).toEqual([]);
    type("@reviewer18 hi", 3);
    backspace();
    expect(text.value).toBe(" hi");
    // With a modifier (Cmd deletes the line), Backspace is the box's own.
    type("ask @improver", "ask @improver".length);
    expect(text.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", metaKey: true, bubbles: true, cancelable: true }))).toBe(true);
    expect(text.value).toBe("ask @improver");
    // Elsewhere Backspace is the box's own, one character at a time.
    type("@improver hi", "@improver hi".length);
    expect(backspace()).toBe(true);
    expect(text.value).toBe("@improver hi");
    type("@improver please look");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(call.mock.calls.find(([cmd]) => cmd === "chat_send")?.[1]?.text).toBe("@improver please look");
  });
  it("shows code between backticks as code while it's written, leaves a name inside it plain, and sends the words as typed", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "@improver run `npm test -- @reviewer18` please";
    text.selectionStart = text.selectionEnd = text.value.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    const draft = document.querySelector(".vc-ghost-draft")!;
    expect([...draft.querySelectorAll(".vc-code")].map((c) => c.textContent)).toEqual(["`npm test -- @reviewer18`"]);
    expect([...draft.querySelectorAll(".vc-mark")].map((m) => m.textContent)).toEqual(["@improver"]);
    expect(draft.textContent).toBe(text.value);
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(call.mock.calls.find(([cmd]) => cmd === "chat_send")?.[1]?.text).toBe("@improver run `npm test -- @reviewer18` please");
  });
  it("draws > lines as one quote in the box, with the words above and below it plain, and sends them as typed", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "Hello world.\n> I can't approve `held` messages\n> for you.\nAssuming it's fixed.";
    text.selectionStart = text.selectionEnd = text.value.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    for (const where of [text, document.querySelector(".vc-ghost-draft")!]) {
      const quotes = [...where.querySelectorAll(".vc-quote")];
      expect(quotes.map((q) => q.textContent)).toEqual(["> I can't approve `held` messages\n> for you."]);
      expect([...quotes[0].querySelectorAll(".vc-quote-mark")].map((m) => m.textContent)).toEqual(["> ", "> "]);
      expect(quotes[0].querySelector(".vc-code")?.textContent).toBe("`held`");
      expect(where.textContent).toBe(text.value);
    }
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(call.mock.calls.find(([cmd]) => cmd === "chat_send")?.[1]?.text).toBe("Hello world.\n> I can't approve `held` messages\n> for you.\nAssuming it's fixed.");
  });
  it("leaves a name in a quote plain, since it asks no one, and draws one below the quote as a pill", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "> @improver said so\n@improver ok";
    text.selectionStart = text.selectionEnd = text.value.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    const quote = text.querySelector(".vc-quote")!;
    expect(quote.textContent).toBe("> @improver said so");
    expect(quote.querySelectorAll(".vc-mark")).toHaveLength(0);
    expect([...text.querySelectorAll(".vc-mark")].map((m) => m.textContent)).toEqual(["@improver"]);
    expect(text.textContent).toBe(text.value);
  });
  it("keeps an agent's pill drawn as one below a quote", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "> quoted words\n@improver take this";
    text.selectionStart = text.selectionEnd = text.value.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect(text.querySelector(".vc-quote")?.textContent).toBe("> quoted words");
    expect([...text.querySelectorAll(".vc-mark.agent-mention")].map((m) => m.textContent)).toEqual(["@improver"]);
    expect(text.textContent).toBe(text.value);
  });
  it("quotes words chosen from a message below what's written, as a quote with room to write under it", async () => {
    const { composer, replyQuoting } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "Hello world.";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    replyQuoting(p as never, "Once you install 0.1.28,\nnew ones won't be held.");
    expect(text.value).toBe("Hello world.\n\n> Once you install 0.1.28,\n> new ones won't be held.\n\n");
    expect(text.selectionStart).toBe(text.value.length);
    expect([...text.querySelectorAll(".vc-quote")].map((q) => q.textContent)).toEqual(["> Once you install 0.1.28,\n> new ones won't be held."]);
  });
  it("still takes a whole pill away with one Backspace when code sits beside it", async () => {
    const { composer } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "`ls` @improver";
    text.selectionStart = text.selectionEnd = text.value.length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect([...document.querySelectorAll(".vc-ghost-draft .vc-mark")].map((m) => m.textContent)).toEqual(["@improver"]);
    text.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    expect(text.value).toBe("`ls` ");
    // Inside code, Backspace is the box's own.
    text.value = "`@improver`";
    text.selectionStart = text.selectionEnd = "`@improver".length;
    text.dispatchEvent(new Event("input", { bubbles: true }));
    expect(text.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }))).toBe(true);
    expect(text.value).toBe("`@improver`");
  });
});
