// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fixture from "../../test-fixtures/ship-board.json";
import type { ShipBoard } from "../shipBoardLogic";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), swarmPreparing: vi.fn(() => false) }));
const chat = vi.hoisted(() => ({ beads: null as unknown[] | null, loadBeadIds: vi.fn(async () => {}) }));
const stop = vi.hoisted(() => ({ state: null as { stopped: boolean } | null }));
const openProjectTask = vi.hoisted(() => vi.fn());
vi.mock("../app", () => app);
vi.mock("../chat", () => ({ loadBeadIds: chat.loadBeadIds, beadsNoted: () => chat.beads !== null, notedBeads: () => chat.beads ?? [] }));
vi.mock("../stop", () => ({ stop }));
vi.mock("./chatTaskPanel", () => ({ openProjectTask }));
vi.mock("./deployView", () => ({ deployView: () => Object.assign(document.createElement("main"), { className: "deploy-view" }) }));
const { shipView } = await import("./shipView");
const { resumed, observeStop } = await import("../stopSignal");

const board = fixture as ShipBoard;
const bead = (id: string, title: string) => ({ id, title, status: "open", issue_type: "task", priority: 1, labels: ["size:S"], dependencies: [] });
let n = 0;
let project: never;
const draw = () => { const m = shipView(project); if (m !== document.body.firstElementChild) document.body.replaceChildren(m); return m; };
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const text = (selector: string) => [...document.querySelectorAll(selector)].map((e) => e.textContent);
const press = (words: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === words)!.click();
const reads = () => app.call.mock.calls.filter(([cmd]) => cmd === "ship_board").length;
/** One read held open until it is answered or refused. */
function held() {
  let answer!: (b: ShipBoard) => void, refuse!: (e: unknown) => void;
  app.call.mockImplementationOnce(() => new Promise((ok, no) => { answer = ok; refuse = no; }));
  return { answer: (b: ShipBoard) => { answer(b); return flush(); }, refuse: () => { refuse(new Error("x")); return flush(); } };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  document.body.replaceChildren();
  project = { id: `p${++n}`, name: "Notes", folder: "/notes" } as never;
  chat.beads = [bead("notes-a1b2", "Remember the tab"), bead("notes-a1b2.3", "Save it"), bead("notes-p9rt", "Print")];
  stop.state = { stopped: false };
  app.call.mockReset().mockImplementation(async (cmd: string) => (cmd === "ship_board" ? { ...board, read_at: Date.now() } : null));
  app.render.mockReset().mockImplementation(() => void draw());
  app.swarmPreparing.mockReturnValue(false);
  openProjectTask.mockReset();
});
afterEach(() => { document.body.replaceChildren(); vi.runOnlyPendingTimers(); vi.useRealTimers(); });

it("opens on Board, reads once, and shows each pull request over its tasks", async () => {
  draw();
  expect(text(".ship-message")).toEqual(["Reading pull requests…"]);
  await flush();
  expect(app.call).toHaveBeenCalledWith("ship_board", { id: `p${n}` });
  expect(reads()).toBe(1);
  expect(text(".ship-column h3")).toEqual(["Open pull request 1 PR, 2 tasks", "Merged pull request 2 PRs, 1 task", "Delivered to production 1 PR, 0 tasks"]);
  expect(text(".ship-lines")).toEqual(["", "Not in release v1.8.0", "In release v1.8.0"]);
  expect(text('[data-pr="412"] .ship-task-title')).toEqual(["Remember the tab", "Save it"]);
  expect(text('[data-pr="398"] .ship-pr-note')).toEqual(["No task named in this PR"]);
  expect(document.querySelector(".ship-about")!.textContent).toBe("acme/notes · Read from GitHub just now · Not shown: acme/notes-site");
  // The board has just read their states, so no pill asks for its own.
  expect(app.call.mock.calls.map(([cmd]) => cmd)).toEqual(["ship_board"]);
});

