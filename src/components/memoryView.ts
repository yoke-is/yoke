// The Memory view: the project's saved memories (bd remember), and what the team decided,
// remembered and agreed to do as Sparkle found it in the chat. Recorded connections
// surround one thought above its chronological history.
import "../memory.css";
import { memoryStorage } from "./memoryStorage";
import { Ban, Bot, Bug, CircleHelp, Code, Flag, Gavel, GraduationCap, Lightbulb, Pencil, PencilLine, ShieldCheck, SlidersHorizontal, SquareCheckBig, Trash2, TriangleAlert, User } from "lucide";
import { call, loadProjects, render, setMode, setView } from "../app";
import { SOON } from "../renderSoon";
import type { Bead } from "../boardLogic";
import { button, h } from "../dom";
import { isUnconfirmed, type Project, type UiError } from "../logic";
import { callOwner, isGuestIn } from "../role";
import { chatKey, creditLine, headline, kindLabel, kindsIn, memoryItems, passes, passesKind, missingNote, savedItems, type Category, type Filter, type Item, type MemoryState, type MomentFeedback, type SavedMemory } from "../memoryLogic";
import { mapGraph, neighborhood, visit, type MemoryGraph, type MemoryNavigation, type Thought } from "../memoryMapLogic";
import { memoryMap, disposeMemoryMap } from "./memoryMap";
import { memoryLinks } from "../memoryLinksLogic";
import { beadChip } from "./beadChip";
import { messagePill } from "./messageReference";
import { chat, noteBeads, threadTurns } from "../chat";
import type { Turn } from "../thread";
import { icon, iconButton, MemoryIcon, type Icon } from "./icons";
import { memoryPill } from "./memoryReference";
import { libraryRefsIn } from "../libraryRefLogic";
import { libraryPill, libraryRuns, libraryTitles } from "./libraryPill";
import { same } from "../messageReads";
import { memoryId } from "../memoryIdLogic";
import { showInChat } from "./chatView";
import { beadsRead } from "../beadsReads";
import { signedInPerson } from "../signin";
import { spelled } from "../spelledName";

const KIND: Record<Category, { icon: Icon; word: string }> = {
  decision: { icon: Gavel, word: "Decision" },
  memory: { icon: MemoryIcon, word: "Memory" },
  action: { icon: SquareCheckBig, word: "Action" },
};
/** Each catalog moment's own icon; any other kind takes its category's. */
const KIND_ICON: Record<string, Icon> = {
  coding_rule: Code,
  gotcha: TriangleAlert,
  lesson_learned: GraduationCap,
  preference: SlidersHorizontal,
  human_correction: PencilLine,
  approval_needed: ShieldCheck,
  risky_action_flagged: Flag,
  unverified_claim: CircleHelp,
  blocker: Ban,
  bug_report: Bug,
  feature_request: Lightbulb,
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
  /** Which read `saved` came from, by when it started (see listReads). */
  listRead?: number;
  /** Saves that failed, or may have, after the person moved on, by key, with what they typed; cleared when that key saves. */
  failed?: Map<string, string>;
  /** The memory deleted last, as it was, so Undo can put it back; with what to say when an undo failed or may have. */
  deleted?: { memory: SavedMemory; error?: string };
  deleteError?: string;
}
/** What was read for one account, and why its own dismissals and its allowing agents' conversations failed, by project, until its next try. */
interface Reads { loaded: Map<string, Loaded>; feedbackErrors: Map<string, string>; allowErrors: Map<string, string> }
/** Each account's reads, by account id (null signed out): nobody sees another's. On signing in again a person's Undo and
 *  notes are still there, and their finds are read again. */
const byAccount = new Map<string | null, Reads>();
function readsOf(who: string | null): Reads {
  let reads = byAccount.get(who);
  if (!reads) byAccount.set(who, (reads = { loaded: new Map(), feedbackErrors: new Map(), allowErrors: new Map() }));
  return reads;
}
const myReads = () => readsOf(account());
const feedbackPending = new Set<string>();
const feedbackWrites = new Map<string, Promise<void>>();

function giveFeedback(p: Project, moment: string, dismissed: boolean, expected: number | null = null): Promise<void> {
  const previous = feedbackWrites.get(p.id);
  if (previous) return previous;
  const work = writeFeedback(p, moment, dismissed, expected);
  feedbackWrites.set(p.id, work);
  void work.finally(() => { if (feedbackWrites.get(p.id) === work) feedbackWrites.delete(p.id); });
  return work;
}

async function writeFeedback(p: Project, moment: string, dismissed: boolean, expected: number | null) {
  if (feedbackPending.has(p.id)) return;
  feedbackPending.add(p.id);
  const reads = myReads();
  reads.feedbackErrors.delete(p.id);
  render();
  try {
    const feedback = await call<MomentFeedback[]>("memory_feedback", { id: p.id, moment, dismissed, expected });
    const current = reads.loaded.get(p.id)?.memory;
    if (current && current !== "loading" && current.state === "ready") current.feedback = feedback;
  } catch (error) {
    reads.feedbackErrors.set(p.id, (error as UiError).message);
  } finally {
    feedbackPending.delete(p.id);
    render();
  }
}

