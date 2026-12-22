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
    expect(LOST).toBe("Yoke reloaded this window when a project closed, and some unsent text in that project couldn't be kept.");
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

  it("a store that fails to list gives nothing and the others still go", async () => {
    const { carry, gather } = await import("./carry");
    carry("broken", () => { throw new Error("x"); }, () => {});
    carry("memory", () => [{ project: "p", place: "memory", key: "k", text: "{}" }], () => {});
    expect(await gather()).toEqual([{ project: "p", place: "memory", key: "k", text: "{}" }]);
  });
});
