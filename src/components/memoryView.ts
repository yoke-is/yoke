// The Memory view: the project's saved memories (bd remember), and what the team decided,
// remembered and agreed to do as Sparkle found it in the chat. A graph of items around the tasks
// and epics they name, then the saved memories beside a timeline.
import "../memory.css";
import { Bot, Brain, Gavel, SquareCheckBig, User, type IconNode } from "lucide";
import { call, render, setMode } from "../app";
import type { Bead } from "../boardLogic";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { chatKey, creditLine, graphOf, memoryItems, missingNote, savedItems, type Category, type Filter, type Item, type MemoryState, type SavedMemory } from "../memoryLogic";
import { threadTurns } from "../chat";
import type { Turn } from "../thread";
import { icon } from "./icons";
import { showInChat } from "./chatView";

const KIND: Record<Category, { icon: IconNode; word: string }> = {
  decision: { icon: Gavel, word: "Decision" },
  memory: { icon: Brain, word: "Memory" },
  action: { icon: SquareCheckBig, word: "Action" },
};
const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "people", label: "People" },
  { key: "agents", label: "Agents" },
];

interface Loaded {
  memory: MemoryState | "loading";
  beads: Bead[];
  saved: SavedMemory[] | UiError | "loading";
  /** A save that landed while the list couldn't be read again: the list shown is from before it. */
  stale?: string;
  /** Saves that failed after the person moved on, by key, with what they typed; cleared when that key saves. */
  failed?: Map<string, string>;
}
const loaded = new Map<string, Loaded>();
let filter: Filter = "all";
let picked: string | null = null;
/** The saved memory open for editing, and the one a chat pill asked to show. */
let editing: string | null = null;
let focusKey: string | null = null;
let saveError: string | null = null;
/** What's typed in the open editor, kept across redraws (chat polls redraw the window). */
let draft: { key: string; text: string; priority: number | null } | null = null;

/** Bumped each time an editor opens or closes, so a save that lands late knows whether its editor is still the open one. */
let session = 0;

function edit(key: string | null) {
  session += 1;
  editing = key;
  draft = null;
  saveError = null;
}

/** Show saved memory `key` ready to edit, as a chat pill asks; the caller switches to this view. */
export function focusMemory(key: string) {
  focusKey = key;
  edit(key);
  picked = `mem:${key}`;
  filter = "all";
}
/** The project the view was last drawn for; leaving and coming back reads again. */
let shown: string | null = null;

/** Forget what was read, so the next visit asks again (the core keeps its own copy until the chat changes). */
export function leaveMemory() {
  shown = null;
  focusKey = null;
  edit(null);
}

async function load(p: Project, redraw = true) {
  const was = loaded.get(p.id);
  loaded.set(p.id, { memory: "loading", beads: was?.beads ?? [], saved: was?.saved ?? "loading", failed: was?.failed });
  if (redraw) render();
  const [memory, beads, saved] = await Promise.allSettled([
    call<MemoryState>("memory_read", { id: p.id }),
    call<Bead[]>("beads_list", { id: p.id }),
    call<SavedMemory[]>("memories_list", { id: p.id }),
  ]);
  loaded.set(p.id, {
    failed: loaded.get(p.id)?.failed,
    memory: memory.status === "fulfilled" ? memory.value : { state: "error", message: (memory.reason as UiError).message },
    beads: beads.status === "fulfilled" ? beads.value : [],
    saved: saved.status === "fulfilled" ? saved.value : (saved.reason as UiError),
  });
  if (saved.status === "fulfilled") forPills.set(p.id, { list: saved.value, read: Date.now() });
  render();
  revealFocus();
}

/** Each project's saves, one after another: bd applies writes in the order they finish, and
 *  a save's list reload must not land after a later one's, so a Save clicked last always wins. */
const saving = new Map<string, Promise<void>>();

function save(p: Project, key: string, text: string, priority: number | null): Promise<void> {
  const mine = session;
  const run = () => write(p, key, text, priority, mine);
  // One that went wrong still lets the next one through.
  const next = (saving.get(p.id) ?? Promise.resolve()).then(run, run);
  saving.set(p.id, next);
  void next.then(() => {
    if (saving.get(p.id) === next) saving.delete(p.id);
  });
  return next;
}