function feedbackNotes(p: Project, m: MemoryState | "loading"): HTMLElement {
  const box = h("div", { class: "mem-feedback", "aria-live": "polite" });
  const error = myReads().feedbackErrors.get(p.id);
  if (error) box.append(h("p", { class: "mem-error" }, error));
  if (m === "loading" || m.state !== "ready" || !m.feedback?.length) return box;
  const details = h("details", {}, h("summary", {}, `Dismissed finds (${m.feedback.length})`));
  for (const action of m.feedback) {
    const moment = m.moments.find((item) => item.id === action.moment);
    const undo = button("Undo dismissal", () => void giveFeedback(p, action.moment, false, action.action));
    undo.disabled = feedbackPending.has(p.id);
    details.append(h("p", {}, moment ? headline(moment) : "Found moment", ` — dismissed by ${spelled(action.actor)} on ${new Date(action.at).toLocaleString()}. `, undo));
  }
  box.append(details);
  return box;
}
let filter: Filter = "all";
/** The moment kind History shows (a kindKey), or null for every kind. */
let kindFilter: string | null = null;
/** The saved memory open for editing, and the one a chat pill asked to show. */
let editing: string | null = null;
let focusKey: string | null = null;
let requestedKey: string | null = null;
const navigation = new Map<string, MemoryNavigation>();
const graphs = new Map<string, MemoryGraph>();
const navFor = (project: string) => {
  let nav = navigation.get(project);
  if (!nav) { nav = { focus: null, contextOnly: false }; navigation.set(project, nav); }
  return nav;
};
let saveError: string | null = null;
/** Unsaved work stays with its project and memory until saved or explicitly cancelled. */
const drafts = new Map<string, { text: string; priority: number | null }>();
const draftKey = (project: string, key: string) => JSON.stringify([project, key]);
/** Whose unsaved edits `drafts` holds: the person signed in, or nobody for edits typed while signed out. */
let draftsOf: string | null = null;
/** A person's edits set aside while they are signed out (an expired session too), for when they sign in again. */
let parked: { of: string; drafts: Map<string, { text: string; priority: number | null }> } | null = null;

/** Edits are only ever shown to the person who typed them; ones typed while signed out go to whoever signs in next. */
function settleDrafts() {
  const who = account();
  if (who === draftsOf) return;
  if (who === null) {
    parked = { of: draftsOf!, drafts: new Map(drafts) };
    drafts.clear();
  } else {
    if (draftsOf !== null) drafts.clear();
    else if (parked?.of === who) for (const [id, d] of parked.drafts) if (!drafts.has(id)) drafts.set(id, d);
    parked = null;
  }
  draftsOf = who;
}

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
  requestedKey = key;
  edit(key);
  filter = "all";
  kindFilter = null;
}
/** The project the view was last drawn for; leaving and coming back reads again. */
let shown: string | null = null;

/** Forget what was read, so the next visit asks again (the core keeps its own copy until the chat changes). */
export function leaveMemory() {
  disposeMemoryMap();
  requestedKey = null;
  shown = null;
  focusKey = null;
  edit(null);
}

/** Finds are kept per account, so what was read for one person never shows for the next, or for nobody. */
const account = () => signedInPerson()?.user_id ?? null;
/** The account the reads on hand were made for; undefined before the view first draws. */
let readFor: string | null | undefined;

function accountChanged(was: string | null, who: string | null) {
  // Nothing read while signed out earlier carries into a later time signed out.
  if (who === null) byAccount.delete(null);
  // What the last person had open on screen closes. A memory asked for while the view was
  // closed (a pill clicked after the change), or before anyone was signed in, stays asked for.
  if (shown !== null && was !== null) leaveMemory();
  else shown = null;
}

const memoryRevision = new Map<string, number>();
const provider = (p: Project) => p.storage?.memories ?? "beads";

/** Reads of the saved list, numbered as they start. They can land in any order: of two lists, the one
 *  whose read started later is the newer, on the page and for the chat's pills alike. */
let listReads = 0;
/** For each project, the first read started after its last write: only that one and later ones surely have it. */
const readAfterWrite = new Map<string, number>();

/** Give the chat's pills a list, unless theirs is newer; the newest one read so far. */
function givePills(project: string, list: SavedMemory[], turn: number): PillList {
  const had = forPills.get(project);
  if (had && turn < had.turn) return had;
  // The same memories read again stay the same list, so no message is made again for them.
  const got = { list: same(had?.list, list) ? had!.list : list, read: Date.now(), turn };
  forPills.set(project, got);
  return got;
}

async function load(p: Project, redraw = true) {
  const revision = memoryRevision.get(p.id);
  const { loaded } = myReads();
  const was = loaded.get(p.id);
  loaded.set(p.id, { memory: "loading", beads: was?.beads ?? [], saved: was?.saved ?? "loading", failed: was?.failed, deleted: was?.deleted, deleteError: was?.deleteError, stale: was?.stale, listRead: was?.listRead });
  if (redraw) render();
  // Reopening while feedback is being written must read after that write, not restore a stale view.
  await feedbackWrites.get(p.id);
  const read = beadsRead();
  const turn = ++listReads;
  // An invited Owner reads what the host's Memory found, from the host's app; saved memories
  // stay on the host's Mac.
  const guest = isGuestIn(p.id);
  const [memory, beads, saved] = await Promise.allSettled([
    call<MemoryState>(guest ? "room_memory" : "memory_read", { id: p.id }),
    call<Bead[]>("beads_list", { id: p.id }),
    guest ? Promise.resolve([] as SavedMemory[]) : call<SavedMemory[]>("memories_list", { id: p.id }),
  ]);
  const now = loaded.get(p.id);
  const switched = revision !== memoryRevision.get(p.id);
  const newest = saved.status === "fulfilled" && !guest && !switched ? givePills(p.id, saved.value, turn) : undefined;
  if (revision !== memoryRevision.get(p.id)) return;
  loaded.set(p.id, {
    failed: loaded.get(p.id)?.failed,
    deleted: loaded.get(p.id)?.deleted,
    deleteError: loaded.get(p.id)?.deleteError,
    memory: memory.status === "fulfilled" ? memory.value : { state: "error", message: (memory.reason as UiError).message },
    beads: beads.status === "fulfilled" ? beads.value : [],
    saved: newest?.list ?? (saved.status === "fulfilled" ? saved.value : (saved.reason as UiError)),
    listRead: newest?.turn,
    // A read from before the last write can't settle a note that the write isn't in the list.
    stale: newest && newest.turn >= (readAfterWrite.get(p.id) ?? 0) ? undefined : now?.stale,
    // An older read's failure says nothing about the newer list on screen.
    ...(!newest && turn < (now?.listRead ?? 0) ? { saved: now!.saved, listRead: now!.listRead } : {}),
  });
  if (beads.status === "fulfilled") noteBeads(p.id, beads.value, read);
  render();
  revealFocus();
}

