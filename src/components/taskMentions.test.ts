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
  chat.beadIds.set("p", new Set(["yoke-msd7", "yoke-msd7.1"]));
  chat.beadMarks.set("p", new Map([["yoke-msd7", { epic: true, color: "black", words: "Epic" }], ["yoke-msd7.1", { epic: false, color: "gray", words: "Task" }]]));
  const { composer } = await import("./composer");
  app.render.mockImplementation(() => document.body.replaceChildren(composer(p as never)));
  app.render();
  const box = document.querySelector<TextBox>(".vc-text")!;
  const type = (value: string) => {
    box.value = value;
    box.setSelectionRange(value.length, value.length);
    box.dispatchEvent(new Event("input"));
  };
  return { box, type };
}

describe("task mentions in the composer", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    store.clear();
    document.body.replaceChildren();
  });

  it.each(["yoke-msd7", "msd7", "epic-msd7"])("picks a task or epic by @%s, showing a pill and sending its canonical id", async (query) => {
    const { box, type } = await load();
    type(`look at @${query}`);
    const list = document.querySelector<HTMLElement>(".mentions")!;
    expect(list.hidden).toBe(false);
    expect(list.querySelectorAll('[role="option"]')).toHaveLength(query.startsWith("epic-") ? 1 : 2);
    expect(list.textContent).toContain("Epic");
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(0);
    expect(document.querySelector(".task-mentions .bead-pill")?.textContent).toBe("epic-msd7");
    expect(box.value).toBe("look at ");
    expect(document.activeElement).toBe(box);
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: "re: yoke-msd7 look at" }));
    expect(document.querySelector(".task-mentions .bead-pill")).toBeNull();
  });

  it("names suggested tasks and epics by their display ids, without the raw yoke- id", async () => {
    const { type } = await load();
    type("@msd7");
    const rows = [...document.querySelectorAll('.mentions [role="option"]')].map((li) => li.textContent);
    expect(rows).toEqual(["@epic-msd7 Epic", "@task-msd7.1 Task"]);
  });

  it("looks up a task by its display alias and sends the canonical id", async () => {
    const { box, type } = await load();
    type("@task-msd7.1");
    expect(document.querySelectorAll('.mentions [role="option"]')).toHaveLength(1);
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.querySelector(".task-mentions .bead-pill")?.textContent).toBe("task-msd7.1");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: "re: yoke-msd7.1" }));
  });

  it("distinguishes colliding display aliases with canonical ids in the picker", async () => {
    const { type } = await load();
    const { chat } = await import("../chat");
    chat.beadIds.get("p")!.add("other-msd7.1");
    chat.beadMarks.get("p")!.set("other-msd7.1", { epic: false, color: "gray", words: "Task" });
    type("@task-msd7.1");
    const options = [...document.querySelectorAll('.mentions [role="option"]')];
    expect(options).toHaveLength(2);
    expect(options[0].textContent).toContain("yoke-msd7.1");
    expect(options[1].textContent).toContain("other-msd7.1");
  });

  it("keeps an unknown kind canonical and never calls a known epic a task", async () => {
    const { type } = await load();
    const { chat } = await import("../chat");
    chat.beadMarks.get("p")!.delete("yoke-msd7.1");
    type("@task-msd7");
    expect(document.querySelector<HTMLElement>(".mentions")!.hidden).toBe(true);
    const { beadChip } = await import("./beadChip");
    expect(beadChip("yoke-msd7.1", "p").querySelector(".pill-id")!.textContent).toBe("yoke-msd7.1");
    expect(beadChip("yoke-msd7.1", "p").title).toContain("yoke-msd7.1");
    type("@task-");
    expect(document.querySelector<HTMLElement>(".mentions")!.hidden).toBe(true);
  });

  it("lists tasks and epics on a bare @ by their display ids; guests can reference shared tasks without agent choices", async () => {
    const { type } = await load();
    type("@");
    expect(document.querySelector(".mentions")?.textContent).not.toContain("yoke-msd7");
    expect([...document.querySelectorAll(".mentions .mention-group-title")].map((t) => t.textContent)).toEqual(expect.arrayContaining(["Epics", "Tasks"]));
    app.state.role = "guest";
    try {
      type("@msd7");
      expect(document.querySelectorAll('.mentions [role="option"]')).toHaveLength(2);
      expect(document.querySelector(".mentions")?.textContent).toContain("Epic");
    } finally { app.state.role = "host"; }
  });

  it("sends a mention alone as context, never as a leading agent-routing token", async () => {
    const { box, type } = await load();
    type("@msd7.1");
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: "re: yoke-msd7.1" }));
  });

  it("sends multiple mentions and an existing task reference using separate canonical references", async () => {
    const { box, type } = await load();
    const { referTo } = await import("./composer");
    referTo(p as never, "yoke-other");
    for (const id of ["msd7", "msd7.1"]) {
      type(`@${id}`);
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    }
    type("compare these");
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(app.call).toHaveBeenCalledWith("chat_send", expect.objectContaining({ text: "re: yoke-other re: yoke-msd7 re: yoke-msd7.1 compare these" }));
  });

  it("moves through the picker with arrow keys and accepts the selected task with Tab", async () => {
    const { box, type } = await load();
    type("@msd7");
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(document.querySelector('.mentions [aria-selected="true"]')?.textContent).toContain("task-msd7.1");
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.querySelector(".task-mentions .bead-pill")?.textContent).toBe("task-msd7.1");
  });

  it("accepts a child task by mouse, allows a mention alone, and removes it without losing words", async () => {
    const { box, type } = await load();
    type("@msd7.1");
    document.querySelector<HTMLElement>('.mentions [role="option"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(box.value).toBe("");
    expect(document.querySelector<HTMLButtonElement>(".vc-send")!.disabled).toBe(false);
    type("keep these words");
    document.querySelector<HTMLButtonElement>('.task-mentions .attach-x')!.click();
    expect(document.querySelector(".task-mentions .bead-pill")).toBeNull();
    expect(box.value).toBe("keep these words");
  });

  it.each([
    ["host", "@app review", "@app re: yoke-msd7.1 review", "app"],
    ["guest", "@app review", "@app re: yoke-msd7.1 review", "app"],
    ["guest", "@app", "@app re: yoke-msd7.1", "app"],
    ["guest", "@app: review", "@app: re: yoke-msd7.1 review", "app"],
    ["guest", "@app, review", "@app, re: yoke-msd7.1 review", "app"],
    ["guest", "@app's review", "re: yoke-msd7.1 @app's review", undefined],
    ["guest", "@nobody review", "re: yoke-msd7.1 @nobody review", undefined],
  ])("as %s, preserves the routing of %s when a task is picked", async (role, draft, text, cook) => {
    const { box, type } = await load();
    app.state.role = role;
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "app", role: "eng" }] });
    try {
      type(`${draft} @msd7.1`);
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      expect(document.querySelector(".task-mentions .bead-pill")?.textContent).toBe("task-msd7.1");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await flush();
      const sent = app.call.mock.calls.find(([cmd]) => cmd === "chat_send")?.[1];
      expect([sent?.text, sent?.cook]).toEqual([text, cook]);
    } finally {
      app.state.role = "host";
      app.state.status.delete("p");
    }
  });

  it("keeps a failed send's pill and doesn't offer another project's ids", async () => {
    const { chat } = await import("../chat");
    const { type } = await load();
    chat.beadIds.set("q", new Set(["other-secret"]));
    type("@secret");
    expect(document.querySelector<HTMLElement>(".mentions")!.hidden).toBe(true);
    type("@msd7.1");
    document.querySelector<HTMLElement>('.mentions [role="option"]')!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    app.call.mockImplementationOnce(async () => { throw { kind: "send", message: "offline" }; });
    document.querySelector<HTMLButtonElement>(".vc-send")!.click();
    await flush();
    expect(document.querySelector(".task-mentions .bead-pill")?.textContent).toBe("task-msd7.1");
  });
});