async function write(p: Project, key: string, text: string, priority: number | null, mine: number) {
  try {
    await call("memory_save", { id: p.id, key, text, priority });
  } catch (e) {
    // The editor that saved shows its own failure; if the person has moved on, the list says it.
    if (session === mine) saveError = (e as UiError).message;
    else {
      const got = loaded.get(p.id);
      if (got) (got.failed ??= new Map()).set(key, `Couldn't save mem:${key} ("${text}"): ${(e as UiError).message}`);
    }
    render();
    return;
  }
  // Only the editor that was saved closes: the person may have opened another, or another project, meanwhile.
  if (session === mine) edit(null);
  loaded.get(p.id)?.failed?.delete(key);
  try {
    const saved = await call<SavedMemory[]>("memories_list", { id: p.id });
    const got = loaded.get(p.id);
    forPills.set(p.id, { list: saved, read: Date.now() });
    if (got) {
      got.saved = saved;
      delete got.stale;
    }
  } catch (e) {
    const got = loaded.get(p.id);
    if (got) got.stale = `Saved, but couldn't reload the list: ${(e as UiError).message}`;
  }
  render();
}

function revealFocus() {
  if (!focusKey) return;
  const row = document.querySelector(`.mem-saved [data-id="${CSS.escape(`mem:${focusKey}`)}"]`);
  row?.scrollIntoView({ block: "nearest" });
  row?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
}

const toSettings = () => button("Open Settings", () => setMode({ kind: "settings" }), "primary");

export function memoryView(p: Project): HTMLElement {
  if (shown !== p.id) {
    // Another project, picked while this view was open: what was open here doesn't carry over.
    if (shown !== null) {
      focusKey = null;
      edit(null);
    }
    shown = p.id;
    picked = null;
    // This draw already shows "Reading the chat…".
    void load(p, false);
  }
  here = { project: p.id, turns: threadTurns(p.id) };
  const got = loaded.get(p.id) ?? { memory: "loading", beads: [], saved: "loading" };
  const m = got.memory;
  const known = new Set(got.beads.map((b) => b.id));
  const found = m !== "loading" && m.state === "ready" ? memoryItems(m.moments, known, filter) : [];
  const saved = Array.isArray(got.saved) ? savedItems(got.saved, known, filter) : [];
  const graphed = [...found, ...saved.filter((it) => it.beads.length)];
  const body = h(
    "div",
    { class: "mem-body" },
    graphed.length
      ? graph(graphed, got.beads)
      : h("p", { class: "mem-note" }, emptyNote(m, saved.length > 0)),
    h("div", { class: "mem-lists" }, savedList(p, got, saved), timeline(found)),
  );
  return h("main", { class: "memory" }, head(), h("p", { class: "mem-redaction" }, "When chat is sent to Sparkle, secret-looking strings are replaced with [REDACTED SECRET]. This screen may miss secrets and may also hide ordinary hashes, identifiers or paths."), sparkleNote(p, m), body);
}

/** What the empty graph says: what is happening, or what would fill it. */
function emptyNote(m: MemoryState | "loading", anySaved: boolean): string {
  if (m === "loading") return "Reading the chat…";
  if (anySaved) return "No saved memory names a task yet.";
  if (m.state === "ready") return "Nothing decided, remembered or assigned yet. As people decide things, ask for work or ask to remember something in the chat, Sparkle finds it and it shows here.";
  return "Nothing decided, remembered or assigned yet.";
}

