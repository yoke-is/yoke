// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const action = {
  id: "A1",
  at: 1,
  project: "d",
  kind: "own_team",
  summary: "Gave Orchard its own Concierge, started in /d. Before, it shared Yoke's.",
  before: { host: "local", name: "yoke" },
  after: { host: "local", name: "d" },
  undone: false,
};
const backend = async (cmd: string) => (cmd === "last_project_action" ? action : cmd === "team_offer" ? false : null);
const app = {
  call: vi.fn(backend),
  render: vi.fn(),
  loadProjects: vi.fn(async () => undefined),
  state: { role: "host", projects: [] as unknown[] },
};
vi.mock("../app", () => app);
const events = vi.hoisted(() => ({ listen: vi.fn(async (..._args: unknown[]) => () => undefined) }));
vi.mock("@tauri-apps/api/event", () => events);

const yoke = { id: "y", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const d = { id: "d", name: "Orchard", folder: "/d", kitchen: { host: "local", name: "d" } };
const settle = () => new Promise((r) => setTimeout(r, 0));

// Each test uses its own project id, since the line keeps per-project state for the session.
afterEach(() => app.call.mockImplementation(backend));

describe("the own-team line", () => {
  it("shows Undo for an action on disk with nothing in memory, as after a restart, until Done dismisses it for good", async () => {
    const { teamLine } = await import("./team");
    app.state.projects = [yoke, d];
    teamLine(d as never);
    await settle();
    const line = teamLine(d as never)!;
    expect(line.textContent).toContain("Undo");
    expect(app.call).toHaveBeenCalledWith("last_project_action", { id: "d" });

    app.call.mockImplementation((async () => null) as never);
    [...line.querySelectorAll("button")].find((b) => b.textContent === "Done")!.click();
    await settle();
    expect(app.call).toHaveBeenCalledWith("dismiss_project_action", { action: "A1" });
    expect(teamLine(d as never)).toBeNull();
  });

  it("never brings back an Undo closed while an older read was on its way", async () => {
    const { teamLine, noteLatest } = await import("./team");
    const e = { ...d, id: "e", name: "Eve" };
    app.state.projects = [yoke, e];
    let release: (a: unknown) => void = () => undefined;
    const eAction = { ...action, id: "A2", project: "e" };
    app.call.mockImplementation((async (cmd: string) => (cmd === "last_project_action" ? eAction : cmd === "team_offer" ? false : null)) as never);
    teamLine(e as never);
    await settle();
    // A second read starts and is held, then the person closes the Undo.
    app.call.mockImplementation(((cmd: string) =>
      cmd === "last_project_action" ? new Promise((r) => (release = r)) : Promise.resolve(cmd === "team_offer" ? false : null)) as never);
    const late = noteLatest("e");
    app.call.mockImplementation((async () => null) as never);
    [...teamLine(e as never)!.querySelectorAll("button")].find((b) => b.textContent === "Done")!.click();
    await settle();
    release(eAction);
    await late;
    expect(teamLine(e as never)).toBeNull();
  });

  it("reads the log again after a failed read", async () => {
    vi.useFakeTimers();
    try {
      const { teamLine } = await import("./team");
      const f = { ...d, id: "f", name: "Fay" };
      app.state.projects = [yoke, f];
      let reads = 0;
      app.call.mockImplementation((async (cmd: string) => {
        if (cmd !== "last_project_action") return cmd === "team_offer" ? false : null;
        reads++;
        if (reads === 1) throw { kind: "failed", message: "busy" };
        return { ...action, id: "A3", project: "f" };
      }) as never);
      teamLine(f as never);
      await vi.advanceTimersByTimeAsync(0);
      expect(teamLine(f as never)).toBeNull();
      await vi.advanceTimersByTimeAsync(30_000);
      teamLine(f as never);
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(2);
      expect(teamLine(f as never)!.textContent).toContain("Undo");
    } finally {
      vi.useRealTimers();
    }
  });
});

it("offers nothing to a project that merely shares a swarm, and never asks for the old sharing offer", async () => {
  const {teamLine}=await import("./team");
  app.call.mockClear();
  app.call.mockImplementation((async (cmd:string)=>cmd==="team_offer"?true:null) as never);
  const shared={...d,id:"shared-old",kitchen:yoke.kitchen};
  teamLine(shared as never);await settle();
  expect(teamLine(shared as never)).toBeNull();
  expect(app.call.mock.calls.some(([cmd])=>cmd==="team_offer")).toBe(false);
});

it("offers Undo for an automatic swarm separation, moving the project back to the swarm it shared", async () => {
  const { teamLine } = await import("./team");
  const g = { ...d, id: "g", name: "Gus", kitchen: { host: "local", name: "gus" } };
  app.state.projects = [yoke, g];
  const separated = { ...action, id: "A4", project: "g", kind: "own_team", summary: "Prepared Gus's own swarm in /d.", after: g.kitchen };
  app.call.mockImplementation((async (cmd: string) => (cmd === "last_project_action" ? separated : null)) as never);
  teamLine(g as never);
  await settle();
  const line = teamLine(g as never)!;
  expect(line.textContent).toContain("Undo moves it back to Yoke's Concierge");
  [...line.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("undo_project_action", { action: "A4" });
});

it("offers its own swarm again to a project that shares by choice, as read after a restart", async () => {
  const { teamLine } = await import("./team");
  const k = { ...d, id: "k", name: "Kit", kitchen: yoke.kitchen };
  app.state.projects = [yoke, k];
  const undone = { ...action, id: "A5", project: "k", kind: "own_team", summary: "Prepared Kit's own swarm in /d.", after: { host: "local", name: "kit" }, undone: true };
  const again = { ...undone, id: "A6", undone: false };
  let given = false;
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "give_own_team") given = true;
    if (cmd === "last_project_action" || cmd === "give_own_team") return given ? again : null;
    return cmd === "team_shared_choice" && !given ? undone : null;
  }) as never);
  teamLine(k as never);
  await settle();
  const line = teamLine(k as never)!;
  expect(line.textContent).toContain("Shares Yoke's swarm.");
  [...line.querySelectorAll("button")].find((b) => b.textContent === "Give it its own swarm")!.click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("give_own_team", { id: "k" });
  // What it just did comes back with its Undo, in place of the sharing line.
  const after = teamLine(k as never)!;
  expect(after.textContent).toContain("Undo");
  expect(after.textContent).not.toContain("Shares");
});

