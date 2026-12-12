// The board view: epics down the left, Backlog · Blocked · In progress · Done
// to their right, and a card panel. Cards drag between columns; a move, a
// rename or a comment is written to the bead and every move or comment is also
// sent to the project's Concierge, which tells the agent that holds it. Owns
// its polling; main.ts mounts it.
import "./board.css";
import { ChevronDown, ChevronRight, Layers, Send, Undo2, X } from "lucide";
import {
  COLUMNS,
  PRIORITIES,
  DROP_STATUS,
  STATUS_COLOR,
  blockedWhy,
  buildBoard,
  columnOf,
  columnTitle,
  commentTicket,
  moveComment,
  moveTicket,
  isNoBeads,
  priorityCode,
  priorityLabel,
  sameBeads,
  sizeOf,
  toggleFilter,
  type Bead,
  type BeadDetail,
  type Column,
  type EpicSummary,
} from "./boardLogic";
import { icon } from "./components/icons";
import { isDrag } from "./drag/selection";
import { beadContext, CONTEXT_ATTR, epicContext } from "./context";
import { isUnreachable, type Project, type UiError } from "./logic";
import { hasCanvas } from "./canvas/canvasLogic";
import type { CanvasPanel } from "./canvas/panel";
import type { BeadMention } from "./thread";

export type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
/** Sends a ticket to the project's Concierge. */
export type Tell = (text: string) => Promise<boolean>;
/** How long a move's toast (and its Undo) stays. */
export const TOAST_MS = 8000;

