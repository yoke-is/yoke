// A Library item named in a message or a memory (`lib-<id>`), shown as a pill: the item's
// kind icon and title. Clicking it opens the item in the project's Library.
import { Library } from "lucide";
import { button, h } from "../dom";
import { kindWord } from "../libraryLogic";
import { read } from "../messageReads";
import { libraryRef, splitLibraryRefs } from "../libraryRefLogic";
import { icon } from "./icons";
import { KIND_ICON, libraryItem, openLibraryItem } from "./libraryView";

export function libraryPill(project: string, id: string): HTMLElement {
  const item = read(() => libraryItem(project, id));
  if (item === null) {
    const gone = h("span", { class: "chip lib-pill gone" }, icon(Library, 13), "Not in this Library");
    gone.title = `${libraryRef(id)} isn't in this Library: it was removed, or belongs to another project.`;
    gone.dataset.libraryItem = id;
    return gone;
  }
  // Not read yet, or the list couldn't be read: the Library page says which, and offers Try again.
  const known = typeof item === "string" ? null : item;
  const label = known ? known.title : "Library item";
  const pill = button([icon(known ? KIND_ICON(known) : Library, 13), h("span", { class: "lib-pill-title" }, label)], () => openLibraryItem(project, id), "chip lib-pill");
  pill.dataset.libraryItem = id;
  pill.setAttribute("aria-label", `Open ${label} in the Library`);
  pill.title = known ? `${known.title}\n${kindWord(known)}. Open in the Library.` : "Open in the Library.";
  // Inside a message bubble or a memory row, the click opens the item and nothing else.
  pill.addEventListener("pointerdown", (e) => e.stopPropagation());
  pill.addEventListener("click", (e) => e.stopPropagation());
  return pill;
}

/** `text` with each reference shown by its item's title, for places a pill can't go (inside a
 *  button); the pills that open the items sit next to it. */
export function libraryTitles(project: string, text: string): (HTMLElement | string)[] {
  return splitLibraryRefs(text).map((r) => {
    if (!r.item) return r.text;
    const item = libraryItem(project, r.item);
    return h("span", { class: "lib-ref", "data-library-item": r.item }, item === null ? "Not in this Library" : typeof item === "string" ? "Library item" : item.title);
  });
}

/** `text` with each reference as a pill that opens its item. */
export function libraryRuns(project: string, text: string): (HTMLElement | string)[] {
  return splitLibraryRefs(text).map((r) => (r.item ? libraryPill(project, r.item) : r.text));
}
