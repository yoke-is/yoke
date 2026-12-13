// The Memory view: the project's saved memories (bd remember), and what the team decided,
// remembered and agreed to do as Sparkle found it in the chat. A reserved map area
// sits above saved memories beside a vertical timeline.
import "../memory.css";
import { Bot, Gavel, SquareCheckBig, User, BookOpen, TriangleAlert, GraduationCap, SlidersHorizontal, MessageSquareWarning, ShieldQuestion, ShieldAlert, CircleHelp, CircleOff, Bug, Lightbulb, Tag } from "lucide";
import { call, render, setMode } from "../app";
import type { Bead } from "../boardLogic";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { chatKey, creditLine, memoryItems, missingNote, savedItems, type Filter, type Item, type MemoryState, type SavedMemory } from "../memoryLogic";
import { momentLabel } from "../memory/momentCatalogLogic";
import { memoryLinks } from "../memoryLinksLogic";
import { beadChip } from "./beadChip";
import { messagePill } from "./messageReference";
import { chat, noteBeads, threadTurns } from "../chat";
import type { Turn } from "../thread";
import { icon, MemoryIcon, type Icon } from "./icons";
import { memoryPill } from "./memoryReference";
import { showInChat } from "./chatView";

/** Enabled starters have distinct icons; unvetted candidates use a tag until reviewed for activation. */
const KIND_ICONS: Record<string, Icon> = {
  decision: Gavel, memory: MemoryIcon, action: SquareCheckBig,
  "request.do": SquareCheckBig, work_item: SquareCheckBig, next_steps: SquareCheckBig,
  coding_rule: BookOpen, gotcha: TriangleAlert, lesson_learned: GraduationCap,
  preference: SlidersHorizontal, human_correction: MessageSquareWarning,
  approval_needed: ShieldQuestion, risky_action_flagged: ShieldAlert,
  unverified_claim: CircleHelp, blocker: CircleOff, bug_report: Bug, feature_request: Lightbulb,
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
let kindFilter = "all";
let picked: string | null = null;
/** The saved memory open for editing, and the one a chat pill asked to show. */
let editing: string | null = null;
let focusKey: string | null = null;
let saveError: string | null = null;
/** Unsaved work stays with its project and memory until saved or explicitly cancelled. */
const drafts = new Map<string, { text: string; priority: number | null }>();
const draftKey = (project: string, key: string) => JSON.stringify([project, key]);

/** Bumped each time an editor opens or closes, so a save that lands late knows whether its editor is still the open one. */
let session = 0;

function edit(key: string | null) {
  session += 1;
  editing = key;
  saveError = null;
}

/** Show saved memory `key` ready to edit, as a chat pill asks; the caller switches to this view. */
export function focusMemory(key: string) {
  focusKey = key;
  edit(key);
  picked = `mem:${key}`;
  filter = "all";
  kindFilter = "all";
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
  if (beads.status === "fulfilled") noteBeads(p.id, beads.value);
  if (saved.status === "fulfilled") forPills.set(p.id, { list: saved.value, read: Date.now() });
  render();
  revealFocus();
}

/** Each project's saves, one after another: bd applies writes in the order they finish, and
 *  a save's list reload must not land after a later one's, so a Save clicked last always wins. */
const saving = new Map<string, Promise<void>>();
const pendingDrafts = new Map<string, Set<symbol>>();

function save(p: Project, key: string, text: string, priority: number | null): Promise<void> {
  const mine = session;
  const id = draftKey(p.id, key);
  const pending = pendingDrafts.get(id) ?? new Set<symbol>();
  const request = Symbol();
  pending.add(request);
  pendingDrafts.set(id, pending);
  const run = () => write(p, key, text, priority, mine);
  // One that went wrong still lets the next one through.
  const next = (saving.get(p.id) ?? Promise.resolve()).then(run, run);
  saving.set(p.id, next);
  const settled = () => {
    pending.delete(request);
    if (!pending.size && pendingDrafts.get(id) === pending) pendingDrafts.delete(id);
    if (saving.get(p.id) === next) saving.delete(p.id);
  };
  void next.then(settled, settled);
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
  const id = draftKey(p.id, key);
  const current = drafts.get(id);
  const unchanged = !current || (current.text === text && current.priority === priority);
  // A completed save must not consume typing done after the person pressed Save.
  if (unchanged) drafts.delete(id);
  if (session === mine && unchanged) edit(null);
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
  const row = document.querySelector(`.memory [data-id="${CSS.escape(`mem:${focusKey}`)}"]`);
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
    kindFilter = "all";
    // This draw already shows "Reading the chat…".
    void load(p, false);
  }
  here = { project: p.id, turns: threadTurns(p.id) };
  const got = loaded.get(p.id) ?? { memory: "loading", beads: [], saved: "loading" };
  const m = got.memory;
  const known = new Set(got.beads.map((b) => b.id));
  const allFound = m !== "loading" && m.state === "ready" ? memoryItems(m.moments, known, filter) : [];
  const allSaved = Array.isArray(got.saved) ? savedItems(got.saved, known, filter) : [];
  const matchesKind = (it: Item) => kindFilter === "all" || (it.kind ?? it.category) === kindFilter;
  const found = allFound.filter(matchesKind);
  const saved = allSaved.filter(matchesKind);
  const kinds = new Set<string>([...allFound, ...allSaved].map((it) => it.kind ?? it.category));
  if (kindFilter !== "all") kinds.add(kindFilter);
  const body = h(
    "div",
    { class: "mem-body" },
    h("section", { class: "mem-map", "aria-label": "Memory map", "aria-hidden": "true" }),
    h("div", { class: "mem-lists" }, savedList(p, got, saved), found.length ? timeline(found) : h("p", { class: "mem-note" }, emptyNote(m))),
  );
  return h("main", { class: "memory" }, head(kinds), h("p", { class: "mem-redaction" }, "When chat is sent to Sparkle, secret-looking strings are replaced with [REDACTED SECRET]. This screen may miss secrets and may also hide ordinary hashes, identifiers or paths."), sparkleNote(p, m), body);
}