/** The chat messages that name a bead, and a way to show one in the chat. */
export interface ChatLinks {
  mentions: (id: string) => BeadMention[];
  show: (key: string) => void;
}
const NO_LINKS: ChatLinks = { mentions: () => [], show: () => {} };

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
  /** What each render redraws. The canvas sits beside it, so a render never remounts the editor. */
  private readonly content = h("div", { class: "board-content" });
  /** The open card's canvas, if its Canvas tab is open. */
  private canvas: CanvasPanel | null = null;
  /** A canvas whose code is still loading; a newer open or a close replaces it. */
  private opening: object | null = null;
  /** Settles once every closed canvas has saved. */
  private closing: Promise<void> = Promise.resolve();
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
  /** The panel's "Mentioned in chat" list is open; closed again for each card opened. */
  private mentionsOpen = false;
  /** The panel's half-typed comment, kept across re-renders. */
  private draft = "";
  private note: { text: string; undo?: () => void; timer?: number } | null = null;
  /** A card dropped on Blocked, waiting for its optional reason. */
  private blocking: Bead | null = null;
  /** A title or comment write is in flight; each control waits only for its own. */
  private renaming = false;
  private posting = false;
  /** Priorities set here and not yet settled by bd: a poll that ran before can't undo them. */
  private pending = new Map<string, number>();

  constructor(
    readonly project: Project,
    private readonly call: Call,
    /** A guest's room: tasks come from the host's snapshot, which has no folder or comments. */
    private readonly room = false,
    private readonly tell: Tell = async () => false,
    /** Told each list of beads a poll brings. Bound when the board is made: a later `boardView` call's is ignored. */
    private readonly onBeads: (beads: Bead[]) => void = () => {},
    private readonly links: ChatLinks = NO_LINKS,
  ) {
    this.el.append(this.content);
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
    // The board is going away: save what it can, and close the canvas whatever the answer.
    void this.closeCanvas(true);
  }

  async refresh() {
    if (this.inflight || this.stopped || this.initing) return;
    const token = {};
    this.inflight = token;
    const gen = this.generation;
    try {
      const beads = (await this.call<Bead[]>("beads_list", { id: this.project.id })).map((b) =>
        this.pending.has(b.id) ? { ...b, priority: this.pending.get(b.id)! } : b,
      );
      if (this.stopped || gen !== this.generation) return;
      const changed = !sameBeads(this.beads, beads) || this.error !== null;
      this.beads = beads;
      this.error = null;
      if (changed) this.render();
      this.onBeads(beads);
      // The open card's thread: an agent answers there with `bd comment`.
      if (this.detail && !this.room && !this.renaming && !this.posting) void this.reload(this.detail.id);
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
    if (this.canvas && this.canvas.bead !== id && !(await this.closeCanvas())) return;
    if (this.canvas?.bead !== id) this.opening = null;
    if (this.detail?.id !== id) this.mentionsOpen = false;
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

  /** Fetch an open card again, drawing it only if it changed. */
  private async reload(id: string) {
    try {
      const d = await this.call<BeadDetail>("bead_show", { id: this.project.id, bead: id });
      if (this.detail?.id !== id || JSON.stringify(d) === JSON.stringify(this.detail.data)) return;
      this.detail.data = d;
      this.render();
    } catch {
      /* the last good copy stays; the next poll tries again */
    }
  }

  /** Write to a bead; returns the name it was recorded under, or null after showing why not. */
  private async write(bead: string, write: Record<string, string>): Promise<string | null> {
    try {
      return await this.call<string>("bead_write", { id: this.project.id, bead, write });
    } catch (e) {
      this.toast(`Couldn't change ${bead}: ${asUiError(e).message}`);
      return null;
    }
  }

  /** Move a card to `to`: status, a comment saying so, and a ticket to the Concierge. */
  async move(b: Bead, to: Column, reason = "") {
    const byId = new Map((this.beads ?? []).map((x) => [x.id, x]));
    const from = columnOf(b, byId);
    if (from === to) return;
    // A blocker or a blocked/stalled label keeps the card in Blocked whatever its status says.
    if (columnOf({ ...b, status: DROP_STATUS[to] }, byId) !== to) {
      this.toast(`Can't move ${b.id} to ${columnTitle(to)}: ${blockedWhy(b, byId)}.`);
      return;
    }
    const before = b.status;
    const actor = await this.write(b.id, { kind: "status", status: DROP_STATUS[to] });
    if (actor === null) return;
    await this.write(b.id, { kind: "comment", text: moveComment(to, actor, reason) });
    const told = await this.tell(moveTicket(b, to, reason));
    const undo = to === "done" ? () => void this.move({ ...b, status: "closed" }, columnOf({ ...b, status: before }, byId)) : undefined;
    this.toast(`Moved ${b.id} to ${columnTitle(to)}.${told ? "" : " Couldn't tell the Concierge."}`, undo);
    this.reread();
  }

  /** Poll now, dropping a poll that started before the write. */
  private reread() {
    this.generation += 1;
    this.inflight = null;
    void this.refresh();
  }

  private toast(text: string, undo?: () => void) {
    window.clearTimeout(this.note?.timer);
    const timer = window.setTimeout(() => {
      if (this.note?.timer !== timer) return;
      this.note = null;
      this.render();
    }, TOAST_MS);
    this.note = { text, undo, timer };
    this.render();
  }

  async rename(b: Bead, title: string) {
    if (!title.trim() || title.trim() === b.title || this.renaming) return;
    this.renaming = true;
    const ok = (await this.write(b.id, { kind: "title", title })) !== null;
    this.renaming = false;
    if (ok && this.detail?.id === b.id && this.detail.data && !("kind" in this.detail.data)) this.detail.data.bead.title = title.trim();
    this.reread();
    this.render();
  }

  /** Post a comment on the bead and send it to the Concierge for the agent that holds it. */
  async comment(b: Bead, text: string) {
    if (!text.trim() || this.posting) return;
    this.posting = true;
    this.render();
    const actor = await this.write(b.id, { kind: "comment", text });
    this.posting = false;
    if (actor !== null) {
      this.draft = "";
      if (!(await this.tell(commentTicket(b, actor, text)))) this.toast("Posted, but couldn't tell the Concierge.");
      await this.reload(b.id);
    }
    this.render();
  }

  /** A card from the host's snapshot: loading until it arrives. */
  private shared(id: string): BeadDetail | UiError | null {
    if (!this.beads) return null;
    const bead = this.beads.find((b) => b.id === id);
    return bead ? { bead, comments: [] } : { kind: "failed", message: "This task isn't in what the host has shared." };
  }

  private async close() {
    if (!(await this.closeCanvas())) return;
    this.detail = null;
    this.draft = "";
    this.render();
  }

  /** Open the card's canvas over the board's right side. */
  private openCanvas(id: string) {
    if (this.canvas?.bead === id || this.opening) return;
    const close = h("button", { type: "button", class: "close", "aria-label": "Close", title: "Close" }, icon(X, 15));
    close.addEventListener("click", () => void this.close());
    const head = h("div", { class: "drawer-head" }, h("span", { class: "chip" }, id), this.tabs(id, "canvas"), close);
    const linked = (this.beads ?? []).some((b) => b.id === id && b.labels.includes("canvas"));
    const opening = (this.opening = {});
    // A canvas just closed may still be saving: its file is read once that save lands.
    Promise.all([import("./canvas/panel"), this.closing])
      .then(([{ CanvasPanel }]) => {
        if (this.opening !== opening || this.stopped) return;
        this.opening = null;
        const panel = new CanvasPanel(id, this.project.id, this.call, head, linked, () => this.reread(), () => void this.closeCanvas(true));
        this.canvas = panel;
        this.el.append(panel.el);
        void panel.start();
      })
      .catch((e) => {
        if (this.opening !== opening) return;
        this.opening = null;
        this.toast(`Couldn't open the canvas: ${asUiError(e).message}`);
      });
  }

  /** Back to the card's details. The canvas saves first; if it can't, it stays open
   *  saying why, and this answers false, unless `force` closes it anyway. */
  private async closeCanvas(force = false): Promise<boolean> {
    this.opening = null;
    const c = this.canvas;
    if (!c) return true;
    const closed = c.close(force);
    this.closing = Promise.all([this.closing, closed]).then(() => {});
    if (!(await closed)) return false;
    if (this.canvas === c) this.canvas = null;
    return true;
  }

  private tabs(id: string, on: "details" | "canvas"): HTMLElement {
    const tab = (key: "details" | "canvas", label: string, go: () => void) => {
      const b = h("button", { type: "button", role: "tab", "aria-selected": String(key === on) }, label);
      b.addEventListener("click", go);
      return b;
    };
    return h(
      "div",
      { class: "bead-tabs", role: "tablist" },
      tab("details", "Details", () => void this.closeCanvas()),
      tab("canvas", "Canvas", () => this.openCanvas(id)),
    );
  }

  /** Press on a card: past a few pixels it is lifted and dropped on a column. ⌥ leaves it to drag-to-ask. */
  private press(down: PointerEvent, b: Bead, card: HTMLElement) {
    if (down.button !== 0 || down.altKey || down.metaKey || down.ctrlKey || this.room) return;
    const start = { x: down.clientX, y: down.clientY };
    let ghost: HTMLElement | null = null;
    const laneAt = (e: PointerEvent) => (e.target instanceof Element ? e.target.closest<HTMLElement>(".board-view .lane") : null);
    const mark = (lane: HTMLElement | null) => this.el.querySelectorAll(".lane").forEach((l) => l.classList.toggle("drop", l === lane));
    const moveTo = (e: PointerEvent) => {
      if (!ghost) {
        if (!isDrag(start, { x: e.clientX, y: e.clientY }, 4)) return;
        ghost = card.cloneNode(true) as HTMLElement;
        ghost.className = "card card-ghost";
        ghost.style.width = `${card.offsetWidth}px`;
        document.body.append(ghost);
        card.classList.add("lifted");
        document.documentElement.classList.add("yk-card-drag");
      }
      ghost.style.transform = `translate(${e.clientX + 4}px, ${e.clientY + 4}px)`;
      mark(laneAt(e));
    };
    const up = (e: PointerEvent) => {
      window.removeEventListener("pointermove", moveTo, true);
      window.removeEventListener("pointerup", up, true);
      if (!ghost) return;
      ghost.remove();
      card.classList.remove("lifted");
      document.documentElement.classList.remove("yk-card-drag");
      mark(null);
      // The click this drag ends in would open the card.
      const stop = (c: Event) => c.stopPropagation();
      window.addEventListener("click", stop, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", stop, true), 0);
      const to = laneAt(e)?.dataset.column as Column | undefined;
      if (!to) return;
      if (to === "blocked") {
        this.blocking = b;
        this.render();
      } else void this.move(b, to);
    };
    window.addEventListener("pointermove", moveTo, true);
    window.addEventListener("pointerup", up, true);
  }

  render() {
    const scrollers = () => this.el.querySelectorAll<HTMLElement>(".epics, .lane-cards");
    const scroll = [...scrollers()].map((l) => l.scrollTop);
    const drawerScroll = this.el.querySelector<HTMLElement>(".drawer")?.scrollTop ?? 0;
    const active = document.activeElement;
    const focusedClose = active instanceof HTMLElement && this.el.contains(active) && active.matches(".drawer button.close");
    // A field being typed in is drawn anew: put the caret back where it was.
    const field = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null;
    const keep = field && this.el.contains(field) ? { name: field.name, value: field.value, at: field.selectionStart } : null;
    this.content.replaceChildren(...this.body());
    scrollers().forEach((l, i) => (l.scrollTop = scroll[i] ?? 0));
    const again = keep && this.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${keep.name}"]`);
    if (again && keep) {
      again.value = keep.value;
      again.focus({ preventScroll: true });
      again.setSelectionRange(keep.at, keep.at);
    }
    const drawer = this.el.querySelector<HTMLElement>(".drawer");
    if (drawer) {
      drawer.scrollTop = drawerScroll;
      const close = drawer.querySelector<HTMLElement>("button.close");
      if (this.focusDrawer || (focusedClose && !again)) close?.focus({ preventScroll: true });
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
              { class: `lane lane-${key}`, "aria-label": title, "data-column": key },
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
    if (this.blocking) nodes.push(this.reasonPrompt(this.blocking));
    if (this.note) {
      const n = this.note;
      const undo = n.undo ? h("button", { type: "button" }, icon(Undo2, 14), "Undo") : null;
      undo?.addEventListener("click", () => {
        this.note = null;
        n.undo!();
      });
      nodes.push(h("div", { class: "board-toast", role: "status" }, n.text, undo));
    }
    return nodes;
  }

  /** Why a card dropped on Blocked is blocked; the reason is optional. */
  private reasonPrompt(b: Bead): HTMLElement {
    const reason = h("input", { name: "reason", placeholder: "Why is it blocked? (optional)", "aria-label": "Reason" });
    const go = (block: boolean) => {
      this.blocking = null;
      if (block) void this.move(b, "blocked", reason.value);
      else this.render();
    };
    const form = h("form", { class: "board-prompt" }, h("p", {}, `Move ${b.id} to Blocked`), reason, h("button", { type: "submit" }, "Block"));
    const cancel = h("button", { type: "button" }, "Cancel");
    cancel.addEventListener("click", () => go(false));
    form.append(cancel);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      go(true);
    });
    form.addEventListener("keydown", (e) => e.key === "Escape" && go(false));
    queueMicrotask(() => reason.isConnected && document.activeElement !== reason && reason.focus());
    return form;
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
      // Filtering to an epic opens its panel too; clearing the filter closes it.
      if (this.filter) void this.open(s.epic.id);
      else if (this.detail?.id === s.epic.id) this.close();
      else this.render();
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
        // A guest can't move cards: a press on one is drag-to-ask.
        ...(this.room ? {} : { "data-drag": "" }),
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
    el.addEventListener("pointerdown", (e) => this.press(e, b, el));
    return el;
  }

  /** The priority chiclet; on the host's board it opens the menu that changes it. */
  private pill(b: Bead): HTMLElement {
    const pill = chiclet(b.priority);
    const name = priorityLabel(b.priority);
    const title = name ?? "No priority";
    const label = name ? `Priority ${name}` : "Priority: none";
    if (this.room) {
      pill.title = title;
      pill.setAttribute("aria-label", label);
      pill.setAttribute("role", "img");
      return pill;
    }
    pill.title = `${title} · Change priority`;
    pill.setAttribute("aria-label", `${label}, change`);
    pill.setAttribute("role", "button");
    pill.setAttribute("tabindex", "0");
    pill.setAttribute("aria-haspopup", "menu");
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
      ...PRIORITIES.map(({ p, name }) => {
        const item = h("button", { type: "button", role: "menuitemradio", "aria-checked": String(p === current) }, chiclet(p), ` ${name}`);
        item.addEventListener("click", () => this.setPriority(at.id, p));
        return item;
      }),
    );
  }

  private closeMenu() {
    this.menu = null;
    this.render();
  }

  /** Shown at once and kept over polls until bd answers; put back, with a note, if bd refuses
   *  and no later change replaced it. Then a fresh poll shows what bd has. */
  private async setPriority(id: string, priority: number) {
    this.menu = null;
    const before = this.beads?.find((b) => b.id === id)?.priority ?? null;
    const set = (p: number | null) => (this.beads = this.beads?.map((b) => (b.id === id ? { ...b, priority: p } : b)));
    if (before === priority) return this.render();
    set(priority);
    this.pending.set(id, priority);
    this.flash = null;
    this.render();
    let failed: unknown = null;
    try {
      await this.call("bead_set_priority", { id: this.project.id, bead: id, priority });
    } catch (e) {
      failed = e;
    }
    // A later change owns the pill now; its own answer settles it.
    if (this.pending.get(id) !== priority) return;
    this.pending.delete(id);
    if (failed) {
      set(before);
      this.flash = `Couldn't change ${id}'s priority: ${asUiError(failed).message}`;
      this.render();
    }
    this.reread();
  }

  private drawer(id: string, data: BeadDetail | UiError | null): HTMLElement {
    const close = h("button", { type: "button", class: "close", "aria-label": "Close", title: "Close" }, icon(X, 15));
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
        this.room ? h("h2", {}, b.title) : this.titleField(b),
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
        this.mentionsSection(b.id),
        // The host's snapshot carries no comments: say so rather than count none.
        this.room ? h("p", { class: "muted" }, "Comments stay on the host's Mac.") : h("h3", {}, `Comments (${data.comments.length})`),
        ...data.comments.map((c) =>
          h("div", { class: "comment" }, h("div", { class: "who" }, h("b", {}, c.author || "someone"), c.created_at ? ` ${when(c.created_at)}` : ""), h("p", {}, c.text)),
        ),
        this.room ? null : this.commentBox(b),
      ].filter((n): n is HTMLElement => n !== null);
    }
    // A guest's canvas arrives with live rooms; until then only the host draws.
    const canvas = !this.room && data && !("kind" in data) && hasCanvas(data.bead.issue_type);
    const head = h("div", { class: "drawer-head" }, h("span", { class: "chip" }, id), canvas ? this.tabs(id, "details") : "", close);
    const panel = h("aside", { class: "drawer", "aria-label": "Task details" }, head, ...body);
    panel.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") this.close();
    });
    return panel;
  }

  /** The chat messages that name this card, newest first, behind a toggle; each one opens in the chat. */
  private mentionsSection(id: string): HTMLElement {
    const found = this.links.mentions(id);
    if (!found.length) return h("p", { class: "muted mentions-none" }, "Not mentioned in chat.");
    const toggle = h("button", { type: "button", class: "mentions-toggle", "aria-expanded": String(this.mentionsOpen) }, icon(this.mentionsOpen ? ChevronDown : ChevronRight, 14), `Mentioned in chat (${found.length})`);
    toggle.addEventListener("click", () => {
      this.mentionsOpen = !this.mentionsOpen;
      this.render();
      // The drawer is rebuilt: keep the keyboard on the toggle.
      this.el.querySelector<HTMLElement>(".drawer .mentions-toggle")?.focus();
    });
    const list = this.mentionsOpen
      ? h(
          "ul",
          { class: "mentions-list" },
          ...found.map((m) => {
            const item = h("button", { type: "button", title: "Show in chat" }, h("span", { class: "who" }, h("b", {}, m.who), ` ${when(new Date(m.at).toISOString())}`), h("span", { class: "snippet" }, m.snippet));
            item.addEventListener("click", () => this.links.show(m.key));
            return h("li", {}, item);
          }),
        )
      : null;
    return h("section", { class: "mentions-in-chat" }, toggle, list);
  }

  /** The title, edited in place: Enter or leaving the field saves it, Esc puts it back. */
  private titleField(b: Bead): HTMLElement {
    const t = h("textarea", { name: "title", class: "title-edit", "aria-label": "Title", rows: "1" });
    t.value = b.title;
    t.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        t.blur();
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        t.value = b.title;
        t.blur();
      }
    });
    // A re-render takes the field away mid-edit; only a real blur saves.
    t.addEventListener("blur", () => t.isConnected && void this.rename(b, t.value));
    return t;
  }

  /** Details and comments alike are bead comments; each is also sent to the Concierge. */
  private commentBox(b: Bead): HTMLElement {
    const text = h("textarea", { name: "comment", rows: "3", placeholder: "Add details or a comment…", "aria-label": "Comment" });
    text.value = this.draft;
    text.addEventListener("input", () => (this.draft = text.value));
    const post = h("button", { type: "submit", class: "post" }, icon(Send, 14), this.posting ? "Posting…" : "Post");
    post.disabled = this.posting;
    const form = h("form", { class: "comment-box" }, text, h("div", {}, h("span", { class: "muted" }, "Sent to the Concierge too"), post));
    const submit = () => void this.comment(b, text.value);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submit();
    });
    text.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
    });
    return form;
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
export function boardView(project: Project, call: Call, room = false, tell?: Tell, onBeads?: (beads: Bead[]) => void, links?: ChatLinks): HTMLElement {
  if (current && (current.project.id !== project.id || current.project.folder !== project.folder)) stopBoard();
  if (!current) {
    current = new Board(project, call, room, tell, onBeads, links);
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

/** "P0" … "P4" in its priority's colour (P4 outlined); "P–" when a bead has none. */
function chiclet(p: number | null): HTMLElement {
  const color = PRIORITIES.find((x) => x.p === p)?.color;
  return h("span", { class: `prio${color === null ? " outline" : ""}`, style: color ? `--pc: ${color}` : "" }, priorityCode(p) ?? "P–");
}
