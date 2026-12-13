// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const app = {
  call: vi.fn(async () => null),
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
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

async function load() {
  const { chat } = await import("../chat");
  chat.threads.set("p", []);
  const { chatView } = await import("./chatView");
  const { referTo } = await import("./composer");
  // Showing the chat draws it, as main.ts does.
  app.setView.mockImplementation(() => void document.body.replaceChildren(chatView(p as never)));
  const box = () => document.querySelector<HTMLTextAreaElement>(".composer-wrap textarea")!;
  return { chatView, referTo, box };
}

describe("writing about a task from its card", () => {
  beforeEach(() => {
    vi.resetModules();
    app.setView.mockReset();
    store.clear();
    document.body.replaceChildren();
  });

  it("puts 're: <id> ' ahead of the draft and shows the chat with the caret after it, once", async () => {
    const m = await load();
    document.body.replaceChildren(m.chatView(p as never));
    m.box().value = "half a thought";
    // The board is shown now: the composer is off the page but keeps its words.
    document.body.replaceChildren();
    m.referTo(p as never, "yoke-96ij.5");
    expect(app.setView).toHaveBeenCalledWith("chat");
    expect(m.box().value).toBe("re: yoke-96ij.5 half a thought");
    expect(document.activeElement).toBe(m.box());
    expect(m.box().selectionStart).toBe("re: yoke-96ij.5 ".length);
    expect(m.box().selectionEnd).toBe("re: yoke-96ij.5 ".length);
    m.referTo(p as never, "yoke-96ij.5");
    expect(m.box().value).toBe("re: yoke-96ij.5 half a thought");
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
      await vi.waitFor(() => expect(m.box().value).toBe("re: yoke-96ij.5 "));
      await vi.waitFor(() => expect(document.activeElement).toBe(m.box()));
      expect(m.box().disabled).toBe(false);
      expect(m.box().selectionStart).toBe("re: yoke-96ij.5 ".length);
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
      await vi.waitFor(() => expect(m.box().value).toBe("re: yoke-1v8 "));
      await vi.waitFor(() => expect(m.box().disabled).toBe(false));
      expect(document.activeElement).toBe(rename);
    } finally {
      app.state.projects = [p];
    }
  });

  it("replaces an earlier reference only when it names one of the project's tasks", async () => {
    const { chat } = await import("../chat");
    const m = await load();
    chat.beadIds.set("p", new Set(["my-proj-ab12"]));
    m.referTo(p as never, "my-proj-ab12");
    m.box().value = "re: my-proj-ab12 check this";
    m.referTo(p as never, "yoke-1v8");
    expect(m.box().value).toBe("re: yoke-1v8 check this");
    m.box().value = "re: foo-bar is what I meant";
    m.referTo(p as never, "yoke-1v8");
    expect(m.box().value).toBe("re: yoke-1v8 re: foo-bar is what I meant");
  });

  it("starts the project's draft when the chat hasn't been drawn yet", async () => {
    const m = await load();
    m.referTo(p as never, "yoke-1v8");
    expect(m.box().value).toBe("re: yoke-1v8 ");
    expect(document.activeElement).toBe(m.box());
  });
});