/** What the empty timeline says: what is happening, or what would fill it. */
function emptyNote(m: MemoryState | "loading"): string {
  if (m === "loading") return "Reading the chat…";
  if (m.state === "ready" && kindFilter !== "all") return "No moments match these filters.";
  if (m.state === "ready" && filter !== "all") return filter === "people" ? "No decisions, memories or actions from people yet." : "No decisions, memories or actions from agents unasked yet.";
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
  else if (!items.length) list.append(h("li", { class: "mem-empty" }, kindFilter !== "all" ? "No saved memories match these filters." : filter === "all" ? "None yet. Ask in the chat to remember something, and it's saved here." : filter === "people" ? "None from people yet." : "None that agents saved unasked."));
  if (got.stale) list.append(h("li", { class: "mem-empty" }, got.stale));
  for (const why of got.failed?.values() ?? []) list.append(h("li", { class: "mem-empty mem-error" }, why));
  if (focusKey && Array.isArray(raw) && !raw.some((m) => m.key === focusKey) && !(got.memory !== "loading" && got.memory.state === "ready" && got.memory.moments.some((m) => m.id === focusKey))) list.append(h("li", { class: "mem-empty" }, `Nothing is saved as mem:${focusKey} in this project.`));
  for (const it of items) list.append(it.key === editing ? editor(p, it) : savedRow(it));
  return list;
}