/** Why Sparkle's items are missing, in one line; nothing when they're there or on their way. */
function sparkleNote(p: Project, m: MemoryState | "loading"): HTMLElement | null {
  if (m === "loading") return null;
  if (m.state === "ready") {
    const words = [missingNote(m.missing), m.reading ? "Sparkle is still reading the newest lines. Open Memory again in a minute for what it finds in them." : null].filter((w) => w !== null);
    return words.length ? h("div", { class: "mem-notice" }, ...words.map((w) => h("span", {}, w))) : null;
  }
  if (m.state === "error") return h("div", { class: "mem-notice" }, h("span", {}, m.message), button("Try again", () => void load(p), ""));
  const words =
    m.state === "off"
      ? "Sparkle is off for this project, so only saved memories show. Turn it on in Settings, under Memory, to find the decisions, memories and actions in the chat."
      : "Add a Sparkle API key in Settings, under Memory, to find the decisions, memories and actions in the chat.";
  return h("div", { class: "mem-notice" }, h("span", {}, words), toSettings());
}

const PRIORITIES: (number | null)[] = [null, 0, 1, 2, 3, 4];
const pLabel = (n: number | null | undefined) => (n === null || n === undefined ? "No priority" : `P${n}`);

function savedList(p: Project, got: Loaded, items: Item[]): HTMLElement {
  const raw = got.saved;
  const list = h("ol", { class: "mem-saved", "aria-label": "Saved memories" }, h("li", { class: "mem-day" }, "Saved"));
  if (raw === "loading") list.append(h("li", { class: "mem-empty" }, "Loading…"));
  else if (!Array.isArray(raw)) list.append(h("li", { class: "mem-empty" }, `Can't read saved memories: ${raw.message}`));
  else if (!items.length) list.append(h("li", { class: "mem-empty" }, filter === "all" ? "None yet. Ask in the chat to remember something, and it's saved here." : filter === "people" ? "None from people yet." : "None that agents saved unasked."));
  if (got.stale) list.append(h("li", { class: "mem-empty" }, got.stale));
  for (const why of got.failed?.values() ?? []) list.append(h("li", { class: "mem-empty mem-error" }, why));
  if (focusKey && Array.isArray(raw) && !raw.some((m) => m.key === focusKey)) list.append(h("li", { class: "mem-empty" }, `Nothing is saved as mem:${focusKey} in this project.`));
  for (const it of items) list.append(it.key === editing ? editor(p, it) : savedRow(it));
  return list;
}

function savedRow(it: Item): HTMLElement {
  const edit_ = button(
    [h("span", { class: "mem-pri" }, it.priority === null || it.priority === undefined ? "–" : `P${it.priority}`), h("span", { class: "mem-text" }, it.text), h("span", { class: "mem-id" }, `mem:${it.key}`)],
    () => {
      edit(it.key!);
      focusKey = it.key!;
      picked = it.id;
      render();
      revealFocus();
    },
    "mem-open",
  );
  edit_.title = "Edit this memory";
  return h("li", { class: `mem-row saved${picked === it.id ? " on" : ""}`, "data-id": it.id }, edit_, credit(it, true));
}

function editor(p: Project, it: Item): HTMLElement {
  const d = (draft ??= { key: it.key!, text: it.text, priority: it.priority ?? null });
  const text = h("textarea", { rows: "3", "aria-label": `Text of mem:${it.key}` });
  text.value = d.text;
  text.addEventListener("input", () => (d.text = text.value));
  const pri = h("select", { "aria-label": "Priority" }, ...PRIORITIES.map((n) => h("option", { value: n === null ? "" : String(n) }, pLabel(n))));
  pri.value = d.priority === null ? "" : String(d.priority);
  pri.addEventListener("change", () => (d.priority = pri.value === "" ? null : Number(pri.value)));
  return h(
    "li",
    { class: "mem-edit on", "data-id": it.id },
    h("div", { class: "mem-edit-head" }, h("span", { class: "mem-id" }, `mem:${it.key}`), credit(it, true)),
    text,
    h(
      "div",
      { class: "row" },
      pri,
      button("Save", () => void save(p, it.key!, text.value, pri.value === "" ? null : Number(pri.value)), "primary"),
      button("Cancel", () => {
        edit(null);
        render();
      }),
      saveError ? h("span", { class: "mem-error" }, saveError) : null,
    ),
  );
}

