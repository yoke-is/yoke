// Ship's Board: the project's pull requests by how far each has got, over the tasks they carry.
// Read only: a card's column is a fact read from GitHub.
import { ChevronDown, ChevronRight } from "lucide";
import { call, render, swarmPreparing } from "../app";
import { COLUMNS, beadMark, sizeOf, statusColumn, type Bead } from "../boardLogic";
import { beadsNoted, loadBeadIds, notedBeads } from "../chat";
import { button, focusKeyed, h, mount, type Child } from "../dom";
import type { Project } from "../logic";
import {
  MOST_DELIVERED, SHIP_COLUMNS, allMerged, columnCount, comparedLine, deliveredLine, limitLine, mergedLine, namedIn, noRepoLine, prTasks, readLine, repoLines,
  sharedTasks, sharedWords, shipColumns, taskCount, unknownWhy, type PrTask, type ShipBoard, type ShipColumn, type ShipPr,
} from "../shipBoardLogic";
import { savedFolds, saveFolds } from "../shipTab";
import { stop } from "../stop";
import { onResume } from "../stopSignal";
import { openProjectTask } from "./chatTaskPanel";
import { icon } from "./icons";
import { prPill } from "./prPill";
import { taskIdPill } from "./taskIdPill";

/** How often GitHub is read again while the board is on screen, and how often its age is redrawn. */
export const READ_MS = 120_000;
export const TICK_MS = 10_000;
/** How many pull requests a column draws before Show more, and how many that adds. */
export const SHOWN = 50;

/** One column's elements. */
interface Lane { el: HTMLElement; heading: HTMLElement; lines: HTMLElement; cards: HTMLElement }

/** A project's board. Its page and columns are kept between draws, never taken out of the page and
 *  put back, so a redraw leaves a column someone is scrolling where it is. */
interface Shown {
  project: Project;
  board?: ShipBoard;
  reading: boolean;
  failed: boolean;
  /** When the last read started. */
  tried: number;
  /** Everything resumed while a read that Stop had ended was still out. */
  again: boolean;
  folds: Set<number>;
  most: Record<ShipColumn, number>;
  main: HTMLElement;
  age: HTMLElement;
  grid: HTMLElement;
  lanes: Record<ShipColumn, Lane>;
  rows: Map<number, { drawn: string; el: HTMLElement }>;
  body: HTMLElement[];
  /** What `body` was drawn from. */
  from: unknown[];
  timer?: ReturnType<typeof setInterval>;
}
const boards = new Map<string, Shown>();

const isStopped = () => !!stop.state?.stopped;

async function read(s: Shown) {
  if (s.reading || isStopped()) return;
  s.reading = true;
  s.again = false;
  s.tried = Date.now();
  void loadBeadIds(s.project.id);
  render();
  try {
    s.board = await call<ShipBoard>("ship_board", { id: s.project.id });
    s.failed = false;
  } catch {
    // A read that Stop ended didn't fail: it is made again on Resume.
    s.failed = !isStopped() && !s.again;
  } finally {
    s.reading = false;
    if (s.again && s.main.isConnected) void read(s);
    else render();
  }
}

onResume(() => {
  for (const s of boards.values()) {
    if (s.reading) s.again = true;
    else if (s.main.isConnected) void read(s);
  }
});

const age = (s: Shown) => (s.board ? readLine(Date.now() - s.board.read_at) : "");

/** While the board is on screen: its age, and a new read when one is due. */
function watch(s: Shown) {
  s.timer ??= setInterval(() => {
    if (!s.main.isConnected) {
      clearInterval(s.timer);
      s.timer = undefined;
      return;
    }
    if (s.age.textContent !== age(s)) s.age.textContent = age(s);
    if (!document.hidden && Date.now() - s.tried >= READ_MS) void read(s);
  }, TICK_MS);
}

function start(p: Project): Shown {
  const lane = (key: ShipColumn): Lane => {
    const [heading, lines, cards] = [h("h3", {}), h("div", { class: "ship-lines" }), h("ul", { class: "ship-cards", "data-column": key })];
    const label = SHIP_COLUMNS.find((c) => c.key === key)!.title;
    return { el: h("section", { class: "ship-column", "data-column": key, "aria-label": label }, heading, lines, cards), heading, lines, cards };
  };
  const lanes = { open: lane("open"), merged: lane("merged"), delivered: lane("delivered") };
  return {
    project: p, reading: false, failed: false, tried: 0, again: false, folds: savedFolds(p.id),
    most: { open: SHOWN, merged: SHOWN, delivered: SHOWN },
    main: h("main", { class: "ship-board", "aria-label": "Ship board" }), age: h("span", {}),
    grid: h("div", { class: "ship-columns" }, ...SHIP_COLUMNS.map((c) => lanes[c.key].el)), lanes,
    rows: new Map(), body: [], from: [],
  };
}

