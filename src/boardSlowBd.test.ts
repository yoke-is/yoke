// @vitest-environment happy-dom
// bd can take well over 30 s on a loaded Mac. A slow or failed read keeps what the Board and the
// task panel last showed, with a small notice, instead of replacing them with an error page.
import { afterEach, expect, it, vi } from "vitest";
import { state } from "./app";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { beads } from "./boardTestFixtures";
import type { Bead } from "./boardLogic";
import type { Project } from "./logic";

const SLOW_BD_MS = 45_000;
const timedOut = { kind: "timeout", message: "timed out: /opt/homebrew/bin/bd: timed out after 30s" };

let n = 0;
afterEach(() => {
  stopBoard();
  vi.useRealTimers();
  document.body.replaceChildren();
  state.joined = [];
  state.projects = [];
  state.status.clear();
});

/** A project of its own per test, so no test starts from another's remembered list. */
const project = (): Project => ({ id: `slow-${++n}`, name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } });

/** A backend whose next answer to `cmd` is whatever the test queues: a value, an error, or a delay first. */
function backend(list: Bead[]) {
  // `early: false` is a Yoke whose bd reads of comments alone don't answer.
  const store = { list, comments: [{ author: "ops", text: "First note.", created_at: null }], early: true };
  const queued: Record<string, Array<{ after?: number; fail?: unknown }>> = {};
  const next = (cmd: string, step: { after?: number; fail?: unknown }) => (queued[cmd] ??= []).push(step);
  // An answer is what bd held when the call started, however long it then takes to arrive.
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    const step = queued[cmd]?.shift() ?? {};
    let answer: unknown;
    if (cmd === "beads_list") answer = store.list.map((b) => ({ ...b }));
    else if (cmd === "bead_show") {
      const bead = store.list.find((b) => b.id === args!.bead)!;
      answer = { bead: { ...bead }, comments: [...store.comments] };
    } else if (cmd === "bead_comments" && store.early) answer = [...store.comments];
    else if (cmd === "bead_blocked_comments" && store.early) answer = Object.fromEntries((args!.beads as string[]).map((id) => [id, [...store.comments]]));
    else if (cmd === "bead_write") {
      const w = args!.write as { kind: string; text?: string };
      if (w.kind === "comment") store.comments.push({ author: "DROdio", text: w.text!, created_at: null });
      answer = "DROdio";
    } else throw new Error(cmd);
    if (step.after) await new Promise((ok) => setTimeout(ok, step.after));
    if (step.fail) throw step.fail;
    return answer;
  });
  return { store, next, call };
}

const first = { ...beads[0], id: "demo-1", title: "Make the button blue" };

it("keeps the last list on screen through a 45 s bd read, then shows its answer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
  b.next("beads_list", { after: SLOW_BD_MS });
  b.store.list = [{ ...first, title: "Make the button green" }];
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS - 1_000);
  expect(el.textContent).toContain("Make the button blue");
  expect(el.querySelector(".board-state")).toBeNull();
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(el.textContent).toContain("Make the button green"));
});

it("a list kept through a refused refresh is redrawn once when the connection changes, not on every look", async () => {
  const p = project();
  state.projects = [p];
  state.joined = [{ room: p.id, member: "m", name: "Sam", connected: true, host_online: false, admitted: true, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [] }];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(p, b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
  b.next("beads_list", { fail: { kind: "not_ready", message: "Not sent yet." } });
  await vi.advanceTimersByTimeAsync(POLL_MS + 100);
  await vi.waitFor(() => expect(el.textContent).toContain("Couldn't refresh the tasks"));
  const look = () => { boardView(p, b.call as never, false); return el.querySelector(".card"); };
  const before = look();
  state.joined[0].host_online = true;
  const redrawn = look();
  expect(redrawn).not.toBe(before);
  expect(look()).toBe(redrawn);
});

it("a failed refresh is a small notice over the last list, gone once a read works", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
  b.next("beads_list", { after: SLOW_BD_MS, fail: timedOut });
  await vi.advanceTimersByTimeAsync(POLL_MS + SLOW_BD_MS + 1);
  await vi.waitFor(() => expect(el.querySelector(".board-refresh-note")).not.toBeNull());
  const note = el.querySelector<HTMLElement>(".board-refresh-note")!;
  expect(note.textContent).toContain("Couldn't refresh the tasks");
  expect(note.querySelector("button")?.textContent).toBe("Try again");
  expect(el.querySelector(".board-state")).toBeNull();
  expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(el.querySelector(".board-refresh-note")).toBeNull());
  expect(el.textContent).toContain("Make the button blue");
});

