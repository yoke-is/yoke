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
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const box = () => document.querySelector<TextBox>(".vc-text")!;
const note = () => document.querySelector(".attach-note.error")?.textContent ?? "";
const adds = () => call.mock.calls.filter(([cmd]) => cmd === "library_add").map(([, a]) => a!.item);
const sound = (name = "Call.m4a", type = "audio/x-m4a") => new File([new Uint8Array([1, 2, 3])], name, { type });
function drop(on: Element, ...files: File[]) {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files, types: ["Files"], getData: () => "" } });
  on.dispatchEvent(event);
  return event;
}
/** The chat as the window shows it: its message box inside an area that takes drops too. */
async function open(channel = "general") {
  const { composer, dropRecordings } = await import("./composer");
  const channels = await import("./channelsPanel");
  channels.channelsOf("p");
  await flush();
  channels.showChannel("p", channel);
  const chat = document.createElement("main");
  chat.addEventListener("drop", dropRecordings);
  document.body.replaceChildren(chat);
  const draw = () => chat.replaceChildren(composer(p as never));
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
  });
});
