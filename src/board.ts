// The board view: epics down the left, Backlog · Blocked · In progress · Done
// to their right, read-only card detail. Owns its polling; main.ts mounts it.
import "./board.css";
import { Layers } from "lucide";
import {
  COLUMNS,
  PRIORITIES,
  STATUS_COLOR,
  blockedWhy,
  buildBoard,
  columnOf,
  isNoBeads,
  priorityLabel,
  sameBeads,
  sizeOf,
  toggleFilter,
  type Bead,
  type BeadDetail,
  type EpicSummary,
} from "./boardLogic";
import { icon } from "./components/icons";
import { beadContext, CONTEXT_ATTR, epicContext } from "./context";
import { isUnreachable, type Project, type UiError } from "./logic";

export type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export const POLL_MS = 4000;
/** Done can grow without end; show the most recent and count the rest. */
const DONE_SHOWN = 40;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string | null | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

function asUiError(e: unknown): UiError {
  if (e && typeof e === "object" && "message" in e) {
    const o = e as { kind?: unknown; message?: unknown };
    return { kind: typeof o.kind === "string" ? o.kind : "failed", message: String(o.message) };
  }
  return { kind: "failed", message: String(e) };
}

class Board {
  readonly el = h("section", { class: "board-view", "aria-label": "Board" });
  private beads: Bead[] | undefined;
  private error: UiError | null = null;
  private filter: string | null = null;
  private detail: { id: string; data: BeadDetail | UiError | null } | null = null;
  private timer: number | undefined;
  /** The poll in flight, if any; only its owner clears it. */
  private inflight: object | null = null;
  private stopped = false;
  /** `bd init` is running: polls pause and the button stays disabled. */
  private initing = false;
  /** Bumped by `bd init`, so a poll that started before it is ignored. */
  private generation = 0;
  /** Focus the drawer's close button only when a bead is first opened. */
  private focusDrawer = false;
  /** The open priority menu: whose, and where in the board it sits. */
  private menu: { id: string; top: number; left: number } | null = null;
  /** A one-line note over the board, e.g. a priority change that failed. */
  private flash: string | null = null;

  constructor(
    readonly project: Project,
    private readonly call: Call,
    /** A guest's room: tasks come from the host's snapshot, which has no folder or comments. */
    private readonly room = false,
  ) {
    this.el.addEventListener("click", (ev) => {
      if (this.menu && !(ev.target as Element).closest?.(".prio-menu, .prio")) this.closeMenu();
    });
    this.el.addEventListener("keydown", (ev) => {
      if (this.menu && ev.key === "Escape") this.closeMenu();
    });
    this.render();
  }

  start() {
    this.refresh();
    this.timer = window.setInterval(() => {
      if (!document.hidden) this.refresh();
    }, POLL_MS);
  }

  stop() {
    this.stopped = true;
    window.clearInterval(this.timer);
  }

  async refresh() {
    if (this.inflight || this.stopped || this.initing) return;
    const token = {};
    this.inflight = token;
    const gen = this.generation;
    try {
      const beads = await this.call<Bead[]>("beads_list", { id: this.project.id });
      if (this.stopped || gen !== this.generation) return;
      const changed = !sameBeads(this.beads, beads) || this.error !== null;
      this.beads = beads;
      this.error = null;
      if (changed) this.render();
    } catch (e) {
      if (this.stopped || gen !== this.generation) return;
      const err = asUiError(e);
      const same = this.error !== null && this.error.kind === err.kind && this.error.message === err.message;
      this.error = err;
      if (!same) this.render();
    } finally {
      if (this.inflight === token) this.inflight = null;
    }
  }

  async open(id: string) {
    this.detail = { id, data: null };
    this.focusDrawer = true;
    // A guest's card is drawn from the snapshot as it is at each render.
    if (this.room) return this.render();
    this.render();
    try {
      const d = await this.call<BeadDetail>("bead_show", { id: this.project.id, bead: id });
      if (this.detail?.id === id) this.detail.data = d;
    } catch (e) {
      if (this.detail?.id === id) this.detail.data = asUiError(e);
    }
    this.render();
  }