it("a Board opened after a timed-out read starts from the last list, not Loading", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const p = project();
  const b = backend([first]);
  const el = boardView(p, b.call as never, false);
  await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
  b.next("beads_list", { fail: timedOut });
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(el.querySelector(".board-refresh-note")).not.toBeNull());
  stopBoard();
  const again = backend([first]);
  again.next("beads_list", { after: SLOW_BD_MS });
  const reopened = boardView(p, again.call as never, false);
  expect(reopened.textContent).toContain("Make the button blue");
  expect(reopened.textContent).not.toContain("Loading tasks…");
});

it("with nothing shown yet, a failed read still says so in full", async () => {
  const b = backend([first]);
  b.next("beads_list", { fail: timedOut });
  const el = boardView(project(), b.call as never, false);
  await vi.waitFor(() => expect(el.querySelector(".board-state")?.textContent).toContain("Can't reach local."));
  expect(el.querySelector("button")?.textContent).toBe("Try again");
});

it.each([
  ["on their way", {}, "Loading tasks…"],
  ["not coming while the person who shared it is offline", { host_online: false }, "Can't read this project's tasks."],
  ["not coming while this browser is disconnected", { connected: false }, "Can't read this project's tasks."],
  ["not coming before this person is let in", { admitted: false }, "Can't read this project's tasks."],
])("a joined project's first tasks: %s", async (_, over, says) => {
  const p = project();
  state.projects = [p];
  state.joined = [{ room: p.id, member: "m", name: "Sam", connected: true, host_online: true, admitted: true, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [], ...over }];
  const b = backend([first]);
  b.next("beads_list", { fail: { kind: "not_ready", message: "This project hasn't sent its task list to this browser yet." } });
  const el = boardView(p, b.call as never, false);
  await vi.waitFor(() => expect(el.querySelector(".board-state")?.textContent).toContain(says));
  expect(el.querySelector(".board-state button")?.textContent).toBe(says === "Loading tasks…" ? undefined : "Try again");
  // The next draws follow what changed, though each read is refused in the same words.
  const now = (change: object) => {
    Object.assign(state.joined[0], change);
    boardView(p, b.call as never, false);
    return el.querySelector(".board-state")?.textContent;
  };
  expect(now({ admitted: true, connected: true, host_online: true })).toContain("Loading tasks…");
  expect(now({ host_online: false })).toContain("Can't read this project's tasks.");
  expect(now({ host_online: true })).toContain("Loading tasks…");
  // The host sends its tasks ahead of its agents, so it may have none to send.
  state.status.set(p.id, { kind: "not_ready", message: "Not yet." });
  expect(now({})).toContain("Loading tasks…");
  state.status.set(p.id, { kind: "agents_closed", message: "Not running." });
  expect(now({})).toContain("No tasks have come yet.");
  state.status.delete(p.id);
  expect(now({})).toContain("Loading tasks…");
  state.status.set(p.id, { kitchen_id: "k", agents: [] } as never);
  expect(now({})).toContain("No tasks have come yet.");
  expect(now({ host_online: false })).toContain("Can't read this project's tasks.");
});

it("a joined project's tasks say they are loading, then show once the host sends them, an empty list included", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const p = project();
  state.projects = [p];
  state.joined = [{ room: p.id, member: "m", name: "Sam", connected: true, host_online: true, admitted: true, access: "viewer", removed: false, problem: null, omitted_beads: 0, outbox: [] }];
  const b = backend([]);
  b.next("beads_list", { fail: { kind: "not_ready", message: "This project hasn't sent its tasks to this Mac yet." } });
  b.next("beads_list", { fail: { kind: "not_ready", message: "This project has sent its agents, but not its tasks." } });
  const el = boardView(p, b.call as never, true);
  const says = () => el.querySelector(".board-state")?.textContent;
  await vi.waitFor(() => expect(says()).toBe("Loading tasks…This project hasn't sent its tasks to this Mac yet."));
  state.status.set(p.id, { kitchen_id: "k", agents: [] } as never);
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(says()).toBe("No tasks have come yet.This project has sent its agents, but not its tasks."));
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(el.textContent).toContain("No tasks. Ask the Concierge."));
  expect(says()).toBeUndefined();
  b.store.list = [first];
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
});

