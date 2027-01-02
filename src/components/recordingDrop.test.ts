// @vitest-environment happy-dom
// A recording made in another app and dropped on the chat: kept in the Library, and named in the
// message box it was dropped on.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const ID = "01JFAB12CD34EF56GH78JK90MN";
const general = { id: "general", name: "General", at: 0 };
const secret = { id: "c1", name: "secret", at: 1, people: ["sam"] };
const plans = { id: "c2", name: "plans", at: 2 };
let add: (item: Record<string, unknown>) => Promise<unknown>;
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "library_add") return add(a!.item as Record<string, unknown>);
  if (cmd === "channels_list") return { channels: [general, secret, plans], placed: {} };
  return null;
});
const app = {
  call, render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), setMode: vi.fn(), initBeads: vi.fn(), showNotice: vi.fn(), statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", joined: [] as unknown[], projects: [p], selected: "p", view: "chat", status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" } },
};
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const box = () => document.querySelector<TextBox>(".vc-text")!;
const note = () => [...document.querySelectorAll(".attach-note.error")].map((n) => n.textContent).join(" | ");
const adds = () => call.mock.calls.filter(([cmd]) => cmd === "library_add").map(([, a]) => a!.item);
const sound = (name = "Call.m4a", type = "audio/x-m4a") => new File([new Uint8Array([1, 2, 3])], name, { type });
function drop(on: Element, ...files: File[]) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files, types: ["Files"], getData: () => "" } });
  on.dispatchEvent(event);
  return event;
}
/** The chat as the window shows it: its message box inside an area that takes drops too. */
async function open(channel = "general", project = p) {
  const { composer, dropRecordings } = await import("./composer");
  const channels = await import("./channelsPanel");
  channels.channelsOf(project.id);
  await flush();
  channels.showChannel(project.id, channel);
  const chat = document.createElement("main");
  chat.addEventListener("drop", (e) => dropRecordings(e, project.id));
  document.body.replaceChildren(chat);
  const draw = () => chat.replaceChildren(composer(project as never));
  app.render.mockImplementation(draw);
  draw();
  return { chat, channels };
}

