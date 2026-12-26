// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const reload = vi.fn();
vi.mock("./app", () => ({ call: (...a: unknown[]) => call(...a), render: vi.fn(), loadProjects: (...a: unknown[]) => reload(...a) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const { loadStop, stop, stopAll, stopBar, watchStop } = await import("./stop");
const { onStop } = await import("./stopSignal");
const running = { stopped: false, running: ["Terminals"], saved: true, global_key: true };

describe("the stop bar's errors", () => {
  beforeEach(() => {
    call.mockReset();
    stop.state = running;
    stop.error = stop.readError = "";
  });

  it("keeps a failed stop's message when the state is read again", async () => {
    stop.error = "Couldn't stop: no reply";
    call.mockResolvedValueOnce(running);
    await loadStop();
    expect(stopBar()!.textContent).toContain("Couldn't stop: no reply");
  });

  it("shows a failed stop and a failed read together", () => {
    stop.error = "Couldn't stop: no reply";
    stop.readError = "Couldn't read whether everything is stopped: no reply";
    const shown = [...stopBar()!.querySelectorAll(".stop-error")].map((e) => e.textContent);
    expect(shown).toEqual(["Couldn't stop: no reply", "Couldn't read whether everything is stopped: no reply"]);
  });

  it("shows both errors on the stopped bar too, and none when there are none", () => {
    stop.state = { ...running, stopped: true, at: 1 };
    expect(stopBar()!.querySelectorAll(".stop-error")).toHaveLength(0);
    stop.error = "Couldn't resume: no reply";
    stop.readError = "Couldn't read whether everything is stopped: no reply";
    expect(stopBar()!.querySelectorAll(".stop-error")).toHaveLength(2);
  });

  it("tells the window's pieces once when everything stops, not on each refresh", async () => {
    const told = vi.fn();
    const off = onStop(told);
    call.mockResolvedValueOnce({ ...running, stopped: true, at: 1 });
    await stopAll("key");
    call.mockResolvedValueOnce({ ...running, stopped: true, at: 1 });
    await loadStop();
    off();
    expect(told).toHaveBeenCalledTimes(1);
  });

  it("tells the window's pieces once when everything resumes, not on each refresh", async () => {
    const { onResume } = await import("./stopSignal");
    const told = vi.fn();
    const off = onResume(told);
    stop.state = { ...running, stopped: true, at: 1 };
    call.mockResolvedValueOnce({ ...running, stopped: true, at: 1 });
    await loadStop();
    expect(told).not.toHaveBeenCalled();
    call.mockResolvedValueOnce(running);
    await loadStop();
    call.mockResolvedValueOnce(running);
    await loadStop();
    off();
    expect(told).toHaveBeenCalledTimes(1);
  });

  it("drops a failed read once a read works", async () => {
    call.mockRejectedValueOnce({ kind: "failed", message: "no reply" });
    await loadStop();
    expect(stopBar()!.textContent).toContain("Couldn't read whether everything is stopped: something went wrong. Try again, and use Report a problem if it keeps happening.");
    call.mockResolvedValueOnce(running);
    await loadStop();
    expect(stopBar()).toBeNull();
  });

  it("shows a stop that failed, and Dismiss clears it", async () => {
    call.mockRejectedValueOnce({ kind: "failed", message: "no reply" });
    await stopAll("button");
    const bar = stopBar()!;
    expect(bar.textContent).toContain("Couldn't stop: something went wrong. Try again, and use Report a problem if it keeps happening.");
    [...bar.querySelectorAll("button")].find((b) => b.textContent === "Dismiss")!.click();
    expect(stop.error).toBe("");
    expect(stopBar()).toBeNull();
  });

  it("offers Retry on kitchens Resume couldn't reopen, and asks the core to reopen them", async () => {
    stop.dismissedReopen = "";
    stop.state = { ...running, not_reopened: ["api on studio: timed out"] };
    const bar = stopBar()!;
    expect(bar.textContent).toContain("Resumed, but couldn't reopen: api on studio: timed out");
    call.mockResolvedValueOnce({ ...running, not_reopened: [] });
    [...bar.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("stop_retry_reopen"));
    await vi.waitFor(() => expect(stopBar()).toBeNull());
  });

  it("names kitchens left suspended, with nothing to retry", () => {
    stop.dismissedReopen = "";
    stop.state = { ...running, left_suspended: ["yoke on local"] };
    const bar = stopBar()!;
    expect(bar.textContent).toContain("No project uses yoke on local any more, so it stays suspended.");
    expect(bar.textContent).not.toContain("couldn't reopen");
    expect([...bar.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Dismiss"]);
  });

  it("offers no Retry once the line is dismissed", () => {
    stop.state = { ...running, not_reopened: ["api on studio: timed out"] };
    [...stopBar()!.querySelectorAll("button")].find((b) => b.textContent === "Dismiss")!.click();
    expect(stopBar()).toBeNull();
  });

  it("names this Mac's node on the bar while it hasn't confirmed Stop, and not once it has", () => {
    stop.state = { ...running, stopped: true, at: 1, node_unconfirmed: true };
    const bar = stopBar()!;
    expect(bar.textContent).toContain("Not everything stopped");
    expect(bar.querySelector("li.stop-node")!.textContent).toBe("Agents on this Mac's node may still run: it hasn't confirmed Stop yet. Yoke keeps asking.");
    expect(bar.querySelector("li.stop-node button")).toBeNull();
    stop.state = { ...running, stopped: true, at: 1 };
    expect(stopBar()!.querySelector("li.stop-node")).toBeNull();
    expect(stopBar()!.textContent).toContain("Everything is stopped");
  });

  it("names the queue jump Resume waits for, and nothing once it has ended", () => {
    stop.state = { ...running, stopped: true, at: 1, settled: false, finishing: ["a pull request's move to the front of the merge queue"] };
    const bar = stopBar()!;
    expect(bar.textContent).toContain("Not everything stopped");
    expect(bar.querySelector("li.stop-waits")!.textContent).toBe("Stop is waiting for a pull request's move to the front of the merge queue to end. You can Resume after that.");
    expect(bar.querySelector<HTMLButtonElement>("button.stop-resume")!.disabled).toBe(true);
    stop.state = { ...running, stopped: true, at: 1, settled: true };
    expect(stopBar()!.querySelector("li.stop-waits")).toBeNull();
    expect(stopBar()!.textContent).toContain("Everything is stopped");
  });

  it("clears an old error when the next stop works", async () => {
    stop.error = "Couldn't stop: no reply";
    call.mockResolvedValueOnce({ ...running, stopped: true, at: 1 });
    await stopAll("key");
    expect(stop.error).toBe("");
    expect(stopBar()!.textContent).toContain("Everything is stopped");
  });
});

it("retries deferred project swarm setup once after Resume", async () => {
  call.mockReset();reload.mockClear();stop.state={...running,stopped:true};call.mockResolvedValue(running);
  await loadStop();expect(reload).toHaveBeenCalledTimes(1);
  await loadStop();expect(reload).toHaveBeenCalledTimes(1);
});

describe("⌘. in the window", () => {
  it("stops everything at once, even from a focused field, with no confirmation", async () => {
    call.mockReset();
    call.mockImplementation(async (cmd: string) => (cmd === "stop_all" ? { ...running, stopped: true } : running));
    stop.state = running;
    watchStop();
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    const swallowed = vi.fn((e: Event) => e.stopPropagation());
    field.addEventListener("keydown", swallowed);
    const press = new KeyboardEvent("keydown", { key: ".", metaKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(press);
    expect(call).toHaveBeenCalledWith("stop_all", { by: "key" });
    expect(press.defaultPrevented).toBe(true);
    expect(swallowed).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(stop.state?.stopped).toBe(true));
    field.remove();
  });
});
