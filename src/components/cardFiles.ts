// A task's or epic's files: what was added on its card, kept in the project's Library with the
// card's id, so the Library lists it under that card and the card shows it.
import { Upload } from "lucide";
import { call, render } from "../app";
import { blobToBase64 } from "../base64";
import { focusKeyed, h } from "../dom";
import { cardItems, libraryRights, MAX_BYTES, type LibraryItem } from "../libraryLogic";
import { plainWords, type Project } from "../logic";
import { browserGuest } from "../platform";
import { featuresIn, joinedIn, roleIn } from "../role";
import { icon } from "./icons";
import { keptInLibrary, libraryItemsIn, libraryTile, readLibrary } from "./libraryView";

/** Uploads under way, and why each file that last failed did, by project and card. */
const adding = new Map<string, string[]>();
const failed = new Map<string, Map<string, string>>();

const slot = (project: string, card: string) => `${project}\n${card}`;
const why = (key: string) => [...(failed.get(key)?.values() ?? [])].join(" ");

/** Whoever may add to the project's Library, where it has one; the web app only reads it. */
function mayAdd(p: Project): boolean {
  return !browserGuest && featuresIn(p.id).library && libraryRights(roleIn(p.id), joinedIn(p.id)?.access).add;
}

/** Add `files` to the Library on card `card`, one at a time; each kept one shows on the card. */
export async function addToCard(p: Project, card: string, files: readonly File[]): Promise<void> {
  const key = slot(p.id, card);
  // An earlier reason stays while another add is still going: it is that add's.
  if (!adding.has(key)) failed.delete(key);
  const reasons = failed.get(key) ?? new Map<string, string>();
  failed.set(key, reasons);
  // A file's reason is its latest try's: trying it again takes the old one away. Once per
  // batch, so of two files with one name, the one that failed still says so.
  for (const f of files) reasons.delete(f.name);
  for (const f of files) {
    if (f.size > MAX_BYTES) {
      reasons.set(f.name, `${f.name} is too big for the Library (25 MB at most).`);
      continue;
    }
    adding.set(key, [...(adding.get(key) ?? []), f.name]);
    render();
    try {
      const item = await call<LibraryItem>("library_add", { id: p.id, item: { kind: "file", title: f.name, mime: f.type, data: await blobToBase64(f), card } });
      keptInLibrary(p.id, item);
      // A Library not read yet, or whose read failed, holds no list to put it in: read it, so it shows.
      if (!Array.isArray(libraryItemsIn(p))) readLibrary(p);
    } catch (e) {
      reasons.set(f.name, `Couldn't add ${f.name}: ${plainWords(call, e, { from: "Yoke", failed: "something went wrong." })}`);
    } finally {
      const left = [...(adding.get(key) ?? [])];
      left.splice(left.indexOf(f.name), 1);
      if (left.length) adding.set(key, left);
      else adding.delete(key);
    }
  }
  render();
}

/** What the card's section shows, as a string: the Board redraws an open card when it changes. */
export function cardFilesKey(p: Project, card: string): string {
  const items = libraryItemsIn(p);
  const key = slot(p.id, card);
  return JSON.stringify([Array.isArray(items) ? cardItems(items, card).map((i) => [i.id, i.title]) : items, adding.get(key) ?? [], why(key)]);
}

/** A tile for each item added on `card`, newest first, each opening it in the Library. */
export function cardTiles(p: Project, card: string): HTMLElement[] {
  const items = libraryItemsIn(p);
  return Array.isArray(items) ? cardItems(items, card).map((i) => libraryTile(p, i)) : [];
}

/** The card's Files: a tile for each item added on it, and for the host a way to add more, by
 *  the button or by dropping files on the section; an invited person who `mayAdd` gets it too.
 *  Null when there is nothing to show or do. */
export function cardFiles(p: Project, card: string, epic: boolean): HTMLElement | null {
  const items = libraryItemsIn(p);
  const tiles = cardTiles(p, card);
  const may = mayAdd(p);
  if (!tiles.length && !may) return null;
  const key = slot(p.id, card);
  const kind = epic ? "epic" : "task";
  const busy = adding.get(key) ?? [];
  const reason = why(key);
  const input = h("input", { type: "file", multiple: "", class: "card-files-input", hidden: "", "aria-hidden": "true", tabindex: "-1" }) as HTMLInputElement;
  input.addEventListener("change", () => {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length) void addToCard(p, card, files);
  });
  // Keyed, so a redraw while it adds gives focus back to the new button.
  const add = may ? focusKeyed(h("button", { type: "button", class: "card-files-add" }, icon(Upload, 14), "Add files"), `card-files-add:${p.id}:${card}`) : null;
  add?.addEventListener("click", () => input.click());
  const status = busy.length ? h("p", { class: "muted card-files-adding", role: "status" }, `Adding ${busy.join(", ")}…`)
    : typeof items === "string" && items !== "loading" && items !== "unread" ? h("p", { class: "error" }, `Couldn't read the Library: ${items}`)
    : items === "unread" && may ? h("p", { class: "muted card-files-unread" }, `Open the Library to see files already on this ${kind}.`)
    : null;
  const section = h("section", { class: "task-section card-files", "data-task-section": "files" },
    h("h3", {}, tiles.length ? `Files (${tiles.length})` : "Files"),
    tiles.length ? h("div", { class: "card-files-tiles" }, ...tiles) : null,
    !tiles.length && may ? h("p", { class: "muted" }, `Files added here are kept in the Library, labelled with this ${kind}.`) : null,
    status,
    reason ? h("p", { class: "error card-files-error", role: "alert" }, reason) : null,
    may ? h("div", { class: "card-files-actions" }, add, input) : null);
  if (may) {
    section.addEventListener("dragover", (e) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      section.classList.add("drop");
    });
    section.addEventListener("dragleave", () => section.classList.remove("drop"));
    section.addEventListener("drop", (e) => {
      const files = Array.from(e.dataTransfer?.files ?? []);
      section.classList.remove("drop");
      if (!files.length) return;
      e.preventDefault();
      void addToCard(p, card, files);
    });
  }
  return section;
}