it("shows the sharing line as soon as Undo moves a project back", async () => {
  const { teamLine } = await import("./team");
  const m = { ...d, id: "m", name: "Mo", kitchen: { host: "local", name: "mo" } };
  app.state.projects = [yoke, m];
  const separated = { ...action, id: "A7", project: "m", kind: "own_team", summary: "Prepared Mo's own swarm in /d.", after: m.kitchen };
  let back = false;
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "undo_project_action") back = true;
    if (cmd === "last_project_action") return back ? null : separated;
    return back && cmd !== "dismiss_project_action" ? { ...separated, undone: true } : null;
  }) as never);
  teamLine(m as never);
  await settle();
  [...teamLine(m as never)!.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click();
  await settle();
  expect(teamLine(m as never)!.textContent).toContain("Shares Yoke's swarm.");
});

it("sends one request for a double-click on Give it its own swarm or Undo", async () => {
  const { teamLine } = await import("./team");
  const q = { ...d, id: "q", name: "Quin", kitchen: yoke.kitchen };
  app.state.projects = [yoke, q];
  const undone = { ...action, id: "A8", project: "q", kind: "own_team", summary: "Prepared Quin's own swarm in /d.", after: { host: "local", name: "quin" }, undone: true };
  const again = { ...undone, id: "A9", undone: false };
  let finish = () => {};
  let given = false;
  app.call.mockClear();
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "team_shared_choice") return given ? null : undone;
    if (cmd === "last_project_action") return given ? again : null;
    if (cmd === "give_own_team" || cmd === "undo_project_action") {
      await new Promise<void>((r) => (finish = r));
      given = cmd === "give_own_team";
      return given ? again : { ...again, undone: true };
    }
    return null;
  }) as never);
  teamLine(q as never);
  await settle();
  const give = [...teamLine(q as never)!.querySelectorAll("button")].find((b) => b.textContent === "Give it its own swarm")!;
  give.click();
  give.click();
  const busy = [...teamLine(q as never)!.querySelectorAll("button")].find((b) => b.textContent === "Preparing…")!;
  expect(busy.disabled).toBe(true);
  finish();
  await settle();
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "give_own_team")).toHaveLength(1);

  const undo = [...teamLine(q as never)!.querySelectorAll("button")].find((b) => b.textContent === "Undo")!;
  undo.click();
  undo.click();
  expect([...teamLine(q as never)!.querySelectorAll("button")].find((b) => b.textContent === "Undoing…")!.disabled).toBe(true);
  finish();
  await settle();
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "undo_project_action")).toHaveLength(1);
});

