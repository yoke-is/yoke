// A host's thread reaches the window with each image as a reference
// (`yoke-image:<thread>.<at>.<n>.<length>[.<width>.<height>]`), so a long thread loads without
// the image bytes.
// The window fetches an image's data URL when it shows it, once per reference.

/** The backend's copy of an image in project `id`'s thread; `./app` loads on first use, so drawing a message needs none of it. */
const fromBackend = async (id: string, reference: string) => (await import("./app")).call<string>("chat_image", { id, reference });

const REF = /^yoke-image:([A-Za-z0-9]+)\.\d+\.\d+\.(\d+)(?:\.(\d+)\.(\d+))?$/;
const LINE = /^([ \t]*!\[[^\]\n]*\]\()(yoke-image:[A-Za-z0-9]+\.\d+\.\d+\.\d+(?:\.\d+\.\d+)?)(\)[ \t\r]*)$/gm;

export type FetchImage = (reference: string) => Promise<string>;

const fetched = new Map<string, Promise<string>>();
const loaded = new Map<string, string>();

/** The thread, data URL length and (when its header gave one) image size a reference names,
 *  or null for any other src. */
export function imageRef(src: string): { thread: string; length: number; size?: { width: number; height: number } } | null {
  const m = REF.exec(src);
  if (!m) return null;
  return m[3] ? { thread: m[1], length: Number(m[2]), size: { width: Number(m[3]), height: Number(m[4]) } } : { thread: m[1], length: Number(m[2]) };
}

/** The data URL behind `reference` in project `project`'s thread, fetched the first time it's
 *  asked for. A failed fetch is forgotten, so the next time the image shows it tries again. A
 *  reference to another thread is refused: a message can name any thread on this Mac. */
export function imageData(reference: string, project: string | null, fetch: FetchImage = (r) => fromBackend(project ?? "", r)): Promise<string> {
  if (!project || imageRef(reference)?.thread !== project) return Promise.reject(new Error("That image isn't in this project."));
  let data = fetched.get(reference);
  if (!data) {
    data = fetch(reference);
    fetched.set(reference, data);
    data.then((d) => loaded.set(reference, d), () => fetched.delete(reference));
  }
  return data;
}

/** The data URL behind `reference` in project `project`'s thread if it has already arrived, so a redraw shows it at once. */
export function loadedImage(reference: string, project: string | null): string | undefined {
  return project && imageRef(reference)?.thread === project ? loaded.get(reference) : undefined;
}

/** `text` with thread `thread`'s image references back in place as their data URLs, for text
 *  that leaves the window (sending a message again). */
export async function inlineImages(thread: string, text: string, fetch?: FetchImage): Promise<string> {
  const refs = [...text.matchAll(LINE)].map((m) => m[2]).filter((r) => imageRef(r)?.thread === thread);
  if (!refs.length) return text;
  const data = new Map(await Promise.all(refs.map(async (r) => [r, await imageData(r, thread, fetch)] as const)));
  return text.replace(LINE, (whole, open: string, ref: string, close: string) => (data.has(ref) ? `${open}${data.get(ref)}${close}` : whole));
}

/** `text` as it leaves the window (copied, or drafted in another app) with thread `thread`'s
 *  images in place: the text itself when it has none, so most copies stay synchronous. */
export function withImages(thread: string, text: string, fetch?: FetchImage): string | Promise<string> {
  return [...text.matchAll(LINE)].some((m) => imageRef(m[2])?.thread === thread) ? inlineImages(thread, text, fetch) : text;
}

const unshowable = new Set<string>();

/** Remember that `src` didn't decode as a picture, so its next draw shows it can't be shown at once. */
export function markUnshowable(src: string) {
  unshowable.add(src);
}

/** Whether `src` is known not to show in project `project`'s thread: its bytes didn't decode, or it
 *  names another thread, whose images this one can't fetch. */
export function isUnshowable(src: string, project: string | null): boolean {
  const ref = imageRef(src);
  return unshowable.has(src) || (!!ref && ref.thread !== project);
}

/** Forget every fetched image (tests). */
export function forgetImages() {
  fetched.clear();
  loaded.clear();
  unshowable.clear();
}
