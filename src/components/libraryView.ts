// The Library view: the files, pasted text, links and voice recordings a project keeps.
// The core stores them on the host's Mac; this draws them as rows (Compact), cards (Normal)
// or cards with each item's content (Expanded).
import "../library.css";
import { AudioLines, ClipboardPaste, Copy, Download, ExternalLink, File, FileImage, FileText, Globe, Link, MessageSquarePlus, Mic, Pencil, Search, Square, Tag, Trash2, Upload } from "lucide";
import { call, render, setView, state } from "../app";
import { blobToBase64, fromBase64, toBase64 } from "../base64";
import { button, focusKeyed, h } from "../dom";
import { plainWords, type Project, type UiError } from "../logic";
import { browserGuest } from "../platform";
import { callOwner, isGuestIn, joinedIn, roleIn } from "../role";
import { clock, DENSITIES, focusAfterRemove, isMemoryFile, isMemoryPdfFile, isMemorySource, isMemoryText, kindWord, libraryRights, mayChange, loadsContent, localThumbnailKind, matching, MAX_BYTES, previewOf, readDensity, recordingTitle, setAside, sizeLabel, undoable, labelCounts, labelsOf, relabelled, sameLabel, toRelabel, typedLabels, withLabels, type LabelCount, webAddress, type Density, type LibraryItem, type Removal, canSaveEdit, readAnswers, type EditState, type EditVersion, type UndoEdit, applyChange, withLocalChanges, type LocalChange } from "../libraryLogic";
import { icon, iconButton, MemoryIcon, type Icon } from "./icons";
import { chosenLabels, labelChips, labelFilter, labelsButton, labelsPanel, type LabelFilter } from "./libraryLabels";
import { CornerDownRight } from "lucide";
import { threadOf } from "../libraryLogic";
import { libraryRef, refState, type Reads } from "../libraryRefLogic";
import { addLibraryRef } from "./composer";
import { inMessageBox } from "./attachments";
import { connectionPauseReason, connectionsRunning, onStop } from "../stopSignal";
import { keepSettingsDraft, keptEntry, projectBox, settingsDraft, type Entry } from "../settingsDrafts";
import { withHelpAsk } from "./helpAsk";
import { beadChip } from "./beadChip";
import { say } from "./listenButton";
import { whenNear } from "./messageImage";
import { beadLabel } from "../boardLogic";
import { spelled } from "../spelledName";
import { signedInPerson } from "../signin";
import { toast } from "./toast";
import { chat } from "../chat";

/** A card's name as its pill shows it: task-… or epic-… once the Board knows which. */
const cardName = (project: string) => (id: string) => beadLabel(id, chat.beadMarks.get(project)?.get(id)?.epic);

const DENSITY_KEY = "yoke.library.view";
const why = (e: unknown) => plainWords(call, e, { from: "the Library", failed: "something went wrong." });
type Adder = "paste" | "url" | "record" | "memory-file";

interface Shelf {
  items: LibraryItem[] | UiError | "loading";
  adder: Adder | null;
  /** Adds still being saved, by what they are called. */
  saving: string[];
  error?: string;
  /** What was removed, oldest first; Undo brings back the last. */
  removed: Removal[];
  /** The title of the item whose reference was copied last. */
  copied?: string;
  /** The name the last download was saved under in Downloads. */
  downloaded?: string;
  reads: Reads;
  /** Changes confirmed since the list read last started, made again on a list that predates them. */
  local: LocalChange[];
  /** The item being edited, with its fields, kept across redraws. */
  editing?: Editing;
  /** The change made last, as each item it touched was, for Undo. `says` is what happened;
   *  `unfinished` is the label change that stopped partway. `renamed` holds the label filter before
   *  a rename and as the rename left it. */
  edited?: { says: string; title: string; edits: { item: string; edit: UndoEdit }[]; renamed?: { from: string; to: string; filter: string[]; left: string[] }; unfinished?: { name: string; to: string | null } };
  labels: LabelFilter;
  follow?: FollowUp;
  memoryItem?: LibraryItem;
  finding: Map<string, string>;
  found?: { title: string; count: number };
}

interface Editing extends EditState {
  before: LibraryItem;
  title: HTMLInputElement;
  /** Its labels, separated by commas. */
  labels: HTMLInputElement;
  /** A text item's words box; absent for other kinds. */
  box?: HTMLTextAreaElement;
}
type Earlier = Pick<LibraryItem, "id" | "title">;
/** A follow-up being written, kept across redraws. */
interface FollowUp {
  /** What it follows up; none once the person chose not to link it. */
  to?: Earlier;
  title: HTMLInputElement;
  box: HTMLTextAreaElement;
  /** Its words, kept through a restart. */
  kept: Entry[];
  saving?: boolean;
}
/** Numbers each read of words to edit, so a late answer can't fill a newer editor. */
let editReads = 0;
const shelves = new Map<string, Shelf>();
const fields = new Map<string, { search: HTMLInputElement; paste: HTMLTextAreaElement; pasteTitle: HTMLInputElement; url: HTMLInputElement; file: HTMLInputElement; memoryFile: HTMLInputElement; kept: Record<"paste" | "pasteTitle" | "url", Entry> }>();
/** Each item's content as a data URL (or its text), once read; kept so a redraw doesn't reload it. */
const contents = new Map<string, string | "loading" | { error: string }>();
/** Built previews, reused across redraws so a playing recording keeps playing. */
const previews = new Map<string, HTMLElement>();
/** Host thumbnails kept in this window, including misses and shared in-flight reads. */
const thumbnails = new Map<string, string | null | Promise<string | null>>();
const THUMBNAILS_KEPT = 48;
const THUMBNAIL_CACHE_CHARS = 8 * 1024 * 1024;
const thumbnailTargets = new WeakMap<Element, () => Promise<void>>();
const visibleThumbnails = new Set<Element>();
let thumbnailObserver: IntersectionObserver | undefined;
let readingThumbnail = false;
/** The item a pill opened, shown highlighted in its project's Library until the Library is left. */
let focused: { project: string; item: string; scrolled: boolean } | null = null;
let memoryAvailability: { project: string; allowed: boolean } | null = null;
const memoryAllowed = (p: Project) => roleIn(p.id) === "host" && memoryAvailability?.project === p.id && memoryAvailability.allowed;
const MEMORY_DISCLOSURE = "Yoke sends the selected text to Sparkle, which keeps the text it receives.";
const PDF_MEMORY_DISCLOSURE = "Yoke reads selectable PDF text on this Mac.";
const FILE_MEMORY_DISCLOSURE = "Yoke sends only the text from the selected file to Sparkle, which keeps it.";
const SAVED_FILE_NAME_DISCLOSURE = "Its name joins the list the project's agents on this Mac see, and their model providers get what they read.";

let density: Density = readDensity(globalThis.localStorage?.getItem(DENSITY_KEY) ?? null);

interface Recording {
  project: string;
  name: string;
  /** Who was signed in when it began, or first after; null until then. */
  by: string | null;
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  started: number;
  timer: number;
}
let recording: Recording | null = null;
/** Bumped whenever the Library is left, so a microphone granted afterwards isn't used. */
let micTurn = 0;
/** The project whose Library is on screen, or null once the Library is left. */
let onScreen: string | null = null;
/** The project a microphone request is pending for. */
let asking: string | null = null;
interface Take { project: string; by: string | null; blob: Blob; url: string; length: number; at: Date; saving?: boolean; says?: string }
/** Finished recordings, each waiting for Save or Discard in the Library of the project it was made in. */
const takes = new Set<Take>();
const account = () => signedInPerson()?.user_id ?? null;

/** The recording waiting in `project`. As with Memory's edits, only the person who made it sees it, and someone else signing in drops it.
 *  One begun with nobody signed in is the first person's to sign in, so this runs at each redraw, whichever view is open. */
function waitingTake(project: string): Take | undefined {
  const who = account();
  if (who) {
    if (recording) recording.by ??= who;
    for (const t of takes) if ((t.by ??= who) !== who) discardTake(t);
  }
  return [...takes].find((t) => t.project === project && t.by === who);
}

/** A restart would lose a recording under way, or one waiting in a project still in Yoke. */
export const libraryBlocksRestart = () => {
  waitingTake("");
  return !!recording || [...takes].some((t) => state.projects.some((p) => p.id === t.project));
};

/** Whether form `a` holds words that were typed and neither added nor cancelled. */
function waits(id: string, a: Adder): boolean {
  const has = (what: string) => !!settingsDraft(projectBox(what, id));
  return a === "paste" ? has("library-paste") || has("library-title") : a === "url" && has("library-url");
}

/** The form to open again after a restart: only one is open at a time, and the other's button says its words wait. */
const unsent = (id: string): Adder | null => (["paste", "url"] as const).find((a) => waits(id, a)) ?? null;