it("a task opened again shows its last copy while a 45 s read runs, and keeps it if the read fails", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(1));
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());

  b.next("bead_show", { after: SLOW_BD_MS, fail: timedOut });
  const opening = openBead("demo-1");
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS - 1_000);
  const drawer = () => el.querySelector<HTMLElement>(".drawer")!;
  expect(drawer().querySelectorAll(".discussion-line")).toHaveLength(1);
  expect(drawer().textContent).not.toContain("Loading…");
  expect(drawer().querySelector(".error")).toBeNull();
  // The copy is marked as being read again, so it isn't taken for the current one.
  expect(drawer().querySelector(".task-updating")?.textContent).toBe("Updating…");
  await vi.advanceTimersByTimeAsync(2_000);
  await opening;
  await vi.waitFor(() => expect(drawer().querySelector(".task-refresh-note")).not.toBeNull());
  expect(drawer().querySelector(".task-refresh-note")!.textContent).toContain("Couldn't refresh this task");
  expect(drawer().querySelectorAll(".discussion-line")).toHaveLength(1);

  expect(drawer().querySelector(".task-updating")).toBeNull();

  b.store.comments.push({ author: "ops", text: "Second note.", created_at: null });
  b.next("bead_show", { after: 1_000 });
  const shows = () => b.call.mock.calls.filter(([cmd]) => cmd === "bead_show").length;
  const before = shows();
  const retry = drawer().querySelector<HTMLButtonElement>(".task-refresh-note button")!;
  retry.click();
  retry.click();
  // Two clicks while one read runs start only that one.
  expect(shows() - before).toBe(1);
  await vi.waitFor(() => expect(drawer().querySelector<HTMLButtonElement>(".task-refresh-note button")?.disabled).toBe(true));
  await vi.advanceTimersByTimeAsync(1_500);
  await vi.waitFor(() => expect(drawer().querySelectorAll(".discussion-line")).toHaveLength(2));
  expect(drawer().querySelector(".task-refresh-note")).toBeNull();
});

it("a task bd no longer has isn't shown from its last copy", async () => {
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(1));
  b.next("bead_show", { fail: { kind: "failed", message: "no bead demo-1" } });
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .error")?.textContent).toBe("no bead demo-1"));
  expect(el.querySelectorAll(".drawer .discussion-line")).not.toHaveLength(1);
  // Nor the next time it is opened.
  b.next("bead_show", { after: 60_000 });
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());
  void openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-from-list")?.textContent).toBe("Reading this task's comments…"));
});

it("a task opened while another's read is still running is read too", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const second = { ...first, id: "demo-2", title: "Make the logo round" };
  const b = backend([first, second]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-2"]')).not.toBeNull());
  b.next("bead_show", { after: SLOW_BD_MS });
  void openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-from-list")?.textContent).toBe("Reading this task's comments…"));
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());
  await openBead("demo-2");
  await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(1));
  expect(el.querySelector<HTMLInputElement>(".drawer .title-edit")?.value).toBe("Make the logo round");
  expect(el.querySelector(".drawer .task-updating")).toBeNull();
  // demo-1's read ends before the test does.
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS);
});

it("a slow read that answers after a newer one doesn't put its older copy back", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([{ ...first, status: "blocked", labels: ["needs-you"] }]);
  b.store.comments[0].text = "Unblock: approve the blue.";
  const el = boardView(project(), b.call as never, false, async () => true);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(1));
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());

  // Opened again from its last copy; bd's read of it takes 45 s.
  b.next("bead_show", { after: SLOW_BD_MS });
  void openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-updating")).not.toBeNull());
  // An Approve posted meanwhile is read back at once.
  el.querySelector<HTMLButtonElement>(".drawer .unblock button.approve")!.click();
  await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2));
  // The 45 s read, started before the comment, answers last.
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS + 1);
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-updating")).toBeNull());
  expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2);
});

