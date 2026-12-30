// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../logic";

vi.mock("../app", () => ({ call: vi.fn(), state: { status: new Map(), projects: [] } }));
const alone = vi.hoisted(() => ({ is: false }));
vi.mock("../logic", async (real) => ({ ...(await real<object>()), peopleOnly: () => alone.is }));

const call = vi.fn(async (..._a: unknown[]): Promise<unknown> => null);
const site = { id: "site", name: "Site" } as Project;

async function shown() {
  const { instantReplies } = await import("./instantReplies");
  const el = instantReplies(site, call as never)!;
  document.body.replaceChildren(el);
  const box = el.querySelector("input")!;
  await vi.waitFor(() => expect(call).toHaveBeenCalled());
  return { el, box, status: el.querySelector("[role=status]")! };
}

beforeEach(() => {
  alone.is = false;
  call.mockReset();
  call.mockResolvedValue({ on: false, trouble: null });
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("starts off, and a click turns it on for this project alone", async () => {
  const { box, status } = await shown();
  await vi.waitFor(() => expect(box.disabled).toBe(false));
  expect(call).toHaveBeenCalledWith("instant_replies", { id: "site" });
  expect(box.checked).toBe(false);
  call.mockResolvedValue({ on: true, trouble: null });
  box.click();
  await vi.waitFor(() => expect(box.disabled).toBe(false));
  expect(call).toHaveBeenLastCalledWith("set_instant_replies", { id: "site", on: true });
  expect(box.checked).toBe(true);
  expect(status.textContent).toBe("");
});

it("says why it doesn't work while it is on", async () => {
  call.mockResolvedValue({ on: true, trouble: "No Claude account has room for an instant reply." });
  const { box, status } = await shown();
  await vi.waitFor(() => expect(box.checked).toBe(true));
  expect(status.textContent).toBe("No Claude account has room for an instant reply. Until that changes, messages go without an instant reply.");
});

it("goes back when a change isn't saved, and can't be changed when it can't be read", async () => {
  const { box, status } = await shown();
  await vi.waitFor(() => expect(box.disabled).toBe(false));
  call.mockRejectedValue({ kind: "refused", message: "That didn't save." });
  box.click();
  await vi.waitFor(() => expect(status.textContent).not.toBe(""));
  expect([box.checked, box.disabled]).toEqual([false, false]);

  const again = await shown();
  await vi.waitFor(() => expect(again.status.textContent).not.toBe(""));
  expect(again.box.disabled).toBe(true);
});

it("isn't offered in a project with no agents", async () => {
  alone.is = true;
  const { instantReplies } = await import("./instantReplies");
  expect(instantReplies(site, call as never)).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

it("shows and takes back the reason as it changes, and drops a look that a click overtook", async () => {
  vi.useFakeTimers();
  call.mockResolvedValue({ on: true, trouble: null });
  const { box, status } = await shown();
  await vi.advanceTimersByTimeAsync(0);
  expect(status.textContent).toBe("");
  call.mockResolvedValue({ on: true, trouble: "AI is turned off in Settings." });
  await vi.advanceTimersByTimeAsync(3000);
  expect(status.textContent).toContain("AI is turned off in Settings.");
  call.mockResolvedValue({ on: true, trouble: null });
  await vi.advanceTimersByTimeAsync(3000);
  expect(status.textContent).toBe("");

  let late = (_: unknown) => {};
  call.mockImplementationOnce(() => new Promise((done) => { late = done; }));
  await vi.advanceTimersByTimeAsync(3000);
  call.mockResolvedValue({ on: false, trouble: null });
  box.click();
  await vi.advanceTimersByTimeAsync(0);
  late({ on: true, trouble: null });
  await vi.advanceTimersByTimeAsync(0);
  expect(box.checked).toBe(false);
});

it("keeps saying that a change failed, and writes the same reason only once", async () => {
  vi.useFakeTimers();
  call.mockResolvedValue({ on: true, trouble: "AI is turned off in Settings." });
  const { box, status } = await shown();
  await vi.advanceTimersByTimeAsync(0);
  const words = status.firstChild;
  await vi.advanceTimersByTimeAsync(6000);
  expect(status.firstChild).toBe(words);

  call.mockRejectedValueOnce({ kind: "refused", message: "That didn't save." });
  box.click();
  await vi.advanceTimersByTimeAsync(0);
  const said = status.textContent;
  expect(said).not.toContain("AI is turned off");
  await vi.advanceTimersByTimeAsync(9000);
  expect([status.textContent, box.checked]).toEqual([said, true]);
});
