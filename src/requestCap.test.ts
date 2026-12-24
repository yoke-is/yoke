// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { requestLimits } from "./requestCap";
import type { RequestLimits } from "./requestCapLogic";

afterEach(() => document.body.replaceChildren());

function fixture(saved: Record<string, RequestLimits>, ids = Object.keys(saved)) {
  const log: Record<string, RequestLimits[]> = Object.fromEntries(Object.entries(saved).map(([id, l]) => [id, [l]]));
  const view = (id: string) => ({ limit: log[id].at(-1)!, changes: log[id].length - 1, can_undo: log[id].length > 1 });
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    const x = args as { project: string; limit: RequestLimits; expect: number };
    if (cmd !== "request_cap" && x.expect !== log[x.project].length - 1) throw { message: "The limits changed." };
    if (cmd === "request_cap_set") log[x.project].push(x.limit);
    if (cmd === "request_cap_undo") log[x.project].push(log[x.project].at(-2)!);
    return view(x.project);
  });
  const ui = requestLimits(call as never, () => ids.map((id) => ({ id, name: id })) as never);
  document.body.append(ui.element);
  const box = (key: string) => ui.element.querySelector<HTMLInputElement>(`input[name="request-cap-${key}"]`)!;
  const type = (key: string, text: string) => { box(key).value = text; box(key).dispatchEvent(new Event("change")); };
  const says = () => ui.element.querySelector('[role="status"]')!.textContent;
  return { ...ui, call, log, box, type, says };
}

it("offers a limit for each role, saves each on its own and undoes the last", async () => {
  const f = fixture({ P: {} });
  await vi.waitFor(() => expect(f.box("admins").disabled).toBe(false));
  expect(f.box("per_day").closest("label")!.hidden).toBe(true);
  // Two boxes changed before the first is saved: both stand.
  f.type("leads", "5");
  f.type("collaborators", "2");
  await vi.waitFor(() => expect(f.says()).toBe("Saved: 2 a day for Collaborators."));
  expect(f.log.P.at(-1)).toEqual({ leads: 5, collaborators: 2 });
  f.element.querySelector<HTMLButtonElement>(".request-cap-undo")!.click();
  await vi.waitFor(() => expect(f.says()).toBe("Undone."));
  expect([f.box("leads").value, f.box("collaborators").value]).toEqual(["5", ""]);
  f.type("leads", "0");
  expect(f.says()).toContain("Pick a number from 1");
  expect(f.log.P).toHaveLength(4);
});

it("shows a limit saved for everyone together, until it is turned off", async () => {
  const f = fixture({ P: { per_day: 50 } });
  await vi.waitFor(() => expect(f.box("per_day").value).toBe("50"));
  expect(f.box("per_day").closest("label")!.hidden).toBe(false);
  f.type("admins", "9");
  await vi.waitFor(() => expect(f.log.P.at(-1)).toEqual({ per_day: 50, admins: 9 }));
  f.type("per_day", "");
  await vi.waitFor(() => expect(f.box("per_day").closest("label")!.hidden).toBe(true));
  expect(f.log.P.at(-1)).toEqual({ per_day: null, admins: 9 });
});

it("keeps each project's limits apart, and a refused save shows what is saved", async () => {
  const f = fixture({ P: { admins: 1 }, Q: { admins: 7 } });
  await vi.waitFor(() => expect(f.box("admins").value).toBe("1"));
  const pick = f.element.querySelector("select")!;
  pick.value = "Q";
  pick.dispatchEvent(new Event("change"));
  expect(f.box("admins").disabled).toBe(true);
  await vi.waitFor(() => expect(f.box("admins").value).toBe("7"));
  f.log.Q.push({ admins: 8 });
  // Return leaves the box focused.
  f.box("admins").focus();
  f.type("admins", "3");
  await vi.waitFor(() => expect(f.says()).toBe("The limits changed."));
  expect(f.box("admins").value).toBe("8");
  expect(f.log.P).toEqual([{ admins: 1 }]);
});

it("offers nothing while the limits can't be read, and reads them again at the next draw", async () => {
  const ids: string[] = [];
  const f = fixture({ P: { leads: 4 } }, ids);
  expect(f.element.hidden).toBe(true);
  expect(f.call).not.toHaveBeenCalled();
  f.call.mockRejectedValueOnce({ message: "bad file" });
  ids.push("P");
  f.refresh();
  await vi.waitFor(() => expect(f.says()).toBe("Couldn't read these limits: bad file"));
  expect(f.box("leads").disabled).toBe(true);
  f.refresh();
  await vi.waitFor(() => expect(f.box("leads").value).toBe("4"));
  expect([f.box("leads").disabled, f.says()]).toEqual([false, ""]);
});

it("keeps a number still being typed while another box saves", async () => {
  const f = fixture({ P: {} });
  await vi.waitFor(() => expect(f.box("admins").disabled).toBe(false));
  f.type("admins", "3");
  f.box("leads").focus();
  f.box("leads").value = "1";
  await vi.waitFor(() => expect(f.says()).toBe("Saved: 3 a day for Admins."));
  expect(f.box("leads").value).toBe("1");
});

it("still reads a project's limits again after a save for the one before it failed", async () => {
  const f = fixture({ P: {}, Q: { leads: 6 } });
  await vi.waitFor(() => expect(f.box("admins").disabled).toBe(false));
  let fail = (_: unknown) => {};
  f.call.mockImplementationOnce(() => new Promise((_, no) => { fail = no; }));
  f.type("admins", "3");
  await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(2));
  f.call.mockRejectedValueOnce({ message: "bad file" });
  const pick = f.element.querySelector("select")!;
  pick.value = "Q";
  pick.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(f.says()).toContain("bad file"));
  fail({ message: "disk full" });
  await new Promise((r) => setTimeout(r, 0));
  f.refresh();
  await vi.waitFor(() => expect(f.box("leads").value).toBe("6"));
});