it("opens the pull request on GitHub and the task in its panel", async () => {
  draw(); await flush();
  document.querySelector<HTMLElement>('[data-pr="412"] .pr-pill')!.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/acme/notes/pull/412" }));
  document.querySelector<HTMLElement>('[data-pr="412"] .ship-task-title')!.click();
  document.querySelector<HTMLElement>('[data-pr="412"] .pill-open')!.click();
  expect(openProjectTask.mock.calls.map((c) => c.slice(0, 2))).toEqual([[`p${n}`, "notes-a1b2"], [`p${n}`, "notes-a1b2"]]);
});

it("folds a pull request to its count, folds and opens them all, and keeps that for the project", async () => {
  draw(); await flush();
  document.querySelector<HTMLElement>('[data-pr="412"] .ship-fold')!.click();
  expect(text('[data-pr="412"] .ship-pr-title')).toEqual(["Settings remembers the last tab2 tasks"]);
  expect(text('[data-pr="412"] .ship-task')).toEqual([]);
  expect(localStorage.getItem(`yoke.ship.folds.p${n}`)).toBe("[412]");
  press("Collapse all");
  expect(text(".ship-task")).toEqual([]);
  press("Expand all");
  expect(text(".ship-task-title")).toEqual(["Remember the tab", "Save it", "Print"]);
  expect(localStorage.getItem(`yoke.ship.folds.p${n}`)).toBeNull();
});

it("remembers Deploys, which keeps its page under the switch", async () => {
  draw(); await flush();
  press("Deploys");
  expect(document.querySelector("main")!.className).toBe("deploy-view");
  expect([...document.querySelectorAll(".ship-bar button")].map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["Board", "false"], ["Deploys", "true"]]);
  expect(localStorage.getItem("yoke.ship")).toBe("deploys");
});

it("says so when a read fails, and keeps the last answer under the next one's failure", async () => {
  app.call.mockRejectedValueOnce(new Error("x"));
  draw(); await flush();
  expect(text(".ship-message p")).toEqual(["Couldn't read pull requests from GitHub"]);
  press("Try again"); await flush();
  expect(document.querySelectorAll(".ship-pr")).toHaveLength(4);
  app.call.mockRejectedValueOnce(new Error("x"));
  press("Refresh"); await flush();
  expect(text(".ship-notice span")).toEqual(["Couldn't read pull requests from GitHub. This is the last answer."]);
  expect(document.querySelectorAll(".ship-pr")).toHaveLength(4);
});

it("reads again after two minutes on screen, tells the answer's age, and stops once it is left", async () => {
  draw(); await flush();
  await vi.advanceTimersByTimeAsync(70_000);
  expect(document.querySelector(".ship-about")!.textContent).toContain("Read from GitHub 1 minute ago");
  expect(reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reads()).toBe(2);
  document.body.replaceChildren();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reads()).toBe(2);
});

it("reads nothing while everything is stopped, and reads on Resume", async () => {
  stop.state = { stopped: true };
  draw(); await flush();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reads()).toBe(0);
  expect(text(".ship-message")).toEqual(["Everything is stopped. Resume to read pull requests from GitHub."]);
  stop.state = { stopped: false }; observeStop(false); resumed(); await flush();
  expect(document.querySelectorAll(".ship-pr")).toHaveLength(4);
});

it("a read that Stop ends isn't a failure, and Resume makes it again", async () => {
  const first = held(), again = held();
  draw(); await flush();
  stop.state = { stopped: true }; draw();
  // Resume can come before the ended read does.
  stop.state = { stopped: false }; resumed(); await flush();
  expect(reads()).toBe(1);
  await first.refuse();
  expect(reads()).toBe(2);
  expect(text(".ship-message")).toEqual(["Reading pull requests…"]);
  await again.answer(board);
  expect(text(".ship-message")).toEqual([]);
  const second = held();
  press("Refresh"); await flush();
  stop.state = { stopped: true };
  await second.refuse();
  expect(text(".ship-notice")).toEqual([]);
});

it("doesn't start a second read over one that is out", async () => {
  const first = held();
  draw(); await flush();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reads()).toBe(1);
  await first.answer(board);
  expect(document.querySelectorAll(".ship-pr")).toHaveLength(4);
  // The same over one that then fails, with Refresh there but not to be pressed.
  const second = held();
  press("Refresh"); await flush();
  expect(document.querySelector<HTMLButtonElement>(".ship-refresh")!.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reads()).toBe(2);
  await second.refuse();
  expect(text(".ship-notice span")).toEqual(["Couldn't read pull requests from GitHub. This is the last answer."]);
  expect(document.querySelectorAll(".ship-pr")).toHaveLength(4);
});