function head(): HTMLElement {
  const group = h("div", { class: "mem-filter", role: "group", "aria-label": "Said by" });
  for (const f of FILTERS) {
    const b = button(f.label, () => {
      filter = f.key;
      render();
    });
    b.setAttribute("aria-pressed", String(filter === f.key));
    group.append(b);
  }
  const by = h("a", { class: "mem-by", href: "https://sparkle.ai" }, "Powered by Sparkle");
  by.addEventListener("click", (e) => {
    e.preventDefault();
    void call("open_url", { url: "https://sparkle.ai" });
  });
  return h("div", { class: "mem-head" }, group, by);
}

function pick(id: string) {
  picked = picked === id ? null : id;
  render();
  if (picked) document.querySelector(`.mem-lists [data-id="${CSS.escape(picked)}"]`)?.scrollIntoView({ block: "nearest" });
}

/** Each project's saved memories as last read, for the chat's pills; read again for a key it
 *  hasn't got, at most every PILL_MS. */
const forPills = new Map<string, { list: SavedMemory[]; read: number }>();
const asking = new Set<string>();
export const PILL_MS = 30_000;

/** Saved memory `key` of `project` for a chat pill: undefined until read (the read redraws). */
export function savedMemory(project: string, key: string): SavedMemory | undefined {
  const got = forPills.get(project);
  const hit = got?.list.find((m) => m.key === key);
  if (hit || asking.has(project) || (got && Date.now() - got.read < PILL_MS)) return hit;
  asking.add(project);
  call<SavedMemory[]>("memories_list", { id: project })
    .then((list) => {
      forPills.set(project, { list, read: Date.now() });
      render();
    })
    // No detail is shown when the memories can't be read; the pill still opens the view.
    .catch(() => forPills.set(project, { list: got?.list ?? [], read: Date.now() }))
    .finally(() => asking.delete(project));
  return undefined;
}

/** "Lena Ortiz, Sat, Dec 13, 1:20 AM" for a saved memory; null when it records nobody. */
export function savedTrail(m: SavedMemory): string | null {
  return m.said ? [m.said.by, when(m.said.at)].filter(Boolean).join(", ") : null;
}

/** The project drawn, and its thread, to link items back to their message. */
let here: { project: string; turns: Turn[] } = { project: "", turns: [] };

const when = (ms: number) => (ms ? `${day(ms)}, ${time(ms)}` : "");

/** Saved or found and who defined it; in a list (`link`), when it was saved and a way back to its message. */
function credit(it: Item, link = false): HTMLElement {
  const origin = it.category === "memory" || it.origin === "saved" ? h("span", { class: "mem-origin" }, it.origin === "saved" ? "Saved" : "Found") : null;
  const who = h("span", { class: "mem-who" }, icon(it.source === "agent" ? Bot : User, 12), creditLine(it));
  // Lists show when a memory was saved; a graph card is too narrow, so its title says it.
  const at = link && it.origin === "saved" && it.at ? h("span", { class: "mem-when" }, when(it.at)) : null;
  const key = link ? chatKey(here.turns, it.message, it.origin === "found" ? it.messageAt : undefined) : null;
  const project = here.project;
  const jump = key ? button("In chat", () => showInChat(project, key), "mem-link") : null;
  if (jump) jump.title = "Show the message this came from";
  return h("span", { class: "mem-credit" }, origin, who, at, jump);
}

/** Who and when, for a title. */
const trail = (it: Item) => [creditLine(it), when(it.at)].filter(Boolean).join(", ");

function node(it: Item): HTMLElement {
  const k = KIND[it.category];
  const b = button([h("span", { class: "mem-kind" }, icon(k.icon, 12), k.word), h("span", { class: "mem-text" }, it.text), credit(it)], () => pick(it.id), `mem-node ${it.category}${picked === it.id ? " on" : ""}`);
  b.dataset.id = it.id;
  b.setAttribute("title", `${it.origin === "saved" ? `Saved memory mem:${it.key}` : k.word}: ${it.text} (${trail(it)})`);
  return b;
}