/** Each project's saves, one after another: bd applies writes in the order they finish, and
 *  a save's list reload must not land after a later one's, so a Save clicked last always wins. */
const saving = new Map<string, Promise<void>>();
const pendingDrafts = new Map<string, Set<symbol>>();
export const memoryBlocksRestart = () => {
  settleDrafts();
  return drafts.size > 0 || (parked?.drafts.size ?? 0) > 0 || saving.size > 0 || feedbackPending.size > 0;
};

/** Run `work` after the project's earlier saves, deletes and undos, whichever way they ended. */
function queue(p: Project, work: () => Promise<void>): Promise<void> {
  const revision = memoryRevision.get(p.id);
  const current = () => {
    if (revision === memoryRevision.get(p.id)) return work();
  };
  const next = (saving.get(p.id) ?? Promise.resolve()).then(current, current);
  saving.set(p.id, next);
  const settled = () => { if (saving.get(p.id) === next) saving.delete(p.id); };
  void next.then(settled, settled);
  return next;
}

/** A provider change waits behind writes, including Undo and their list reloads. */
function changeProvider(p: Project, apply: () => Promise<void>) {
  return queue(p, async () => {
    if ([...drafts.keys()].some(id => JSON.parse(id)[0] === p.id)) {
      throw new Error("Save or cancel your memory edits before switching storage.");
    }
    // Set-aside edits were made against the storage being left, wherever they are once it's done.
    const stale = [...(parked?.drafts ?? [])].filter(([id]) => JSON.parse(id)[0] === p.id);
    await apply();
    for (const [id, d] of stale) {
      if (parked?.drafts.get(id) === d) parked.drafts.delete(id);
      if (drafts.get(id) === d) drafts.delete(id);
    }
    memoryRevision.set(p.id, (memoryRevision.get(p.id) ?? 0) + 1);
    for (const reads of byAccount.values()) reads.loaded.delete(p.id);
    forPills.delete(p.id);
    graphs.delete(p.id);
    navigation.delete(p.id);
    if (shown === p.id) leaveMemory();
    await loadProjects();
    render();
  });
}

/** Read the saved list again after a write, and return it; a failed read leaves the old list and
 *  says so. `what` was done, or null when nobody can tell. */
async function reloadSaved(p: Project, what: string | null, reads: Reads): Promise<SavedMemory[] | undefined> {
  try {
    const turn = ++listReads;
    readAfterWrite.set(p.id, turn);
    const overtaken = (got: Loaded | undefined) => turn < (got?.listRead ?? 0);
    const saved = await call<SavedMemory[]>("memories_list", { id: p.id }).catch((e) => {
      // A later read already shows the write, so there is nothing to say.
      if (overtaken(reads.loaded.get(p.id))) return null;
      throw e;
    });
    if (!saved) return;
    givePills(p.id, saved, turn);
    // The list is the project's, so everyone's copy takes it, except one from a later read.
    for (const { loaded } of byAccount.values()) {
      const got = loaded.get(p.id);
      if (got && !overtaken(got)) {
        got.saved = saved;
        got.listRead = turn;
        delete got.stale;
      }
    }
    return saved;
  } catch (e) {
    const got = reads.loaded.get(p.id);
    if (got) got.stale = `${what === null ? "Couldn't" : `${what}, but couldn't`} reload the list: ${(e as UiError).message}`;
  }
}

/** After write error `e`: whether the write was made all the same. One the server may have made
 *  is looked for in the list, read again, where `shows` finds it. */
async function madeAnyway(p: Project, e: unknown, reads: Reads, shows: (saved: SavedMemory[]) => boolean): Promise<boolean> {
  if (!isUnconfirmed(e)) return false;
  const saved = await reloadSaved(p, null, reads);
  return saved !== undefined && shows(saved);
}

/** Whether `saved` has memory `key` with these words and this priority. */
const holds = (saved: SavedMemory[], key: string, text: string, priority: number | null) =>
  saved.some((m) => m.key === key && m.text === text.trim() && (m.priority ?? null) === priority);

/** Saved memories being deleted, by project and key, so a second click doesn't delete twice. */
const deleting = new Set<string>();

