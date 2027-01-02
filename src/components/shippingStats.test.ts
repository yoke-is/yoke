// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
vi.mock("../app", () => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("../chat", () => ({ messageAuthor: () => null }));
vi.mock("../role", () => ({ isGuestIn: (id: string) => id === "guest" }));
import { call, render } from "../app";
import { reloadAgentSessions, shippingSection, shippingView, WEEKS } from "./shippingStats";
import type { Bead } from "../boardLogic";
import type { Project } from "../logic";

afterEach(() => vi.clearAllMocks());
const now = new Date(2026, 11, 16, 12);
const bead = (b: Partial<Bead>): Bead => ({ id: "x", title: "", description: "", status: "closed", issue_type: "task", priority: 2, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: "2026-12-14T10:00:00", ...b });

it("draws a year of days for each person who may be Accountable, counting what shipped", () => {
  const beads = [
    bead({ id: "e", issue_type: "epic", status: "open", closed_at: null, created_by: "Sam" }),
    bead({ id: "a", close_reason: "Merged in #1" }),
    bead({ id: "b", close_reason: "Merged in #2" }),
    bead({ id: "c", parent: "e", close_reason: "Live on yoke.is via #3" }),
    bead({ id: "d", parent: "e", close_reason: "Lesson recorded" }),
  ];
  const view = shippingView("p", { beads, host: "Me", members: [{ name: "Sam", admitted: true }, { name: "Vi", admitted: true, role: "viewer" }], chosen: {} }, false, now);
  const rows = [...view.querySelectorAll("li[data-person]")];
  expect(rows.map((r) => r.getAttribute("data-person"))).toEqual(["Me", "Sam"]);
  const line = (row: Element) => [row.querySelector(".ship-person strong")?.textContent, row.querySelector(".ship-person span")?.textContent];
  expect(line(rows[0])).toEqual(["Me", "2 shipped in the last year"]);
  expect(line(rows[1])).toEqual(["Sam", "1 shipped in the last year, and 1 more closed without naming a merge"]);
  expect(rows[0].querySelectorAll(".ship-days > .ship-day")).toHaveLength(WEEKS * 7);
  const monday = rows[0].querySelector('[data-day="2026-12-14"]')!;
  expect(monday.getAttribute("data-count")).toBe("2");
  expect(monday.className).toContain("ship-l4");
  expect(monday.getAttribute("title")).toMatch(/^2 shipped on /);
  // Days after today are blank, never counted as nothing shipped.
  expect(rows[0].querySelector('[data-day="2026-12-17"]')).toBeNull();
  expect(rows[0].querySelectorAll(".ship-future")).toHaveLength(3);
  expect(view.textContent).not.toContain("Nothing shipped in the last year yet.");
  expect(view.querySelector('[role="alert"]')).toBeNull();
});

it("outlines days with tasks that closed without naming a merge, release or deploy, and counts them apart", () => {
  const beads = [
    bead({ id: "a", close_reason: "Merged in #1", closed_at: "2026-12-14T10:00:00" }),
    bead({ id: "b", close_reason: "Closed", closed_at: "2026-12-14T11:00:00" }),
    bead({ id: "c", close_reason: "Closed", closed_at: "2026-12-09T11:00:00" }),
    bead({ id: "d", close_reason: "Closed", closed_at: "2026-12-09T12:00:00" }),
  ];
  const view = shippingView("p", { beads, host: "Me", members: [], chosen: {} }, false, now);
  const row = view.querySelector('li[data-person="Me"]')!;
  expect(row.querySelector(".ship-person span")?.textContent).toBe("1 shipped in the last year, and 3 more closed without naming a merge");
  const quiet = row.querySelector('[data-day="2026-12-09"]')!;
  expect(quiet.className).toBe("ship-day ship-l0 ship-closed");
  expect(quiet.getAttribute("data-closed")).toBe("2");
  expect(quiet.getAttribute("title")).toMatch(/^Nothing shipped; 2 closed without naming a merge on /);
  const both = row.querySelector('[data-day="2026-12-14"]')!;
  expect(both.className).toBe("ship-day ship-l4");
  expect(both.getAttribute("title")).toMatch(/^1 shipped; 1 closed without naming a merge on /);
  expect(row.querySelector('[data-day="2026-12-10"]')!.className).toBe("ship-day ship-l0");
  expect(row.querySelector(".ship-days")?.getAttribute("aria-label")).toBe("Me: 1 shipped in the last year, and 3 more closed without naming a merge");
  expect(view.querySelector(".ship-legend")?.textContent).toContain("Closed without naming a merge");
  expect(view.textContent).not.toContain("Nothing shipped in the last year yet.");
});

it("keeps the last read on screen when reading again fails, and says so", () => {
  const value = { beads: [bead({ id: "a", close_reason: "Merged in #1" })], host: "Me", members: [], chosen: {} };
  const view = shippingView("p", value, true, now);
  expect(view.querySelector('[role="alert"]')?.textContent).toBe("Couldn't read this project's tasks again. Showing the last read.");
  expect(view.querySelector('li[data-person="Me"] .ship-person span')?.textContent).toBe("1 shipped in the last year");
});

it("shows no graph in a project this Mac joined as a guest, whose closings stay on the host's Mac", () => {
  expect(shippingSection({ id: "guest", name: "Theirs" } as Project)).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

it("names the host Owner when the Mac's account name couldn't be read", async () => {
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "beads_list") return [bead({ id: "a", close_reason: "Merged in #1" })];
    if (cmd === "host_name") throw new Error("no name");
    return null;
  });
  const p = { id: "nameless", name: "Nameless" } as Project;
  shippingSection(p);
  await vi.waitFor(() => expect(render).toHaveBeenCalled());
  expect([...shippingSection(p)!.querySelectorAll("li[data-person]")].map((r) => r.getAttribute("data-person"))).toEqual(["Owner"]);
});