it("a task never opened before is drawn from the Board's list while its first 45 s read runs", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { after: SLOW_BD_MS });
  const opening = openBead("demo-1");
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS - 1_000);
  const drawer = () => el.querySelector<HTMLElement>(".drawer")!;
  expect(drawer().querySelector<HTMLInputElement>(".title-edit")?.value).toBe("Make the button blue");
  expect(drawer().textContent).toContain("Brand blue.");
  expect(drawer().textContent).not.toContain("Loading…");
  // Its comments aren't known yet: one line says so, and the discussion counts nothing.
  expect(drawer().querySelector(".task-from-list")?.textContent).toBe("Reading this task's comments…");
  expect(drawer().querySelector<HTMLInputElement>(".drawer-head .title-edit")?.value).toBe("Make the button blue");
  expect(drawer().querySelectorAll(".discussion-line")).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(2_000);
  await opening;
  await vi.waitFor(() => expect(drawer().querySelectorAll(".discussion-line")).toHaveLength(1));
  expect(drawer().querySelector(".task-from-list")).toBeNull();
});

it("a first read that times out keeps the list's copy, and the next poll reads the task again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { after: SLOW_BD_MS, fail: timedOut });
  const opening = openBead("demo-1");
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS + 1);
  await opening;
  const drawer = () => el.querySelector<HTMLElement>(".drawer")!;
  await vi.waitFor(() => expect(drawer().querySelector(".task-from-list")?.textContent).toContain("Couldn't read this task's comments"));
  expect(drawer().querySelector(".error")).toBeNull();
  expect(drawer().querySelector<HTMLInputElement>(".title-edit")?.value).toBe("Make the button blue");
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(drawer().querySelectorAll(".discussion-line")).toHaveLength(1));
  expect(drawer().querySelector(".task-from-list")).toBeNull();
});

it("a first read that bd refuses outright shows its error, not the list's copy", async () => {
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { fail: { kind: "failed", message: "no bead demo-1" } });
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .error")?.textContent).toBe("no bead demo-1"));
  expect(el.querySelector(".drawer .task-from-list")).toBeNull();
});

it("a blocked task drawn from the list keeps its blockers, and holds back what comments decide", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const blocker = { ...first, id: "demo-0", title: "Pick the blue" };
  const blocked = { ...first, labels: ["needs-you"], dependencies: [{ depends_on_id: "demo-0", type: "blocks" }] };
  const b = backend([blocker, blocked]);
  b.store.early = false;
  b.store.comments.push({ author: "ops", text: "Unblock: approve the new blue.", created_at: null });
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { after: SLOW_BD_MS });
  const opening = openBead("demo-1");
  await vi.advanceTimersByTimeAsync(1_000);
  const section = () => el.querySelector<HTMLElement>(".drawer .unblock");
  expect(section()?.textContent).toContain("Waiting on");
  const buttons = [...section()!.querySelectorAll(".unblock-actions button")];
  expect(buttons).toHaveLength(1);
  expect(buttons[0].textContent).toMatch(/^Open /);
  expect(section()!.querySelector(".approve")).toBeNull();
  expect(section()!.querySelector(".how")?.textContent).toContain("Any other instructions are in comments Yoke hasn't read yet.");
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS);
  await opening;
  await vi.waitFor(() => expect(section()?.querySelector(".approve")).not.toBeNull());
});

it("a needs-you task with no blockers says its instructions aren't read yet, not that there are none", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([{ ...first, labels: ["needs-you"] }]);
  b.store.early = false;
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { after: SLOW_BD_MS });
  const opening = openBead("demo-1");
  await vi.advanceTimersByTimeAsync(1_000);
  const how = el.querySelector(".drawer .unblock .how")?.textContent;
  expect(how).toContain("Any instructions are in comments Yoke hasn't read yet.");
  expect(how).not.toContain("No unblock instructions yet");
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS);
  await opening;
});