function forget(p: Project, key: string): Promise<void> {
  const id = draftKey(p.id, key);
  if (deleting.has(id)) return Promise.resolve();
  deleting.add(id);
  render();
  // Whose action this is, taken at the click: the queue may run it after the account changed.
  const reads = myReads();
  return queue(p, async () => {
    // A reload while bd runs replaces the project's entry: always write to the current one,
    // in the reads of whoever pressed Delete.
    const current = () => reads.loaded.get(p.id);
    const before = current();
    if (before) delete before.deleteError;
    // As the list has it, for Undo when the answer that carries it can't be read.
    const listed = Array.isArray(before?.saved) ? before.saved.find((m) => m.key === key) : undefined;
    let memory: SavedMemory;
    let reread = false;
    try {
      memory = await call<SavedMemory>("memory_forget", { id: p.id, provider: provider(p), key });
    } catch (e) {
      reread = await madeAnyway(p, e, reads, (saved) => !saved.some((m) => m.key === key));
      if (!reread || !listed) {
        const got = current();
        if (got) got.deleteError = isUnconfirmed(e) ? `Yoke can't tell whether mem:${key} was deleted.` : `Couldn't delete mem:${key}: ${(e as UiError).message}`;
        return;
      }
      memory = listed;
    } finally {
      deleting.delete(id);
      render();
    }
    drafts.delete(id);
    parked?.drafts.delete(id);
    if (editing === key) edit(null);
    const got = current();
    if (got) {
      got.deleted = { memory };
      got.failed?.delete(key);
    }
    if (!reread) await reloadSaved(p, "Deleted", reads);
    render();
  });
}

/** Deleted memories being put back, by project and key, so a second click doesn't restore twice. */
const restoring = new Set<string>();

function undoForget(p: Project): Promise<void> {
  // Taken at the click, in the reads of whoever pressed Undo.
  const reads = myReads();
  const memory = reads.loaded.get(p.id)?.deleted?.memory;
  if (!memory) return Promise.resolve();
  const id = draftKey(p.id, memory.key);
  if (restoring.has(id)) return Promise.resolve();
  restoring.add(id);
  // The queue skips the work after a storage switch, so release the mark whatever runs.
  return queue(p, async () => {
    const current = () => reads.loaded.get(p.id);
    let reread = false;
    try {
      await call("memory_restore", { id: p.id, provider: provider(p), memory });
    } catch (e) {
      reread = await madeAnyway(p, e, reads, (saved) => holds(saved, memory.key, memory.text, memory.priority ?? null));
      if (!reread) {
        const got = current();
        const unsure = isUnconfirmed(e);
        // A later delete's Undo stays on screen; this one's failure still shows.
        if (got && got.deleted && got.deleted.memory.key !== memory.key) got.deleteError = unsure ? `Yoke can't tell whether mem:${memory.key} ("${memory.text}") was restored.` : `Couldn't restore mem:${memory.key} ("${memory.text}"): ${(e as UiError).message}`;
        else if (got) got.deleted = { memory, error: unsure ? `Yoke can't tell whether mem:${memory.key} was restored.` : `Couldn't undo: ${(e as UiError).message}` };
        render();
        return;
      }
    }
    const got = current();
    // Another delete may have finished since the click: its Undo stays.
    if (got?.deleted?.memory.key === memory.key) delete got.deleted;
    if (!reread) await reloadSaved(p, "Restored", reads);
    render();
  }).finally(() => restoring.delete(id));
}

function save(p: Project, key: string, text: string, priority: number | null): Promise<void> {
  const mine = session;
  const reads = myReads();
  const id = draftKey(p.id, key);
  const pending = pendingDrafts.get(id) ?? new Set<symbol>();
  const request = Symbol();
  pending.add(request);
  pendingDrafts.set(id, pending);
  // One that went wrong still lets the next one through.
  const next = queue(p, () => write(p, key, text, priority, mine, reads));
  const settled = () => {
    pending.delete(request);
    if (!pending.size && pendingDrafts.get(id) === pending) pendingDrafts.delete(id);
  };
  void next.then(settled, settled);
  return next;
}

async function write(p: Project, key: string, text: string, priority: number | null, mine: number, reads: Reads) {
  let reread = false;
  try {
    await call("memory_save", { id: p.id, provider: provider(p), key, text, priority });
  } catch (e) {
    reread = await madeAnyway(p, e, reads, (saved) => holds(saved, key, text, priority));
    if (!reread) {
      const unsure = isUnconfirmed(e);
      // The editor that saved shows its own failure; if the person has moved on, or signed out, their
      // list says it, with what they typed.
      if (session === mine) {
        saveError = unsure ? "Yoke can't tell whether this was saved." : (e as UiError).message;
        // Saved without a change, it has no draft yet; the list may no longer have its words.
        const id = draftKey(p.id, key);
        if (!drafts.has(id)) drafts.set(id, { text, priority });
      } else {
        const got = reads.loaded.get(p.id);
        if (got) (got.failed ??= new Map()).set(key, unsure ? `Yoke can't tell whether mem:${key} ("${text}") was saved.` : `Couldn't save mem:${key} ("${text}"): ${(e as UiError).message}`);
      }
      render();
      return;
    }
  }
  const id = draftKey(p.id, key);
  const current = drafts.get(id);
  const unchanged = !current || (current.text === text && current.priority === priority);
  // A completed save must not consume typing done after the person pressed Save.
  if (unchanged) drafts.delete(id);
  // Its typist may have signed out meanwhile.
  const aside = parked?.drafts.get(id);
  if (aside && aside.text === text && aside.priority === priority) parked!.drafts.delete(id);
  if (session === mine && unchanged) edit(null);
  reads.loaded.get(p.id)?.failed?.delete(key);
  if (!reread) await reloadSaved(p, "Saved", reads);
  render();
}

function revealFocus() {
  if (!focusKey) return;
  const row = document.querySelector(`.memory [data-id="${CSS.escape(`mem:${focusKey}`)}"]`);
  if (!row) {
    document.querySelector<HTMLButtonElement>(`.mem-timeline [data-id="${CSS.escape(focusKey)}"] .mem-pill`)?.click();
    return;
  }
  row?.scrollIntoView({ block: "nearest" });
  row?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
}

function selectItem(id: string) {
  requestedKey = null;
  visit(navFor(here.project), `item:${id}`);
}

