// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const site = { id: "s", name: "Site", folder: "/site", kitchen: { host: "local", name: "site" }, chief: "Sitey" };
const day = 86_400_000;
const libId = (n: number) => `01J${"0".repeat(22)}${n}`;
const library = [
  { id: libId(1), kind: "text", title: "Roadmap notes", mime: "text/plain", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 1 * day },
  { id: libId(2), kind: "url", title: "Brand guide", mime: "", size: 0, excerpt: "", added_by: "Ana", added_at: Date.now() - 2 * day },
  { id: libId(3), kind: "file", title: "Pitch.pdf", mime: "application/pdf", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 3 * day },
  { id: libId(4), kind: "audio", title: "Standup", mime: "audio/webm", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 4 * day },
  { id: libId(5), kind: "text", title: "Pricing draft", mime: "text/plain", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 5 * day },
  { id: libId(6), kind: "text", title: "Hiring plan", mime: "text/plain", size: 10, excerpt: "", added_by: "Ana", added_at: Date.now() - 6 * day },
];
const app = {
  call: vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
    if (cmd === "channels_list") return { channels: [{ id: "general", name: "General", at: 0 }, { id: "c1", name: "Design review", at: Date.now() }], placed: {} };
    if (cmd === "library_list") return library;
    if (cmd === "memories_list") return [{ key: "k1", text: "Ship the weekly build on Fridays", priority: null, said: null }];
    if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
    return null;
  }),
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: { role: "host", projects: [p, site], selected: "p" as string | null, status: new Map<string, unknown>(), beads: new Map(), mode: { kind: "view" }, view: "board" },
};
vi.mock("../app", () => app);
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

async function load() {
  app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "marble", role: "eng" }] });
  const { chat } = await import("../chat");
  chat.beadIds.set("p", new Set(["yoke-msd7", "yoke-msd7.1"]));
  chat.beadMarks.set("p", new Map([["yoke-msd7", { epic: true, color: "black", words: "Epic" }], ["yoke-msd7.1", { epic: false, color: "gray", words: "Task" }]]));
  const { composer } = await import("./composer");
  app.render.mockImplementation(() => document.body.replaceChildren(composer(p as never)));
  app.render();
  const box = document.querySelector<TextBox>(".vc-text")!;
  const type = async (value: string) => {
    box.value = value;
    box.setSelectionRange(value.length, value.length);
    box.dispatchEvent(new Event("input"));
    await flush();
  };
  const key = (k: string) => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
    box.dispatchEvent(e);
    return e;
  };
  const groups = () => [...document.querySelectorAll(".mentions .mention-group-title")].map((t) => t.textContent);
  const rows = () => [...document.querySelectorAll('.mentions [role="option"]')].map((li) => li.textContent);
  const selected = () => document.querySelector('.mentions [aria-selected="true"]')?.textContent;
  return { box, type, key, groups, rows, selected };
}