describe("a recording dropped on the chat", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    Object.assign(app.state, { role: "host", joined: [] });
    add = async (item) => ({ id: ID, kind: "file", title: item.title, mime: item.mime, size: 3, excerpt: "", added_by: "AD", added_at: 1 });
  });

  it.each(["the message box", "the messages above it"])("is kept in the Library once and named in the draft, dropped on %s", async (where) => {
    const { chat } = await open();
    box().value = "Notes from";
    const event = drop(where === "the message box" ? box() : chat, sound());
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(box().value).toBe(`Notes from lib-${ID} `));
    expect(adds()).toEqual([{ kind: "file", title: "Call.m4a", mime: "audio/x-m4a", data: "AQID" }]);
    expect(document.querySelector(".toast")!.textContent).toBe("Added Call.m4a to the Library.");
  });

  it("leaves a file that isn't sound alone", async () => {
    const { chat } = await open();
    expect(drop(chat, new File(["x"], "Notes.pdf", { type: "application/pdf" })).defaultPrevented).toBe(false);
    await flush();
    expect(adds()).toEqual([]);
  });

  it("keeps what is typed while it is being added, and belongs to the channel it was dropped in", async () => {
    let done = () => {};
    const usual = add;
    add = async (item) => (await new Promise<void>((r) => (done = r)), usual(item));
    const { chat, channels } = await open();
    drop(chat, sound());
    await vi.waitFor(() => expect(adds()).toHaveLength(1));
    channels.showChannel("p", "c2");
    app.render();
    box().value = "Typed since";
    done();
    await vi.waitFor(() => expect(box().value).toBe(`Typed since lib-${ID} `));
    expect(channels.channelsWritten("p")).toContain("general");
  });

  it("isn't put where everyone sees it from a private channel", async () => {
    const { chat } = await open("c1");
    drop(chat, sound());
    await flush();
    expect(adds()).toEqual([]);
    expect(note()).toContain("can't be added from a private channel");
    expect(box().value).toBe("");
  });

  it("isn't added from a channel that is gone, which may have been private", async () => {
    const { chat, channels } = await open();
    channels.showChannel("p", "c9");
    app.render();
    expect(channels.currentChannel("p")).toBe("c9");
    drop(chat, sound());
    await flush();
    expect(adds()).toEqual([]);
  });

  it("is never added to the project viewed before, dropped on one the person can only view", async () => {
    await open();
    const theirs = { ...p, id: "q", name: "Theirs" };
    app.state.projects = [p, theirs];
    app.state.joined = [{ room: "q", name: "Sam", access: "viewer", outbox: [], channels: { channels: [general], placed: {} } }];
    try {
      const { chat } = await open("general", theirs);
      drop(chat, sound());
      await flush();
      expect(adds()).toEqual([]);
    } finally {
      app.state.projects = [p];
    }
  });

  it("keeps its reason beside a picture dropped with it, attached or failing", async () => {
    const { chat } = await open("c1");
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => (cmd === "drawing_save" ? "/tmp/a.png" : cmd === "chat_attach" ? { path: "/tmp/a.png", name: "a.png", thumb: "data:image/png;base64,AAAA" } : usual(cmd, a)));
    try {
      const good = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "a.png", { type: "image/png" });
      drop(box(), good, sound());
      await vi.waitFor(() => expect(chat.querySelector(".attach-thumb")).not.toBeNull());
      expect(note()).toContain("private channel");
      drop(box(), new File(["x"], "b.png", { type: "image/png" }), sound());
      await vi.waitFor(() => expect(note()).toContain("isn't a readable PNG"));
      expect(note()).toContain("private channel");
    } finally {
      call.mockImplementation(usual);
    }
  });

  it("leaves a picture's error in place once it is added", async () => {
    const { chat } = await open();
    drop(box(), new File(["x"], "b.png", { type: "image/png" }), sound());
    await vi.waitFor(() => expect(box().value).toContain(ID));
    await flush();
    expect(chat.querySelector(".attach-note")!.textContent).toContain("isn't a readable PNG");
  });

  it("goes in the Library alone, while another file dropped with it attaches", async () => {
    const { chat } = await open();
    const usual = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, a) => (cmd === "dropped_paths" ? (a!.names as string[]).map((n) => `/Users/me/${n}`) : cmd === "chat_attach" ? { path: a!.path, name: "Notes.pdf" } : usual(cmd, a)));
    const asked = (name: string) => call.mock.calls.filter(([cmd]) => cmd === name).map(([, a]) => a);
    try {
      drop(box(), new File(["x"], "Notes.pdf", { type: "application/pdf" }), sound());
      await vi.waitFor(() => expect(box().value).toBe(`lib-${ID} `));
      await vi.waitFor(() => expect(asked("chat_attach")).toHaveLength(1));
      await flush();
      expect(adds()).toHaveLength(1);
      expect(asked("dropped_paths")).toEqual([{ id: "p", names: ["Notes.pdf"] }]);
      expect(asked("chat_attach")).toEqual([expect.objectContaining({ path: "/Users/me/Notes.pdf" })]);
      expect(chat.querySelector(".attach-note.error")).toBeNull();
    } finally {
      call.mockImplementation(usual);
    }
  });

  it("says when the project's agents can't open it from the message", async () => {
    const far = { ...p, kitchen: { host: "studio", name: "yoke" } };
    app.state.projects = [far];
    try {
      const { chat } = await open("general", far);
      drop(chat, sound());
      await vi.waitFor(() => expect(document.querySelector(".toast")!.textContent).toContain("agents are on studio and can't open it there"));
    } finally {
      app.state.projects = [p];
    }
  });

  it("keeps the reason another was refused meanwhile, until a file is attached instead", async () => {
    let done = () => {};
    const usual = add;
    add = async (item) => (await new Promise<void>((r) => (done = r)), usual(item));
    const { chat, channels } = await open();
    drop(chat, sound());
    await vi.waitFor(() => expect(adds()).toHaveLength(1));
    channels.showChannel("p", "c1");
    app.render();
    drop(chat, sound("Second.m4a"));
    expect(note()).toContain("private channel");
    done();
    await vi.waitFor(() => expect(document.querySelector(".toast")!.textContent).toContain("Added Call.m4a"));
    await flush();
    expect(note()).toContain("private channel");
    document.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!.click();
    await flush();
    expect(note()).toBe("");
  });

  it("says both reasons when it fails after another was refused", async () => {
    let fail = () => {};
    add = () => new Promise((_, reject) => (fail = () => reject({ kind: "invalid", message: "That file is empty." })));
    const { chat, channels } = await open();
    drop(chat, sound());
    await vi.waitFor(() => expect(adds()).toHaveLength(1));
    channels.showChannel("p", "c1");
    app.render();
    drop(chat, sound("Second.m4a"));
    fail();
    await vi.waitFor(() => expect(note()).toContain("Couldn't add Call.m4a: That file is empty."));
    expect(note()).toContain("private channel");
  });

  it("says why one couldn't be added and still adds the next", async () => {
    const usual = add;
    add = async (item) => {
      if (item.title === "Bad.mp3") throw { kind: "invalid", message: "That file is empty." };
      return usual(item);
    };
    const { chat } = await open();
    const big = sound("Big.wav", "audio/wav");
    Object.defineProperty(big, "size", { value: 25 * 1024 * 1024 + 1 });
    drop(chat, big, sound("Bad.mp3", ""), sound());
    await vi.waitFor(() => expect(note()).toContain("Couldn't add Bad.mp3: That file is empty."));
    expect(note()).toContain("Big.wav is too big for the Library (25 MB at most).");
    expect(box().value).toBe(`lib-${ID} `);
    expect(adds()).toHaveLength(2);
  });

  it.each([["collaborator", 1], ["viewer", 0]] as const)("from an invited %s is added only if their role may", async (access, count) => {
    Object.assign(app.state, { role: "guest", joined: [{ room: "p", name: "Sam", access, outbox: [], channels: { channels: [general], placed: {} } }] });
    const { chat } = await open();
    drop(chat, sound());
    await flush();
    expect(adds()).toHaveLength(count);
    if (count) expect(document.querySelector(".toast")!.textContent).toContain("they may not be able to open it");
  });
});