function shelf(id: string): Shelf {
  let s = shelves.get(id);
  if (!s) {
    s = { items: "loading", adder: null, saving: [], removed: [], finding: new Map(), labels: labelFilter(), reads: { started: 0, applied: 0, failed: false }, local: [] };
    shelves.set(id, s);
    s.adder = unsent(id);
    s.follow = unsentFollowUp(id);
  }
  return s;
}

/** `i` as it is labelled now: what the message box holds is attached before it is sent. */
const labelled = (project: string, i: LibraryItem): LibraryItem => (!i.attached && i.copied_from && inMessageBox(project, i.copied_from) ? { ...i, attached: true } : i);
/** The items read so far, as they are labelled now. */
const listed = (project: string, s: Shelf) => (Array.isArray(s.items) ? s.items.map((i) => labelled(project, i)) : []);

const REFRESH_FAILED = "Couldn't refresh the Library:";

/** Makes a change the host confirmed to the list shown, and keeps it so a list read that
 *  started before it can't undo it on screen. */
function confirmed(s: Shelf, c: Omit<LocalChange, "turn">) {
  if (Array.isArray(s.items)) s.items = applyChange(s.items, c);
  s.local.push({ turn: s.reads.started, ...c });
}

/** `quiet` skips the redraw when the list and its error came back as they were. */
async function load(p: Project, quiet = false) {
  const s = shelf(p.id);
  const r = s.reads;
  const turn = ++r.started;
  const was = { items: JSON.stringify(s.items), error: s.error };
  try {
    const items = await call<LibraryItem[]>("library_list", { id: p.id });
    // Anything but a list is no list: other views (a card's Files) draw from what is kept here.
    if (!Array.isArray(items)) throw { kind: "failed", message: "Yoke couldn't read the Library." };
    // A read that began earlier but came back later has an older list.
    if (turn > r.applied) {
      r.applied = turn;
      r.failed = false;
      ({ items: s.items, pending: s.local } = withLocalChanges(items, s.local, turn));
      if (s.error?.startsWith(REFRESH_FAILED)) s.error = undefined;
    }
  } catch (e) {
    // A failed refresh keeps the list already shown, and says why; one older than the list
    // shown says nothing about it.
    if (turn > r.applied) {
      r.failed = true;
      if (Array.isArray(s.items)) s.error = `${REFRESH_FAILED} ${why(e)}`;
      else s.items = { kind: (e as UiError).kind, message: why(e) };
    }
  }
  if (quiet && s.error === was.error && JSON.stringify(s.items) === was.items) return;
  render();
}

/** How often the Library on screen reads its list again, for items a teammate added. */
const REFRESH_MS = 10_000;
let watching: { project: string; timer: number; reading: boolean } | null = null;

/** Reads the shown project's list again every REFRESH_MS while the Library stays open. */
function watch(p: Project) {
  if (watching?.project === p.id) return;
  unwatch();
  const w = { project: p.id, timer: 0, reading: false };
  w.timer = window.setInterval(() => {
    // A first read that failed is tried again too; only one still loading is left alone.
    // The web app has no Stop, so connectionsRunning() is never true there.
    if (w.reading || document.hidden || !(browserGuest || connectionsRunning()) || shelf(p.id).items === "loading") return;
    w.reading = true;
    void load(p, true).finally(() => (w.reading = false));
  }, REFRESH_MS);
  watching = w;
}

function unwatch() {
  if (watching) window.clearInterval(watching.timer);
  watching = null;
}

/** `aside`: the caller shows that it is saving, and catches why it failed. */
async function add(p: Project, label: string, item: Record<string, unknown>, aside = false): Promise<LibraryItem | null> {
  const s = shelf(p.id);
  if (!aside) s.saving.push(label);
  s.error = undefined;
  s.copied = undefined;
  s.downloaded = undefined;
  render();
  try {
    const added = await call<LibraryItem>("library_add", { id: p.id, item });
    if (Array.isArray(s.items)) confirmed(s, { put: added });
    else void load(p);
    return added;
  } catch (e) {
    if (aside) throw e;
    s.error = `Couldn't add ${label}: ${why(e)}`;
    return null;
  } finally {
    if (!aside) s.saving.splice(s.saving.indexOf(label), 1);
    render();
  }
}

function checkMemoryAvailability(p: Project) {
  if (roleIn(p.id) !== "host" || memoryAvailability?.project === p.id) return;
  const check = { project: p.id, allowed: false };
  memoryAvailability = check;
  void call<boolean>("library_memory_available", { id: p.id }).then((allowed) => {
    if (!allowed || memoryAvailability !== check) return;
    check.allowed = true;
    render();
  }, () => {});
}

async function makeMemories(p: Project, item: LibraryItem, justAdded = false) {
  const s = shelf(p.id);
  if (roleIn(p.id) !== "host" || !item.file || s.finding.has(item.id)) return;
  const added = justAdded ? `Added ${item.title} to the Library. ` : "";
  if (!connectionsRunning()) {
    s.error = added + connectionPauseReason("finding memories");
    render();
    return;
  }
  s.memoryItem = undefined;
  s.finding.set(item.id, item.title);
  s.error = undefined;
  s.found = undefined;
  render();
  try {
    const count = await call<number>("library_make_memories", { id: p.id, item: item.id, expectedFile: item.file });
    s.found = { title: item.title, count };
  } catch (e) {
    const failure = justAdded ? `${added}Finding memories failed.` : `Couldn't find memories in ${item.title}.`;
    s.error = `${failure} ${why(e)}`;
    // Re-read the source version before the host confirms another attempt.
    void load(p);
  } finally {
    s.finding.delete(item.id);
    render();
  }
}

async function addFiles(p: Project, list: FileList | File[]) {
  const problems: string[] = [];
  for (const f of Array.from(list)) {
    if (f.size > MAX_BYTES) problems.push(`${f.name} is too big for the Library (25 MB at most).`);
    else if (!(await add(p, f.name, { kind: "file", title: f.name, mime: f.type, data: await blobToBase64(f) }))) problems.push(shelf(p.id).error ?? "");
  }
  if (problems.length) {
    shelf(p.id).error = problems.filter(Boolean).join(" ");
    render();
  }
}

async function remove(p: Project, item: LibraryItem) {
  const s = shelf(p.id);
  // Stamped before the core's own clock starts, so Undo is never offered past the core's day.
  const at = Date.now();
  // The Remove button goes with its card: focus moves on rather than dropping to the page.
  const shown = matching(withLabels(listed(p.id, s), s.labels.chosen), inputs(p).search.value, cardName(p.id)).map((i) => i.id);
  let next: string | null = item.id;
  try {
    await call("library_remove", { id: p.id, item: item.id });
    confirmed(s, { gone: item.id });
    contents.delete(item.id);
    previews.delete(item.id);
    for (const requested of [false, true]) thumbnails.delete(thumbnailKey(p.id, item, requested));
    s.removed = [...undoable(s.removed, at), { item, at }];
    s.edited = undefined;
    s.error = undefined;
    s.copied = undefined;
    s.downloaded = undefined;
    next = focusAfterRemove(shown, item.id);
  } catch (e) {
    s.error = `Couldn't remove ${item.title}: ${why(e)}`;
  }
  render();
  // Focus the person moved elsewhere while this ran stays where they put it.
  if (document.activeElement && document.activeElement !== document.body) return;
  const main = document.querySelector<HTMLElement>("main.library");
  const card = next ? main?.querySelector<HTMLElement>(`.lib-item[data-item="${CSS.escape(next)}"]`) : null;
  // Nothing left to move to: Undo, on the line that says what was removed.
  (card?.querySelector<HTMLElement>(".lib-remove") ?? main?.querySelector<HTMLElement>(".lib-undo"))?.focus();
}

/** Open an item's saved file in its default app on the host Mac. */
async function openItem(p: Project, item: LibraryItem) {
  const s = shelf(p.id);
  try {
    await call("library_open", { id: p.id, item: item.id });
    s.error = undefined;
    s.downloaded = undefined;
  } catch (e) {
    s.downloaded = undefined;
    s.error = `Couldn't open ${item.title}: ${why(e)}`;
  }
  render();
}

/** Save a copy in Downloads; Finder comes forward with it selected. */
async function downloadItem(p: Project, item: LibraryItem) {
  const s = shelf(p.id);
  try {
    s.downloaded = await call<string>("library_download", { id: p.id, item: item.id });
    s.error = undefined;
    s.copied = undefined;
  } catch (e) {
    s.downloaded = undefined;
    s.error = `Couldn't download ${item.title}: ${why(e)}`;
  }
  render();
}

/** The labels people gave items in the project's Library. */
const knownLabels = (s: Shelf) => labelCounts(Array.isArray(s.items) ? s.items : []).filter((l) => l.given.length).map((l) => l.name);