describe("the composer's @ menu", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    store.clear();
    document.body.replaceChildren();
  });

  it("groups what @ offers in a fixed order, with real items, an icon and a second line each", async () => {
    const { type, groups, rows } = await load();
    await type("@");
    expect(groups()).toEqual(["People", "Agents", "Chats", "Epics", "Tasks", "Library", "Memories", "Projects"]);
    expect(rows()).toEqual(expect.arrayContaining(["#General Chat", "@epic-msd7 Epic", "@task-msd7.1 Task", "Roadmap notes Pasted text · Yesterday", "Ship the weekly build on Fridays", "Site"]));
    expect(rows().join("\n")).not.toMatch(/Memory|Project ·|person here/);
    expect(document.querySelectorAll(".mentions .mention-row svg.icon")).toHaveLength(document.querySelectorAll(".mentions .mention-row").length);
  });

  it("narrows every group as you type, and hides the ones left empty", async () => {
    const { type, groups, rows } = await load();
    await type("see @road");
    expect(groups()).toEqual(["Library"]);
    expect(rows()).toEqual(["Roadmap notes Pasted text · Yesterday"]);
    await type("see @de");
    expect(groups()).toEqual(["Chats"]);
    await type("see @msd7");
    expect(groups()).toEqual(["Epics", "Tasks"]);
    await type("see @zzzz");
    expect(document.querySelector<HTMLElement>(".mentions")!.hidden).toBe(true);
  });

  it("shows a long group's first rows and 'N more', which opens the rest by click or key", async () => {
    const { type, key, rows, selected } = await load();
    await type("@");
    const shown = () => document.querySelectorAll('.mentions .mention-row[data-kind="library"]').length;
    expect(shown()).toBe(4);
    expect(rows()).toContain("2 more");
    document.querySelector<HTMLElement>(".mentions .mention-more")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await flush();
    expect(shown()).toBe(6);
    expect(rows()).not.toContain("2 more");
    // A new mention starts with every group cut again; the keyboard opens one too.
    await type("x");
    await type("x @");
    while (selected() !== "2 more") key("ArrowDown");
    key("Enter");
    await flush();
    expect(shown()).toBe(6);
    // The place stays put: on the first row the group held back.
    const { shortDate } = await import("../mentionMenuLogic");
    expect(selected()).toBe(`Pricing draft Pasted text · ${shortDate(library[4].added_at, Date.now())}`);
  });

  it("moves across groups with the arrows, wraps around, and picks by Enter, Tab or click", async () => {
    const { box, type, key, selected } = await load();
    await type("see @msd7");
    expect(selected()).toBe("@epic-msd7 Epic");
    key("ArrowDown");
    expect(selected()).toBe("@task-msd7.1 Task");
    key("ArrowDown");
    expect(selected()).toBe("@epic-msd7 Epic");
    key("ArrowUp");
    expect(selected()).toBe("@task-msd7.1 Task");
    key("Tab");
    expect(document.querySelector(".task-mentions .bead-pill")?.textContent).toBe("task-msd7.1");
    expect(box.value).toBe("see ");

    await type("see @road");
    key("Enter");
    expect(box.value).toBe(`see lib-${libId(1)} `);
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(0);

    await type(`see lib-${libId(1)} @ship`);
    document.querySelector<HTMLElement>('.mentions [role="option"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(box.value).toMatch(new RegExp(`^see lib-${libId(1)} mem-[0-9a-z]{8} $`));
  });

  it("writes a chat as one word, so a name with spaces stays one reference", async () => {
    const { box, type, key } = await load();
    await type("see @desi");
    key("Enter");
    expect(box.value).toBe("see #Design-review ");
  });

  it("keeps the highlight on its row when a late read adds rows above it, and reads again for the next @", async () => {
    const { type, key, selected } = await load();
    let answer = (_: unknown) => {};
    const usual = app.call.getMockImplementation()!;
    app.call.mockImplementation((cmd, ...rest) => cmd === "channels_list" ? new Promise((done) => { answer = done; }) : usual(cmd, ...rest));
    const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "channels_list").length;
    const before = reads();
    await type("see @");
    expect(reads()).toBe(before + 1);
    for (let i = 0; i < 20 && selected() !== "@task-msd7.1 Task"; i++) key("ArrowDown");
    expect(selected()).toBe("@task-msd7.1 Task");
    answer({ channels: [{ id: "general", name: "General", at: 0 }], placed: {} });
    await flush();
    expect(document.querySelector('.mentions [data-kind="chats"]')).not.toBeNull();
    expect(selected()).toBe("@task-msd7.1 Task");
    app.call.mockImplementation(usual);
    key("Escape");
    await type("see @r");
    expect(reads()).toBe(before + 2);
  });

  it("shows what a read brings when the project list is read again meanwhile", async () => {
    const usual = app.call.getMockImplementation()!;
    const { type, groups } = await load();
    const { composer } = await import("./composer");
    let answer = () => {};
    app.call.mockImplementation((cmd, a) => cmd === "library_list" ? new Promise((r) => { answer = () => r(library); }) : usual(cmd, a));
    try {
      await type("@");
      expect(groups()).not.toContain("Library");
      // The same project, as a fresh read of the list gives it.
      composer({ ...p } as never);
      answer();
      await flush();
      expect(groups()).toContain("Library");
    } finally { app.call.mockImplementation(usual); }
  });

  it("stays open through a redraw, which blurs the box and focuses it again, and closes when focus leaves", async () => {
    const { box, type } = await load();
    const hidden = () => document.querySelector<HTMLElement>(".mentions")!.hidden;
    box.focus();
    await type("@");
    expect(hidden()).toBe(false);
    // What Chrome does when a draw moves the focused box and keepingFocus gives focus back.
    box.blur();
    box.focus();
    await flush();
    expect(hidden()).toBe(false);
    box.blur();
    await flush();
    expect(hidden()).toBe(true);
    // Another window or tab took over: the box is still the page's focused element.
    box.focus();
    await type("@r");
    expect(hidden()).toBe(false);
    box.dispatchEvent(new FocusEvent("blur"));
    await flush();
    expect(hidden()).toBe(true);
  });

  it("points the box at the chosen row, and lets go when the draft is sent with no input event", async () => {
    const { box, type } = await load();
    const row = () => document.getElementById(box.getAttribute("aria-activedescendant") ?? "");
    await type("@ma");
    const before = row()?.id;
    await type("@road");
    // Another row in the same place is another one to a screen reader.
    expect(row()?.textContent).toContain("Roadmap notes");
    expect(row()?.id).not.toBe(before);
    // Voice sends by itself, the box still focused.
    box.value = "";
    box.dispatchEvent(new Event("yoke:draft-replaced"));
    expect(document.querySelector<HTMLElement>(".mentions")!.hidden).toBe(true);
    expect(["role", "aria-multiline", "aria-expanded", "aria-controls", "aria-activedescendant"].map((a) => box.getAttribute(a))).toEqual(["textbox", "true", null, null, null]);
  });

  it("closes on Esc, and Esc does nothing else while it is open", async () => {
    const { type, key } = await load();
    await type("@road");
    const esc = key("Escape");
    expect(document.querySelector<HTMLElement>(".mentions")!.hidden).toBe(true);
    expect(esc.defaultPrevented).toBe(true);
    expect(key("Escape").defaultPrevented).toBe(false);
  });

  it("tells two projects of one name apart by the handle each inserts", async () => {
    const twin = { ...site, id: "s2", folder: "/site2", kitchen: { host: "local", name: "site2" }, chief: "Sitey2" };
    app.state.projects.push(twin);
    try {
      const { type } = await load();
      await type("@site");
      expect([...document.querySelectorAll('.mentions .mention-row[data-kind="projects"]')].map((li) => li.textContent)).toEqual(["Site @Sitey", "Site @Sitey2"]);
    } finally {
      app.state.projects.pop();
    }
  });

  it("offers a guest no memories or other projects", async () => {
    const { type, groups, rows } = await load();
    app.state.role = "guest";
    try {
      await type("@");
      expect(groups()).not.toContain("Memories");
      expect(groups()).not.toContain("Projects");
      expect(groups()).toContain("Library");
      // Channels and memories are the host's: a guest's menu doesn't ask for them.
      expect(app.call.mock.calls.map(([cmd]) => cmd)).not.toContain("channels_list");
      expect(app.call.mock.calls.map(([cmd]) => cmd)).not.toContain("memories_list");
      expect(rows()).toContain("#General Chat");
    } finally { app.state.role = "host"; }
  });
});
