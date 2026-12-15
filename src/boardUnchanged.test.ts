// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, POLL_MS, stopBoard } from "./board";
import { beads, room } from "./boardTestFixtures";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";

afterEach(() => {
  stopBoard();
  vi.useRealTimers();
});

const host: Project = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };

/** A host backend that answers `beads_list` with a version, and only the version to a caller holding it. */
function versioned(list: Bead[]) {
  const store = { version: "v1", list };
  const asked: unknown[] = [];
  const sent: boolean[] = [];
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd !== "beads_list") throw new Error(cmd);
    asked.push(args?.known);
    const held = args?.known === store.version;
    sent.push(!held);
    return held ? { version: store.version } : { version: store.version, beads: store.list.map((b) => ({ ...b })) };
  });
  return { store, asked, sent, call };
}

describe("a board polling an unchanged task list", () => {
  it("gets the list once, keeps showing it, and shows a change within one poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const b = versioned([{ ...beads[0] }]);
    const el = boardView(host, b.call as never, false);
    await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.waitFor(() => expect(b.asked.length).toBeGreaterThanOrEqual(3));
    expect(b.asked.slice(0, 3)).toEqual(["", "v1", "v1"]);
    expect(b.sent.slice(0, 3)).toEqual([true, false, false]);
    expect(el.textContent).toContain("Make the button blue");

    b.store.version = "v2";
    b.store.list = [{ ...beads[0], title: "Make the button green" }];
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.waitFor(() => expect(el.textContent).toContain("Make the button green"));
  });

  it("asks for the whole list again after a failed read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const b = versioned([{ ...beads[0] }]);
    let fail = false;
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (fail) throw { kind: "failed", message: "bd: database is locked" };
      return b.call(cmd, args);
    });
    const el = boardView(host, call as never, false);
    await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
    fail = true;
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    fail = false;
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.waitFor(() => expect(b.asked.at(-1)).toBe(""));
    expect(b.sent.at(-1)).toBe(true);
  });

  it("still draws a guest's board from the host's snapshot, which has no version", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const asked: unknown[] = [];
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== "beads_list") throw { kind: "host_only", message: "no" };
      asked.push(args?.known);
      return beads;
    });
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(2));
    // Holding no version, it asks for the whole list every time.
    expect(new Set(asked)).toEqual(new Set([""]));
    expect(el.textContent).toContain("Make the button blue");
  });
});