function startEdit(p: Project, i: LibraryItem, field: "title" | "labels" = "title") {
  const s = shelf(p.id);
  const title = h("input", { class: "lib-title", "aria-label": "Title", maxlength: "200" }) as HTMLInputElement;
  title.value = i.title;
  const labels = h("input", { class: "lib-title", "aria-label": "Labels", placeholder: "Labels, separated by commas" }) as HTMLInputElement;
  labels.value = (i.labels ?? []).join(", ");
  labels.addEventListener("input", () => render());
  const e: Editing = { id: i.id, before: i, title, labels, saving: false };
  if (i.kind === "text") {
    const read = ++editReads;
    e.read = read;
    e.words = "loading";
    e.box = h("textarea", { class: "lib-paste", rows: "8", "aria-label": "Words", disabled: "" }) as HTMLTextAreaElement;
    void call<{ mime: string; data: string }>("library_content", { id: p.id, item: i.id }).then(
      (c) => {
        if (!readAnswers(s.editing, i.id, read)) return;
        const saved = new TextDecoder().decode(fromBase64(c.data));
        e.words = { saved };
        e.box!.value = saved;
        e.box!.disabled = false;
        render();
      },
      (err) => {
        if (!readAnswers(s.editing, i.id, read)) return;
        e.words = { failed: why(err) };
        s.editing = undefined;
        s.error = `Couldn't read ${i.title} to edit it: ${why(err)}`;
        render();
      },
    );
  }
  s.editing = e;
  s.error = undefined;
  render();
  e[field].focus();
}

async function saveEdit(p: Project, i: LibraryItem) {
  const s = shelf(p.id);
  const e = s.editing;
  if (!e || e.id !== i.id || !canSaveEdit(e)) return;
  const saved = typeof e.words === "object" && "saved" in e.words ? e.words.saved : undefined;
  const change: { title?: string; text?: string; labels?: string[] } = {};
  const labels = typedLabels(e.labels.value, knownLabels(s));
  if (e.title.value.trim() !== e.before.title) change.title = e.title.value;
  if (e.box && saved !== undefined && e.box.value !== saved) change.text = e.box.value;
  // A field left alone changes nothing, though another item spells one of its labels differently.
  const wrote = e.labels.value !== (e.before.labels ?? []).join(", ");
  if (wrote && labels.join() !== (e.before.labels ?? []).join()) change.labels = labels;
  if (!Object.keys(change).length) {
    s.editing = undefined;
    render();
    return;
  }
  const version = (item: LibraryItem): EditVersion => ({
    ...("title" in change ? { title: item.title } : {}),
    ...("text" in change ? { file: item.file } : {}),
    ...("labels" in change ? { labels: item.labels ?? [] } : {}),
  });
  const before = version(e.before);
  e.saving = true;
  render();
  try {
    const after = await call<LibraryItem>("library_edit", { id: p.id, item: i.id, change: { ...change, expected: before } });
    confirmed(s, { put: after });
    if ("text" in change) {
      contents.delete(i.id);
      previews.delete(i.id);
    }
    s.edited = { says: `Changed ${e.before.title}.`, title: e.before.title, edits: [{ item: i.id, edit: { before, expected: version(after) } }] };
    s.editing = undefined;
    s.error = undefined;
    s.downloaded = undefined;
  } catch (err) {
    e.saving = false;
    s.error = `Couldn't save ${i.title}: ${why(err)}`;
  }
  render();
}

async function undoEdit(p: Project) {
  const s = shelf(p.id);
  const was = s.edited;
  if (!was) return;
  s.edited = undefined;
  s.downloaded = undefined;
  render();
  try {
    // One undone is dropped, so trying again after a failure goes on from there.
    for (let next = was.edits.at(-1); next; next = was.edits.at(-1)) {
      const back = await call<LibraryItem>("library_restore", { id: p.id, ...next });
      was.edits.pop();
      confirmed(s, { put: back });
      if (next.edit.before.file) {
        contents.delete(back.id);
        previews.delete(back.id);
      }
    }
    // The filter goes back too, unless it was changed since. Either way it leaves a name no item has now.
    const r = was.renamed;
    if (r && s.labels.chosen === r.left) s.labels.chosen = r.filter;
    if (r && Array.isArray(s.items) && (sameLabel(r.from, r.to) || !s.items.some((i) => labelsOf(i).some((l) => sameLabel(l, r.to))))) s.labels.chosen = relabelled(s.labels.chosen, r.to, r.from);
    s.error = undefined;
  } catch (err) {
    s.edited ??= was;
    s.error = `Couldn't undo the change to ${was.title}: ${why(err)}`;
  }
  render();
}

/** Renames label `l` on every item it was given to, or takes it off them (`to` null). Each item is
 *  its own change, as Edit makes it, so what was changed before a failure is said and can be undone. */
async function relabel(p: Project, l: LabelCount, to: string | null) {
  const s = shelf(p.id);
  const f = s.labels;
  if (f.saving) return;
  if (to !== null && (!to || to.includes(","))) {
    s.error = "A label needs a name, without a comma.";
    return render();
  }
  f.saving = true;
  s.error = undefined;
  render();
  // Trying again after a failure adds to what the first try changed, so one Undo takes back both.
  const last = s.edited?.unfinished;
  const again = last && sameLabel(last.name, l.name) && last.to === to ? last : undefined;
  const name = again?.name ?? l.name;
  const edits: { item: string; edit: UndoEdit }[] = again ? [...s.edited!.edits] : [];
  // One a first try changed only in case still has the label: it isn't changed, or counted, twice.
  const todo = toRelabel(l, to);
  let left = todo.length;
  let filter = f.chosen;
  let unfinished: { name: string; to: string | null } | undefined;
  try {
    for (const { item: i, labels } of todo) {
      const before = { labels: i.labels ?? [] };
      const after = await call<LibraryItem>("library_edit", { id: p.id, item: i.id, change: { labels, expected: before } });
      confirmed(s, { put: after });
      edits.push({ item: i.id, edit: { before, expected: { labels: after.labels ?? [] } } });
      left--;
    }
    f.renaming = undefined;
    filter = f.chosen;
    f.chosen = relabelled(filter, l.name, to);
  } catch (e) {
    filter = f.chosen;
    unfinished = { name, to };
    s.error = `Couldn't ${to === null ? "take off" : "rename"} the label ${name}${edits.length ? ` on ${left} of ${left + edits.length} items` : ""}: ${why(e)}`;
  }
  f.saving = false;
  if (edits.length) {
    const on = `${edits.length} ${edits.length === 1 ? "item" : "items"}`;
    s.edited = { says: to === null ? `Took the label ${name} off ${on}.` : `Renamed the label ${name} to ${to} on ${on}.`, title: `the label ${name}`, edits, unfinished, ...(to === null ? {} : { renamed: { from: name, to, filter, left: f.chosen } }) };
  }
  render();
}

function editor(p: Project, i: LibraryItem, e: Editing): HTMLElement {
  const save = button(e.saving ? "Saving…" : "Save", () => void saveEdit(p, i), "lib-btn primary");
  save.disabled = !canSaveEdit(e);
  const cancel = button("Cancel", () => {
    shelf(p.id).editing = undefined;
    render();
  }, "lib-btn");
  const form = h("div", { class: "lib-panel lib-editor", role: "group", "aria-label": `Edit ${i.title}` }, e.title, e.box ?? null, labelsField(p, e), h("div", { class: "lib-panel-row" }, save, cancel));
  form.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      cancel.click();
    } else if (ev.key === "Enter" && (ev.target === e.title || ev.target === e.labels || ev.metaKey)) {
      ev.preventDefault();
      void saveEdit(p, i);
    }
  });
  return form;
}

/** The labels being typed, with the ones the Library already uses a press away. */
function labelsField(p: Project, e: Editing): HTMLElement {
  const known = knownLabels(shelf(p.id));
  const on = typedLabels(e.labels.value, known);
  const rest = known.filter((l) => !on.includes(l));
  return h("div", { class: "lib-labels-field" }, e.labels, rest.length ? h("div", { class: "lib-labels", role: "group", "aria-label": "Labels to add" }, ...rest.map((l) => {
    const b = button(`+ ${l}`, () => {
      e.labels.value = [...on, l].join(", ");
      render();
      e.labels.focus();
    }, "lib-label");
    b.setAttribute("aria-label", `Add the label ${l}`);
    return b;
  })) : null);
}

async function undoRemove(p: Project) {
  const s = shelf(p.id);
  s.removed = undoable(s.removed, Date.now());
  const item = s.removed.at(-1)?.item;
  if (!item) return render();
  try {
    await call("library_restore", { id: p.id, item: item.id });
    s.removed = s.removed.filter((r) => r.item.id !== item.id);
    await load(p);
  } catch (e) {
    s.removed = setAside(s.removed, item.id);
    s.error = `Couldn't bring ${item.title} back: ${why(e)}`;
    render();
  }
}

