// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { relayUp: false } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const { watchRelay } = await import("./room");

afterEach(() => vi.useRealTimers());

describe("room controls and the relay", () => {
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

  it("while the relay doesn't answer, asks again soon, backing off up to the hourly check", async () => {
    vi.useFakeTimers();
    app.state.relayUp = false;
    app.call.mockReset();
    app.call.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(true);
    watchRelay(10_000, 1000);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(app.call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(app.call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect([app.state.relayUp, app.call.mock.calls.length]).toEqual([true, 3]);
    // Up: back to the slow check.
    await vi.advanceTimersByTimeAsync(9999);
    expect(app.call).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.call).toHaveBeenCalledTimes(4);
  });
});
