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
  it("leaves focus on a button above the box through a redraw, and never gives it to another quote's", async () => {
    const [{ referTo, composer }, { chooseReply }, { chat }, { keepingFocus }] = await Promise.all([import("./composer"), import("../replyDrafts"), import("../chat"), import("../dom")]);
    const draw = (words?: string) => {
      if (words !== undefined) chat.threads.set("p", words ? [{ type: "sent", id: "m1", at: 1, text: words, to: "p", label: "AD" }] : []);
      keepingFocus(() => document.body.replaceChildren(composer(p as never)));
    };
    const at = (button: string) => document.querySelector<HTMLButtonElement>(`.ref-slot ${button}`)!;
    const ref = { id: "m1", source: "message|m1", from: "Host", text: "Which release?" };
    chooseReply("p", ref);
    referTo(p as never, "yk-1");
    for (const button of [".msg-pill", ".attach-x", ".reply-cancel"]) {
      draw("Which release?");
      const was = at(button);
      was.focus();
      draw();
      // The same button, so a Space held down across the redraw still presses it.
      if (button !== ".attach-x") expect(at(button)).toBe(was);
      draw("Which release, then?");
      expect(at(button)).not.toBe(was);
      expect(document.activeElement).toBe(at(button));
    }
    draw("");
    expect([at(".msg-pill").disabled, document.activeElement === at(".reply-cancel")]).toEqual([true, true]);
    for (const other of [{ image: 1 }, { id: "m2", source: "message|m2" }]) {
      chooseReply("p", { ...ref, ...other });
      draw();
      expect(document.activeElement).toBe(document.body);
      at(".reply-cancel").focus();
    }
    // A pull request's pill fills in after it is drawn: the quote stays all the same, and the pill is read again.
    (await import("../stopSignal")).observeStop(false);
    let state = "open";
    call.mockImplementation(async (cmd) => (cmd === "pull_request" ? { repo: "team/app", url: "", state } : null));
    chooseReply("p", ref);
    draw("See https://github.com/team/app/pull/7");
    const [cancel, pill] = [at(".reply-cancel"), at(".pr-pill")];
    await vi.waitFor(() => expect(pill.dataset.state).toBe("open"));
    state = "merged";
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    draw();
    expect(at(".reply-cancel")).toBe(cancel);
    await vi.waitFor(() => expect(pill.dataset.state).toBe("merged"));
    vi.restoreAllMocks();
    cancel.click();
    expect(at(".reply-quote")).toBeNull();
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
      s.joined = [{ room: p.id, name: "Sam", access: "viewer" }];
      document.body.replaceChildren(composer(p as never));
      const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(box.disabled).toBe(true);
      expect(box.placeholder).toBe("You can view only");
      expect(document.querySelectorAll("textarea").length).toBe(1);
      expect([...document.querySelectorAll("button")].some((b) => /send/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""))).toBe(false);
      s.joined = [{ room: p.id, name: "Sam", access: "collaborator" }];
      document.body.replaceChildren(composer(p as never));
      expect(document.querySelector<TextBox>(".vc-text")!.disabled).toBe(false);
    } finally {
      s.role = "host";
      delete s.joined;
    }
  });
});

describe("the composer of someone a shared project no longer lets in", () => {
  const joined = { room: p.id, name: "Sam", access: "collaborator", admitted: true, connected: true, host_online: true, host: { name: "Dan" } };
  const own = { ...p, id: "own", name: "Mine" };
  beforeEach(() => {
    vi.resetModules();
    document.body.replaceChildren();
  });
  it.each([
    ["removed", { removed: true }, "Dan removed you from this project"],
    ["out of the organization", { removed: true, left_org: true }, "This project no longer lets your Yoke account in"],
    ["no longer shared", { removed: true, deleted: true }, "Dan stopped sharing this project"],
    ["deleted on the server", { deleted: true, server: {} }, "This project was deleted"],
    ["removed, as a Viewer", { removed: true, access: "viewer" }, "Dan removed you from this project"],
    ["removed, before the owner's name is known", { removed: true, host: undefined }, "The owner removed you from this project"],
  ])("is greyed and says why: %s", async (_, over, why) => {
    const { composer } = await import("./composer");
    const s = app.state as Record<string, unknown>;
    try {
      for (const role of ["guest", "host"]) {
        s.role = role;
        s.joined = [{ ...joined, ...over }];
        // In a thread too.
        for (const place of ["", "m1"]) {
          document.body.replaceChildren(composer(p as never, place));
          const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
          expect([box.disabled, box.placeholder, box.getAttribute("aria-label")]).toEqual([true, why, `Message: ${why}`]);
          expect(document.querySelector("button, .vc-text")).toBeNull();
        }
      }
      // This Mac's own project keeps its box.
      document.body.replaceChildren(composer(own as never));
      expect(document.querySelector<TextBox>(".vc-text")!.disabled).toBe(false);
    } finally {
      s.role = "host";
      delete s.joined;
    }
  });
});