function inputs(p: Project) {
  let f = fields.get(p.id);
  if (f) return f;
  const search = h("input", { type: "search", class: "lib-search", placeholder: "Search the Library", "aria-label": "Search the Library" });
  search.addEventListener("input", () => render());
  const paste = h("textarea", { class: "lib-paste", rows: "6", placeholder: "Paste or type the content", "aria-label": "Content to add" });
  const pasteTitle = h("input", { class: "lib-title", placeholder: "Title (optional)", "aria-label": "Title", maxlength: "200" });
  const url = h("input", { class: "lib-url", type: "url", placeholder: "https://", "aria-label": "Web address" });
  const file = h("input", { type: "file", multiple: "", hidden: "", "aria-hidden": "true" });
  const memoryFile = h("input", { type: "file", accept: ".txt,.md,.pdf", hidden: "", "aria-hidden": "true" });
  file.addEventListener("change", () => {
    if (file.files?.length) void addFiles(p, Array.from(file.files)).finally(() => (file.value = ""));
  });
  memoryFile.addEventListener("change", () => {
    const chosen = memoryFile.files?.[0];
    memoryFile.value = "";
    if (chosen && memoryAllowed(p) && connectionsRunning()) void addMemoryFile(p, chosen);
  });
  url.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") void addUrl(p);
  });
  paste.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) void addPaste(p);
  });
  const kept = {
    paste: keptEntry(projectBox("library-paste", p.id), paste),
    pasteTitle: keptEntry(projectBox("library-title", p.id), pasteTitle),
    url: keptEntry(projectBox("library-url", p.id), url),
  };
  f = { search, paste, pasteTitle, url, file, memoryFile, kept };
  fields.set(p.id, f);
  return f;
}

/** Closes panel `from`, unless another has been opened since. */
function closeAdder(s: Shelf, from: Adder) {
  if (s.adder === from) s.adder = null;
}

async function addPaste(p: Project, find = false) {
  if (find && !connectionsRunning()) return;
  const f = inputs(p);
  const text = f.paste.value;
  if (!text.trim()) {
    shelf(p.id).error = "Paste some text to add.";
    render();
    return;
  }
  if (find && !isMemoryText(text)) {
    shelf(p.id).error = "Choose up to 8,000 characters of plain text to find memories. You can add the full text to the Library.";
    render();
    return;
  }
  const title = f.pasteTitle.value;
  const added = await add(p, title.trim() || "the pasted text", { kind: "text", title, titled: true, text });
  if (added) {
    // A save can take seconds: only what it saved is cleared, never what was typed since.
    if (f.paste.value === text) f.kept.paste.sent();
    if (f.pasteTitle.value === title) f.kept.pasteTitle.sent();
    if (!f.paste.value && !f.pasteTitle.value) closeAdder(shelf(p.id), "paste");
    render();
    if (find) void makeMemories(p, added, true);
  }
}

async function addMemoryFile(p: Project, file: File) {
  const s = shelf(p.id);
  const pdf = isMemoryPdfFile(file.name, file.size);
  let bytes: Uint8Array;
  try {
    if (!isMemoryFile(file.name, file.size)) throw new Error();
    bytes = new Uint8Array(await file.arrayBuffer());
    if (!pdf) {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (!isMemoryText(text)) throw new Error();
    }
  } catch {
    if (file.size > MAX_BYTES) s.error = `${file.name} is too big for the Library (25 MB at most).`;
    else if (pdf) s.error = `Couldn't read ${file.name}.`;
    else s.error = "Choose a .txt or .md file with up to 8,000 characters of UTF-8 text, or a PDF with selectable text.";
    render();
    return;
  }
  closeAdder(s, "memory-file");
  const added = await add(p, file.name, { kind: "file", title: file.name, mime: file.type, data: toBase64(bytes) });
  if (added) await makeMemories(p, added, true);
}

async function addUrl(p: Project) {
  const f = inputs(p);
  const typed = f.url.value;
  const url = webAddress(typed);
  if (!url) {
    shelf(p.id).error = "Add a web address, like https://example.com.";
    render();
    return;
  }
  if (await add(p, "the link", { kind: "url", url }) && f.url.value === typed) {
    f.kept.url.sent();
    closeAdder(shelf(p.id), "url");
    render();
  }
}

async function startRecording(p: Project) {
  const s = shelf(p.id);
  if (asking || recording || waitingTake(p.id)) return render();
  // The Record panel says why while stopped (see adderPanel).
  if (!connectionsRunning()) return render();
  const turn = micTurn;
  asking = p.id;
  let stream: MediaStream | null = null;
  try {
    const got = await navigator.mediaDevices.getUserMedia({ audio: true }).finally(() => (asking = null));
    stream = got;
    // The Library or its project may have been left while macOS asked for the microphone.
    if (turn !== micTurn || state.view !== "library" || state.selected !== p.id) {
      for (const t of got.getTracks()) t.stop();
      render();
      return;
    }
    const recorder = new MediaRecorder(got);
    const r: Recording = { project: p.id, name: p.name, by: account(), recorder, stream: got, chunks: [], started: Date.now(), timer: 0 };
    recorder.addEventListener("dataavailable", (ev) => ev.data.size && r.chunks.push(ev.data));
    recorder.addEventListener("stop", () => {
      clearInterval(r.timer);
      for (const t of got.getTracks()) t.stop();
      const blob = new Blob(r.chunks, { type: recorder.mimeType || "audio/webm" });
      if (recording === r) recording = null;
      if (blob.size) takes.add({ project: r.project, by: r.by, blob, url: URL.createObjectURL(blob), length: Date.now() - r.started, at: new Date(r.started) });
      render();
    });
    recorder.start(1000);
    r.timer = window.setInterval(() => render(), 1000);
    recording = r;
    s.error = undefined;
  } catch {
    asking = null;
    // Granted, but recording couldn't start: the microphone doesn't stay on.
    if (stream && !recording) for (const t of stream.getTracks()) t.stop();
    s.error = "Yoke couldn't use the microphone. Allow it in System Settings → Privacy & Security → Microphone.";
  }
  render();
}

function stopRecording() {
  if (recording?.recorder.state === "recording") recording.recorder.stop();
}

// One key stops everything: the microphone goes off, what was recorded waits for Save or Discard,
// and a microphone macOS grants afterwards isn't used.
onStop(() => {
  micTurn++;
  stopRecording();
});

function discardTake(t: Take) {
  URL.revokeObjectURL(t.url);
  takes.delete(t);
}

/** Shows `words` in the recording's row and announces them once: a role there would repeat them at each redraw. */
function tell(t: Take, words: string) {
  t.says = words;
  if (waitingTake(t.project) === t) say(words);
  render();
}

async function saveTake(p: Project) {
  const t = waitingTake(p.id);
  if (!t || t.saving) return;
  if (t.blob.size > MAX_BYTES) return tell(t, "That recording is too long for the Library (25 MB at most).");
  t.saving = true;
  tell(t, "Adding the recording…");
  try {
    const added = await add(p, "the recording", { kind: "audio", title: recordingTitle(t.at), mime: t.blob.type, data: await blobToBase64(t.blob) }, true);
    // Discarded meanwhile: the panel may hold a new recording by now.
    if (added && takes.has(t)) {
      discardTake(t);
      closeAdder(shelf(p.id), "record");
    }
  } catch (e) {
    tell(t, `Couldn't add the recording: ${why(e)}`);
  } finally {
    t.saving = false;
    render();
  }
}

/** Turns the microphone off when the Library leaves the screen; the recording waits there. */
export function leaveLibrary() {
  waitingTake("");
  onScreen = null;
  thumbnailObserver?.disconnect();
  visibleThumbnails.clear();
  unwatch();
  micTurn++;
  focused = null;
  memoryAvailability = null;
  for (const s of shelves.values()) {
    s.copied = undefined;
    s.downloaded = undefined;
    s.memoryItem = undefined;
    closeAdder(s, "memory-file");
    closeAdder(s, "record");
  }
  if (recording?.recorder.state === "recording") {
    stopRecording();
    const hidden = recording.by && recording.by !== account();
    toast(`Recording stopped. ${hidden ? "Sign in again to save or discard it." : `It's in ${recording.name}'s Library, to save or discard.`}`, { plain: true });
  }
}

function libraryViews(views: Node, ...filter: (Node | null)[]): HTMLElement {
  const name = h("span", { class: "lib-muted" }, "View");
  return withHelpAsk(h("div", { class: "lib-tools" }, name, views, ...filter), name, "the Library's views");
}

/** The boxes whose words form `a` keeps. */
function entries(p: Project, a: Adder | null): Entry[] {
  const { kept } = inputs(p);
  return a === "paste" ? [kept.pasteTitle, kept.paste] : a === "url" ? [kept.url] : [];
}

