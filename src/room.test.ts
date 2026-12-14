// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { relayUp: false } }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./chat", () => ({ replaceThread: vi.fn() }));
vi.mock("./context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const auth = vi.hoisted(() => ({ signedIn: vi.fn((_what: string, then: () => void) => then()) }));
vi.mock("./signin", () => auth);

const { watchRelay, prepareInvite, roomFacts } = await import("./room");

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

it("opening existing room controls neither signs in nor creates another room", async () => {
  app.call.mockReset(); auth.signedIn.mockClear();
  app.call.mockResolvedValue({ online: true, hold: false, members: [], held: [] });
  await prepareInvite({ id: "existing", name: "Yoke" } as any);
  expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["room_view"]);
  expect(auth.signedIn).not.toHaveBeenCalled();
});
it("failed sharing-state reads show a retryable error without creating a room", async () => {
  app.call.mockReset(); auth.signedIn.mockClear(); app.call.mockRejectedValue(new Error("locked"));
  await prepareInvite({ id: "unreadable", name: "Yoke" } as any);
  expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["room_view"]);
  expect(auth.signedIn).not.toHaveBeenCalled();
});

it("shows the sharing-state read error in the invite controls", async () => {
  app.call.mockReset(); app.call.mockRejectedValue(new Error("Sharing store is locked"));
  const p = { id: "read-error", name: "Yoke" } as any;
  await prepareInvite(p);
  expect(roomFacts(p).textContent).toContain("Could not read this project's sharing state. Try again.");
  expect(roomFacts(p).textContent).not.toContain("Sharing store is locked");
  app.call.mockResolvedValue({ online: true, hold: false, members: [], held: [] });
  await prepareInvite(p);
  expect(roomFacts(p).textContent).not.toContain("Could not read");
});
it("concurrent invite actions create a missing room only once", async () => {
  app.call.mockReset(); auth.signedIn.mockClear();
  let finish!: (view: any) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  app.call.mockImplementation((cmd: string) => cmd === "room_view" ? Promise.resolve(null) : pending);
  const p = { id: "new-concurrent", name: "Yoke" } as any;
  await Promise.all([prepareInvite(p), prepareInvite(p)]);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "room_create")).toHaveLength(1);
  finish({ online: true, hold: false, members: [], held: [] });
  await Promise.resolve();
});

it("a later successful read clears an earlier read error", async () => {
  const { listen } = await import("@tauri-apps/api/event");
  const { watchRooms } = await import("./room");
  vi.mocked(listen).mockClear();
  watchRooms();
  const changed = vi.mocked(listen).mock.calls.find(([name]) => name === "room-changed")![1] as (e: { payload: string }) => Promise<void>;
  app.call.mockReset(); app.call.mockRejectedValue(new Error("Sharing store is locked"));
  const p = { id: "read-then-ok", name: "Yoke" } as any;
  await prepareInvite(p);
  expect(roomFacts(p).textContent).toContain("Could not read this project's sharing state.");
  app.call.mockReset(); app.call.mockResolvedValue(null);
  await changed({ payload: p.id });
  expect(roomFacts(p).textContent).not.toContain("Could not read");
});