it("after a timed-out first read, a poll that bd refuses shows bd's error", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { fail: timedOut });
  await openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-from-list")).not.toBeNull());
  b.next("bead_show", { fail: { kind: "failed", message: "no bead demo-1" } });
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(el.querySelector(".drawer .error")?.textContent).toBe("no bead demo-1"));
  expect(el.querySelector(".drawer .task-from-list")).toBeNull();
});

it("a title renamed in a panel drawn from the list stays renamed", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([first]);
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { after: SLOW_BD_MS });
  const opening = openBead("demo-1");
  await vi.advanceTimersByTimeAsync(1_000);
  // bd has the new title, but the list read after the write is slow to bring it.
  b.store.list = [{ ...first, title: "Make the button teal" }];
  b.next("beads_list", { after: 5_000 });
  const title = el.querySelector<HTMLInputElement>(".drawer .title-edit")!;
  title.value = "Make the button teal";
  title.dispatchEvent(new Event("blur"));
  await vi.advanceTimersByTimeAsync(10);
  expect(el.querySelector<HTMLInputElement>(".drawer .title-edit")?.value).toBe("Make the button teal");
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS);
  await opening;
});

const unblock = "Unblock:\nThe blocker: The docs are merged but not live.\nProposed fix: Deploy the site from main.\nWhat you can do: approve, and an agent deploys it.\n";
const needsYou = { ...first, status: "blocked", labels: ["needs-you"] };

it("a Needs you task bd is slow to read shows its Unblock note from a read of its comments alone", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([needsYou]);
  b.store.comments = [{ author: "ops", text: unblock, created_at: null }];
  b.next("bead_blocked_comments", { fail: timedOut });
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  b.next("bead_show", { after: SLOW_BD_MS });
  void openBead("demo-1");
  const box = () => el.querySelector<HTMLElement>(".drawer .unblock.needs-you")!;
  await vi.waitFor(() => expect(box().querySelector(".why")?.textContent).toBe("The docs are merged but not live."));
  expect(box().querySelector(".proposal")?.textContent).toBe("Deploy the site from main.");
  expect(box().querySelector(".how")?.textContent).toBe("approve, and an agent deploys it.");
  // The rest of its comments still wait for the read of the whole task.
  expect(el.querySelector(".drawer .task-from-list")?.textContent).toBe("Reading this task's comments…");
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS + 1);
});

it("a blocked task's Unblock note comes from the Board's comment reads, and a new one shows on the next list", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([needsYou]);
  b.store.comments = [{ author: "ops", text: unblock, created_at: null }];
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(b.call).toHaveBeenCalledWith("bead_blocked_comments", { id: expect.any(String), beads: ["demo-1"] }));
  // Neither read of the task itself answers in time.
  b.next("bead_show", { after: SLOW_BD_MS, fail: timedOut });
  b.next("bead_comments", { fail: timedOut });
  void openBead("demo-1");
  const why = () => el.querySelector(".drawer .unblock.needs-you .why")?.textContent;
  await vi.waitFor(() => expect(why()).toBe("The docs are merged but not live."));
  b.store.comments = [...b.store.comments, { author: "ops", text: unblock.replace("merged but not live", "live but stale"), created_at: null }];
  b.store.list = [{ ...needsYou, title: "Make the button blue." }];
  b.next("bead_show", { after: SLOW_BD_MS, fail: timedOut });
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(why()).toBe("The docs are live but stale."));
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS + 1);
});

it("a blocked task's Unblock note stays when a later read of its comments fails", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([needsYou]);
  b.store.comments = [{ author: "ops", text: unblock, created_at: null }];
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(b.call).toHaveBeenCalledWith("bead_blocked_comments", { id: expect.any(String), beads: ["demo-1"] }));
  // The next list's read of the task's comments fails, so the answer leaves it out.
  const failing = b.call.getMockImplementation()!;
  b.call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => (cmd === "bead_blocked_comments" ? { "demo-1": null } : failing(cmd, args)));
  b.store.list = [{ ...needsYou, title: "Make the button blue." }];
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(b.call.mock.calls.filter(([c]) => c === "bead_blocked_comments").length).toBe(2));
  b.next("bead_show", { after: SLOW_BD_MS, fail: timedOut });
  b.next("bead_comments", { fail: timedOut });
  void openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .unblock.needs-you .why")?.textContent).toBe("The docs are merged but not live."));
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS + 1);
});