function adderBar(p: Project, s: Shelf): HTMLElement {
  const f = inputs(p);
  const toggle = (a: Adder) => () => {
    s.adder = s.adder === a ? null : a;
    // Words a Cancel left in the form are kept again once it is opened.
    for (const e of entries(p, s.adder)) e.keep();
    s.error = undefined;
    render();
    queueMicrotask(() => (a === "paste" ? f.paste : a === "url" ? f.url : null)?.focus());
  };
  const tab = (a: Adder, ic: Icon, label: string) => {
    const b = button([icon(ic), s.adder !== a && waits(p.id, a) ? `${label} · not added yet` : label], toggle(a), "lib-add");
    b.setAttribute("aria-expanded", String(s.adder === a || (a === "record" && (recording?.project === p.id || !!waitingTake(p.id)))));
    return a === "record" ? focusKeyed(b, "lib-record") : b;
  };
  const adders = h(
    "div",
    { class: "lib-adders", role: "group", "aria-label": "Add to the Library" },
    button([icon(Upload), "Upload files"], () => f.file.click(), "lib-add"),
    tab("paste", ClipboardPaste, "Paste content"),
    tab("url", Globe, "Add a URL"),
    tab("record", Mic, "Record audio"),
    memoryAllowed(p) ? tab("memory-file", MemoryIcon, "Find memories in a file") : null,
    f.file,
  );
  return withHelpAsk(adders, adders, "adding to the Library");
}

/** The recording under way, or one waiting for Save or Discard: shown whichever panel is open. */
function recordingRow(p: Project): HTMLElement | null {
  const mine = recording?.project === p.id ? recording : null;
  const done = waitingTake(p.id);
  if (mine) {
    return h(
      "div",
      { class: "lib-panel lib-panel-row lib-recording" },
      h("span", { class: "lib-rec-dot", "aria-hidden": "true" }),
      h("span", { class: "lib-rec-time", role: "timer" }, `Recording ${clock(Date.now() - mine.started)}`),
      focusKeyed(button([icon(Square), "Stop recording"], stopRecording, "lib-btn primary"), "lib-stop", "lib-take"),
    );
  }
  if (done) {
    // Save's fallback is there only while saving, or it would take focus at once and a failed save not give it back.
    const save = focusKeyed(button("Save to Library", () => void saveTake(p), "lib-btn primary"), "lib-save", ...(done.saving ? ["lib-record"] : []));
    save.disabled = !!done.saving;
    // The row, not Save, takes focus from Stop: a second Enter mustn't save.
    return focusKeyed(h(
      "div",
      { class: "lib-panel lib-panel-row lib-recording", role: "group", "aria-label": "Finished recording", tabindex: "-1" },
      h("audio", { controls: "", src: done.url, class: "lib-take" }),
      h("span", { class: "lib-muted" }, clock(done.length)),
      save,
      focusKeyed(button("Discard", () => (discardTake(done), render()), "lib-btn danger"), "lib-discard", "lib-record"),
      done.says ? h("p", { class: `lib-status${done.saving ? "" : " error"}` }, done.says) : null,
    ), "lib-take", "lib-record");
  }
  return null;
}

function adderPanel(p: Project, s: Shelf): HTMLElement | null {
  const f = inputs(p);
  const close = button("Cancel", () => {
    for (const e of entries(p, s.adder)) e.unkeep();
    s.adder = null;
    render();
  }, "lib-btn");
  if (s.adder === "paste") {
    const find = memoryAllowed(p) ? button("Add and find memories", () => void addPaste(p, true), "lib-btn") : null;
    if (find) requireMemoryConnection(find, "library-memory-paste");
    return h("div", { class: "lib-panel" }, f.pasteTitle, f.paste,
      h("div", { class: "lib-row" }, button("Add to Library", () => void addPaste(p), "lib-btn primary"), find, close),
      find ? memoryDisclosure("library-memory-paste") : null,
    );
  }
  if (s.adder === "memory-file" && memoryAllowed(p)) {
    const choose = button("Choose a file", () => f.memoryFile.click(), "lib-btn primary");
    requireMemoryConnection(choose, "library-memory-file");
    return h("div", { class: "lib-panel" },
      memoryDisclosure("library-memory-file", `Yoke saves the selected .txt, .md or PDF file to the Library even if it finds no memories. ${SAVED_FILE_NAME_DISCLOSURE} ${PDF_MEMORY_DISCLOSURE} ${FILE_MEMORY_DISCLOSURE}`),
      h("div", { class: "lib-row" }, choose, close), f.memoryFile);
  }
  if (s.adder === "url") {
    return h("div", { class: "lib-panel lib-panel-row" }, f.url, button("Add link", () => void addUrl(p), "lib-btn primary"), close);
  }
  if (s.adder === "record") {
    if (recording?.project === p.id || waitingTake(p.id)) return null;
    if (asking) return h("div", { class: "lib-panel lib-panel-row" }, h("span", { class: "lib-muted", role: "status" }, "Waiting for the microphone…"), close);
    // Read at each draw, so the note goes with Resume.
    const paused = connectionsRunning() ? null : h("span", { class: "lib-muted", id: "lib-rec-paused" }, connectionPauseReason("recording"));
    const start = button([icon(Mic), "Start recording"], () => void startRecording(p), "lib-btn primary");
    if (paused) {
      start.disabled = true;
      start.setAttribute("aria-describedby", "lib-rec-paused");
    }
    return h("div", { class: "lib-panel lib-panel-row" }, start, close, paused);
  }
  return null;
}

function memoryDisclosure(id: string, disclosure = MEMORY_DISCLOSURE) {
  const text = connectionsRunning()
    ? `Up to 8,000 characters. ${disclosure} Finding memories uses Yoke credits.`
    : connectionPauseReason("finding memories");
  return h("p", { class: "lib-muted lib-memory-disclosure", id }, text);
}

function requireMemoryConnection(control: HTMLButtonElement, description: string) {
  control.disabled = !connectionsRunning();
  control.setAttribute("aria-describedby", description);
}

export const KIND_ICON = (i: LibraryItem): Icon => {
  const p = previewOf(i);
  return i.kind === "url" ? Globe : i.kind === "audio" || p === "audio" ? AudioLines : p === "image" ? FileImage : i.kind === "text" || p === "text" || p === "pdf" ? FileText : File;
};

function when(ms: number): string {
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}

function openLink(url: string) {
  void call("open_url", { url }).catch(() => {});
}

function meta(p: Project, i: LibraryItem): HTMLElement {
  const bits = [kindWord(i), i.kind === "url" ? null : sizeLabel(i.size), spelled(i.added_by ?? ""), when(i.added_at)].filter(Boolean);
  // Added on a task or epic: its pill names the card and opens it.
  const card = i.card ? h("span", { class: "lib-card" }, beadChip(i.card, p.id)) : null;
  // Not among the actions beside the title: one more there leaves a card's title no room.
  const follow = rights(p).add ? iconButton(CornerDownRight, `Write a follow-up to ${i.title}`, () => followUp(p, i), "lib-icon lib-follow") : null;
  if (follow) follow.disabled = !!shelf(p.id).follow?.saving;
  const label = changes(p, i) ? iconButton(Tag, `Label ${i.title}`, () => startEdit(p, i, "labels"), "lib-icon") : null;
  return h("span", { class: "lib-meta" }, bits.join(" · "), card, memoryAction(p, i),
    labelChips(shelf(p.id).labels, i, label || follow ? h("span", { class: "lib-meta-actions" }, label, follow) : null));
}

/** The thread `i` is part of: what it follows up, and what follows it up, each a way there. */
function thread(p: Project, i: LibraryItem): HTMLElement | null {
  const items = shelf(p.id).items;
  const { earlier, later } = threadOf(Array.isArray(items) ? items : [], i);
  if (earlier === undefined && !later.length) return null;
  const to = (x: LibraryItem) => {
    const b = focusKeyed(button(x.title, () => openLibraryItem(p.id, x.id), "lib-thread-link"), `library-thread:${i.id}:${x.id}`);
    b.setAttribute("title", x.title);
    return h("span", { class: "lib-thread-to" }, b, h("span", {}, ` ${when(x.added_at)}`));
  };
  return h("div", { class: "lib-thread" },
    earlier === undefined ? null : h("div", {}, h("span", {}, "Follows up "), earlier ? to(earlier) : "an item that is no longer in the Library"),
    later.length ? h("div", {}, h("span", {}, later.length === 1 ? "Follow-up: " : `${later.length} follow-ups: `), ...later.map(to)) : null);
}

/** How many lists the project had read when an item was first missing from one, by project/id. */
const missingAt = new Map<string, number>();

/** An item as its project's Library lists it: null once it's gone, "loading" until the list is
 *  read, "unknown" when the list couldn't be read. */