function revealThought(id: string | null, focus = false) {
  if (id) document.querySelector(`.mem-history [data-thought="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" });
  if (focus) document.querySelector<HTMLButtonElement>('.mem-map [aria-current="true"]')?.focus({ preventScroll: true });
}

function chooseThought(project: string, id: string): boolean {
  if (!graphs.get(project)?.nodes.has(id)) return false;
  visit(navFor(project), id);
  requestedKey = null;
  focusKey = null;
  // Drafts are retained by project and key when an editor closes for navigation.
  edit(null);
  return true;
}

function explore(project: string, id: string, focus = true) {
  if (!chooseThought(project, id)) return;
  render();
  revealThought(id, focus);
}

/** Close the side panel: the map shows the whole project again, and focus returns to the title that was open. */
function closePanel(project: string, nav: MemoryNavigation) {
  const was = nav.focus;
  if (!chooseThought(project, "project")) return;
  render();
  const title = was ? document.querySelector<HTMLButtonElement>(`.mem-map [data-node="${CSS.escape(was)}"]`) : null;
  (title ?? document.querySelector<HTMLButtonElement>('.mem-map [aria-current="true"]'))?.focus({ preventScroll: true });
}

function destination(p: Project, node: Thought): HTMLElement {
  if (node.bead) return beadChip(node.bead, p.id);
  if (node.message) return messagePill(node.message, (key) => showInChat(p.id, key));
  return memoryPill(node.item!.key ?? node.item!.id, () => {
    if (!chooseThought(p.id, node.id)) return;
    if (!passes(node.item!.source, filter)) filter = "all";
    if (!passesKind(node.item!, kindFilter)) kindFilter = null;
    if (node.item!.key) { edit(node.item!.key); focusKey = node.item!.key; }
    setView("memory");
    if (node.item!.key) revealFocus();
    else revealThought(node.id, true);
  }, { project: p.id, source: node.item!.origin === "saved" ? "saved" : "sparkle", text: node.item!.text });
}

const toSettings = () => button("Open Settings", () => setMode({ kind: "settings" }), "primary");

export function memoryView(p: Project): HTMLElement {
  const who = account();
  settleDrafts();
  if (readFor !== undefined && readFor !== who) accountChanged(readFor, who);
  readFor = who;
  if (shown !== p.id) {
    // Another project, picked while this view was open: what was open here doesn't carry over.
    if (shown !== null) {
      focusKey = null;
      requestedKey = null;
      edit(null);
    }
    shown = p.id;
    // This draw already shows "Reading the chat…".
    void load(p, false);
  }
  here = { project: p.id, turns: threadTurns(p.id) };
  // An invited Owner's Memory is the host's finds: saving, dismissing and Sparkle's settings stay with the host.
  const guest = isGuestIn(p.id);
  const got = myReads().loaded.get(p.id) ?? { memory: "loading", beads: [], saved: "loading" };
  const m = got.memory;
  const known = new Set(got.beads.map((b) => b.id));
  const found = m !== "loading" && m.state === "ready" ? memoryItems(m.moments.filter((item) => !m.feedback?.some((action) => action.moment === item.id)), known, "all") : [];
  const allSaved = Array.isArray(got.saved) ? savedItems(got.saved, known, "all") : [];
  const visible = (item: Item) => passes(item.source, filter) && passesKind(item, kindFilter);
  const saved = allSaved.filter(visible);
  const graph = mapGraph([...allSaved, ...found], got.beads, here.turns, chat.threads.get(p.id) ?? [], p.name, p.id);
  const kinds = kindsIn(graph.items);
  if (kindFilter !== null && !kinds.some((k) => k.key === kindFilter)) kindFilter = null;
  const historyItems = graph.items.filter(visible);
  graphs.set(p.id, graph);
  const nav = navFor(p.id);
  if (requestedKey) {
    const savedId = `item:mem:${requestedKey}`, foundId = `item:${requestedKey}`;
    const target = graph.nodes.has(savedId) ? savedId : graph.nodes.has(foundId) ? foundId : null;
    if (target) {
      visit(nav, target);
      if (target === foundId) edit(null);
      requestedKey = null;
    } else if (m !== "loading" && got.saved !== "loading") requestedKey = null;
  }
  if ((!nav.focus || !graph.nodes.has(nav.focus)) && m !== "loading" && got.saved !== "loading") {
    nav.focus = "project";
  }
  const view = neighborhood(graph, nav.focus);
  const scoped = historyItems.filter((it) => view?.visible.has(`item:${it.id}`));
  const scope = h("div", { class: "mem-history-scope", role: "group", "aria-label": "Timeline scope" });
  for (const [label, value, count] of [["All history", false, historyItems.length], ["In this context", true, scoped.length]] as const) {
    const control = button(`${label} (${count})`, () => { nav.contextOnly = value; render(); document.querySelector<HTMLButtonElement>(`.mem-history-scope [aria-pressed="true"]`)?.focus(); });
    control.setAttribute("aria-pressed", String(nav.contextOnly === value)); scope.append(control);
  }
  const history = h("section", { class: "mem-history", "aria-label": "Memory history" },
    h("header", { class: "mem-history-head" }, h("h2", {}, "Timeline"), scope, button("Newest", () => { const list = document.querySelector(".mem-timeline"); if (list) list.scrollTop = 0; })),
    guest ? h("div", { class: "mem-saved-notes" }, h("p", { class: "mem-empty mem-host-note" }, callOwner("What the owner's Memory has found in this chat. Saved memories, and dismissing a find, stay on the owner's Mac.", p.id))) : savedNotes(p, got, saved, historyItems.length > 0),
    historyItems.length ? timeline(p, nav.contextOnly ? scoped : historyItems, nav.focus, guest) : h("p", { class: "mem-note" }, emptyNote(m, guest)));
  const map = memoryMap(graph, nav, (id) => explore(p.id, id), () => closePanel(p.id, nav), (node) => destination(p, node),
    (node) => node.item?.origin === "saved" && node.item.key === editing ? editor(p, node.item) : null,
    (text) => guest ? [text] : libraryRuns(p.id, text),
    (id) => guest ? null : libraryPill(p.id, id),
  );
  const body = h("div", { class: "mem-body" }, map, history);
  return h("main", { class: "memory" }, head(kinds), guest ? null : memoryStorage(p, (apply) => changeProvider(p, apply)), h("p", { class: "mem-redaction" }, "Passwords, API keys and invite links are hidden before chat is sent to Sparkle, though Yoke can miss one."), sparkleNote(p, m, guest), guest ? null : agentsAsk(p, m), guest ? null : feedbackNotes(p, m), body);
}

/** What the empty timeline says: what is happening, or what would fill it. */
function emptyNote(m: MemoryState | "loading", guest: boolean): string {
  if (m === "loading") return "Reading the chat…";
  if (guest && m.state === "ready" && kindFilter === null && filter === "all") return callOwner("The owner's Memory hasn't found anything in this chat yet.");
  if (m.state === "ready" && kindFilter !== null) return `No ${kindLabel(kindFilter).toLowerCase()} moments${filter === "people" ? " from people" : filter === "agents" ? " from agents unasked" : ""} yet.`;
  if (m.state === "ready" && filter !== "all") return filter === "people" ? "No decisions, memories or actions from people yet." : "No decisions, memories or actions from agents unasked yet.";
  if (m.state === "ready") return "Nothing decided, remembered or assigned yet. As people decide things, ask for work or ask to remember something in the chat, Sparkle finds it and it shows here.";
  return "Nothing decided, remembered or assigned yet.";
}

/** Why Sparkle's items are missing, in one line; nothing when they're there or on their way. */
function sparkleNote(p: Project, m: MemoryState | "loading", guest: boolean): HTMLElement | null {
  if (m === "loading") return null;
  // The host's app answers an invited Owner with its finds or with why it can't (Memory off,
  // not ready): never a notice, key or reading state, which are about the host's own reads.
  // Memory's switches are the host's, so an Owner can only read again.
  if (guest) return m.state === "error" ? h("div", { class: "mem-notice" }, h("span", {}, m.message), button("Try again", () => void load(p), "")) : null;
  if (m.state === "ready") {
    const words = [m.notice ?? null, m.key === "own" ? "Using your own Sparkle key instead of Yoke credits." : null, missingNote(m.missing), m.sessions_unkept ? "Agents' sessions can't be kept for this project right now." : null, m.reading ? "Sparkle is still reading the newest lines. Open Memory again in a minute for what it finds in them." : null].filter((w) => w !== null);
    return words.length ? h("div", { class: "mem-notice" }, ...words.map((w) => h("span", {}, w)), m.notice ? m.notice === "AI Enabled is off on this Mac." ? toSettings() : button("Try again", () => void load(p), "") : null) : null;
  }
  if (m.state === "error") return h("div", { class: "mem-notice" }, h("span", {}, m.message), button("Try again", () => void load(p), ""));
  const words =
    m.state === "off"
      ? "Sparkle is off for this project, so only saved memories show. Turn it on in Settings, under Memory, to find the decisions, memories and actions in the chat."
      : "Sign up or log in to Yoke, then check AI Enabled and your credits in Settings to read this chat.";
  return h("div", { class: "mem-notice" }, h("span", {}, words), toSettings());
}

/** The one-time question for a project ticked before agents' conversations or terminal sessions went to Sparkle. */
function agentsAsk(p: Project, m: MemoryState | "loading"): HTMLElement | null {
  if (m === "loading" || m.state !== "ready" || !(m.ask_agents || m.ask_transcripts)) return null;
  const failed = myReads().allowErrors.get(p.id);
  const [words, label] = m.ask_agents
    ? ["Memory can now also send the conversations your agents have with each other to Sparkle: their requests, final replies, tickets and reports, and their terminal sessions, with passwords, API keys and invite links hidden first. Until you allow it, Memory sends this project's chat as before, without those.", "Send agent conversations too"]
    : ["Memory can now also send your agents' terminal sessions to Sparkle, with passwords, API keys and invite links hidden first. Until you allow it, Memory sends this project's chat and agent conversations as before, without those.", "Send terminal sessions too"];
  return h("div", { class: "mem-notice", role: "group", "aria-label": "Agent conversations" },
    h("span", {}, words),
    failed ? h("span", { role: "alert" }, failed) : null,
    button(label, () => void allowAgents(p), ""));
}

async function allowAgents(p: Project) {
  const { allowErrors } = myReads();
  allowErrors.delete(p.id);
  try {
    await call("allow_memory_agents", { id: p.id });
  } catch (e) {
    allowErrors.set(p.id, (e as UiError).message);
    render();
    return;
  }
  await load(p);
}

const PRIORITIES: (number | null)[] = [null, 0, 1, 2, 3, 4];
const pLabel = (n: number | null | undefined) => (n === null || n === undefined ? "No priority" : `P${n}`);

/** The project's unsaved edits to memories that `saved` doesn't have, so no row opens them. */
function unlistedDrafts(project: string, saved: SavedMemory[]): SavedMemory[] {
  return [...drafts]
    .map(([id, d]) => ({ id: JSON.parse(id) as [string, string], d }))
    .filter(({ id }) => id[0] === project && !saved.some((m) => m.key === id[1]))
    .map(({ id, d }) => ({ key: id[1], ...d, said: null }));
}

/** `shown`: the timeline lists entries for this filter, so "none" would contradict it. */
function savedNotes(p: Project, got: Loaded, items: Item[], shown: boolean): HTMLElement {
  const raw = got.saved;
  const list = h("div", { class: "mem-saved-notes" });
  if (raw === "loading") list.append(h("p", { class: "mem-empty" }, "Loading…"));
  else if (!Array.isArray(raw)) list.append(h("p", { class: "mem-empty" }, `Can't read saved memories: ${raw.message}`));
  else if (!items.length && !shown) list.append(h("p", { class: "mem-empty" }, kindFilter !== null && kindFilter !== "memory" ? "No saved memories of this kind." : filter === "all" ? "None yet. Ask in the chat to remember something, and it's saved here." : filter === "people" ? "None from people yet." : "None that agents saved unasked."));
  if (got.deleted) {
    const { memory, error } = got.deleted;
    list.append(h("p", { class: "mem-empty mem-deleted", role: "status" }, `Deleted mem:${memory.key}. `, button("Undo", () => void undoForget(p), "mem-undo"), error ? h("span", { class: "mem-error" }, ` ${error}`) : null));
  }
  if (got.deleteError) list.append(h("p", { class: "mem-empty mem-error", role: "alert" }, got.deleteError));
  if (got.stale) list.append(h("p", { class: "mem-empty" }, got.stale));
  for (const why of got.failed?.values() ?? []) list.append(h("p", { class: "mem-empty mem-error" }, why));
  const unlisted = Array.isArray(raw) ? unlistedDrafts(p.id, raw) : [];
  for (const it of savedItems(unlisted, new Set())) list.append(h("p", { class: "mem-empty" }, `mem:${it.key} isn't in the saved list now. What you typed is still here.`), editor(p, it, false));
  if (focusKey && got.memory !== "loading" && Array.isArray(raw) && ![...raw, ...unlisted].some((m) => m.key === focusKey) && !(got.memory.state === "ready" && got.memory.moments.some((m) => m.id === focusKey))) list.append(h("p", { class: "mem-empty" }, `Nothing is saved as mem:${focusKey} in this project.`));
  return list;
}

function savedRow(p: Project, it: Item): HTMLElement {
  const open = () => {
    selectItem(it.id);
    edit(it.key!);
    focusKey = it.key!;
    render();
    revealFocus();
  };
  const edit_ = button(
    [h("span", { class: "mem-pri" }, it.priority === null || it.priority === undefined ? "–" : `P${it.priority}`), h("span", { class: "mem-text" }, ...libraryTitles(p.id, it.text))],
    open,
    "mem-open",
  );
  edit_.title = "Edit this memory";
  const remove = iconButton(Trash2, `Delete mem:${it.key}`, () => void forget(p, it.key!), "mem-action mem-delete");
  remove.disabled = deleting.has(draftKey(p.id, it.key!));
  const actions = h("span", { class: "mem-actions" }, iconButton(Pencil, `Edit mem:${it.key}`, open, "mem-action mem-edit-open"), remove);
  const items = libraryRefsIn(it.text);
  const libs = items.length ? h("div", { class: "mem-libs" }, ...items.map((id) => libraryPill(p.id, id))) : null;
  return h("li", { class: "mem-row saved", "data-id": it.id }, h("div", { class: "mem-saved-line" }, edit_, actions), libs, memoryPill(it.key!, open, { project: p.id, text: it.text }), credit(it, true));
}

/** `listed`: `it` is what the saved list has; otherwise it is only an unsaved edit, which stays until saved or cancelled. */
function editor(p: Project, it: Item, listed = true): HTMLElement {
  const id = draftKey(p.id, it.key!);
  const d = drafts.get(id) ?? { text: it.text, priority: it.priority ?? null };
  const remember = () => {
    // The original value can be new unsaved work while a different value is being saved.
    if (listed && !pendingDrafts.has(id) && d.text === it.text && d.priority === (it.priority ?? null)) drafts.delete(id);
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
    "div",
    { class: "mem-edit on", "data-id": it.id },
    h("div", { class: "mem-edit-head" }, memoryPill(it.key!, undefined, { project: p.id, text: it.text }), listed ? credit(it, true) : null),
    text,
    h(
      "div",
      { class: "row" },
      pri,
      button("Save", () => {
        d.text = text.value;
        d.priority = pri.value === "" ? null : Number(pri.value);
        remember();
        // So its failure shows here, not in another editor that is open.
        if (editing !== it.key) edit(it.key!);
        void save(p, it.key!, d.text, d.priority);
      }, "primary"),
      button("Cancel", () => {
        drafts.delete(id);
        if (editing === it.key) edit(null);
        render();
      }),
      saveError && editing === it.key ? h("span", { class: "mem-error" }, saveError) : null,
    ),
  );
}

function head(kinds: { key: string; label: string }[]): HTMLElement {
  const group = h("div", { class: "sub-seg mem-filter", role: "group", "aria-label": "History author" });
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
  return h("div", { class: "sub-bar mem-head" }, h("span", { class: "mem-filter-label" }, "History"), group, kindPicker(kinds), by);
}

/** Narrow History to one moment kind; shown once there is more than one kind to choose from. */
function kindPicker(kinds: { key: string; label: string }[]): HTMLElement | null {
  if (kinds.length < 2) return null;
  const all = h("option", { value: "" }, "All kinds");
  const select = h("select", { class: "mem-kind-filter", "aria-label": "History kind" }, all, ...kinds.map((k) => h("option", { value: k.key }, k.label))) as HTMLSelectElement;
  select.value = kindFilter ?? "";
  select.addEventListener("change", () => {
    kindFilter = select.value || null;
    render();
  });
  return select;
}

/** A saved list, when it landed, and which read it came from (see listReads). */
interface PillList { list: SavedMemory[]; read: number; turn: number }
/** Each project's saved memories as last read, for the chat's pills; read again for a key it
 *  hasn't got, at most every PILL_MS. */
const forPills = new Map<string, PillList>();
/** The project's saved memories as its pills last read them; a new list only once they change. */
export const savedMemoryList = (project: string): readonly SavedMemory[] | undefined => forPills.get(project)?.list;

const asking = new Set<string>();
export const PILL_MS = 30_000;

/** Each list's memories by key, and by the short id a pill shows. A drawn message asks on every redraw,
 *  and an id is a hash. */
const byName = new WeakMap<readonly SavedMemory[], Map<string, SavedMemory>>();
function named(project: string, list: readonly SavedMemory[]): Map<string, SavedMemory> {
  let names = byName.get(list);
  if (!names) {
    byName.set(list, (names = new Map()));
    for (const m of list) if (!names.has(m.key)) names.set(m.key, m);
    for (const m of list) {
      const id = memoryId({ project, source: "saved", storageId: m.key }).replace(/^mem-/, "");
      if (!names.has(id)) names.set(id, m);
    }
  }
  return names;
}

/** Saved memory `key` of `project` for a chat pill: undefined until read (the read redraws). */
export function savedMemory(project: string, key: string): SavedMemory | undefined {
  if (isGuestIn(project)) return undefined;
  const got = forPills.get(project);
  const hit = got && named(project, got.list).get(key);
  if (hit || asking.has(project) || (got && Date.now() - got.read < PILL_MS)) return hit;
  asking.add(project);
  const revision = memoryRevision.get(project);
  const turn = ++listReads;
  call<SavedMemory[]>("memories_list", { id: project })
    .then((list) => {
      if (revision !== memoryRevision.get(project)) return;
      // A pill naming a memory that isn't there asks again every PILL_MS: redraw only for news.
      const had = forPills.get(project)?.list;
      if (givePills(project, list, turn).list !== had) render(SOON);
    })
    // No detail is shown when the memories can't be read; the pill still opens the view.
    .catch(() => { if (revision === memoryRevision.get(project)) givePills(project, forPills.get(project)?.list ?? [], forPills.get(project)?.turn ?? 0); })
    .finally(() => asking.delete(project));
  return undefined;
}

/** "Lena Ortiz, Sat, Dec 13, 1:20 AM" for a saved memory; null when it records nobody. */
export function savedTrail(m: SavedMemory): string | null {
  return m.said ? [spelled(m.said.by), when(m.said.at)].filter(Boolean).join(", ") : null;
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
  const links = memoryLinks(it, myReads().loaded.get(project)?.beads ?? [], here.turns, chat.threads.get(project) ?? []);
  return [
    ...(it.libraryItem && !isGuestIn(project) ? [libraryPill(project, it.libraryItem)] : []),
    ...links.beads.map((id) => beadChip(id, project)),
    ...links.chats.filter((key) => key !== primary).map((key) => messagePill(key, (key) => showInChat(project, key))),
  ];
}

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function timeline(p: Project, items: Item[], selected: string | null, guest: boolean): HTMLElement {
  const list = h("ol", { class: "mem-timeline", "aria-label": "Timeline" });
  let last = "";
  for (const it of items) {
    const d = Number.isFinite(it.at) && it.at > 0 ? day(it.at) : "Date not recorded";
    if (d !== last) {
      list.append(h("li", { class: "mem-day" }, d));
      last = d;
    }
    if (it.origin === "saved") {
      const row = savedRow(p, it);
      row.dataset.thought = `item:${it.id}`;
      row.classList.toggle("on", selected === `item:${it.id}`);
      list.append(row); continue;
    }
    const k = { icon: KIND_ICON[it.kind] ?? KIND[it.category].icon, word: kindLabel(it.kind) };
    const dismiss = guest ? null : button("Dismiss find", () => void giveFeedback(p, it.id, true), "mem-dismiss");
    if (dismiss) {
      dismiss.disabled = feedbackPending.has(p.id);
      dismiss.title = "Hide this find locally. You can undo it in Dismissed finds.";
    }
    const row = h(
      "li",
      { class: `mem-row ${it.category}${selected === `item:${it.id}` ? " on" : ""}`, "data-id": it.id, "data-thought": `item:${it.id}` },
      h("article", { class: "mem-card" },
        h("div", { class: "mem-card-head" }, h("time", {}, time(it.at)), h("span", { class: "mem-kind" }, icon(k.icon, 14), k.word)),
        button(it.text, () => explore(p.id, `item:${it.id}`, false), "mem-text mem-history-select"),
        it.category === "memory" ? memoryPill(it.id, () => {
          explore(p.id, `item:${it.id}`);
        }, { project: p.id, source: "sparkle", text: it.text }) : null,
        credit(it, true),
        dismiss,
      ),
    );
    list.append(row);
  }
  return list;
}

/** For tests. */
export function resetMemory() {
  readFor = undefined;
  draftsOf = null;
  parked = null;
  byAccount.clear();
  restoring.clear();
  feedbackWrites.clear();
  feedbackPending.clear();
  drafts.clear();
  disposeMemoryMap();
  navigation.clear();
  graphs.clear();
  requestedKey = null;
  filter = "all";
  kindFilter = null;
  shown = null;
  focusKey = null;
  edit(null);
  forPills.clear();
  readAfterWrite.clear();
  asking.clear();
  saving.clear();
  memoryRevision.clear();
  pendingDrafts.clear();
  deleting.clear();
}