it("a blocked task whose comments couldn't be read is asked about again on the next poll", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = backend([needsYou]);
  const real = b.call.getMockImplementation()!;
  // A list that keeps one version, as bd's does while nothing in it changes.
  b.call.mockImplementation(async (cmd: string, args?: Record<string, unknown>) =>
    cmd === "bead_blocked_comments" ? answer : cmd === "beads_list" ? { version: "v1", beads: await real(cmd, args) } : real(cmd, args),
  );
  let answer: Record<string, unknown> = { "demo-1": null };
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  const asks = () => b.call.mock.calls.filter(([c]) => c === "bead_blocked_comments").length;
  await vi.waitFor(() => expect(asks()).toBe(1));
  // The list is unchanged, but the task's read failed.
  answer = {};
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(asks()).toBe(2));
  // A task bd's list counts no comments on is left out, and isn't asked about again.
  await vi.advanceTimersByTimeAsync(2 * POLL_MS + 1);
  expect(asks()).toBe(2);
});

/** A backend whose `bead_show` takes `slow` ms once set, answering with what bd held when asked. */
function slowShow() {
  const store = { list: [{ ...needsYou }], comments: [{ author: "ops", text: unblock, created_at: null as string | null }], slow: 0 };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    const snap = JSON.parse(JSON.stringify(store)) as typeof store;
    if (cmd === "bead_show" && store.slow) await new Promise((ok) => setTimeout(ok, store.slow));
    if (cmd === "beads_list") return snap.list;
    if (cmd === "bead_show") return { bead: snap.list[0], comments: snap.comments };
    if (cmd === "bead_comments") return snap.comments;
    if (cmd === "bead_blocked_comments") return Object.fromEntries((args!.beads as string[]).map((id) => [id, snap.comments]));
    throw new Error(cmd);
  });
  /** A new Unblock note, which changes bd's list too. */
  const newNote = () => {
    store.comments.push({ author: "ops", text: unblock.replace("merged but not live", "live but stale"), created_at: null });
    store.list = [{ ...store.list[0], title: `${store.list[0].title}.` }];
  };
  return { store, call, newNote };
}

it("an open panel shows a new Unblock note from the Board's comment read while bd is slow, and its read of the task finishes", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = slowShow();
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  void openBead("demo-1");
  const why = () => el.querySelector(".drawer .unblock.needs-you .why")?.textContent;
  await vi.waitFor(() => expect(why()).toBe("The docs are merged but not live."));
  b.store.slow = SLOW_BD_MS;
  b.newNote();
  const shows = () => b.call.mock.calls.filter(([c]) => c === "bead_show").length;
  const before = shows();
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(why()).toBe("The docs are live but stale."));
  // Polls meanwhile wait for the read already running instead of outdating it with another.
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS);
  expect(shows() - before).toBe(1);
  await vi.waitFor(() => expect(el.querySelectorAll(".drawer .discussion-line")).toHaveLength(2));
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS + 1);
});

it("a panel reopened from its saved copy shows a newer Unblock note from the Board's comment read", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const b = slowShow();
  const el = boardView(project(), b.call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
  await openBead("demo-1");
  const why = () => el.querySelector(".drawer .unblock.needs-you .why")?.textContent;
  await vi.waitFor(() => expect(why()).toBe("The docs are merged but not live."));
  el.querySelector<HTMLButtonElement>(".drawer button.close")!.click();
  await vi.waitFor(() => expect(el.querySelector(".drawer")).toBeNull());
  b.store.slow = SLOW_BD_MS;
  b.newNote();
  const asks = () => b.call.mock.calls.filter(([c]) => c === "bead_blocked_comments").length;
  const asked = asks();
  await vi.advanceTimersByTimeAsync(POLL_MS + 1);
  await vi.waitFor(() => expect(asks()).toBe(asked + 1));
  void openBead("demo-1");
  await vi.waitFor(() => expect(why()).toBe("The docs are live but stale."));
  await vi.advanceTimersByTimeAsync(SLOW_BD_MS + 1);
});