export function libraryItem(project: string, item: string): LibraryItem | null | "loading" | "unknown" {
  const s = shelf(project);
  const p = state.projects.find((x) => x.id === project);
  const key = `${project}/${item}`;
  const since = missingAt.get(key);
  const got = refState(Array.isArray(s.items) ? s.items : s.items === "loading" ? "loading" : "error", item, since, s.reads);
  if (got.kind === "loading" && p) loadOnce(p);
  if (got.kind === "found") missingAt.delete(key);
  // Added since the list was read (on another device, or by the core): read it again first.
  if (got.kind === "recheck") {
    if (since === undefined) missingAt.set(key, s.reads.started);
    if (p && got.read) void load(p);
    return "loading";
  }
  return got.kind === "found" ? got.item : got.kind === "removed" ? null : got.kind;
}

/** Open the project's sketches without carrying a search or item focus from a previous visit. */
export function openSketchLibrary(project: string) {
  focused = null;
  const f = fields.get(project);
  if (f) f.search.value = "";
  shelf(project).labels.chosen = ["Sketch"];
  setView("library");
}

/** Shows the item in its project's Library, scrolled to and highlighted. */
export function openLibraryItem(project: string, item: string) {
  focused = { project, item, scrolled: false };
  // A search that hides the item would make the click look like it did nothing.
  const f = fields.get(project);
  const i = libraryItem(project, item);
  if (f && i && typeof i !== "string" && !matching([i], f.search.value, cardName(project)).length) f.search.value = "";
  const chosen = shelf(project).labels;
  if (i && typeof i !== "string" && !withLabels([labelled(project, i)], chosen.chosen).length) chosen.chosen = [];
  setView("library");
}

async function copyRef(p: Project, i: LibraryItem) {
  const s = shelf(p.id);
  try {
    await navigator.clipboard.writeText(libraryRef(i.id));
    s.error = undefined;
    s.downloaded = undefined;
    s.copied = i.title;
  } catch {
    s.copied = undefined;
    s.error = `Couldn't copy the reference to ${i.title}.`;
  }
  render();
}

function memoryAction(p: Project, i: LibraryItem): HTMLButtonElement | null {
  const s = shelf(p.id);
  const find = memoryAllowed(p) && isMemorySource(i) ? iconButton(MemoryIcon, `Find memories in ${i.title}`, () => {
    s.memoryItem = i;
    render();
    document.querySelector<HTMLButtonElement>(".lib-memory-confirm .primary")?.focus();
  }, "lib-icon lib-find") : null;
  if (find) find.disabled = s.finding.has(i.id);
  return find;
}

function actions(p: Project, i: LibraryItem): HTMLElement {
  return h(
    "span",
    { class: "lib-actions" },
    iconButton(MessageSquarePlus, `Add ${i.title} to the chat`, () => addLibraryRef(p, libraryRef(i.id)), "lib-icon"),
    iconButton(Copy, `Copy a reference to ${i.title}, to paste in a memory`, () => void copyRef(p, i), "lib-icon"),
    i.url ? iconButton(Link, `Open ${i.url}`, () => openLink(i.url!), "lib-icon") : null,
    // Open and Download act on the host's Mac (host-only commands): a guest previews instead.
    // Each redraws the Library; the keys hand focus to the new buttons.
    i.file && i.opens && roleIn(p.id) === "host" ? focusKeyed(iconButton(ExternalLink, `Open ${i.title}`, () => void openItem(p, i), "lib-icon"), `library-open:${i.id}`) : null,
    i.file && roleIn(p.id) === "host" ? focusKeyed(iconButton(Download, `Download ${i.title}`, () => void downloadItem(p, i), "lib-icon"), `library-download:${i.id}`) : null,
    changes(p, i) ? iconButton(Pencil, `Edit ${i.title}`, () => startEdit(p, i), "lib-icon") : null,
    changes(p, i) ? iconButton(Trash2, `Remove ${i.title}`, () => void remove(p, i), "lib-icon lib-remove") : null,
  );
}

const FOLLOW_TO = "library-follow-to";

/** The box for a follow-up in `project`, with the words kept for it. */
function newFollowUp(project: string): FollowUp {
  const title = h("input", { class: "lib-title", placeholder: "Title (optional)", "aria-label": "Title", maxlength: "200" });
  const box = h("textarea", { class: "lib-paste", rows: "4", placeholder: "Write the follow-up", "aria-label": "Follow-up" });
  return { title, box, kept: [keptEntry(projectBox("library-follow-title", project), title), keptEntry(projectBox("library-follow", project), box)] };
}

/** What `f` follows up from now on, kept with its words. */
function linkTo(project: string, f: FollowUp, to?: Earlier) {
  f.to = to && { id: to.id, title: to.title };
  keepSettingsDraft(projectBox(FOLLOW_TO, project), f.to ? JSON.stringify(f.to) : null);
}

/** The follow-up whose words were typed before a restart, and neither added nor cancelled. */
function unsentFollowUp(project: string): FollowUp | undefined {
  const f = newFollowUp(project);
  if (!f.box.value && !f.title.value) return undefined;
  try {
    const to = JSON.parse(settingsDraft(projectBox(FOLLOW_TO, project)) ?? "null") as Earlier | null;
    if (to) f.to = to;
  } catch { /* it opens without its link */ }
  return f;
}

/** Opens the box for a note that follows up `i`; words already in it stay. */
function followUp(p: Project, i: LibraryItem) {
  const s = shelf(p.id);
  if (s.follow?.saving) return;
  s.follow ??= newFollowUp(p.id);
  linkTo(p.id, s.follow, i);
  render();
  s.follow.box.scrollIntoView?.({ block: "center" });
  s.follow.box.focus();
}

/** Closes the box; focus goes back to the button that opened it rather than dropping to the page. */
function endFollowUp(p: Project) {
  const f = shelf(p.id).follow;
  const to = f?.to;
  if (f) {
    for (const e of f.kept) e.unkeep();
    linkTo(p.id, f);
  }
  shelf(p.id).follow = undefined;
  render();
  // Focus the person moved elsewhere during a save stays where they put it.
  if (document.activeElement && document.activeElement !== document.body) return;
  if (to) document.querySelector<HTMLElement>(`.lib-item[data-item="${CSS.escape(to.id)}"] .lib-follow`)?.focus();
}

async function saveFollowUp(p: Project) {
  const s = shelf(p.id);
  const f = s.follow;
  if (!f || f.saving) return;
  if (!f.box.value.trim()) {
    s.error = "Write some words to add.";
    render();
    return;
  }
  // Held as they are until it is saved, so nothing typed meanwhile goes with the box.
  const hold = (on: boolean) => (f.saving = f.title.readOnly = f.box.readOnly = on);
  hold(true);
  const title = f.title.value;
  const added = await add(p, title.trim() || "the follow-up", { kind: "text", title, titled: true, text: f.box.value, ...(f.to ? { follows: f.to.id } : {}) });
  hold(false);
  if (added) endFollowUp(p);
  else render();
}

function followPanel(p: Project, f: FollowUp): HTMLElement {
  const s = shelf(p.id);
  // By its name now, if it was renamed since.
  const to = f.to && ((Array.isArray(s.items) ? s.items.find((i) => i.id === f.to!.id) : undefined) ?? f.to);
  const unlink = button("Don't link", () => (linkTo(p.id, f), render(), f.box.focus()), "lib-clear");
  const save = button(to ? "Add follow-up" : "Add to Library", () => void saveFollowUp(p), "lib-btn primary");
  const cancel = button("Cancel", () => endFollowUp(p), "lib-btn");
  f.box.onkeydown = (ev) => {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) void saveFollowUp(p);
  };
  for (const b of [unlink, save, cancel]) b.disabled = !!f.saving;
  return h("div", { class: "lib-panel lib-follow-panel", role: "group", "aria-label": to ? `Follow-up to ${to.title}` : "New note" },
    to ? h("div", { class: "lib-row lib-follows-row" }, h("span", { class: "lib-muted" }, "Follow-up to ", h("strong", {}, to.title)), unlink) : null,
    f.title, f.box, h("div", { class: "lib-row" }, save, cancel));
}

function memoryConfirmation(p: Project, item: LibraryItem): HTMLElement {
  const find = button("Find memories", () => void makeMemories(p, item), "lib-btn primary");
  requireMemoryConnection(find, "library-memory-item");
  const disclosure = isMemoryPdfFile(item.file ?? "", item.size) ? `${PDF_MEMORY_DISCLOSURE} ${FILE_MEMORY_DISCLOSURE}` : MEMORY_DISCLOSURE;
  const cancel = button("Cancel", () => {
    shelf(p.id).memoryItem = undefined;
    render();
    document.querySelector<HTMLButtonElement>(`.lib-item[data-item="${CSS.escape(item.id)}"] .lib-find`)?.focus();
  }, "lib-btn");
  return h("div", { class: "lib-panel lib-memory-confirm", role: "group", "aria-label": `Find memories in ${item.title}` },
    h("strong", {}, `Find memories in ${item.title}`), memoryDisclosure("library-memory-item", disclosure),
    h("div", { class: "lib-row" }, find, cancel),
  );
}