it("waits for the swarm before it reads", async () => {
  app.swarmPreparing.mockReturnValue(true);
  draw(); await flush();
  expect([reads(), text(".ship-message")]).toEqual([0, ["Getting this project's swarm ready…"]]);
  app.swarmPreparing.mockReturnValue(false);
  draw(); await flush();
  expect(reads()).toBe(1);
});

it("doesn't call a task missing before the project's tasks are read, or its commits are", async () => {
  chat.beads = null;
  draw(); await flush();
  expect(text('[data-pr="398"] .ship-pr-note')).toEqual(["Tasks not read yet"]);
  chat.beads = [];
  app.call.mockResolvedValueOnce({ ...board, prs: [{ ...board.prs[1], commits_all_read: false }] });
  press("Refresh"); await flush();
  expect(text(".ship-pr-note")).toEqual(["Not all of its commits were read"]);
  // Folded, its count may be short, so it still says so.
  press("Collapse all");
  expect([text(".ship-pr-count"), text(".ship-pr-note")]).toEqual([["0 tasks"], ["Not all of its commits were read"]]);
});

it("shows one message in place of the columns with no repository to follow", async () => {
  const none = { ...board, repo: null, prs: [], shipped: { ...board.shipped, state: "no_repo" as const, target: null } };
  app.call.mockResolvedValueOnce({ ...none, other_repos: ["acme/notes", "acme/site"] });
  draw(); await flush();
  expect(text(".ship-message p")).toEqual(["This folder has several repositories and Yoke can't tell which to show"]);
  expect(text(".ship-message li")).toEqual(["acme/notes", "acme/site"]);
  app.call.mockResolvedValueOnce({ ...none, other_repos: [] });
  press("Refresh"); await flush();
  expect(text(".ship-message")).toEqual(["No GitHub repository in this project's folder"]);
  expect(text(".ship-column")).toEqual([]);
});

it("draws 50 of a long column and 50 more on Show more, with the whole count in its heading", async () => {
  app.call.mockResolvedValueOnce({ ...board, prs: Array.from({ length: 120 }, (_, i) => ({ ...board.prs[0], number: i + 1, tasks: [] })) });
  draw(); await flush();
  expect([document.querySelectorAll(".ship-pr").length, text(".ship-column h3")[0]]).toEqual([50, "Open pull request 120 PRs, 0 tasks"]);
  press("Show more (70 left)");
  expect(document.querySelectorAll(".ship-pr")).toHaveLength(100);
});

it("keeps the columns and rows it has on a redraw", async () => {
  draw(); await flush();
  const before = [document.querySelector(".ship-cards"), document.querySelector('[data-pr="412"]')];
  chat.beads = [...chat.beads!];
  draw();
  expect(document.querySelector(".ship-cards")).toBe(before[0]);
  expect(document.querySelector('[data-pr="412"]')).toBe(before[1]);
});

it("says under Merged, and under a Delivered it could tell, how far back the read went", async () => {
  app.call.mockResolvedValueOnce({ ...board, merged_limit: 500 });
  draw(); await flush();
  expect(text(".ship-lines p")).toEqual(["Not in release v1.8.0", "From the latest 500 merged PRs", "In release v1.8.0", "From the latest 500 merged PRs"]);
  app.call.mockResolvedValueOnce({ ...board, merged_limit: 100, shipped: { ...board.shipped, state: "ask", target: null } });
  press("Refresh"); await flush();
  expect(text(".ship-lines p")).toEqual(["From the latest 100 merged PRs", "Can't tell what's in production"]);
});