  /** A card from the host's snapshot: loading until it arrives. */
  private shared(id: string): BeadDetail | UiError | null {
    if (!this.beads) return null;
    const bead = this.beads.find((b) => b.id === id);
    return bead ? { bead, comments: [] } : { kind: "failed", message: "This task isn't in what the host has shared." };
  }

  private close() {
    this.detail = null;
    this.render();
  }

  render() {
    const scrollers = () => this.el.querySelectorAll<HTMLElement>(".epics, .lane-cards");
    const scroll = [...scrollers()].map((l) => l.scrollTop);
    const drawerScroll = this.el.querySelector<HTMLElement>(".drawer")?.scrollTop ?? 0;
    const active = document.activeElement;
    const focusedClose = active instanceof HTMLElement && this.el.contains(active) && active.matches(".drawer button.close");
    this.el.replaceChildren(...this.body());
    scrollers().forEach((l, i) => (l.scrollTop = scroll[i] ?? 0));
    const drawer = this.el.querySelector<HTMLElement>(".drawer");
    if (drawer) {
      drawer.scrollTop = drawerScroll;
      const close = drawer.querySelector<HTMLElement>("button.close");
      if (this.focusDrawer || focusedClose) close?.focus({ preventScroll: true });
      this.focusDrawer = false;
    }
  }

  private body(): Node[] {
    if (!this.project.folder && !this.room) return [this.state("This project has no folder yet.", "Yoke learns it from the kitchen once it can reach it.")];
    if (this.error) return [this.errorState(this.error)];
    if (!this.beads) return [this.state("Loading tasks…")];
    const model = buildBoard(this.beads, this.filter);
    this.filter = model.filter;
    const nodes: Node[] = [];
    if (this.flash) nodes.push(h("p", { class: "board-flash", role: "status" }, this.flash));
    const byId = new Map(this.beads.map((b) => [b.id, b]));
    nodes.push(
      h(
        "div",
        { class: "board-main" },
        model.epics.length
          ? h("nav", { class: "epics", "aria-label": "Epics" }, h("h3", {}, "Epics", h("span", {}, String(model.epics.length))), ...model.epics.map((e) => this.epicCard(e)))
          : null,
        h(
          "div",
          { class: "lanes" },
          ...COLUMNS.map(({ key, title }) => {
            const all = model.columns[key];
            const shown = key === "done" ? all.slice(0, DONE_SHOWN) : all;
            return h(
              "section",
              { class: `lane lane-${key}`, "aria-label": title },
              h("h3", {}, title, h("span", {}, String(all.length))),
              h(
                "div",
                { class: "lane-cards" },
                ...shown.map((b) => this.card(b, byId)),
                all.length > shown.length ? h("p", { class: "more" }, `${all.length - shown.length} more done`) : null,
                all.length === 0 ? h("p", { class: "lane-empty" }, "Nothing here") : null,
              ),
            );
          }),
        ),
      ),
    );
    if (this.beads.length === 0) {
      nodes.push(h("p", { class: "board-hint" }, "No tasks yet. Ask the Concierge for something and it will show up here."));
    }
    if (this.menu) nodes.push(this.priorityMenu(this.menu));
    if (this.detail) nodes.push(this.drawer(this.detail.id, this.room ? this.shared(this.detail.id) : this.detail.data));
    return nodes;
  }

  private epicCard(s: EpicSummary): HTMLElement {
    const on = this.filter === s.epic.id;
    const b = h(
      "button",
      {
        type: "button",
        class: `epic${on ? " on" : ""}`,
        "aria-pressed": String(on),
        title: on ? "Show all tasks" : `Show only “${s.epic.title}”`,
        [CONTEXT_ATTR]: JSON.stringify(epicContext(s.epic, s.done, s.total, s.blocked)),
      },
      h("p", { class: "kind" }, icon(Layers, 12), "Epic"),
      h("p", { class: "t" }, s.epic.title),
      h(
        "div",
        { class: "strip", "aria-hidden": "true" },
        ...s.strip.map((g) =>
          h(
            "span",
            { class: `g g-${g.column}`, style: `flex-grow: ${Math.max(g.bars, 1)}` },
            ...(g.bars ? Array.from({ length: g.bars }, () => h("i", { style: `background: ${STATUS_COLOR[g.column]}` })) : [h("i", { class: "empty" })]),
          ),
        ),
      ),
      h("p", { class: "s" }, s.line, h("span", { class: "n" }, ` · ${s.done}/${s.total}`)),
    );
    b.addEventListener("click", () => {
      this.filter = toggleFilter(this.filter, s.epic.id);
      this.render();
    });
    return b;
  }

