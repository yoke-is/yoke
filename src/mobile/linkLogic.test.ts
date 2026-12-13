import { describe, expect, it, vi } from "vitest";
import { followLink } from "./linkLogic";
import type { Link } from "./shellLogic";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("followLink", () => {
  it("reads the current state only once subscribed, so no change falls between them", async () => {
    const order: string[] = [];
    const subscribed = deferred<void>();
    const p = followLink({
      listen: () => (order.push("listen"), subscribed.promise),
      read: async () => (order.push("read"), { kind: "connecting", mac: "imac" }),
      apply: () => {},
    });
    await Promise.resolve();
    expect(order).toEqual(["listen"]);
    subscribed.resolve();
    await p;
    expect(order).toEqual(["listen", "read"]);
  });

  it("drops a read that lands after a newer event", async () => {
    let emit!: (l: Link) => void;
    const read = deferred<Link | null>();
    const apply = vi.fn();
    const p = followLink({
      listen: async (on) => void (emit = on),
      read: () => read.promise,
      apply,
    });
    await Promise.resolve();
    emit({ kind: "connected", mac: "imac" });
    read.resolve({ kind: "connecting", mac: "imac" });
    await p;
    expect(apply.mock.calls).toEqual([[{ kind: "connected", mac: "imac" }]]);
  });

  it("still reads the current state when subscribing fails", async () => {
    const apply = vi.fn();
    await expect(
      followLink({
        listen: () => Promise.reject(new Error("no events")),
        read: async () => ({ kind: "connected", mac: "imac" }),
        apply,
      }),
    ).rejects.toThrow("no events");
    expect(apply).toHaveBeenCalledWith({ kind: "connected", mac: "imac" });
  });

  it("reports why subscribing failed even when the read fails too", async () => {
    await expect(
      followLink({
        listen: () => Promise.reject(new Error("no events")),
        read: () => Promise.reject(new Error("no state")),
        apply: () => {},
      }),
    ).rejects.toThrow("no events");
  });

  it("applies the read when nothing newer came", async () => {
    const apply = vi.fn();
    await followLink({ listen: async () => {}, read: async () => ({ kind: "offline", mac: "imac" }), apply });
    expect(apply).toHaveBeenCalledWith({ kind: "offline", mac: "imac" });
    const none = vi.fn();
    await followLink({ listen: async () => {}, read: async () => null, apply: none });
    expect(none).not.toHaveBeenCalled();
  });
});
