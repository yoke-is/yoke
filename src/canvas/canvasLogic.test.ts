import { afterEach, describe, expect, it, vi } from "vitest";
import { hasCanvas, SaveQueue, type SaveState, attachedCanvases, canvasPath, newCanvasId } from "./canvasLogic";

const scene = (text: string, empty = false) => ({ text, empty });

afterEach(() => vi.useRealTimers());

describe("SaveQueue", () => {
  it("writes once, a second after edits stop, with the newest scene", async () => {
    vi.useFakeTimers();
    const write = vi.fn(async () => {});
    const q = new SaveQueue(write);
    q.push(scene("a"));
    await vi.advanceTimersByTimeAsync(600);
    q.push(scene("b"));
    await vi.advanceTimersByTimeAsync(600);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(write.mock.calls).toEqual([[scene("b")]]);
  });

  it("writes an unsaved edit at once on flush, and a flush with nothing new writes nothing", async () => {
    const write = vi.fn(async () => {});
    const q = new SaveQueue(write);
    q.push(scene("a"));
    await q.flush();
    await q.flush();
    expect(write.mock.calls).toEqual([[scene("a")]]);
  });

  it("never runs two writes at once", async () => {
    let inFlight = 0;
    let most = 0;
    let release = () => {};
    const write = vi.fn(async () => {
      most = Math.max(most, ++inFlight);
      if (write.mock.calls.length === 1) await new Promise<void>((r) => (release = r));
      inFlight--;
    });
    const q = new SaveQueue(write);
    q.push(scene("a"));
    const first = q.flush();
    await vi.waitFor(() => expect(inFlight).toBe(1));
    q.push(scene("b"));
    const second = q.flush();
    release();
    await Promise.all([first, second]);
    expect(most).toBe(1);
    expect(write.mock.calls).toEqual([[scene("a")], [scene("b")]]);
  });

  it("keeps a failed write for the next flush and says why it failed", async () => {
    const states: SaveState[] = [];
    const write = vi.fn().mockRejectedValueOnce({ kind: "failed", message: "disk full" }).mockResolvedValue(undefined);
    const q = new SaveQueue(write, (s) => states.push(s));
    q.push(scene("a"));
    await q.flush();
    expect(states.at(-1)).toEqual({ kind: "failed", error: { kind: "failed", message: "disk full" } });
    await q.flush();
    expect(write.mock.calls).toEqual([[scene("a")], [scene("a")]]);
    expect(states.at(-1)).toEqual({ kind: "saved" });
  });

  it("drops a failed write that a newer edit replaced", async () => {
    let fail = true;
    const write = vi.fn(async () => {
      if (fail) {
        fail = false;
        q.push(scene("b"));
        throw new Error("offline");
      }
    });
    const q: SaveQueue = new SaveQueue(write);
    q.push(scene("a"));
    await q.flush();
    await q.flush();
    expect(write.mock.calls).toEqual([[scene("a")], [scene("b")]]);
  });
});