it("says under Delivered when it holds the most the read brings, in place of how far back that went", async () => {
  const delivered = (many: number) => Array.from({ length: many }, (_, i) => ({ ...board.prs[3], number: i + 1, tasks: [] }));
  app.call.mockResolvedValueOnce({ ...board, prs: delivered(100) });
  draw(); await flush();
  expect(text(".ship-column h3")[2]).toBe("Delivered to production 100 PRs, 0 tasks");
  expect(text('[data-column="delivered"] .ship-lines p')).toEqual(["In release v1.8.0", "The latest 100 delivered PRs"]);
  app.call.mockResolvedValueOnce({ ...board, prs: delivered(100), merged_limit: 500 });
  press("Refresh"); await flush();
  expect(text('[data-column="delivered"] .ship-lines p')).toEqual(["In release v1.8.0", "The latest 100 delivered PRs"]);
  app.call.mockResolvedValueOnce({ ...board, prs: delivered(99) });
  press("Refresh"); await flush();
  expect(text('[data-column="delivered"] .ship-lines p')).toEqual(["In release v1.8.0"]);
});

it("says on each task's pill where it was named, and claims only the pull requests read", async () => {
  chat.beads = [...chat.beads!, { ...bead("notes-c1", "Close me"), close_reason: "Merged in #412" }];
  const twice = { ...board.prs[1], tasks: board.prs[0].tasks };
  app.call.mockResolvedValueOnce({ ...board, merged_limit: 100, prs: [board.prs[0], twice, board.prs[2]] });
  draw(); await flush();
  expect([...document.querySelectorAll<HTMLElement>('[data-pr="412"] .task-id-pill')].map((p) => p.title.split(" · ").slice(-2))).toEqual([
    ["named in a commit", "open this task"], ["named in the branch", "open this task"], ["named in its close reason", "open this task"],
  ]);
  expect(document.querySelector('[data-pr="395"] .pill-open')!.getAttribute("aria-label")).toContain("Named in the description");
  expect(text('[data-pr="412"] .ship-task-status')[0]).toBe("Backlog · in 2 PRs here, 1 merged");
});

it("shows an answer that comes after Stop, and reads once more after Resume", async () => {
  const first = held();
  draw(); await flush();
  stop.state = { stopped: true }; draw();
  await first.answer(board);
  expect(document.querySelectorAll(".ship-pr")).toHaveLength(4);
  expect(reads()).toBe(1);
  stop.state = { stopped: false }; draw();
  const second = held();
  press("Refresh"); await flush();
  stop.state = { stopped: true }; draw();
  stop.state = { stopped: false }; resumed(); await flush();
  expect(reads()).toBe(2);
  await second.answer(board);
  expect(reads()).toBe(3);
});

it("keeps what a read brings after the view is left, without reading again there", async () => {
  for (const settle of ["answer", "refuse"] as const) {
    project = { id: `left-${settle}`, name: "Notes", folder: "/notes" } as never;
    app.render.mockImplementation(() => void draw());
    const first = held();
    const before = reads();
    draw(); await flush();
    // Another view is on screen, and a redraw draws that one.
    document.body.replaceChildren();
    app.render.mockImplementation(() => {});
    await (settle === "answer" ? first.answer(board) : first.refuse());
    resumed(); await flush();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(reads() - before).toBe(1);
    // Opened again, it shows that at once while it reads.
    held();
    draw(); await flush();
    expect(reads() - before).toBe(2);
    expect(document.querySelectorAll(".ship-pr")).toHaveLength(settle === "answer" ? 4 : 0);
    expect(text(".ship-message p")).toEqual(settle === "answer" ? [] : ["Couldn't read pull requests from GitHub"]);
  }
});

it("doesn't call a read that Stop ended a failure when the view was left before Resume", async () => {
  const first = held();
  draw(); await flush();
  stop.state = { stopped: true }; draw();
  document.body.replaceChildren();
  app.render.mockImplementation(() => {});
  stop.state = { stopped: false }; resumed();
  await first.refuse();
  expect(reads()).toBe(1);
  held();
  draw(); await flush();
  expect(reads()).toBe(2);
  expect(text(".ship-message")).toEqual(["Reading pull requests…"]);
});

it("makes no read again for a Resume once the view is left", async () => {
  const first = held();
  draw(); await flush();
  resumed();
  document.body.replaceChildren();
  app.render.mockImplementation(() => {});
  await first.answer(board);
  expect(reads()).toBe(1);
});