function fold(s: Shown, numbers: number[], closed: boolean) {
  // The numbers that left the board go from what is kept too.
  const here = new Set(s.board?.prs.map((pr) => pr.number));
  const next = new Set([...s.folds].filter((n) => here.has(n)));
  for (const n of numbers) if (closed) next.add(n); else next.delete(n);
  s.folds = next;
  saveFolds(s.project.id, next);
  render();
}

/** One task under a pull request, as the Board shows it: its pill, title and status. */
interface TaskRow { id: string; from: string; title: string; priority: number | null; size?: string; mark: ReturnType<typeof beadMark>; column: ReturnType<typeof statusColumn>; status: string }

function taskCard(s: Shown, pr: number, t: TaskRow): HTMLElement {
  const key = `ship-task:${pr}:${t.id}`;
  const card = h("li", { class: "ship-task" });
  const open = () => openProjectTask(s.project.id, t.id, title);
  const pill = taskIdPill({ id: t.id, mark: t.mark, column: t.column, priority: t.priority, size: t.size }, open, { stopPropagation: true, action: `${t.from} · Open this task` });
  pill.dataset.beadId = t.id;
  focusKeyed(pill.querySelector<HTMLElement>(".pill-open")!, `${key}:pill`);
  const title = focusKeyed(button(t.title, () => {}, "ship-task-title"), key);
  card.append(pill, title, h("p", { class: "ship-task-status" }, t.status));
  // A press anywhere on the card, its title included, opens the task.
  card.addEventListener("click", open);
  return card;
}

/** What one pull request's row shows; the row is drawn again only when this changes. */
interface Row { pr: ShipPr; repo: string; folded: boolean; tasks: TaskRow[] | null; why: string | null }

function row(s: Shown, r: Row): HTMLElement {
  const { pr } = r;
  const named = `PR #${pr.number}`;
  const arrow = focusKeyed(button(icon(r.folded ? ChevronRight : ChevronDown, 14), () => fold(s, [pr.number], !r.folded), "ship-fold"), `ship-fold:${pr.number}`);
  arrow.setAttribute("aria-expanded", String(!r.folded));
  arrow.setAttribute("aria-label", `Tasks of ${named}`);
  const pill = focusKeyed(prPill({ kind: "pr", text: named, repo: r.repo, number: pr.number, url: pr.url }, s.project.id, undefined, { repo: r.repo, state: pr.column === "open" ? "open" : "merged" }), `ship-pr:${pr.number}`);
  const none = r.tasks === null ? "Tasks not read yet" : pr.commits_all_read ? "No task named in this PR" : null;
  return h("li", { class: "ship-pr", "data-pr": String(pr.number) },
    h("div", { class: "ship-pr-head" }, arrow, pill,
      h("span", { class: "ship-pr-title" }, pr.title,
        pr.draft ? h("span", { class: "ship-draft" }, "Draft") : null,
        r.folded && r.tasks ? h("span", { class: "ship-pr-count" }, taskCount(r.tasks.length)) : null)),
    r.why ? h("p", { class: "ship-pr-note" }, r.why) : null,
    r.folded || !r.tasks?.length ? null : h("ul", { class: "ship-tasks" }, ...r.tasks.map((t) => taskCard(s, pr.number, t))),
    !r.folded && !r.tasks?.length && none ? h("p", { class: "ship-pr-note" }, none) : null,
    !pr.commits_all_read ? h("p", { class: "ship-pr-note" }, "Not all of its commits were read") : null);
}

function columns(s: Shown, board: ShipBoard, beads: readonly Bead[] | null): HTMLElement {
  const carried = beads && prTasks(board, beads);
  const shared = carried ? sharedTasks(board.prs, carried) : new Map<string, never>();
  const everyPr = allMerged(board);
  const all = [...(beads ?? [])];
  const byId = new Map(all.map((b) => [b.id, b]));
  const task = (pr: ShipPr, { id, from }: PrTask): TaskRow => {
    const b = byId.get(id)!;
    const column = statusColumn(b, all, byId);
    const status = COLUMNS.find((c) => c.key === column)!.title;
    const both = shared.get(id);
    return { id, from: namedIn(from), title: b.title || id, priority: b.priority, size: sizeOf(b)?.code, mark: beadMark(b, all, byId), column, status: both ? `${status} · ${sharedWords(both, pr.column, everyPr)}` : status };
  };
  const by = shipColumns(board.prs);
  const kept: Shown["rows"] = new Map();
  const draw = (pr: ShipPr): HTMLElement => {
    const r: Row = { pr, repo: board.repo!, folded: s.folds.has(pr.number), tasks: carried && carried.get(pr.number)!.map((t) => task(pr, t)), why: unknownWhy(board.shipped, pr) };
    const drawn = JSON.stringify(r);
    const was = s.rows.get(pr.number);
    const now = was?.drawn === drawn ? was : { drawn, el: row(s, r) };
    kept.set(pr.number, now);
    return now.el;
  };
  const limit = limitLine(board.merged_limit);
  const deliveredLimit = by.delivered.length >= MOST_DELIVERED ? `The latest ${MOST_DELIVERED} delivered PRs` : limit;
  const lines: Record<ShipColumn, (string | null)[]> = {
    open: [],
    merged: [mergedLine(board.shipped, by.merged), limit],
    delivered: [deliveredLine(board.shipped), comparedLine(board.shipped), board.shipped.state === "known" ? deliveredLimit : null],
  };
  for (const { key, title } of SHIP_COLUMNS) {
    const prs = by[key];
    const left = prs.length - s.most[key];
    const more = left > 0 ? h("li", { class: "ship-more" }, focusKeyed(button(`Show more (${left} left)`, () => { s.most[key] += SHOWN; render(); }), `ship-more:${key}`)) : null;
    const lane = s.lanes[key];
    mount(lane.heading, [title, " ", h("span", {}, columnCount(prs, carried))]);
    mount(lane.lines, lines[key].filter((l) => l !== null).map((l) => h("p", {}, l)));
    mount(lane.cards, [...prs.slice(0, s.most[key]).map(draw), more]);
  }
  s.rows = kept;
  return s.grid;
}

