// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { relayUp: false } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const { roomRow, watchRelay } = await import("./room");
const project = { id: "p1" } as Parameters<typeof roomRow>[0];

afterEach(() => vi.useRealTimers());

describe("room controls and the relay", () => {
  it("has no Room row or Invite while the relay is down, and both once it answers", () => {
    app.call.mockResolvedValue(null);
    app.state.relayUp = false;
    expect(roomRow(project)).toEqual([]);
    app.state.relayUp = true;
    const row = roomRow(project);
    expect(row.map((el) => el.tagName)).toEqual(["DT", "DD"]);
    expect(row[0].textContent).toBe("Room");
  });

  it("checks at launch and hourly, and redraws only when the answer changes", async () => {
    vi.useFakeTimers();
    app.state.relayUp = false;
    app.render.mockClear();
    app.call.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    watchRelay(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect([app.state.relayUp, app.render.mock.calls.length]).toEqual([false, 0]);
    await vi.advanceTimersByTimeAsync(1000);
    expect([app.state.relayUp, app.render.mock.calls.length]).toEqual([true, 1]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.render).toHaveBeenCalledTimes(1);
    expect(app.call).toHaveBeenCalledWith("relay_up");
  });
});