function savedRow(it: Item): HTMLElement {
  const edit_ = button(
    [h("span", { class: "mem-pri" }, it.priority === null || it.priority === undefined ? "–" : `P${it.priority}`), h("span", { class: "mem-text" }, it.text)],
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
  return h("li", { class: `mem-row saved${picked === it.id ? " on" : ""}`, "data-id": it.id }, edit_, memoryPill(it.key!, () => { edit(it.key!); focusKey = it.key!; picked = it.id; render(); revealFocus(); }), credit(it, true));
}

function editor(p: Project, it: Item): HTMLElement {
  const id = draftKey(p.id, it.key!);
  const d = drafts.get(id) ?? { text: it.text, priority: it.priority ?? null };
  const remember = () => {
    // The original value can be new unsaved work while a different value is being saved.
    if (!pendingDrafts.has(id) && d.text === it.text && d.priority === (it.priority ?? null)) drafts.delete(id);
    else drafts.set(id, d);
  };
  if (drafts.has(id)) remember();
  const text = h("textarea", { rows: "3", "aria-label": `Text of mem:${it.key}` });
  text.value = d.text;
  text.addEventListener("input", () => { d.text = text.value; remember(); });
  const pri = h("select", { "aria-label": "Priority" }, ...PRIORITIES.map((n) => h("option", { value: n === null ? "" : String(n) }, pLabel(n))));
  pri.value = d.priority === null ? "" : String(d.priority);
  pri.addEventListener("change", () => { d.priority = pri.value === "" ? null : Number(pri.value); remember(); });
  return h(
    "li",
    { class: "mem-edit on", "data-id": it.id },
    h("div", { class: "mem-edit-head" }, memoryPill(it.key!), credit(it, true)),
    text,
    h(
      "div",
      { class: "row" },
      pri,
      button("Save", () => {
        d.text = text.value;
        d.priority = pri.value === "" ? null : Number(pri.value);
        remember();
        void save(p, it.key!, d.text, d.priority);
      }, "primary"),
      button("Cancel", () => {
        drafts.delete(id);
        edit(null);
        render();
      }),
      saveError ? h("span", { class: "mem-error" }, saveError) : null,
    ),
  );
}

function head(kinds: Set<string>): HTMLElement {
  const group = h("div", { class: "mem-filter", role: "group", "aria-label": "Said by" });
  for (const f of FILTERS) {
    const b = button(f.label, () => {
      filter = f.key;
      render();
    });
    b.setAttribute("aria-pressed", String(filter === f.key));
    group.append(b);
  }
  const kind = h("select", { "aria-label": "Moment kind", class: "mem-kind-filter" },
    h("option", { value: "all" }, "All kinds"),
    ...[...kinds].sort((a, b) => momentLabel(a).localeCompare(momentLabel(b))).map((k) => h("option", { value: k }, momentLabel(k))));
  kind.value = kindFilter;
  kind.addEventListener("change", () => { kindFilter = kind.value; render(); });
  const by = h("a", { class: "mem-by", href: "https://sparkle.ai" }, "Powered by Sparkle");
  by.addEventListener("click", (e) => {
    e.preventDefault();
    void call("open_url", { url: "https://sparkle.ai" });
  });
  return h("div", { class: "mem-head" }, group, kind, by);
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
  // Saved memories show the recorded date alongside their attribution.
  const at = link && it.origin === "saved" && it.at ? h("span", { class: "mem-when" }, when(it.at)) : null;
  const key = link ? chatKey(here.turns, it.message, it.origin === "found" ? it.messageAt : undefined) : null;
  const project = here.project;
  const jump = key ? messagePill(key, (key) => showInChat(project, key)) : null;
  jump?.classList.add("mem-link");
  return h("span", { class: "mem-credit" }, origin, who, at, jump, ...(link ? sourcePills(it, key) : []));
}

function sourcePills(it: Item, primary: string | null): HTMLElement[] {
  const project = here.project;
  const links = memoryLinks(it, loaded.get(project)?.beads ?? [], here.turns, chat.threads.get(project) ?? []);
  return [
    ...links.beads.map((id) => beadChip(id, project, { priority: false })),
    ...links.chats.filter((key) => key !== primary).map((key) => messagePill(key, (key) => showInChat(project, key))),
  ];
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
    const kind = it.kind ?? it.category;
    const row = h(
      "li",
      { class: `mem-row ${it.category}${picked === it.id ? " on" : ""}`, "data-id": it.id },
      h("article", { class: "mem-card" },
        h("div", { class: "mem-card-head" }, h("time", {}, time(it.at)), h("span", { class: "mem-kind" }, icon(KIND_ICONS[kind] ?? Tag, 14), momentLabel(kind))),
        h("p", { class: "mem-text" }, it.text),
        it.category === "memory" ? memoryPill(it.id, () => {
          edit(null);
          focusKey = null;
          picked = it.id;
          render();
          document.querySelector(`.mem-timeline [data-id="${CSS.escape(it.id)}"]`)?.scrollIntoView({ block: "nearest" });
        }) : null,
        credit(it, true),
      ),
    );
    list.append(row);
  }
  return list;
}

/** For tests. */
export function resetMemory() {
  drafts.clear();
  loaded.clear();
  filter = "all";
  kindFilter = "all";
  picked = null;
  shown = null;
  focusKey = null;
  edit(null);
  forPills.clear();
  asking.clear();
  saving.clear();
  pendingDrafts.clear();
}