it.each(["claude_pointer", "codex_hooks"])("gives an earlier action its Undo back once one that changed a file (%s) is undone or closed", async (kind) => {
  const { teamLine } = await import("./team");
  for (const [id, press, cmd] of [[`${kind}-undo`, "Undo", "undo_project_action"], [`${kind}-done`, "Done", "dismiss_project_action"]] as const) {
    const q = { ...d, id, name: id.toUpperCase() };
    app.state.projects = [yoke, q];
    const added = { ...action, id: `${id}-added`, project: id, summary: "Prepared its own swarm." };
    const pointer = { ...action, id: `${id}-pointer`, project: id, kind, summary: "Changed one file." };
    let open: unknown = pointer;
    app.call.mockImplementation((async (c: string) => {
      if (c === cmd) {
        open = added;
        return { ...pointer, undone: c === "undo_project_action" };
      }
      return c === "last_project_action" ? open : null;
    }) as never);
    teamLine(q as never);
    await settle();
    [...teamLine(q as never)!.querySelectorAll("button")].find((b) => b.textContent === press)!.click();
    await settle();
    await settle();
    expect(teamLine(q as never)?.textContent).toContain("Prepared its own swarm.");
  }
});

it("shows a file removed while the project got its own swarm, then the move once that is closed", async () => {
  const { teamLine } = await import("./team");
  const v = { ...d, id: "v", name: "Vi", kitchen: yoke.kitchen };
  app.state.projects = [yoke, v];
  const moved = { ...action, id: "V1", project: "v", summary: "Prepared Vi's own swarm." };
  const removed = { ...action, id: "V2", project: "v", kind: "codex_hooks", summary: "Removed a file." };
  let open: unknown = null;
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "give_own_team") {
      open = removed;
      return moved;
    }
    if (cmd === "dismiss_project_action") open = moved;
    if (cmd === "team_shared_choice") return open ? null : { ...moved, undone: true };
    return cmd === "last_project_action" ? open : null;
  }) as never);
  const press = async (label: string) => {
    [...teamLine(v as never)!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
    await settle();
    await settle();
  };
  teamLine(v as never);
  await settle();
  await press("Give it its own swarm");
  expect(teamLine(v as never)!.textContent).toContain("Removed a file.");
  await press("Done");
  expect(teamLine(v as never)!.textContent).toContain("Prepared Vi's own swarm.");
});

it("shows nothing for a project Yoke just added, though the add is on disk with its Undo", async () => {
  const { teamLine } = await import("./team");
  const n = { ...d, id: "new", name: "Alligator Simulator", folder: "/Projects/AlligatorSimulator" };
  app.state.projects = [yoke, n];
  const added = {
    ...action,
    id: "A10",
    project: "new",
    kind: "added",
    summary: "Added Alligator Simulator with its own swarm in /Projects/AlligatorSimulator, and set up beads there.",
    before: undefined,
  };
  app.call.mockImplementation((async (cmd: string) => (cmd === "last_project_action" ? added : null)) as never);
  teamLine(n as never);
  await settle();
  expect(app.call).toHaveBeenCalledWith("last_project_action", { id: "new" });
  expect(teamLine(n as never)).toBeNull();
});

it("shows a file removed after the log was first read, without a restart", async () => {
  const { teamLine, watchActions } = await import("./team");
  const w = { ...d, id: "w", name: "Wen" };
  app.state.projects = [yoke, w];
  let open: unknown = null;
  app.call.mockImplementation((async (cmd: string) => (cmd === "last_project_action" ? open : null)) as never);
  watchActions();
  teamLine(w as never);
  await settle();
  expect(teamLine(w as never)).toBeNull();
  open = { ...action, id: "W1", project: "w", kind: "codex_hooks", summary: "Removed a file." };
  const told = events.listen.mock.calls.find(([name]) => name === "project-action")![1] as (e: { payload: string }) => void;
  told({ payload: "w" });
  await settle();
  expect(teamLine(w as never)!.textContent).toContain("Removed a file.");
});

it("takes away a line whose action Yoke closed while the window was reading it", async () => {
  const { teamLine, watchActions } = await import("./team");
  const z = { ...d, id: "z", name: "Zoe" };
  app.state.projects = [yoke, z];
  const open = { ...action, id: "Z1", project: "z", summary: "Prepared Zoe's own swarm." };
  const answers: ((a: unknown) => void)[] = [];
  app.call.mockImplementation(((cmd: string) => (cmd === "last_project_action" ? new Promise((r) => answers.push(r)) : Promise.resolve(null))) as never);
  watchActions();
  const told = events.listen.mock.calls.filter(([name]) => name === "project-action").at(-1)![1] as (e: { payload: string }) => void;
  told({ payload: "z" });
  told({ payload: "z" });
  // The read after it was closed answers first, the one from before it last.
  answers[1](null);
  await settle();
  answers[0](open);
  await settle();
  expect(teamLine(z as never)).toBeNull();
});