  private card(b: Bead, byId: Map<string, Bead>): HTMLElement {
    const column = columnOf(b, byId);
    const blocked = column === "blocked";
    const epic = b.parent ? byId.get(b.parent) : undefined;
    const size = sizeOf(b);
    const el = h(
      "button",
      {
        type: "button",
        class: "card",
        "data-bead": b.id,
        "data-bead-id": b.id,
        "data-status": column,
        [CONTEXT_ATTR]: JSON.stringify(beadContext(b, COLUMNS.find((c) => c.key === column)?.title ?? column, epic?.title ?? null)),
      },
      h("p", { class: "t" }, b.title || b.id),
      blocked ? h("p", { class: "why" }, blockedWhy(b, byId)) : null,
      h(
        "div",
        { class: "s" },
        h("span", { class: "chip", style: `--dot: ${STATUS_COLOR[column]}` }, b.id),
        this.pill(b),
        b.assignee ? h("span", {}, b.assignee) : null,
        size ? h("span", { class: "size", title: `Size ${size.code}: ${size.meaning}` }, size.code) : null,
      ),
    );
    el.addEventListener("click", () => this.open(b.id));
    return el;
  }

  /** The priority pill; on the host's board it opens the menu that changes it. */
  private pill(b: Bead): HTMLElement {
    const color = PRIORITIES.find((x) => x.p === b.priority)?.color;
    const pill = h(
      "span",
      { class: `prio${color === null ? " outline" : ""}`, style: color ? `--pc: ${color}` : "" },
      priorityLabel(b.priority) ?? "No priority",
    );
    if (this.room) return pill;
    pill.setAttribute("role", "button");
    pill.setAttribute("tabindex", "0");
    pill.setAttribute("aria-haspopup", "menu");
    pill.title = "Change priority";
    const open = (ev: Event) => {
      ev.stopPropagation();
      ev.preventDefault();
      const r = pill.getBoundingClientRect();
      const box = this.el.getBoundingClientRect();
      this.menu = this.menu?.id === b.id ? null : { id: b.id, top: r.bottom - box.top + 4, left: r.left - box.left };
      this.render();
      this.el.querySelector<HTMLElement>(".prio-menu [aria-checked=true], .prio-menu button")?.focus();
    };
    pill.addEventListener("click", open);
    pill.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") open(ev);
    });
    return pill;
  }

  private priorityMenu(at: { id: string; top: number; left: number }): HTMLElement {
    const current = this.beads?.find((b) => b.id === at.id)?.priority ?? null;
    return h(
      "div",
      { class: "prio-menu", role: "menu", "aria-label": "Priority", style: `top: ${at.top}px; left: ${at.left}px` },
      ...PRIORITIES.map(({ p, color }) => {
        const item = h("button", { type: "button", role: "menuitemradio", "aria-checked": String(p === current), style: color ? `--pc: ${color}` : "" }, priorityLabel(p)!);
        item.addEventListener("click", () => this.setPriority(at.id, p));
        return item;
      }),
    );
  }

  private closeMenu() {
    this.menu = null;
    this.render();
  }

  /** Shown at once; put back, with a note, if bd refuses. The next poll confirms it. */
  private async setPriority(id: string, priority: number) {
    this.menu = null;
    const before = this.beads?.find((b) => b.id === id)?.priority ?? null;
    const set = (p: number | null) => (this.beads = this.beads?.map((b) => (b.id === id ? { ...b, priority: p } : b)));
    if (before === priority) return this.render();
    set(priority);
    this.flash = null;
    this.render();
    try {
      await this.call("bead_set_priority", { id: this.project.id, bead: id, priority });
    } catch (e) {
      set(before);
      this.flash = `Couldn't change ${id}'s priority: ${asUiError(e).message}`;
      this.render();
    }
  }

  private drawer(id: string, data: BeadDetail | UiError | null): HTMLElement {
    const close = h("button", { type: "button", class: "close", "aria-label": "Close" }, "×");
    close.addEventListener("click", () => this.close());
    let body: Node[];
    if (data === null) body = [h("p", { class: "muted" }, "Loading…")];
    else if ("kind" in data) body = [h("p", { class: "error" }, data.message)];
    else {
      const b = data.bead;
      const byId = new Map((this.beads ?? []).map((x) => [x.id, x]));
      const known = byId.get(b.id) ?? b;
      const lane = COLUMNS.find((c) => c.key === columnOf(known, byId))?.title ?? b.status;
      const parent = known.parent ? byId.get(known.parent) : undefined;
      body = [
        h("h2", {}, b.title),
        h(
          "dl",
          {},
          h("dt", {}, "Status"),
          h("dd", {}, `${lane} (${b.status})`),
          h("dt", {}, "Priority"),
          h("dd", {}, this.pill(known)),
          h("dt", {}, "Assignee"),
          h("dd", {}, b.assignee || "nobody yet"),
          parent ? h("dt", {}, "Epic") : null,
          parent ? h("dd", {}, parent.title) : null,
          b.labels.length ? h("dt", {}, "Labels") : null,
          b.labels.length ? h("dd", {}, b.labels.join(", ")) : null,
        ),
        b.description ? h("div", { class: "desc" }, b.description) : h("p", { class: "muted" }, "No description."),
        // The host's snapshot carries no comments: say so rather than count none.
        this.room ? h("p", { class: "muted" }, "Comments stay on the host's Mac.") : h("h3", {}, `Comments (${data.comments.length})`),
        ...data.comments.map((c) =>
          h("div", { class: "comment" }, h("div", { class: "who" }, h("b", {}, c.author || "someone"), c.created_at ? ` ${when(c.created_at)}` : ""), h("p", {}, c.text)),
        ),
      ];
    }
    const panel = h("aside", { class: "drawer", "aria-label": "Task details" }, h("div", { class: "drawer-head" }, h("span", { class: "chip" }, id), close), ...body);
    panel.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") this.close();
    });
    return panel;
  }

  private state(title: string, sub?: string, action?: HTMLElement): HTMLElement {
    return h("div", { class: "board-state" }, h("strong", {}, title), sub ? h("p", {}, sub) : null, action ?? null);
  }

  private errorState(e: UiError): HTMLElement {
    if (isNoBeads(e.message)) {
      const init = h("button", { type: "button" }, this.initing ? "Setting up…" : "Run bd init");
      init.disabled = this.initing;
      init.addEventListener("click", async () => {
        if (this.initing) return;
        this.initing = true;
        this.generation += 1;
        this.render();
        let ok = true;
        try {
          await this.call("bd_init", { id: this.project.id });
        } catch (err) {
          ok = false;
          this.error = asUiError(err);
        } finally {
          this.initing = false;
        }
        if (ok) {
          this.error = null;
          this.beads = undefined;
          this.generation += 1;
          // The stale poll's result is dropped; let a fresh one start now.
          this.inflight = null;
        }
        this.render();
        if (ok) this.refresh();
      });
      return this.state("No beads in this folder yet.", `${this.project.folder} has no .beads database. Set it up to track tasks here.`, init);
    }
    const retry = h("button", { type: "button" }, "Try again");
    retry.addEventListener("click", () => this.refresh());
    if (isUnreachable(e)) return this.state(`Can't reach ${this.project.kitchen.host}.`, e.message, retry);
    return this.state("Can't read this project's tasks.", e.message, retry);
  }
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

let current: Board | null = null;

/** The board for `project`, polling while shown. Call `stopBoard` when it isn't. */
export function boardView(project: Project, call: Call, room = false): HTMLElement {
  if (current && (current.project.id !== project.id || current.project.folder !== project.folder)) stopBoard();
  if (!current) {
    current = new Board(project, call, room);
    current.start();
  }
  return current.el;
}

export function stopBoard() {
  current?.stop();
  current = null;
}

/** Open a bead's card on the shown board (the chat's bead chips use this). */
export function openBead(id: string) {
  current?.open(id);
}

window.addEventListener("focus", () => current?.refresh());
