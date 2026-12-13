import { describe, expect, it, vi } from "vitest";
import { askLine, followControl, projectLine, type Mirror } from "./controlLogic";

const at = (version: number, asks: Mirror["asks"] = []): Mirror => ({
  version,
  projects: [],
  boards: {},
  threads: {},
  asks,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("followControl", () => {
  it("reads what the core kept only once subscribed, so nothing falls between them", async () => {
    const order: string[] = [];
    const subscribed = deferred<void>();
    const p = followControl({
      listen: () => (order.push("listen"), subscribed.promise),
      read: async () => (order.push("read"), at(3)),
      apply: () => {},
    });
    await Promise.resolve();
    expect(order).toEqual(["listen"]);
    subscribed.resolve();
    await p;
    expect(order).toEqual(["listen", "read"]);
  });

  it("shows a page that opened late everything the core kept", async () => {
    const apply = vi.fn();
    const kept = at(7, [{ id: "a1", project: "p1", question: "Run it?" }]);
    await followControl({ listen: async () => {}, read: async () => kept, apply });
    expect(apply).toHaveBeenCalledWith(kept);
  });

  it("keeps the newest copy whichever lands last", async () => {
    let emit!: (m: Mirror) => void;
    const read = deferred<Mirror>();
    const apply = vi.fn();
    const p = followControl({ listen: async (on) => void (emit = on), read: () => read.promise, apply });
    await Promise.resolve();
    emit(at(5));
    read.resolve(at(4));
    await p;
    emit(at(5));
    emit(at(6));
    expect(apply.mock.calls.map(([m]) => m.version)).toEqual([5, 6]);
  });
});

describe("the lines", () => {
  it("counts a project's agents and says when they couldn't be read", () => {
    expect(projectLine({ id: "p", name: "yoke", agents: [] }).detail).toBe("No agents");
    expect(projectLine({ id: "p", name: "yoke", agents: [{}] }).detail).toBe("1 agent");
    expect(projectLine({ id: "p", name: "yoke", agents: [{}, {}] }).detail).toBe("2 agents");
    expect(projectLine({ id: "p", name: "yoke", agents: null, error: "x" }).detail).toBe("Agents couldn't be read");
  });

  it("puts an ask under its project's name and agent", () => {
    const projects = [{ id: "p1", name: "yoke", agents: [] }];
    expect(askLine({ id: "a", project: "p1", question: "Run it?", agent: "eng1" }, projects)).toEqual({
      question: "Run it?",
      where: "yoke, eng1",
    });
    expect(askLine({ id: "a", project: "gone", question: "Q" }, projects).where).toBe("gone");
  });
});