const message = (words: string, ...rest: Child[]) => h("div", { class: "ship-message" }, h("p", {}, words), ...rest);

function body(s: Shown, stopped: boolean, beads: readonly Bead[] | null): HTMLElement[] {
  const { board } = s;
  const retry = () => {
    const b = focusKeyed(button(s.reading ? "Reading…" : "Try again", () => void read(s), "btn"), "ship-retry", "ship-tab:board");
    b.disabled = s.reading || stopped;
    return b;
  };
  const failed = "Couldn't read pull requests from GitHub";
  if (!board) {
    if (s.failed && !stopped) {
      const m = message(failed, retry());
      m.setAttribute("role", "alert");
      return [m];
    }
    const m = message(stopped ? "Everything is stopped. Resume to read pull requests from GitHub." : "Reading pull requests…");
    m.setAttribute("role", "status");
    return [m];
  }
  const notice = s.failed ? h("div", { class: "ship-notice", role: "alert" }, h("span", {}, `${failed}. This is the last answer.`), retry()) : null;
  const main = !board.repo ? message(noRepoLine(board), board.other_repos.length ? h("ul", {}, ...board.other_repos.map((r) => h("li", {}, r))) : null)
    : !board.prs.length ? message("No pull requests yet")
    : columns(s, board, beads);
  return [notice, main].filter((x) => x !== null);
}

function bar(s: Shown, tabs: HTMLElement, stopped: boolean): HTMLElement {
  const { board } = s;
  const numbers = board?.repo ? board.prs.map((pr) => pr.number) : [];
  const allFolded = numbers.length > 0 && numbers.every((n) => s.folds.has(n));
  const about = board && repoLines(board);
  s.age = h("span", {}, age(s));
  const refresh = focusKeyed(button(s.reading ? "Reading…" : "Refresh", () => void read(s), "ship-refresh"), "ship-refresh", "ship-tab:board");
  refresh.disabled = s.reading || stopped;
  return h("div", { class: "sub-bar ship-bar" }, tabs,
    numbers.length ? focusKeyed(button(allFolded ? "Expand all" : "Collapse all", () => fold(s, numbers, !allFolded), "ship-fold-all"), "ship-fold-all") : null,
    about?.repo ? h("p", { class: "ship-about" }, h("span", {}, about.repo), " · ", s.age, about.others ? ` · ${about.others}` : null) : h("span", { class: "spacer" }),
    board ? refresh : null);
}

export function shipBoardView(p: Project, tabs: HTMLElement): HTMLElement {
  let s = boards.get(p.id);
  // Another folder is another repository.
  if (!s || s.project.folder !== p.folder) boards.set(p.id, (s = start(p)));
  const shown = s;
  shown.project = p;
  // A read is refused until the swarm is ready; the app draws again once it is.
  if (swarmPreparing(p.id)) {
    mount(shown.main, [h("div", { class: "sub-bar ship-bar" }, tabs), message("Getting this project's swarm ready…")]);
    return shown.main;
  }
  const stopped = isStopped();
  if (!shown.main.isConnected || !shown.tried) queueMicrotask(() => void read(shown));
  watch(shown);
  const beads = beadsNoted(p.id) ? notedBeads(p.id) : null;
  const from = [shown.board, beads, shown.folds, shown.failed, stopped, shown.most.open, shown.most.merged, shown.most.delivered, !shown.board || shown.failed ? shown.reading : null];
  if (!shown.body.length || from.some((x, i) => x !== shown.from[i])) {
    shown.body = body(shown, stopped, beads);
    shown.from = from;
  }
  mount(shown.main, [bar(shown, tabs, stopped), ...shown.body]);
  return shown.main;
}