function rights(p: Project) {
  // The web app only reads the Library.
  if (browserGuest) return { add: false, edit: false, remove: false };
  return libraryRights(roleIn(p.id), joinedIn(p.id)?.access);
}

/** Whether this window offers Edit and Remove on `i`. */
function changes(p: Project, i: LibraryItem): boolean {
  return !browserGuest && mayChange(roleIn(p.id), joinedIn(p.id)?.access, i);
}

function readContent(p: Project, i: LibraryItem) {
  if (contents.has(i.id)) return;
  contents.set(i.id, "loading");
  void call<{ mime: string; data: string }>("library_content", { id: p.id, item: i.id })
    .then((c) => {
      contents.set(i.id, previewOf(i) === "text" ? new TextDecoder().decode(fromBase64(c.data)) : `data:${c.mime};base64,${c.data}`);
    })
    .catch((e) => contents.set(i.id, { error: why(e) }))
    .finally(() => {
      previews.delete(i.id);
      render();
    });
}

/** A press of Preview (`requested`) can draw what viewing the card didn't, so each is kept. */
function thumbnailKey(project: string, i: LibraryItem, requested: boolean): string {
  return `${project}/${i.id}/${i.file}/${i.size}${requested ? "/requested" : ""}`;
}

async function readThumbnail(p: Project, i: LibraryItem, requested: boolean): Promise<string | null> {
  const key = thumbnailKey(p.id, i, requested);
  const known = thumbnails.get(key);
  if (known !== undefined) {
    // Keep recently seen cards when a long Library scrolls past the cache limit.
    thumbnails.delete(key);
    thumbnails.set(key, known);
    return known;
  }
  const request = call<string | null>("library_preview", { id: p.id, item: i.id, requested }).catch(() => {
    // The core returns null when a preview is unavailable. IPC failures can be temporary.
    if (thumbnails.get(key) === request) thumbnails.delete(key);
    return null;
  });
  thumbnails.set(key, request);
  const picture = await request;
  if (thumbnails.get(key) === request) {
    thumbnails.set(key, picture);
    let chars = [...thumbnails.values()].reduce<number>((total, value) => total + (typeof value === "string" ? value.length : 0), 0);
    for (const [old, value] of thumbnails) {
      if (thumbnails.size <= THUMBNAILS_KEPT && chars <= THUMBNAIL_CACHE_CHARS) break;
      if (value instanceof Promise) continue;
      thumbnails.delete(old);
      chars -= value?.length ?? 0;
    }
  }
  return picture;
}

function iconPreview(i: LibraryItem, thumbnail = false): HTMLElement {
  return h("div", { class: thumbnail ? "lib-preview none thumbnail" : "lib-preview none" }, icon(KIND_ICON(i), 28), h("span", {}, kindWord(i)));
}

/** Read one newly visible card at a time. A redraw or leaving the Library drops the queue. */
async function readVisibleThumbnails(observer: IntersectionObserver) {
  if (readingThumbnail) return;
  readingThumbnail = true;
  try {
    for (const target of visibleThumbnails) {
      visibleThumbnails.delete(target);
      observer.unobserve(target);
      const show = thumbnailTargets.get(target);
      thumbnailTargets.delete(target);
      if (target.isConnected) await show?.();
    }
  } finally {
    readingThumbnail = false;
  }
}

/** Whether the core draws the item without being asked: not a PDF someone else added. */
function drawnUnasked(i: LibraryItem, kind: "pdf" | "image"): boolean {
  return !!i.host_added || kind === "image";
}

/** `now`: a tile outside the Library, whose own observer stops when the Library leaves the screen:
 *  its picture is read once the tile comes near the view. */
function thumbnail(p: Project, i: LibraryItem, kind: "pdf" | "image", now = false): HTMLElement {
  const box = iconPreview(i, true);
  if (!(i.size > 0 && i.size <= MAX_BYTES)) return box;
  const drawn = (src: string) => h("img", { src, alt: kind === "pdf" ? `First page of ${i.title}` : i.title });
  const show = async (requested = false) => {
    const key = thumbnailKey(p.id, i, requested);
    const picture = await readThumbnail(p, i, requested);
    if (!picture?.startsWith("data:image/png;base64,")) return offer();
    const img = drawn(picture);
    try { await img.decode(); } catch {
      if (thumbnails.get(key) === picture) thumbnails.set(key, null);
      return offer();
    }
    // Cached previews can fill their new card before it is mounted.
    box.classList.replace("none", "image");
    box.replaceChildren(img);
  };
  const asked = thumbnailKey(p.id, i, true);
  // For someone else's file with no picture yet. A tile (`now`) is a button itself, so has none.
  const offer = () => {
    if (i.host_added || now || thumbnails.get(asked) === null || box.querySelector("button")) return;
    const load = button("Preview", async () => {
      load.disabled = true;
      await show(true);
      if (thumbnails.get(asked) === null) load.remove();
      else load.disabled = false;
    }, "lib-add");
    load.setAttribute("aria-label", `Preview ${i.title}`);
    box.append(load);
  };
  if (thumbnails.has(asked)) {
    if (thumbnails.get(asked) !== null) void show(true);
    return box;
  }
  const seen = thumbnails.get(thumbnailKey(p.id, i, false));
  if (seen === null || !drawnUnasked(i, kind)) {
    offer();
    return box;
  }
  if (now && typeof seen === "string") {
    // Drawn before, so a redraw shows it at once.
    box.classList.replace("none", "image");
    box.replaceChildren(drawn(seen));
    return box;
  }
  if (seen !== undefined) {
    void show();
    return box;
  }
  if (now) {
    whenNear(box, () => void show());
    return box;
  }
  if (typeof IntersectionObserver === "undefined") return box;
  thumbnailObserver ??= new IntersectionObserver((entries, observer) => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting && target.isConnected) visibleThumbnails.add(target);
      else visibleThumbnails.delete(target);
    }
    void readVisibleThumbnails(observer);
  });
  thumbnailTargets.set(box, show);
  thumbnailObserver.observe(box);
  return box;
}

/** The item's content, for Expanded. */
function preview(p: Project, i: LibraryItem): HTMLElement {
  const kind = previewOf(i);
  if (kind === "link") return h("div", { class: "lib-preview link" }, h("span", { class: "lib-url-text" }, i.url ?? ""));
  // The web app's security policy plays no media.
  if (kind === "none" || kind === "pdf" || (browserGuest && (kind === "audio" || kind === "video"))) return iconPreview(i);
  if (!loadsContent(i)) return h("div", { class: "lib-preview text" }, h("pre", {}, i.excerpt));
  readContent(p, i);
  const got = contents.get(i.id);
  if (got === "loading" || got === undefined) return h("div", { class: "lib-preview loading" }, "Loading…");
  if (typeof got !== "string") return h("div", { class: "lib-preview none" }, h("span", {}, "Couldn't show this item."));
  const built = previews.get(i.id);
  if (built) return built;
  let el: HTMLElement;
  if (kind === "image") el = h("div", { class: "lib-preview image" }, h("img", { src: got, alt: i.title, loading: "lazy" }));
  else if (kind === "audio") el = h("div", { class: "lib-preview audio" }, h("audio", { controls: "", preload: "metadata", src: got }));
  else if (kind === "video") el = h("div", { class: "lib-preview image" }, h("video", { controls: "", preload: "metadata", src: got }));
  else if (kind === "text") el = h("div", { class: "lib-preview text" }, h("pre", {}, got.slice(0, 4000)));
  else el = h("div", { class: "lib-preview none" }, icon(FileText, 28), h("span", {}, kindWord(i)));
  previews.set(i.id, el);
  return el;
}

function card(p: Project, i: LibraryItem): HTMLElement {
  const title = i.url
    ? button(i.title, () => openLink(i.url!), "lib-name link")
    : i.file && roleIn(p.id) === "host"
      ? focusKeyed(button(i.title, () => void (i.opens ? openItem(p, i) : downloadItem(p, i)), "lib-name link"), `library-name:${i.id}`)
      : h("span", { class: "lib-name" }, i.title);
  title.setAttribute("title", i.file && !i.url && !i.opens && roleIn(p.id) === "host" ? `Download ${i.title}` : i.title);
  const e = shelf(p.id).editing;
  if (e?.id === i.id) return h("li", { class: "lib-item editing", "data-kind": i.kind }, editor(p, i, e));
  const on = focused?.project === p.id && focused.item === i.id;
  // Dragged by its head (not the previews, whose controls need the pointer) into the message
  // box or a memory's text, the item goes in as its reference. `data-drag` keeps drag-to-ask off it.
  const head = h("div", { class: "lib-item-head", draggable: "true", "data-drag": "" }, icon(KIND_ICON(i)), title, actions(p, i));
  head.addEventListener("dragstart", (ev) => ev.dataTransfer?.setData("text/plain", libraryRef(i.id)));
  const localFile = density !== "compact" && i.kind === "file" && roleIn(p.id) === "host";
  const local = localFile ? localThumbnailKind(i) : null;
  const content = local ? thumbnail(p, i, local)
    : density === "expanded" ? preview(p, i)
    : localFile ? iconPreview(i, true) : null;
  const li = h(
    "li",
    { class: on ? "lib-item lib-focus" : "lib-item", "data-kind": i.kind, "data-item": i.id },
    head,
    density === "compact" ? meta(p, i) : h("div", { class: "lib-item-body" }, meta(p, i), i.kind === "text" || i.kind === "url" ? h("p", { class: "lib-excerpt" }, i.excerpt) : null),
    thread(p, i),
    content,
  );
  if (on && focused && !focused.scrolled) {
    focused.scrolled = true;
    requestAnimationFrame(() => li.isConnected && li.scrollIntoView({ block: "center" }));
  }
  return li;
}

