import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args?: unknown }[] = [];
let kept: unknown[] = [];
let keepFails = false;
let lost = false;
const listeners = new Map<string, () => Promise<void> | void>();
const onClosing = () => listeners.get("project-closing")!() as Promise<void>;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "drafts_keep" && keepFails) throw new Error("no");
    return cmd === "drafts_take" ? { drafts: kept, lost } : null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, f: () => Promise<void>) => { listeners.set(name, f); return () => {}; }),
}));

beforeEach(() => {
  vi.resetModules();
  calls.length = 0;
  kept = [];
  keepFails = false;
  lost = false;
  listeners.clear();
});

describe("carrying unsent work across a reload", () => {
  it("hands every store's unsent pieces over before it reloads, and finishes what is under way first", async () => {
    const { carry, watchClosing } = await import("./carry");
    const order: string[] = [];
    carry("composer", () => [{ project: "p", place: "composer", key: "p", text: "half a thought" }, { project: "q", place: "composer", key: "q", text: "  " }], () => {});
    carry("library-recording", async () => {
      await new Promise((r) => setTimeout(r, 5));
      order.push("recording finished");
      return [{ project: "p", place: "library-recording", key: "p", text: "{\"data\":\"AA==\"}" }];
    }, () => {});
    const reload = vi.fn(() => order.push("reload"));
    watchClosing({ reload, listed: Promise.resolve(), relist: async () => {}, notice: () => {} });
    await onClosing();
    const keep = calls.find((c) => c.cmd === "drafts_keep");
    expect(keep?.args).toEqual({ drafts: [
      { project: "p", place: "composer", key: "p", text: "half a thought" },
      { project: "p", place: "library-recording", key: "p", text: "{\"data\":\"AA==\"}" },
    ] });
    expect(order).toEqual(["recording finished", "reload"]);
  });

  it("doesn't reload when the core didn't take what it holds", async () => {
    const { carry, watchClosing } = await import("./carry");
    carry("composer", () => [{ project: "p", place: "composer", key: "p", text: "unsent" }], () => {});
    keepFails = true;
    const reload = vi.fn();
    watchClosing({ reload, listed: Promise.resolve(), relist: async () => {}, notice: () => {} });
    await onClosing();
    expect(reload).not.toHaveBeenCalled();
  });

  it("puts back what the core kept, also for a store that registers after the window starts", async () => {
    kept = [{ project: "p", place: "composer", key: "p", text: "back" }, { project: "p", place: "board", key: "comment:t1", text: "later" }];
    const { carry, watchClosing } = await import("./carry");
    const composer = vi.fn();
    carry("composer", () => [], composer);
    let listed!: () => void;
    watchClosing({ reload: () => {}, listed: new Promise<void>((r) => (listed = r)), relist: async () => {}, notice: () => {} });
    await new Promise((r) => setTimeout(r, 5));
    expect(calls.some((c) => c.cmd === "drafts_take")).toBe(false);
    listed();
    await vi.waitFor(() => expect(composer).toHaveBeenCalledWith([{ project: "p", place: "composer", key: "p", text: "back" }]));
    const board = vi.fn();
    carry("board", () => [], board);
    expect(board).toHaveBeenCalledWith([{ project: "p", place: "board", key: "comment:t1", text: "later" }]);
  });

  it("an answer that isn't a list puts nothing back", async () => {
    const { carry, restore } = await import("./carry");
    const take = vi.fn();
    carry("composer", () => [], take);
    restore(null as never);
    expect(take).not.toHaveBeenCalled();
  });

  it("tells the person when the last window was reloaded before it could hand its work over", async () => {
    lost = true;
    const { watchClosing, LOST } = await import("./carry");
    const notice = vi.fn();
    watchClosing({ listed: Promise.resolve(), relist: async () => {}, notice });
    await vi.waitFor(() => expect(notice).toHaveBeenCalledWith(LOST));
    expect(LOST).toBe("Yoke reloaded this window when a project closed or someone else signed in, and some unsent text couldn't be kept.");
  });

  it("takes back what a reopened project kept only once the project list holds it again", async () => {
    const { carry, watchClosing } = await import("./carry");
    const order: string[] = [];
    carry("composer", () => [], () => order.push("restored"));
    watchClosing({ listed: Promise.resolve(), relist: async () => { order.push("listed"); }, notice: () => {} });
    await vi.waitFor(() => expect(calls.filter((c) => c.cmd === "drafts_take")).toHaveLength(1));
    kept = [{ project: "p", place: "composer", key: "p", text: "back" }];
    await listeners.get("project-access-changed")!();
    await vi.waitFor(() => expect(order).toEqual(["listed", "restored"]));
  });

  it("leaves what the core kept there when the project list wasn't put on screen", async () => {
    const { watchClosing } = await import("./carry");
    // The first list was replaced by a newer one, or failed.
    watchClosing({ reload: () => {}, listed: Promise.resolve(false), relist: async () => false, notice: () => {} });
    await listeners.get("project-access-changed")!();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c.cmd === "drafts_take")).toHaveLength(0);
  });

  it("takes back what waited once a later list, loaded for any reason, reaches the screen", async () => {
    const { watchClosing, listShown } = await import("./carry");
    watchClosing({ reload: () => {}, listed: Promise.resolve(false), relist: async () => false, notice: () => {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c.cmd === "drafts_take")).toHaveLength(0);
    listShown();
    await vi.waitFor(() => expect(calls.filter((c) => c.cmd === "drafts_take")).toHaveLength(1));
    listShown();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c.cmd === "drafts_take")).toHaveLength(1);
  });

  it("takes nothing back once it has begun handing over to the next window", async () => {
    const { watchClosing } = await import("./carry");
    let listed!: (v: boolean) => void;
    watchClosing({ reload: () => {}, listed: new Promise((r) => (listed = r)), relist: async () => true, notice: () => {} });
    await onClosing();
    listed(true);
    await listeners.get("project-access-changed")!();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter((c) => c.cmd === "drafts_take")).toHaveLength(0);
  });

  it("gives back to the core what it took while it began handing over, for the next window", async () => {
    const { carry, watchClosing } = await import("./carry");
    const restored: unknown[] = [];
    carry("composer", () => [], (items) => restored.push(...items));
    kept = [{ project: "p", place: "composer", key: "p", text: "back" }];
    const { invoke } = await import("@tauri-apps/api/core");
    let answer!: () => void;
    vi.mocked(invoke).mockImplementationOnce(async (cmd: string, args?: unknown) => {
      calls.push({ cmd, args });
      await new Promise<void>((r) => (answer = r));
      return { drafts: kept, lost: false };
    });
    watchClosing({ reload: () => {}, listed: Promise.resolve(true), relist: async () => true, notice: () => {} });
    await vi.waitFor(() => expect(calls.map((c) => c.cmd)).toContain("drafts_take"));
    await onClosing();
    answer();
    await vi.waitFor(() => expect(calls.filter((c) => c.cmd === "drafts_return").map((c) => c.args)).toContainEqual({ drafts: kept }));
    expect(restored).toEqual([]);
  });

  it("a store that fails to list gives nothing and the others still go", async () => {
    const { carry, gather } = await import("./carry");
    carry("broken", () => { throw new Error("x"); }, () => {});
    carry("memory", () => [{ project: "p", place: "memory", key: "k", text: "{}" }], () => {});
    expect(await gather()).toEqual([{ project: "p", place: "memory", key: "k", text: "{}" }]);
  });
});
