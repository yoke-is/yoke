// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";

const openDialog = vi.fn();
vi.mock("./components/dialogs", () => ({ openDialog: (...a: unknown[]) => openDialog(...a) }));
vi.mock("./app", () => ({ state: { relayUp: true } }));

const project = { id: "p", name: "Project", folder: "/project", kitchen: { host: "local", name: "project" } };
const task = { id: "demo-1", title: "A task", status: "open", issue_type: "task", assignee: null as string | null, labels: [], dependencies: [] };
afterEach(() => { stopBoard(); document.body.replaceChildren(); openDialog.mockClear(); });

async function setup(over: Partial<typeof task> = {}, members: { id: string; name: string; admitted: boolean }[] = [], guest = false) {
  let bead = { ...task, ...over };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    // Copies, as a reply over IPC is: the board's own edits never reach "bd".
    if (cmd === "beads_list") return [{ ...bead }];
    if (cmd === "bead_show") return { bead: { ...bead }, comments: [] };
    if (cmd === "host_name") return "DROdio";
    if (cmd === "room_view") return members.length ? { online: true, hold: false, members, held: [] } : null;
    if (cmd === "bead_write") {
      const write = args!.write as { kind: string; assignee: string };
      if (write.kind === "assignee") bead = { ...bead, assignee: write.assignee || null };
      return "DROdio";
    }
    return null;
  });
  const el = boardView(project as never, call as never, guest, vi.fn(async () => true));
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card, .epic")).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer dl")).not.toBeNull());
  const pick = () => el.querySelector<HTMLSelectElement>(".drawer select.assignee-pick");
  return { el, call, pick };
}
const options = (s: HTMLSelectElement | null) => [...(s?.options ?? [])].map((o) => o.textContent);

it("offers the host and + Invite people while the host is the only person", async () => {
  const { pick } = await setup();
  await vi.waitFor(() => expect(options(pick())).toEqual(["Nobody", "DROdio", "+ Invite people"]));
  expect(pick()!.value).toBe("");
});

it("assigns the task to the person picked, with an Undo", async () => {
  const { pick, call, el } = await setup();
  await vi.waitFor(() => expect(options(pick())).toContain("DROdio"));
  pick()!.value = "DROdio";
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "DROdio" } }));
  await vi.waitFor(() => expect(el.textContent).toContain("Assigned to DROdio."));
  expect(pick()!.value).toBe("DROdio");
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "" } }));
});

it("+ Invite people opens the invite and leaves the assignee as it was", async () => {
  const { pick, call } = await setup();
  await vi.waitFor(() => expect(options(pick())).toContain("+ Invite people"));
  const invite = [...pick()!.options].find((o) => o.textContent === "+ Invite people")!;
  pick()!.value = invite.value;
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(openDialog).toHaveBeenCalledWith("invite", "p"));
  expect(pick()!.value).toBe("");
  expect(call).not.toHaveBeenCalledWith("bead_write", expect.objectContaining({ write: expect.objectContaining({ kind: "assignee" }) }));
});

it("lists the room's admitted people instead of the invite", async () => {
  const { pick } = await setup({ assignee: "cl-106" }, [{ id: "1", name: "Sam", admitted: true }, { id: "2", name: "Kim", admitted: false }]);
  await vi.waitFor(() => expect(options(pick())).toEqual(["Nobody", "DROdio", "Sam", "cl-106"]));
  expect(pick()!.value).toBe("cl-106");
});

it("a guest sees who has the task, not a picker", async () => {
  const { el, pick } = await setup({ assignee: "Sam" }, [], true);
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-assignee")?.textContent).toContain("Sam"));
  expect(pick()).toBeNull();
});

it("Undo puts back the person who had the task before", async () => {
  const { pick, call, el } = await setup({ assignee: "cl-106" });
  await vi.waitFor(() => expect(options(pick())).toContain("DROdio"));
  expect(pick()!.value).toBe("cl-106");
  pick()!.value = "DROdio";
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(el.textContent).toContain("Assigned to DROdio."));
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Undo")!.click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "demo-1", write: { kind: "assignee", assignee: "cl-106" } }));
  await vi.waitFor(() => expect(pick()!.value).toBe("cl-106"));
});

it("when picks fail, the picker shows what bd holds", async () => {
  const { pick, call } = await setup({ assignee: "cl-106" });
  await vi.waitFor(() => expect(options(pick())).toContain("DROdio"));
  const original = call.getMockImplementation()!;
  const pending: ((e: unknown) => void)[] = [];
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) =>
    cmd === "bead_write" ? new Promise((_, fail) => pending.push(fail)) : original(cmd, args)) as never);
  pick()!.value = "DROdio";
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pick()!.value = "";
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  for (const fail of pending) fail({ kind: "failed", message: "bd is busy" });
  await vi.waitFor(() => expect(pick()!.value).toBe("cl-106"));
});

it("a failed write doesn't undo a later pick", async () => {
  const { pick, call } = await setup({ assignee: "cl-106" });
  await vi.waitFor(() => expect(options(pick())).toContain("DROdio"));
  const original = call.getMockImplementation()!;
  const pending = new Map<string, { ok: () => void; fail: (e: unknown) => void }>();
  call.mockImplementation(((cmd: string, args?: Record<string, unknown>) => {
    if (cmd !== "bead_write") return original(cmd, args);
    const who = (args!.write as { assignee: string }).assignee;
    return new Promise((ok, fail) => pending.set(who, { ok: () => ok(original(cmd, args)), fail }));
  }) as never);
  pick()!.value = "DROdio";
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(pending.has("DROdio")).toBe(true));
  pick()!.value = "";
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(pending.has("")).toBe(true));
  // The first pick fails while the second is on its way; once the second lands, it's what shows.
  pending.get("DROdio")!.fail({ kind: "failed", message: "bd is busy" });
  pending.get("")!.ok();
  await vi.waitFor(() => expect(pick()!.value).toBe(""));
  await new Promise((r) => setTimeout(r, 50));
  expect(pick()!.value).toBe("");
});

it("the host can pick an assignee for a task already in progress", async () => {
  const { pick } = await setup({ assignee: null, status: "in_progress" });
  await vi.waitFor(() => expect(options(pick())).toContain("DROdio"));
});

it("+ Invite people keeps showing an assignee whose name differs only in case", async () => {
  const { pick } = await setup({ assignee: "drodio" });
  await vi.waitFor(() => expect(options(pick())).toContain("+ Invite people"));
  expect(pick()!.value).toBe("DROdio");
  pick()!.value = [...pick()!.options].find((o) => o.textContent === "+ Invite people")!.value;
  pick()!.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(openDialog).toHaveBeenCalled());
  expect(pick()!.value).toBe("DROdio");
});