/** The project's Library items as last read, for a view other than the Library: "loading" until
 *  read, or why they couldn't be. On the host's Mac they are read from its files, once, and again
 *  when `fresh`. An invited person's Yoke asks the host's app only while the Library is open, so
 *  there an unread list is "unread". */
export function libraryItemsIn(p: Project, fresh = false): LibraryItem[] | "loading" | "unread" | string {
  const s = shelf(p.id);
  if (roleIn(p.id) === "host") {
    if (fresh && s.items !== "loading") void load(p, true);
    else if (s.items === "loading") loadOnce(p);
  } else if (s.items === "loading") return "unread";
  return Array.isArray(s.items) || s.items === "loading" ? s.items : s.items.message;
}

/** Read the list once, so what was just added elsewhere shows. For an invited person too, whose
 *  host `libraryItemsIn` never asks. */
export function readLibrary(p: Project): void {
  void load(p, true);
}

/** An item as a small tile outside the Library: the picture the Library draws unasked on this Mac,
 *  else its kind's icon, with its title. Pressing it shows the item in the Library. */
export function libraryTile(p: Project, i: LibraryItem): HTMLElement {
  const local = roleIn(p.id) === "host" ? localThumbnailKind(i) : null;
  const tile = button([local && drawnUnasked(i, local) ? thumbnail(p, i, local, true) : iconPreview(i, true), h("span", { class: "lib-tile-name" }, i.title)], () => openLibraryItem(p.id, i.id), "lib-tile");
  tile.setAttribute("title", `Show ${i.title} in the Library`);
  return tile;
}

export function libraryView(p: Project): HTMLElement {
  thumbnailObserver?.disconnect();
  visibleThumbnails.clear();
  const s = shelf(p.id);
  // Another project picked while recording, or its maker signed out: the microphone doesn't stay on.
  if ((recording?.recorder.state === "recording" && (recording.project !== p.id || (recording.by && recording.by !== account()))) || (asking && asking !== p.id && onScreen !== p.id)) leaveLibrary();
  checkMemoryAvailability(p);
  if (s.items === "loading") loadOnce(p);
  // Opening the Library reads it again, so what a teammate added since shows; a redraw doesn't.
  else if (onScreen !== p.id) void load(p);
  onScreen = p.id;
  watch(p);
  const f = inputs(p);
  const views = h("div", { class: "lib-density", role: "group", "aria-label": "View" });
  for (const d of DENSITIES) {
    const b = button(d.label, () => {
      density = d.key;
      localStorage.setItem(DENSITY_KEY, d.key);
      render();
    });
    b.setAttribute("aria-pressed", String(density === d.key));
    views.append(b);
  }
  const all = listed(p.id, s);
  const shown = matching(withLabels(all, s.labels.chosen), f.search.value, cardName(p.id));
  const may = rights(p);
  let body: HTMLElement;
  if (s.items === "loading") body = h("p", { class: "lib-note" }, "Loading the Library…");
  else if (!Array.isArray(s.items)) body = h("div", { class: "lib-note" }, h("p", {}, `Couldn't read the Library: ${s.items.message}`), button("Try again", () => void load(p), "lib-btn"));
  else if (!all.length) body = h("p", { class: "lib-note" }, may.add ? "Nothing here yet. Upload files, paste text, add a link or record audio, or drop files here." : "Nothing here yet.");
  else if (!shown.length) body = h("p", { class: "lib-note" }, s.labels.chosen.length ? "Nothing with those labels matches." : "Nothing matches that search.");
  else body = h("ul", { class: `lib-items ${density}`, "aria-label": "Library items" }, ...shown.map((i) => card(p, i)));
  const last = undoable(s.removed, Date.now()).at(-1)?.item;
  const found = s.found;
  // A label change being tried again adds to this Undo when it ends.
  const undo = button("Undo", () => void undoEdit(p), "lib-btn");
  undo.disabled = !!s.labels.saving;
  const status = [
    s.saving.length ? h("p", { class: "lib-status", role: "status" }, `Adding ${s.saving[0]}…`) : null,
    s.error ? h("p", { class: "lib-status error", role: "alert" }, s.error) : null,
    last ? h("p", { class: "lib-status", role: "status" }, `Removed ${last.title}.`, button("Undo", () => void undoRemove(p), "lib-btn lib-undo")) : null,
    s.downloaded ? h("p", { class: "lib-status", role: "status" }, `Saved to Downloads as ${s.downloaded}.`) : null,
    s.copied ? h("p", { class: "lib-status", role: "status" }, `Copied a reference to ${s.copied}. Paste it in a memory or a message to show it as a pill.`) : null,
    s.edited ? h("p", { class: "lib-status", role: "status" }, s.edited.says, undo) : null,
    ...[...s.finding.values()].map((title) => h("p", { class: "lib-status", role: "status" }, `Finding memories in ${title}…`)),
    found ? h("p", { class: "lib-status", role: "status" }, found.count ? `Found ${found.count} ${found.count === 1 ? "memory" : "memories"} from ${found.title}.` : `Sparkle found no memories in ${found.title}.`,
      found.count ? button("Open Memory", () => setView("memory"), "lib-btn") : null) : null,
  ];
  const missing = focused?.project === p.id && Array.isArray(s.items) && !s.items.some((i) => i.id === focused!.item);
  if (missing) status.push(h("p", { class: "lib-status", role: "status" }, "That item isn't in this Library: it was removed, or belongs to another project."));
  const main = h(
    "main",
    { class: "library", "aria-label": "Library" },
    h(
      "div",
      { class: "lib-head" },
      may.add ? adderBar(p, s) : null,
      Array.isArray(s.items) ? h("span", { class: "lib-count" }, `${shown.length < all.length ? `${shown.length} of ` : ""}${all.length} ${all.length === 1 ? "item" : "items"}`) : null,
      h("label", { class: "lib-search-wrap" }, icon(Search), f.search),
    ),
    recordingRow(p),
    may.add ? adderPanel(p, s) : null,
    s.follow && may.add ? followPanel(p, s.follow) : null,
    s.memoryItem && memoryAllowed(p) ? memoryConfirmation(p, s.memoryItem) : null,
    isGuestIn(p.id) ? h("p", { class: "lib-muted lib-guest" }, callOwner(may.edit ? "Kept on the project owner's Mac. What you add is saved there under your name; as an Admin you can also edit and remove items." : may.add && joinedIn(p.id)?.access === "lead" ? "Kept on the project owner's Mac. What you add is saved there under your name; as a Team lead you can also edit and remove what neither an Admin nor the owner added." : may.add ? "Kept on the project owner's Mac. What you add is saved there under your name." : "Kept on the project owner's Mac.", p.id)) : null,
    ...status,
    libraryViews(views, labelsButton(s.labels), chosenLabels(s.labels)),
    labelsPanel(s.labels, all, (i) => changes(p, i), (l, to) => void relabel(p, l, to)),
    body,
  );
  main.addEventListener("dragover", (ev) => {
    if (may.add && ev.dataTransfer?.types.includes("Files")) ev.preventDefault();
  });
  main.addEventListener("drop", (ev) => {
    if (!may.add || !ev.dataTransfer?.files.length) return;
    ev.preventDefault();
    void addFiles(p, ev.dataTransfer.files);
  });
  return main;
}

/** An item kept from the chat: shown at the top of the project's Library if it's loaded. */
export function keptInLibrary(project: string, item: LibraryItem) {
  const s = shelves.get(project);
  if (s) confirmed(s, { put: item });
}

const requested = new Set<string>();

/** Drop a project's Library once this Mac has left it: joined again, it is read afresh. */
export function forgetLibrary(id: string) {
  fields.delete(id);
  shelves.delete(id);
  requested.delete(id);
  for (const t of takes) if (t.project === id) discardTake(t);
  for (const key of thumbnails.keys()) if (key.startsWith(`${id}/`)) thumbnails.delete(key);
}

function loadOnce(p: Project) {
  if (requested.has(p.id)) return;
  requested.add(p.id);
  void load(p);
}
