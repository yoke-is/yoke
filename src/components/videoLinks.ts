// The screen videos shared from a project, in Share this Project: how each stands, and Manage,
// which opens its Share dialog to copy its link, change who can open it or revoke it.
import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { openVideoShare, uploadText, VIDEO_LINKS_CHANGED, type VideoLink } from "./videoShare";

/** How often the list is read again while a video in it uploads. */
export const LIST_POLL_MS = 5000;

const lists = new Map<string, VideoLink[]>();
/** Projects whose list couldn't be read; the next open of Share asks again. */
const unread = new Set<string>();
const reading = new Set<string>();
/** Projects to read again after the read under way, which may have missed a change, and whether
 *  to ask the server then too. */
const again = new Map<string, boolean>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

async function read(id: string, check = false) {
  if (reading.has(id)) return void again.set(id, check || !!again.get(id));
  clearTimeout(timers.get(id));
  timers.delete(id);
  reading.add(id);
  try {
    // Never left unread after an answer: drawing reads again until there is a list.
    lists.set(id, (await call<VideoLink[] | null>("video_links", { id, ...(check ? { check } : {}) })) ?? []);
  } catch {
    // A list already on screen stays.
    if (!lists.has(id)) unread.add(id);
  } finally {
    reading.delete(id);
  }
  render();
  const next = again.get(id);
  if (again.delete(id)) void read(id, next);
}

const changed = (e: Event) => void read((e as CustomEvent<string>).detail);

/** Share this Project opened on `id`: read its list again, then again once the server has said which
 *  links still open. */
export function openedVideoLinks(id: string): void {
  unread.delete(id);
  void read(id);
  void read(id, true);
}

/** How a shared video stands, in a few words. */
export function videoState(l: VideoLink): string {
  if (l.status === "uploading") return l.problem ? "Waiting to upload" : uploadText(l);
  if (l.status === "failed") return "Not shared";
  if (l.status === "revoking" || l.unconfirmed) return "Unconfirmed";
  return l.visibility === "anyone" ? "Anyone with the link" : "Project members";
}

/** Rows for the project's shared videos; null when there are none. */
export function videoLinkRows(p: Project): HTMLElement[] | null {
  // Adding the same listener again changes nothing.
  window.addEventListener(VIDEO_LINKS_CHANGED, changed);
  const list = lists.get(p.id);
  if (!list) {
    if (!unread.has(p.id) && !reading.has(p.id)) void read(p.id);
  } else if (list.some((l) => l.status === "uploading") && !timers.has(p.id) && !reading.has(p.id)) {
    // Read only while drawn: each read draws again, which sets the next.
    timers.set(p.id, setTimeout(() => void read(p.id), LIST_POLL_MS));
  }
  if (!list?.length) return null;
  return list.map((l) =>
    h("div", { class: "share-person" },
      h("span", { class: "share-person-name" }, l.title),
      h("span", { class: "share-person-role" }, videoState(l)),
      withContext(button("Manage", () => openVideoShare(p.id, l.path), "link"), controlContext(`Manage the link to the video ${l.title}`, p))));
}

/** Forget what was read (tests). */
export function forgetVideoLinks() {
  for (const t of timers.values()) clearTimeout(t);
  for (const m of [lists, unread, reading, again, timers]) m.clear();
}
