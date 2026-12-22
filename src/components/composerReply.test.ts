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
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("reply drafts in the composer", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
  });
  it("keeps the reply, the task it is about and what is attached across a reload", async () => {
    const before = await import("./composer");
    const carry = await import("../carry");
    const draw1 = () => document.body.replaceChildren(before.composer(p as never));
    app.render.mockImplementation(draw1);
    draw1();
    const ref = { id: "original-123", source: "message|original-123", from: "Host", text: "Which release?" };
    before.replyTo(p as never, ref);
    before.referTo(p as never, "yoke-9");
    open.mockResolvedValue(["/Users/me/shot.png"]);
    document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
    await flush();
    const box = document.querySelector<TextBox>(".vc-text")!;
    box.value = "The next release.";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    const carried = await carry.gather();
    // The reload: a new window, whose modules start empty.
    vi.resetModules();
    document.body.replaceChildren();
    const after = await import("./composer");
    (await import("../carry")).restore(carried);
    const { decodeReply } = await import("../replyLogic");
    const draw2 = () => document.body.replaceChildren(after.composer(p as never));
    app.render.mockImplementation(draw2);
    draw2();
    await flush();
    expect(document.querySelector<TextBox>(".vc-text")!.value).toBe("The next release.");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    const sent = call.mock.calls.find(([cmd]) => cmd === "chat_send")?.[1];
    expect(sent?.text).toBe("re: yoke-9 The next release.\n\nAttached:\n- /Users/me/shot.png");
    expect(decodeReply(sent?.context as string)).toEqual(ref);
  });

  it("hands over what a redraw drops while the words being said are finished", async () => {
    const { composer, referTo, dropComposers } = await import("./composer");
    const { gather } = await import("../carry");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    referTo(p as never, "yoke-9");
    const going = gather();
    // The relist, without the closed project, and its redraw run while the hand-off waits.
    app.state.projects = [];
    dropComposers(new Set());
    try {
      expect((await going).filter((c) => c.key === "p#ref").map((c) => c.text)).toEqual(["yoke-9"]);
    } finally {
      app.state.projects = [p];
    }
  });

  it("doesn't bring back what was cleared in a project still listed while the words are finished", async () => {
    const { composer, referTo, dropComposers } = await import("./composer");
    const { gather } = await import("../carry");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    referTo(p as never, "yoke-9");
    const going = gather();
    // Cleared meanwhile, as a send does; the project is still listed.
    dropComposers(new Set());
    expect((await going).filter((c) => c.key === "p#ref")).toEqual([]);
  });

  it("hands over what was added while the words being said are finished, too", async () => {
    const { composer, referTo } = await import("./composer");
    const { gather } = await import("../carry");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const going = gather();
    referTo(p as never, "yoke-12");
    expect((await going).filter((c) => c.key === "p#ref").map((c) => c.text)).toEqual(["yoke-12"]);
  });

  it("shows a task and reply a reload brought back at once, in a composer already drawn", async () => {
    const { composer } = await import("./composer");
    const { restore } = await import("../carry");
    const draw = () => document.body.replaceChildren(composer(p as never));
    draw();
    app.render.mockImplementation(() => {});
    restore([{ project: "p", place: "composer", key: "p#ref", text: "yoke-9" }]);
    expect(document.querySelector(".vc-box")?.textContent).toContain("yoke-9");
  });

  it("shows RE and a message pill, sends the quote as persisted context, then clears it", async () => {
    const { composer, replyTo, hasComposerDrafts } = await import("./composer");
    const { decodeReply } = await import("../replyLogic");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    const ref = { id: "original-123", source: "message|original-123", from: "Host", text: "Which release?" };
    replyTo(p as never, ref);
    expect(document.querySelector(".reply-quote")?.textContent).toContain("RE: ");
    expect(document.querySelector(".reply-quote .msg-pill")).not.toBeNull();
    expect(hasComposerDrafts()).toBe(true);
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "The next release.";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    const sent = call.mock.calls.find(([cmd]) => cmd === "chat_send")?.[1];
    expect(sent?.text).toBe("The next release.");
    expect(decodeReply(sent?.context as string)).toEqual(ref);
    expect(document.querySelector(".reply-quote")).toBeNull();
  });
  it("keeps the reply draft and explains the recipient restriction when addressed to a Plow bot", async () => {
    const { composer, replyTo } = await import("./composer");
    const { chat } = await import("../chat");
    chat.bots = { aliases: { grok: "cht_mock" }, plow_home: null };
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    replyTo(p as never, { id: "source", source: "message|source", from: "Host", text: "Original" });
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "@grok Answer this";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(document.querySelector(".ref-slot .reply-quote")?.textContent).toContain("Original");
    expect(document.body.textContent).toContain("Remove the quote to message a Plow bot");
    expect(text.value).toBe("@grok Answer this");
    expect(call.mock.calls.some(([cmd]) => cmd === "chat_send")).toBe(false);
  });
  it("does not silently discard a quote when opening Help", async () => {
    const { composer, replyTo } = await import("./composer");
    const draw = () => document.body.replaceChildren(composer(p as never));
    app.render.mockImplementation(draw);
    draw();
    replyTo(p as never, { id: "source", source: "message|source", from: "Host", text: "Original" });
    const text = document.querySelector<TextBox>(".vc-text")!;
    text.value = "@help";
    text.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(document.querySelector(".ref-slot .reply-quote")?.textContent).toContain("Original");
    expect(document.body.textContent).toContain("Remove the quote to open Help");
    expect(text.value).toBe("@help");
  });
});

describe("a Viewer's composer", () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.replaceChildren();
  });
  it("is greyed with nothing to type or send, and comes back when the role allows typing", async () => {
    const { composer } = await import("./composer");
    const s = app.state as Record<string, unknown>;
    try {
      s.role = "guest";
      s.joined = { access: "viewer" };
      document.body.replaceChildren(composer(p as never));
      const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(box.disabled).toBe(true);
      expect(box.placeholder).toBe("You can view only");
      expect(document.querySelectorAll("textarea").length).toBe(1);
      expect([...document.querySelectorAll("button")].some((b) => /send/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))).toBe(false);
      s.joined = { access: "collaborator" };
      document.body.replaceChildren(composer(p as never));
      expect(document.querySelector<TextBox>(".vc-text")!.disabled).toBe(false);
    } finally {
      s.role = "host";
      delete s.joined;
    }
  });
});
