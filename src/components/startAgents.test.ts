// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), refreshProject: vi.fn(async () => {}), render: vi.fn(), state: { status: new Map<string, unknown>() } }));
vi.mock("../app", () => app);
const said = vi.hoisted(() => vi.fn());
vi.mock("./listenButton", () => ({ say: said }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const p = { id: "p", name: "Chef", folder: "/work/chef", kitchen: { host: "local", name: "chef" } } as never;
const down = { kind: "not_running", message: "ERR_KITCHEN not open" };

type Mod = typeof import("./kitchenRestart");
let mod: Mod;
let settle: (v: unknown) => void;
let refuse: (e: unknown) => void;
const answers: Record<string, () => unknown> = {};
beforeEach(async () => {
  vi.resetModules();
  document.body.replaceChildren();
  for (const k of Object.keys(answers)) delete answers[k];
  answers.agents_can_start = () => true;
  answers.repair_offered = () => false;
  answers.start_agents = () => new Promise((ok, no) => ([settle, refuse] = [ok, no]));
  app.call.mockReset().mockImplementation(async (cmd: string) => answers[cmd]?.());
  app.refreshProject.mockClear();
  app.state.status.clear();
  app.state.status.set("p", down);
  (await import("../stopSignal")).observeStop(false);
  mod = await import("./kitchenRestart");
  draw();
  await vi.waitFor(() => expect(buttons()).toContain("Start agents"));
});
/** Drawn as a poll draws it: afresh. */
const draw = () => {
  const note = mod.chatRestart(p);
  document.body.replaceChildren(...(note ? [note] : []));
  mod.announceRestarts(document.body);
  return note;
};
const buttons = () => [...(draw()?.querySelectorAll("button") ?? [])].map((b) => b.textContent);
const press = (label: string) => [...draw()!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
const refused = (code: string) => ({ state: "refused", code, text: "Kitchen's words" });
const calls = (cmd: string) => app.call.mock.calls.filter(([c]) => c === cmd);

it("asks once whether that Mac can, then offers Start agents as the main button", () => {
  draw();
  expect(calls("agents_can_start")).toEqual([["agents_can_start", { id: "p" }]]);
  expect(buttons()).toEqual(["Start agents", "File a ticket", "Troubleshoot in Claude Code"]);
  expect([...draw()!.querySelectorAll(".primary")].map((b) => b.textContent)).toEqual(["Start agents"]);
});

it("starts once however often it is pressed or redrawn, and says so while it goes", () => {
  const held = draw()!.querySelector<HTMLButtonElement>("button")!;
  held.click();
  held.click();
  expect(calls("start_agents")).toEqual([["start_agents", { id: "p" }]]);
  expect(draw()!.querySelector("button")!.textContent).toBe("Starting…");
  expect(draw()!.querySelector("button")!.disabled).toBe(true);
});

it("puts the cause's own fix first, with Kitchen's words only under Details", async () => {
  press("Start agents");
  settle(refused("not_signed_in"));
  await vi.waitFor(() => expect(buttons()).toEqual(["Sign in to Claude", "Try again", "File a ticket", "Troubleshoot in Claude Code"]));
  const note = draw()!;
  expect([...note.querySelectorAll(".primary")].map((b) => b.textContent)).toEqual(["Sign in to Claude"]);
  expect(note.querySelector("details p")!.textContent).toBe("Kitchen's words");
  note.querySelector("details")!.remove();
  expect(note.textContent).not.toContain("Kitchen");
  press("Sign in to Claude");
  await vi.waitFor(() => expect(calls("setup_install")).toEqual([["setup_install", { step: "sign_in" }]]));
  await vi.waitFor(() => expect(draw()!.querySelector("button")!.disabled).toBe(false));
  press("Try again");
  expect(calls("start_agents")).toHaveLength(2);
});

it.each([["disk_full", "Free up space", "open_storage"], ["runtime_missing", "Install Claude Code", "setup_install"]])("%s: %s runs its fix, and says when that fails", async (code, label, cmd) => {
  press("Start agents");
  settle(refused(code));
  await vi.waitFor(() => expect(buttons()[0]).toBe(label));
  answers[cmd] = () => { throw { message: "no network" }; };
  press(label);
  await vi.waitFor(() => expect(draw()!.textContent).toContain("That didn't work: no network"));
  delete answers[cmd];
  press(label);
  await vi.waitFor(() => expect(calls(cmd)).toHaveLength(2));
  // Installed, the cause is gone; the disk is the person's to clear.
  await vi.waitFor(() => expect(buttons()[0]).toBe(code === "runtime_missing" ? "Start agents" : label));
});

it("tells a screen reader how it ended", async () => {
  press("Start agents");
  settle({ state: "up", attempt: "a1" });
  await vi.waitFor(() => expect(said).toHaveBeenCalledWith("Chef's agents are back."));
});

it.each([
  ["agents_newer", "These agents use a newer version of the software that runs them, and Yoke can't work with that version on this Mac yet. File a ticket for help.", ["File a ticket"]],
  ["agents_older", "These agents are still running, on an older version of the software than this Mac has now. Restarting this Mac ends every agent running on it, in any project, and Yoke can't show whether these have finished what they're doing. When you're ready, restart this Mac, then start them again from Yoke.", []],
])("%s: says one thing to do, and offers no start or update", async (kind, says, main) => {
  app.state.status.set("p", { kind, message: "Kitchen's words" });
  const note = draw()!;
  expect([...note.querySelectorAll("p")].map((x) => x.textContent)).toEqual(["Yoke can't work with this project's agents yet.", says, "Kitchen's words"]);
  expect(buttons()).toEqual(["File a ticket"]);
  expect([...note.querySelectorAll(".primary")].map((b) => b.textContent)).toEqual(main);
  const { macRestartSays, restartOf } = await import("../kitchenRestartLogic");
  const imac = { ...(p as object), kitchen: { host: "imac", name: "chef" } } as never;
  const r = restartOf(app.state.status.get("p") as never)!;
  const there = mod.restartNote(imac, r, macRestartSays(r, "imac")).textContent;
  expect(there).toContain("Yoke can't work with the agents on imac yet.");
  // The restart it warns of is that Mac's, never this one.
  expect(there).toContain(says.replaceAll("this Mac", "imac"));
  expect(there).not.toContain("this Mac");
  (await import("../stopSignal")).stopped();
  expect(buttons()).toEqual([]);
});

it.each([["not_running", "Chef's agents aren't running"], ["agents_newer", "Yoke can't work with Chef's agents yet"], ["agents_older", "Yoke can't work with Chef's agents yet"]])("%s: File a ticket is described as reporting that %s", (kind, wrong) => {
  app.state.status.set("p", { kind, message: "Kitchen's words" });
  const ticket = [...draw()!.querySelectorAll("button")].find((b) => b.textContent === "File a ticket")!;
  expect(JSON.parse(ticket.dataset.yokeContext!).purpose).toBe(`Report that ${wrong}`);
});

it.each([["supervisor_older", "Yoke can't work with Chef's agents yet"], ["version_unsupported", "Yoke can't work with Chef's agents yet"], ["survivor_unknown", "Chef's agents aren't running"]])("start refused as %s: File a ticket is described as reporting that %s, and reports how the start went", async (code, wrong) => {
  answers.report_preview = () => ({ version: "1", os: "", diagnostics: "" });
  press("Start agents");
  settle(refused(code));
  await vi.waitFor(() => expect(draw()!.querySelector(".restart-problem")).not.toBeNull());
  const ticket = [...draw()!.querySelectorAll("button")].find((b) => b.textContent === "File a ticket")!;
  expect(JSON.parse(ticket.dataset.yokeContext!).purpose).toBe(`Report that ${wrong}`);
  ticket.click();
  await vi.waitFor(() => expect(calls("report_preview")).toEqual([["report_preview", { repair: "p" }]]));
  (await import("./reportProblem")).escapeReport();
});

it("a press that errors says so and can be tried again", async () => {
  press("Start agents");
  refuse({ kind: "failed", message: "it broke" });
  await vi.waitFor(() => expect(buttons()[0]).toBe("Try again"));
  expect(draw()!.querySelector(".restart-problem")!.textContent).toBe("Yoke couldn't start these agents.");
  expect(draw()!.querySelector("details p")!.textContent).toBe("it broke");
});

it("offers nothing while everything is stopped, a press under way included", async () => {
  press("Start agents");
  (await import("../stopSignal")).stopped();
  expect(buttons()).toEqual([]);
  settle({ state: "stopped" });
  await vi.waitFor(() => expect(app.refreshProject).toHaveBeenCalledWith("p"));
  expect(buttons()).toEqual([]);
});

it("goes once they are back, and the next time they are down starts afresh", async () => {
  press("Start agents");
  app.state.status.set("p", { kitchen_id: "k", agents: [] });
  expect(draw()).toBeNull();
  settle(refused("start_timed_out"));
  await vi.waitFor(() => expect(app.refreshProject).toHaveBeenCalled());
  expect(draw()).toBeNull();
  app.state.status.set("p", down);
  draw();
  await vi.waitFor(() => expect(buttons()[0]).toBe("Start agents"));
  expect(calls("agents_can_start")).toHaveLength(2);
});

const held = { kitchen_id: "k", agents: [], awaiting_release: true };

it("offers held work whenever the status says it waits, a lost answer and a new window included", async () => {
  press("Start agents");
  app.state.status.set("p", held);
  expect(draw(), "the start still has its own release to send").toBeNull();
  settle({ state: "unknown", problem: "the connection dropped" });
  await vi.waitFor(() => expect(buttons()).toEqual(["Hand it out"]));
  expect(draw()!.textContent).toContain("These agents are back, but the work that was waiting for them hasn't been handed out.");
  // A window that never saw the start.
  vi.resetModules();
  const stop = await import("../stopSignal");
  stop.observeStop(false);
  mod = await import("./kitchenRestart");
  expect(buttons()).toEqual(["Hand it out"]);
  stop.stopped();
  expect(draw(), "nothing is handed out while everything is stopped").toBeNull();
  stop.observeStop(false);
  expect(calls("hand_out_work"), "never by itself").toEqual([]);
  answers.hand_out_work = () => false;
  press("Hand it out");
  await vi.waitFor(() => expect(draw()!.textContent).toContain("That didn't work. Try again."));
  answers.hand_out_work = () => true;
  app.refreshProject.mockImplementationOnce(async () => void app.state.status.set("p", { kitchen_id: "k", agents: [] }));
  const again = [...draw()!.querySelectorAll("button")][0];
  again.click();
  again.click();
  await vi.waitFor(() => expect(draw()).toBeNull());
  expect(calls("hand_out_work")).toEqual([["hand_out_work", { id: "p" }], ["hand_out_work", { id: "p" }]]);
  expect(calls("start_agents")).toHaveLength(1);
});

it("a failed check says so, without blaming the version, and is asked again", async () => {
  vi.useFakeTimers();
  try {
    app.state.status.set("p", { kitchen_id: "k", agents: [] });
    draw();
    app.state.status.set("p", down);
    answers.agents_can_start = () => { throw { kind: "unreachable", message: "timed out" }; };
    draw();
    await vi.advanceTimersByTimeAsync(0);
    expect(draw()!.querySelector(".restart-unsafe")!.textContent).toBe("Yoke couldn't check whether it can start them. It will check again in a few seconds.");
    const before = calls("agents_can_start").length;
    answers.agents_can_start = () => true;
    await vi.advanceTimersByTimeAsync(9_000);
    draw();
    expect(calls("agents_can_start"), "not on every redraw").toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1_000);
    draw();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("agents_can_start")).toHaveLength(before + 1);
    expect(buttons()[0]).toBe("Start agents");
  } finally { vi.useRealTimers(); }
});

it("File a ticket reports how the start went once one failed, and not before", async () => {
  answers.report_preview = () => ({ version: "1", os: "", diagnostics: "" });
  const asks = async () => {
    press("File a ticket");
    await vi.waitFor(() => expect(calls("report_preview").length).toBeGreaterThan(0));
    const [[, args]] = calls("report_preview");
    app.call.mockClear();
    (await import("./reportProblem")).escapeReport();
    return args;
  };
  expect(await asks()).toEqual({});
  press("Start agents");
  settle(refused("survivor_unknown"));
  await vi.waitFor(() => expect(buttons()).toContain("Try again"));
  expect(await asks()).toEqual({ repair: "p" });
  app.state.status.set("p", { kind: "restart_failed", message: "ERR_KITCHEN" });
  expect(await asks()).toEqual({ repair: "p" });
});

const primary = () => [...draw()!.querySelectorAll(".primary")].map((b) => b.textContent);
/** Down, with a Claude Code on this Mac that passed its check. */
const fixable = async () => {
  answers.repair_offered = () => true;
  (await import("./repairSession")).forgetOffer("p");
  await vi.waitFor(() => expect(buttons()).toContain("Fix with Claude"));
};

it("offers Fix with Claude in Troubleshoot's place, and as the main button once a start didn't work", async () => {
  await fixable();
  expect(calls("repair_offered").at(-1)).toEqual(["repair_offered", { id: "p" }]);
  expect(buttons()).toEqual(["Start agents", "Fix with Claude", "File a ticket"]);
  expect(primary()).toEqual(["Start agents"]);
  press("Start agents");
  settle(refused("start_timed_out"));
  await vi.waitFor(() => expect(buttons()).toEqual(["Fix with Claude", "Try again", "File a ticket"]));
  expect(primary()).toEqual(["Fix with Claude"]);
  // A cause with its own fix keeps that first.
  press("Try again");
  settle(refused("not_signed_in"));
  await vi.waitFor(() => expect(buttons()).toEqual(["Sign in to Claude", "Try again", "Fix with Claude", "File a ticket"]));
  expect(primary()).toEqual(["Sign in to Claude"]);
});

it.each(["version_unsupported", "supervisor_older"])("keeps Fix with Claude a side button when versions don't match: %s", async (code) => {
  await fixable();
  press("Start agents");
  settle(refused(code));
  await vi.waitFor(() => expect(buttons()).toEqual(["Try again", "Fix with Claude", "File a ticket"]));
  expect(primary()).toEqual(["Try again"]);
});

it("offers neither while Yoke still checks, and never for agents on another Mac", async () => {
  answers.repair_offered = () => new Promise(() => {});
  (await import("./repairSession")).forgetOffer("p");
  await vi.waitFor(() => expect(buttons()).toEqual(["Start agents", "File a ticket"]));
  const asked = calls("repair_offered").length;
  const imac = { ...(p as object), id: "q", kitchen: { host: "imac", name: "chef" } } as never;
  app.state.status.set("q", down);
  const note = mod.chatRestart(imac)!;
  expect(note.textContent).toContain("Troubleshoot in Claude Code");
  expect(note.textContent).not.toContain("Fix with Claude");
  expect(calls("repair_offered")).toHaveLength(asked);
});

it("says a session is open instead of offering a start, and that the agents are back by their own status", async () => {
  const { watchRepairSessions } = await import("./repairSession");
  answers.repair_sessions = () => [{ id: "s1", project: "p", place: "terminal" }];
  watchRepairSessions();
  await vi.waitFor(() => expect(buttons()).toEqual(["Close it"]));
  expect(draw()!.textContent).toContain("Yoke won't start these agents until you say yes in Yoke");
  const says = () => draw()!.querySelector(".repair-open p")!.textContent;
  // Up, with a Concierge that can't work, or work Kitchen holds back: neither "back" nor "won't start".
  app.state.status.set("p", { kitchen_id: "k", agents: [] });
  expect(says()).toBe("Fix with Claude is open.");
  app.state.status.set("p", { kitchen_id: "k", agents: [], concierge_ready: true, awaiting_release: true });
  expect(says()).toBe("Fix with Claude is open.");
  expect(buttons()).toEqual(["Close it", "Hand it out"]);
  app.state.status.set("p", { kitchen_id: "k", agents: [], concierge_ready: true });
  expect(draw()!.textContent).toContain("Your agents are running again.");
  expect(buttons()).toEqual(["Close"]);
  press("Close");
  expect(calls("repair_close")).toEqual([["repair_close", { id: "s1" }]]);
});