it.each([["is done", true], ["fails", false]])("names what was pressed until its Undo %s, then what the log holds", async (_how, works) => {
  const { teamLine, watchActions } = await import("./team");
  const id = works ? "u1" : "u2";
  const u = { ...d, id, name: "Uma" };
  app.state.projects = [yoke, u];
  const removed = { ...action, id: `${id}-file`, project: id, kind: "codex_hooks", summary: "Removed a file." };
  const moved = { ...action, id: `${id}-move`, project: id, summary: "Prepared Uma's own swarm." };
  let open: unknown = removed;
  let finish = () => {};
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "last_project_action") return open;
    if (cmd !== "undo_project_action") return null;
    open = moved;
    await new Promise<void>((ok) => (finish = ok));
    if (works) return { ...removed, undone: true };
    open = removed;
    throw { kind: "invalid", message: "Another file is there now." };
  }) as never);
  watchActions();
  const told = events.listen.mock.calls.filter(([name]) => name === "project-action").at(-1)![1] as (e: { payload: string }) => void;
  teamLine(u as never);
  await settle();
  [...teamLine(u as never)!.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click();
  told({ payload: id });
  await settle();
  expect(teamLine(u as never)!.textContent).toContain("Removed a file.");
  expect(teamLine(u as never)!.textContent).toContain("Undoing…");
  finish();
  await settle();
  await settle();
  expect(teamLine(u as never)!.textContent).toContain(works ? "Prepared Uma's own swarm." : "Removed a file.");
  expect(teamLine(u as never)!.textContent).not.toContain("Undoing…");
});

it("each project's line waits for its own Undo, whatever finishes elsewhere, and can't be closed meanwhile", async () => {
  const { teamLine } = await import("./team");
  const two = [{ ...d, id: "v1", name: "Vera" }, { ...d, id: "v2", name: "Walt" }];
  app.state.projects = [yoke, ...two];
  const finish = new Map<string, () => void>();
  app.call.mockImplementation((async (cmd: string, args: { id: string; action: string }) => {
    if (cmd === "last_project_action") return { ...action, id: `${args.id}-a`, project: args.id, summary: `Changed ${args.id}.` };
    if (cmd !== "undo_project_action") return null;
    await new Promise<void>((ok) => finish.set(args.action, ok));
    return { ...action, undone: true };
  }) as never);
  const buttons = (p: unknown) => [...teamLine(p as never)!.querySelectorAll("button")].map((b) => [b.textContent, b.disabled]);
  for (const p of two) teamLine(p as never);
  await settle();
  for (const p of two) [...teamLine(p as never)!.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click();
  expect(two.map(buttons)).toEqual([[["Undoing…", true], ["Done", true]], [["Undoing…", true], ["Done", true]]]);
  finish.get("v1-a")!();
  await settle();
  await settle();
  expect(two.map(buttons)).toEqual([[["Undo", false], ["Done", false]], [["Undoing…", true], ["Done", true]]]);
  finish.get("v2-a")!();
  await settle();
  await settle();
  expect(buttons(two[1])).toEqual([["Undo", false], ["Done", false]]);
});

it("says Undoing… or Preparing… only of what was pressed, while its projects are read again", async () => {
  const { teamLine } = await import("./team");
  const x = { ...d, id: "x1", name: "Xena" };
  app.state.projects = [yoke, x];
  const moved = { ...action, id: "x-move", project: "x1", summary: "Prepared Xena's own swarm." };
  const undone = { ...moved, id: "x-old", undone: true };
  let open: unknown = null;
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "last_project_action") return open;
    if (cmd === "team_shared_choice") return open ? null : undone;
    if (cmd === "give_own_team") return (open = moved);
    if (cmd === "undo_project_action") return ((open = null), undone);
    return null;
  }) as never);
  let read = () => {};
  const labels = () => [...teamLine(x as never)!.querySelectorAll("button")].map((b) => [b.textContent, b.disabled]);
  const press = (label: string) => [...teamLine(x as never)!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  teamLine(x as never);
  await settle();
  app.loadProjects.mockImplementationOnce(() => new Promise((ok) => (read = () => ok(undefined))));
  press("Give it its own swarm");
  expect(labels()).toEqual([["Preparing…", true]]);
  await settle();
  expect(labels()).toEqual([["Undo", true], ["Done", true]]);
  read();
  await settle();
  await settle();
  app.loadProjects.mockImplementationOnce(() => new Promise((ok) => (read = () => ok(undefined))));
  press("Undo");
  expect(labels()).toEqual([["Undoing…", true], ["Done", true]]);
  await settle();
  expect(labels()).toEqual([["Give it its own swarm", true]]);
  read();
  await settle();
  await settle();
  expect(labels()).toEqual([["Give it its own swarm", false]]);
});
