// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const members = [
  { id: "m1", name: "Mark Smith", admitted: true, role: "owner" },
  { id: "m2", name: "Mary", admitted: true, role: "viewer" },
  { id: "m3", name: "Wren Ito", admitted: false, role: "collaborator" },
];
let sent = 0;
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: `m${++sent}`, at: Date.now(), text: a!.text, to: "p", label: "AD", ...(a!.cook ? { cook: a!.cook } : {}) };
  if (cmd === "room_view") return { online: true, hold: false, members, held: [] };
  if (cmd === "host_name") return "Ana Lee";
  if (cmd === "room_accountable") return { host: "Ana Lee", people: ["Ana Lee", "Mark Smith", "Sam"] };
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
  state: {
    role: "host",
    relayUp: true,
    joined: null as unknown,
    projects: [p],
    selected: "p" as string | null,
    status: new Map<string, unknown>(),
    beads: new Map(),
    mode: { kind: "view" },
  },
};
vi.mock("../app", () => app);
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const settle = () => new Promise((r) => setTimeout(r, 0));

async function composerOn() {
  const { composer } = await import("./composer");
  const draw = () => document.body.replaceChildren(composer(p as never));
  app.render.mockImplementation(draw);
  draw();
  const text = document.querySelector<TextBox>(".vc-text")!;
  const type = async (value: string) => {
    // The first look asks who is in the project; the answer draws again.
    for (let i = 0; i < 2; i++) {
      text.value = value;
      text.selectionStart = text.selectionEnd = value.length;
      text.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    }
  };
  const rows = () => [...document.querySelectorAll(".mentions li")].map((li) => li.textContent);
  return { text, type, rows };
}

describe("@all, @all-people and @all-agents", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
    app.state.role = "host";
    app.state.joined = null;
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "marble", role: "eng" }, { name: "quill", role: "eng" }] });
  });

  it("offers the host all three when typing @al, after the people and ahead of tasks", async () => {
    const { chat } = await import("../chat");
    chat.beadIds.set("p", new Set(["yoke-alcto"]));
    const { text, type, rows } = await composerOn();
    await type("thanks @al");
    expect(rows().slice(0, 3)).toEqual(["@all Everyone here", "@all-people Every person here", "@all-agents Every agent here"]);
    await type("thanks @all-a");
    text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(text.value).toBe("thanks @all-agents ");
    expect([...document.querySelectorAll(".vc-ghost-draft .vc-mark")].map((m) => m.textContent)).toEqual(["@all-agents"]);
  });

  it("offers only @all-agents where there is no one else to mention", async () => {
    call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { online: true, hold: false, members: [], held: [] } : null));
    try {
      const { type, rows } = await composerOn();
      await type("@al");
      expect(rows()).toEqual(["@all-agents Every agent here"]);
    } finally {
      call.mockReset();
    }
  });

  it("leaves @all to a person who answers to it", async () => {
    call.mockImplementation(async (cmd: string) => (cmd === "room_view" ? { online: true, hold: false, members: [{ id: "m1", name: "All", admitted: true, role: "owner" }], held: [] } : null));
    try {
      const { type, rows } = await composerOn();
      await type("@al");
      expect(rows()).toEqual(["@All Person here", "@all-people Every person here", "@all-agents Every agent here"]);
      const { knownMentions } = await import("./chatView");
      const { isGroupMention } = await import("../groupMentionLogic");
      expect(knownMentions(p as never).filter(isGroupMention).map((m) => m.handle)).toEqual(["all-people", "all-agents"]);
      // So @all is a mention of that person, sent to the Concierge as written, not to every agent.
      const { chat, sendMessage } = await import("../chat");
      chat.threads.set("p", []);
      call.mockClear();
      expect(await sendMessage(p as never, "@all can you check the launch copy?")).toBe(true);
      expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send").map(([, a]) => (a as { cook?: string }).cook ?? "Concierge")).toEqual(["Concierge"]);
    } finally {
      call.mockReset();
    }
  });

  it("offers a guest only @all-people: a guest's message reaches one agent", async () => {
    app.state.role = "guest";
    app.state.joined = { room: "p", member: "m9", name: "Sam", host: { name: "Ana Lee" }, access: "collaborator", admitted: true };
    const { type, rows } = await composerOn();
    await type("hi @al");
    expect(rows()).toEqual(["@all-people Every person here"]);
  });

  it("sends @all-agents and @all to the Concierge and each agent, and @all-people to the Concierge only", async () => {
    const { chat, sendMessage } = await import("../chat");
    chat.threads.set("p", []);
    const sends = () => call.mock.calls.filter(([cmd]) => cmd === "chat_send").map(([, a]) => (a as { cook?: string }).cook ?? "Concierge");
    expect(await sendMessage(p as never, "@all-agents please pull main")).toBe(true);
    expect(sends()).toEqual(["Concierge", "marble", "quill"]);
    call.mockClear();
    expect(await sendMessage(p as never, "Heads up @all: the launch moved")).toBe(true);
    expect(sends()).toEqual(["Concierge", "marble", "quill"]);
    call.mockClear();
    expect(await sendMessage(p as never, "@all-people lunch is here")).toBe(true);
    expect(sends()).toEqual(["Concierge"]);
  });

  it("draws the groups as pills and tells each person @all and @all-people mention them, not @all-agents", async () => {
    const { chat } = await import("../chat");
    const view = await import("./chatView");
    const { noteThread } = await import("../attention");
    const sam = { id: "m1", name: "Mark Smith", role: "guest" };
    const said = (id: string, text: string, at: number) => ({ type: "sent", id, at, text, to: "p", label: "AD", author: sam });
    chat.threads.set("p", [said("s1", "@all and @all-people and @all-agents", 1)] as never);
    for (let i = 0; i < 3; i++) {
      document.body.replaceChildren(view.chatView(p as never));
      await settle();
    }
    const pills = [...document.querySelectorAll(".msg .bubble .mention")];
    expect(pills.map((m) => [m.textContent, m.getAttribute("title")])).toEqual([
      ["@all", "Everyone here"],
      ["@all-people", "Every person here"],
      ["@all-agents", "Every agent here"],
    ]);
    const banners = () => call.mock.calls.filter(([cmd]) => cmd === "notify").map(([, a]) => (a as { title: string }).title);
    // Yoke in the background, so a message gets a banner.
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    app.state.mode = { kind: "settings" };
    const now = Date.now();
    noteThread("p", [], { name: "", role: "host" });
    for (const [i, text] of ["@all-agents pull main", "@all lunch", "@all-people lunch"].entries()) {
      call.mockClear();
      noteThread("p", [said(`n${i}`, text, now + i)] as never, { name: "", role: "host" });
      expect(banners(), text).toEqual(text.startsWith("@all-agents") ? ["Mark Smith · Yoke"] : ["Mark Smith mentioned you · Yoke"]);
    }
    app.state.mode = { kind: "view" };
  });
});