/** One column per task: decisions above it, actions and memories below; topics (epics) head their tasks. */
function graph(items: Item[], beads: Bead[]): HTMLElement {
  const g = graphOf(items, beads);
  const home = new Map<string, string>();
  for (const it of g.linked) home.set(it.id, it.beads[0]);
  const cols: HTMLElement[] = [];
  for (const t of g.topics) {
    const tasks = t.beads.map((b) => {
      const mine = g.linked.filter((it) => home.get(it.id) === b.id);
      const hub = h("div", { class: "mem-hub", "data-bead": b.id, title: b.title }, h("span", { class: "mem-id" }, b.id), h("span", { class: "mem-text" }, b.title));
      return h(
        "div",
        { class: "mem-col" },
        h("div", { class: "mem-up" }, ...mine.filter((it) => it.category === "decision").map(node)),
        hub,
        h("div", { class: "mem-down" }, ...mine.filter((it) => it.category !== "decision").map(node)),
      );
    });
    cols.push(h("section", { class: "mem-topic" }, h("h3", {}, t.title), h("div", { class: "mem-cols" }, ...tasks)));
  }
  if (g.loose.length) {
    cols.push(h("section", { class: "mem-topic loose" }, h("h3", {}, "Not tied to a task"), h("div", { class: "mem-cols" }, h("div", { class: "mem-col" }, h("div", { class: "mem-down" }, ...g.loose.map(node))))));
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("mem-links");
  svg.setAttribute("aria-hidden", "true");
  const wrap = h("div", { class: "mem-graph", role: "region", "aria-label": "How decisions, memories and actions connect to tasks" }, svg, ...cols);
  // Lines are drawn once the boxes have their places.
  requestAnimationFrame(() => drawLinks(wrap, svg, g.edges));
  return wrap;
}

function drawLinks(wrap: HTMLElement, svg: SVGSVGElement, edges: { from: string; to: string }[]) {
  if (!wrap.isConnected) return;
  const base = wrap.getBoundingClientRect();
  svg.setAttribute("width", String(wrap.scrollWidth));
  svg.setAttribute("height", String(wrap.scrollHeight));
  const at = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { x: r.left - base.left + wrap.scrollLeft + r.width / 2, top: r.top - base.top + wrap.scrollTop, bottom: r.bottom - base.top + wrap.scrollTop };
  };
  svg.replaceChildren();
  for (const e of edges) {
    const a = wrap.querySelector(`.mem-node[data-id="${CSS.escape(e.from)}"]`);
    const b = wrap.querySelector(`.mem-hub[data-bead="${CSS.escape(e.to)}"]`);
    if (!a || !b) continue;
    const p = at(a);
    const q = at(b);
    const [y1, y2] = p.bottom <= q.top ? [p.bottom, q.top] : [p.top, q.bottom];
    const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const mid = (y1 + y2) / 2;
    line.setAttribute("d", `M${p.x},${y1} C${p.x},${mid} ${q.x},${mid} ${q.x},${y2}`);
    if (picked === e.from) line.classList.add("on");
    svg.append(line);
  }
}

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function timeline(items: Item[]): HTMLElement {
  const list = h("ol", { class: "mem-timeline", "aria-label": "Timeline" });
  let last = "";
  for (const it of items) {
    const d = day(it.at);
    if (d !== last) {
      list.append(h("li", { class: "mem-day" }, d));
      last = d;
    }
    const k = KIND[it.category];
    const row = h(
      "li",
      { class: `mem-row ${it.category}${picked === it.id ? " on" : ""}`, "data-id": it.id },
      h("time", {}, time(it.at)),
      h("span", { class: "mem-kind", title: k.word }, icon(k.icon, 14)),
      h("span", { class: "mem-text" }, it.text),
      ...it.beads.map((b) => h("span", { class: "mem-id" }, b)),
      credit(it, true),
    );
    list.append(row);
  }
  return list;
}

/** For tests. */
export function resetMemory() {
  loaded.clear();
  filter = "all";
  picked = null;
  shown = null;
  focusKey = null;
  edit(null);
  forPills.clear();
  asking.clear();
  saving.clear();
}