describe("SaveQueue after a failed write", () => {
  it("tries again on its own a few seconds later, and says when nothing is unsaved", async () => {
    vi.useFakeTimers();
    const write = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const q = new SaveQueue(write, () => {}, 1000, 5000);
    q.push(scene("a"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(q.unsaved).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(write).toHaveBeenCalledTimes(2);
    expect(q.unsaved).toBe(false);
  });
});

describe("SaveQueue's end", () => {
  it("never tries again an error that the same scene can't get past", async () => {
    vi.useFakeTimers();
    const write = vi.fn().mockRejectedValue({ kind: "invalid", message: "this canvas is 21.0 MB" });
    const q = new SaveQueue(write, () => {}, 1000, 5000);
    q.push(scene("a"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(q.unsaved).toBe(true);
  });

  it("tries again an error a later attempt can get past, such as bd's output not parsing", async () => {
    vi.useFakeTimers();
    const write = vi.fn().mockRejectedValueOnce({ kind: "parse", message: "bd json" }).mockResolvedValue(undefined);
    const q = new SaveQueue(write, () => {}, 1000, 5000);
    q.push(scene("a"));
    await vi.advanceTimersByTimeAsync(6000);
    expect(write).toHaveBeenCalledTimes(2);
    expect(q.unsaved).toBe(false);
  });

  it("waits twice as long after each failure in a row, up to five minutes", async () => {
    vi.useFakeTimers();
    const at: number[] = [];
    const write = vi.fn(async () => {
      at.push(Date.now());
      throw { kind: "failed", message: "host offline" };
    });
    const q = new SaveQueue(write, () => {}, 1000, 5000);
    const start = Date.now();
    q.push(scene("a"));
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    q.dispose();
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    expect(at[0] - start).toBe(1000);
    expect(gaps.slice(0, 7)).toEqual([5000, 10000, 20000, 40000, 80000, 160000, 300000]);
  });

  it("starts the backoff over with each new edit", async () => {
    vi.useFakeTimers();
    let fail = 0;
    const at: number[] = [];
    const write = vi.fn(async () => {
      at.push(Date.now());
      if (fail-- > 0) throw { kind: "failed", message: "host offline" };
    });
    const q = new SaveQueue(write, () => {}, 1000, 5000);
    fail = 3;
    q.push(scene("a"));
    await vi.advanceTimersByTimeAsync(1000 + 5000 + 10000 + 20000);
    expect(write).toHaveBeenCalledTimes(4);
    fail = 1;
    q.push(scene("b"));
    await vi.advanceTimersByTimeAsync(1000 + 5000);
    expect(at.at(-1)! - at.at(-2)!).toBe(5000);
    // Three failures in a row would put the next try 20 s out; a new edit retries 5 s after its own failure.
    fail = 4;
    q.push(scene("c"));
    await vi.advanceTimersByTimeAsync(1000 + 5000 + 10000);
    q.push(scene("d"));
    const before = write.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000 + 5000);
    expect(write.mock.calls.length - before).toBe(2);
    expect(at.at(-1)! - at.at(-2)!).toBe(5000);
    q.dispose();
  });

  it("says nothing when a write lands after it was disposed", async () => {
    let land = () => {};
    const states: SaveState[] = [];
    const q = new SaveQueue(() => new Promise<void>((r) => (land = r)), (s) => states.push(s));
    q.push(scene("a"));
    const done = q.flush();
    await vi.waitFor(() => expect(states).toEqual([{ kind: "saving" }]));
    q.dispose();
    land();
    await done;
    expect(states).toEqual([{ kind: "saving" }]);
  });

  it("drops a write that fails after it was disposed, and says nothing about it", async () => {
    let fail: (e: unknown) => void = () => {};
    const states: SaveState[] = [];
    const q = new SaveQueue(() => new Promise<void>((_, r) => (fail = r)), (s) => states.push(s));
    q.push(scene("a"));
    const done = q.flush();
    await vi.waitFor(() => expect(states).toEqual([{ kind: "saving" }]));
    q.dispose();
    fail(new Error("offline"));
    await done;
    expect(q.unsaved).toBe(false);
    expect(states).toEqual([{ kind: "saving" }]);
  });

  it("writes nothing more once disposed, not even a retry already scheduled", async () => {
    vi.useFakeTimers();
    const write = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const q = new SaveQueue(write, () => {}, 1000, 5000);
    q.push(scene("a"));
    await vi.advanceTimersByTimeAsync(1000);
    q.dispose();
    q.push(scene("b"));
    await q.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(write).toHaveBeenCalledTimes(1);
    expect(q.unsaved).toBe(false);
  });
});

describe("hasCanvas", () => {
  it("is on epics and tasks only", () => {
    expect(hasCanvas("epic")).toBe(true);
    expect(hasCanvas("task")).toBe(true);
    expect(hasCanvas("bug")).toBe(false);
    expect(hasCanvas("")).toBe(false);
  });
});

describe("a bead's canvases", () => {
  it("are the ones its comments name, each once, in the order they were added", () => {
    const comments = [
      { text: "Canvas: .yoke/canvas/t-1/canvas.excalidraw (drawn in Yoke; opens in Excalidraw)." },
      { text: "Canvas: .yoke/canvas/t-1/mf3k2a-0z1q.excalidraw (drawn in Yoke; opens in Excalidraw). A picture of it sits beside it at .yoke/canvas/t-1/mf3k2a-0z1q.png when Yoke could draw one." },
      { text: "See .yoke/canvas/t-1/canvas.excalidraw again, and .yoke/canvas/t-12/other.excalidraw on another bead." },
      { text: "A dot in the id is no canvas: .yoke/canvas/t-1/a.b.excalidraw" },
    ];
    expect(attachedCanvases("t-1", comments)).toEqual(["canvas", "mf3k2a-0z1q"]);
    expect(attachedCanvases("t-12", comments)).toEqual(["other"]);
    expect(attachedCanvases("t-2", comments)).toEqual([]);
  });

  it("takes a bead id's dots literally", () => {
    expect(attachedCanvases("yoke-1.2", [{ text: ".yoke/canvas/yoke-1x2/c.excalidraw" }])).toEqual([]);
    expect(attachedCanvases("yoke-1.2", [{ text: ".yoke/canvas/yoke-1.2/c.excalidraw" }])).toEqual(["c"]);
  });

  it("each live at a path the backend accepts, and a new one's id sorts by when it was made", () => {
    expect(canvasPath("t-1", "c1")).toBe(".yoke/canvas/t-1/c1.excalidraw");
    const id = newCanvasId(1_700_000_000_000, () => 0.5);
    expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/);
    expect(newCanvasId(1_700_000_000_000, () => 0)).toMatch(/-0000$/);
    expect(newCanvasId(1_700_000_000_000, () => 0.999999) < newCanvasId(1_700_000_000_001, () => 0)).toBe(true);
  });
});
