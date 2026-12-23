// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const app = {
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> =>
    cmd === "chat_send" ? { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" } : null,
  ),
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" }, view: "board" },
};
vi.mock("../app", () => app);
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

async function load() {
  const { chat } = await import("../chat");
  chat.threads.set("p", []);
  const { chatView } = await import("./chatView");
  const { referTo } = await import("./composer");
  // Showing the chat draws it, as main.ts does.
  app.setView.mockImplementation(() => void document.body.replaceChildren(chatView(p as never)));
  const box = () => document.querySelector<TextBox>(".composer-wrap .vc-text")!;
  /** The task the message is about, as its pill over the words shows it. */
  const pill = () => document.querySelector(".composer-wrap .vc-box .ref-chip .bead-pill")?.textContent ?? null;
  return { chatView, referTo, box, pill };
}

describe("writing about a task from its card", () => {
  beforeEach(() => {
    vi.resetModules();
    app.setView.mockReset();
    store.clear();
    document.body.replaceChildren();
  });

  it("shows the task as a pill over the draft, not as words in it, with the caret at the start of the words", async () => {
    const m = await load();
    document.body.replaceChildren(m.chatView(p as never));
    m.box().value = "half a thought";
    // The board is shown now: the composer is off the page but keeps its words.
    document.body.replaceChildren();
    m.referTo(p as never, "yoke-96ij.5");
    expect(app.setView).toHaveBeenCalledWith("chat");
    expect(m.box().value).toBe("half a thought");
    expect(m.pill()).toBe("yoke-96ij.5");
    expect(document.activeElement).toBe(m.box());
    expect(m.box().selectionStart).toBe(0);
    expect(m.box().selectionEnd).toBe(0);
    m.referTo(p as never, "yoke-96ij.5");
    expect(m.box().value).toBe("half a thought");
    expect(document.querySelectorAll(".composer-wrap .ref-chip")).toHaveLength(1);
  });

  it("sends 're: <id> ' ahead of the words, then the pill is gone", async () => {
    const m = await load();
    m.referTo(p as never, "yoke-1v8");
    m.box().value = "can this land today?";
    m.box().dispatchEvent(new Event("input"));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ id: "p", text: "re: yoke-1v8 can this land today?" }));
    expect(m.pill()).toBeNull();
  });

  it("sends a quote on the line after the task, so it draws as a quote", async () => {
    const m = await load();
    const { markdown } = await import("./markdownView");
    m.referTo(p as never, "yoke-1v8");
    m.box().value = "> quoted";
    m.box().dispatchEvent(new Event("input"));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    const { text } = app.call.mock.calls.filter(([cmd]) => cmd === "chat_send").at(-1)![1] as { text: string };
    expect(text).toBe("re: yoke-1v8\n> quoted");
    expect(markdown(text).map((el) => [el.tagName, el.textContent])).toEqual([["P", "re: yoke-1v8"], ["BLOCKQUOTE", "quoted"]]);
  });

  it("a task picked while the message is on its way stays for the next one; a failed send keeps the pill", async () => {
    const m = await load();
    let arrive: (v: unknown) => void = () => {};
    app.call.mockImplementationOnce(() => new Promise((r) => (arrive = r)));
    m.referTo(p as never, "yoke-1v8");
    m.box().value = "first";
    m.box().dispatchEvent(new Event("input"));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    m.referTo(p as never, "yoke-96ij.5");
    arrive({ type: "sent", id: "m1", at: Date.now(), text: "re: yoke-1v8 first", to: "p", label: "AD" });
    await flush();
    expect(m.pill()).toBe("yoke-96ij.5");
    app.call.mockImplementationOnce(async () => {
      throw { kind: "send", message: "offline" };
    });
    m.box().value = "second";
    m.box().dispatchEvent(new Event("input"));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    const sent = app.call.mock.calls.filter(([cmd]) => cmd === "chat_send").at(-1);
    expect(sent).toEqual(["chat_send", expect.objectContaining({ text: "re: yoke-96ij.5 second" })]);
    expect(m.pill()).toBe("yoke-96ij.5");
  });

  it("is forgotten with its project", async () => {
    const m = await load();
    document.body.replaceChildren(m.chatView(p as never));
    m.referTo(p as never, "yoke-1v8");
    const { dropComposers } = await import("./composer");
    dropComposers(new Set());
    document.body.replaceChildren(m.chatView(p as never));
    expect(m.pill()).toBeNull();
  });

  it("the pill's × or Backspace at the start of the words takes it away; the words stay", async () => {
    const m = await load();
    m.referTo(p as never, "yoke-1v8");
    document.querySelector<HTMLButtonElement>(".ref-chip .attach-x")!.click();
    expect(m.pill()).toBeNull();
    m.referTo(p as never, "yoke-1v8");
    m.box().value = "words";
    m.box().setSelectionRange(0, 0);
    m.box().dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    expect(m.pill()).toBeNull();
    expect(m.box().value).toBe("words");
  });

  it("aims the caret once the composer has moved over from another project, replacing an earlier reference", async () => {
    const q = { ...p, id: "q", name: "Site" };
    app.state.projects = [p, q] as never;
    try {
      const m = await load();
      // The board's poll has listed the project's tasks.
      (await import("../chat")).chat.beadIds.set("p", new Set(["yoke-1v8", "yoke-96ij.5"]));
      document.body.replaceChildren(m.chatView(q as never));
      m.box().value = "for the site";
      document.body.replaceChildren();
      m.referTo(p as never, "yoke-1v8");
      m.referTo(p as never, "yoke-96ij.5");
      await vi.waitFor(() => expect(m.pill()).toBe("yoke-96ij.5"));
      expect(m.box().value).toBe("");
      await vi.waitFor(() => expect(document.activeElement).toBe(m.box()));
      expect(m.box().disabled).toBe(false);
      expect(m.box().selectionStart).toBe(0);
    } finally {
      app.state.projects = [p];
    }
  });

  it("aims the caret only once: a later switch back to the project leaves focus alone", async () => {
    const q = { ...p, id: "q", name: "Site" };
    app.state.projects = [p, q] as never;
    try {
      const m = await load();
      document.body.replaceChildren(m.chatView(q as never));
      // The click lands while the chat isn't drawn (another view kept the screen).
      app.setView.mockImplementationOnce(() => void document.body.replaceChildren());
      m.referTo(p as never, "yoke-1v8");
      // Later, and for another reason, the composer moves to that project while a field has focus.
      const rename = document.createElement("input");
      document.body.replaceChildren(m.chatView(p as never), rename);
      rename.focus();
      await vi.waitFor(() => expect(m.pill()).toBe("yoke-1v8"));
      await vi.waitFor(() => expect(m.box().disabled).toBe(false));
      expect(document.activeElement).toBe(rename);
    } finally {
      app.state.projects = [p];
    }
  });

  it("a typed 're: <task> ' at the start gives way to the pill only when it names one of the project's tasks", async () => {
    const { chat } = await import("../chat");
    const m = await load();
    chat.beadIds.set("p", new Set(["my-proj-ab12"]));
    m.referTo(p as never, "my-proj-ab12");
    m.box().value = "re: my-proj-ab12 check this";
    m.referTo(p as never, "yoke-1v8");
    expect(m.box().value).toBe("check this");
    expect(m.pill()).toBe("yoke-1v8");
    m.box().value = "re: foo-bar is what I meant";
    m.referTo(p as never, "yoke-1v8");
    expect(m.box().value).toBe("re: foo-bar is what I meant");
  });

  it("starts the project's draft when the chat hasn't been drawn yet", async () => {
    const m = await load();
    m.referTo(p as never, "yoke-1v8");
    expect(m.pill()).toBe("yoke-1v8");
    expect(m.box().value).toBe("");
    expect(document.activeElement).toBe(m.box());
  });
});

describe("replying with words chosen from a message", () => {
  beforeEach(() => {
    vi.resetModules();
    app.setView.mockReset();
    store.clear();
    document.body.replaceChildren();
  });

  it("quotes them after the draft, then leaves an empty line with the caret on it", async () => {
    const m = await load();
    const { replyQuoting, quoteLines } = await import("./composer");
    expect(quoteLines("  first line\n\nsecond line  \n")).toBe("> first line\n>\n> second line");
    document.body.replaceChildren(m.chatView(p as never));
    m.box().value = "half a thought  ";
    replyQuoting(p as never, "Ship it on Friday?\nOr wait for QA.");
    expect(app.setView).toHaveBeenCalledWith("chat");
    const want = "half a thought\n\n> Ship it on Friday?\n> Or wait for QA.\n\n";
    expect(m.box().value).toBe(want);
    expect(document.activeElement).toBe(m.box());
    expect([m.box().selectionStart, m.box().selectionEnd]).toEqual([want.length, want.length]);
    m.box().value = "";
    replyQuoting(p as never, "Only this");
    expect(m.box().value).toBe("> Only this\n\n");
  });
});