it("waits out a swarm still being prepared, and reads again on the next draw", async () => {
  let ready = false;
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (!ready) throw { kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." };
    if (cmd === "beads_list") return [bead({ id: "a", close_reason: "Merged in #1" })];
    if (cmd === "host_name") return "Me";
    return null;
  });
  const p = { id: "preparing", name: "Preparing" } as Project;
  shippingSection(p);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("beads_list", { id: "preparing", known: "" }));
  await new Promise((r) => setTimeout(r, 0));
  const waiting = shippingSection(p)!;
  expect(waiting.querySelector('[role="alert"]')).toBeNull();
  expect(waiting.querySelector('[role="status"]')?.textContent).toBe("Reading tasks…");
  // The app redraws once the swarm is ready; that draw reads the tasks.
  ready = true;
  shippingSection(p);
  await vi.waitFor(() => expect(render).toHaveBeenCalled());
  expect([...shippingSection(p)!.querySelectorAll("li[data-person]")].map((r) => r.getAttribute("data-person"))).toEqual(["Me"]);
});

it("doesn't draw for agent sessions read while the swarm is still being prepared, as that draw would read again at once", async () => {
  vi.mocked(render).mockClear();
  let answer = (_: unknown) => {};
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "agent_sessions") return new Promise((r) => { answer = r; });
    throw { kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." };
  });
  shippingSection({ id: "preparing-sessions", name: "Preparing" } as Project);
  await new Promise((r) => setTimeout(r, 0));
  answer([]);
  await new Promise((r) => setTimeout(r, 0));
  expect(render).not.toHaveBeenCalled();
});

it("says when nothing has shipped, and when the tasks couldn't be read", () => {
  const empty = shippingView("p", { beads: [], host: "Me", members: [], chosen: {} }, false, now);
  expect(empty.textContent).toContain("Nothing shipped in the last year yet.");
  expect(empty.textContent).toContain("0 shipped in the last year");
  expect(shippingView("p", undefined, true, now).querySelector('[role="alert"]')?.textContent).toContain("Couldn't read this project's tasks");
  expect(shippingView("p", undefined, false, now).querySelector('[role="status"]')?.textContent).toBe("Reading tasks…");
});

it("reads the tasks, the host and who is Accountable, then draws them", async () => {
  vi.mocked(call).mockImplementation(async (cmd: string) => {
    if (cmd === "beads_list") return [bead({ id: "a", close_reason: "Merged in #1", closed_at: new Date().toISOString() })];
    if (cmd === "host_name") return "Me";
    if (cmd === "room_view") return { members: [{ name: "Sam", admitted: true }] };
    if (cmd === "accountable_list") return { a: "Sam" };
    throw new Error(cmd);
  });
  const p = { id: "load-test", name: "Load" } as Project;
  expect(shippingSection(p)!.textContent).toContain("Reading tasks…");
  await vi.waitFor(() => expect(render).toHaveBeenCalled());
  expect(call).toHaveBeenCalledWith("beads_list", { id: "load-test", known: "" });
  const view = shippingSection(p)!;
  expect(view.querySelector('li[data-person="Sam"] .ship-person span')?.textContent).toBe("1 shipped in the last year");
});

it("draws one person's year for their page, listed even when they shipped nothing", () => {
  const beads = [bead({ id: "a", close_reason: "Merged in #1" }), bead({ id: "b", close_reason: "Merged in #2" })];
  const value = { beads, host: "Me", members: [{ name: "Sam", admitted: true }, { name: "Vi", admitted: true, role: "viewer" }], chosen: {} };
  const mine = shippingView("p", value, false, now, "me");
  expect(mine.getAttribute("aria-label")).toBe("Shipped tasks me was Accountable for");
  expect([...mine.querySelectorAll("li[data-person]")].map((r) => r.getAttribute("data-person"))).toEqual(["Me"]);
  expect(mine.querySelector(".ship-person span")?.textContent).toBe("2 shipped in the last year");
  // A Viewer is never Accountable, so their page says they shipped nothing rather than showing no graph.
  const vi = shippingView("p", value, false, now, "Vi");
  expect([...vi.querySelectorAll("li[data-person]")].map((r) => r.getAttribute("data-person"))).toEqual(["Vi"]);
  expect(vi.textContent).toContain("Nothing shipped in the last year yet.");
  expect(vi.querySelectorAll(".ship-days > .ship-day")).toHaveLength(WEEKS * 7);
});

it("draws a person's page with no explanation, and never counts a task closed without a merge as shipped", () => {
  const beads = [
    bead({ id: "a", close_reason: "Merged in #1" }),
    bead({ id: "b", close_reason: "Closed", closed_at: "2026-12-09T11:00:00" }),
    bead({ id: "c", close_reason: "Not merged: the plan changed", closed_at: "2026-12-10T11:00:00" }),
  ];
  const view = shippingView("p", { beads, host: "Me", members: [], chosen: {} }, false, now, "Me");
  expect(view.querySelector("h3")!.textContent).toBe("Shipped tasks Me was Accountable for");
  expect(view.querySelectorAll("p")).toHaveLength(0);
  expect(view.querySelector(".ship-person")!.textContent).toBe("1 shipped in the last year, and 1 more closed without naming a merge");
  const day = (d: string) => view.querySelector(`[data-day="${d}"]`)!;
  expect([day("2026-12-14"), day("2026-12-09"), day("2026-12-10")].map((c) => [c.className, c.getAttribute("data-count")]))
    .toEqual([["ship-day ship-l4", "1"], ["ship-day ship-l0 ship-closed", "0"], ["ship-day ship-l0", "0"]]);
  // The Deploy tab's graph of everyone keeps its explanation.
  expect(shippingView("p", { beads, host: "Me", members: [], chosen: {} }, false, now).querySelector("p")!.textContent).toMatch(/^Tasks each person was Accountable for/);
});

it("rings the host's own row on each day their agent sessions started, and only theirs", () => {
  const beads = [bead({ id: "a", close_reason: "Merged in #1" })];
  const value = { beads, host: "Me", members: [{ name: "Sam", admitted: true }], chosen: {} };
  const at = (d: number, h: number) => new Date(2026, 11, d, h).toISOString();
  const view = shippingView("p", value, false, now, undefined, [[at(14, 9), 12], [at(14, 15), 3], [at(15, 9), 1]]);
  const row = (name: string) => view.querySelector(`li[data-person="${name}"]`)!;
  expect(row("Me").querySelector(".ship-person span")?.textContent).toBe("1 shipped in the last year; 3 agent sessions from this Mac");
  const monday = row("Me").querySelector('[data-day="2026-12-14"]')!;
  expect(monday.classList.contains("ship-sessions")).toBe(true);
  expect(monday.getAttribute("data-sessions")).toBe("2");
  expect(monday.getAttribute("title")).toBe("1 shipped; 2 agent sessions from this Mac on Mon, Dec 14, 2026");
  expect(row("Sam").querySelectorAll(".ship-sessions")).toHaveLength(0);
  expect(view.querySelector(".ship-legend")?.textContent).toContain("Agent sessions on this Mac (yours and your agents')");
  // Turned off in Settings (null), or none yet: no rings and no legend entry.
  for (const off of [null, undefined, []]) {
    const plain = shippingView("p", value, false, now, undefined, off);
    expect(plain.querySelectorAll(".ship-sessions")).toHaveLength(0);
    expect(plain.querySelector(".ship-legend")?.textContent).not.toContain("sessions");
  }
});

it("reads the agent sessions apart from the tasks, and again when Settings changes them", async () => {
  const answers: Record<string, unknown> = { beads_list: [], host_name: "Me", room_view: null, accountable_list: null, agent_sessions: [[new Date().toISOString(), 2]] };
  vi.mocked(call).mockImplementation(async (cmd: string) => answers[cmd]);
  const p = { id: "sess", name: "S" } as Project;
  shippingSection(p);
  await vi.waitFor(() => expect(shippingSection(p)?.querySelectorAll("li .ship-sessions")).toHaveLength(1));
  answers.agent_sessions = null;
  reloadAgentSessions();
  shippingSection(p);
  await vi.waitFor(() => expect(vi.mocked(call).mock.calls.filter(([c]) => c === "agent_sessions")).toHaveLength(2));
  await vi.waitFor(() => expect(shippingSection(p)?.querySelectorAll("li .ship-sessions")).toHaveLength(0));
});
