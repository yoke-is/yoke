// A host's thread reaches the window with each image as a reference
// (`yoke-image:<thread>.<at>.<n>.<length>`), so a long thread loads without the image bytes.
// The window fetches an image's data URL when it shows it, once per reference.

/** The backend's copy of an image; `./app` loads on first use, so drawing a message needs none of it. */
const fromBackend = async (reference: string) => (await import("./app")).call<string>("chat_image", { reference });

const REF = /^yoke-image:([A-Za-z0-9]+)\.\d+\.\d+\.(\d+)$/;
const LINE = /^([ \t]*!\[[^\]\n]*\]\()(yoke-image:[A-Za-z0-9]+\.\d+\.\d+\.\d+)(\)[ \t\r]*)$/gm;

export type FetchImage = (reference: string) => Promise<string>;

const fetched = new Map<string, Promise<string>>();
const loaded = new Map<string, string>();

/** The thread and data URL length a reference names, or null for any other src. */
export function imageRef(src: string): { thread: string; length: number } | null {
  const m = REF.exec(src);
  return m ? { thread: m[1], length: Number(m[2]) } : null;
}

/** The data URL behind `reference`, fetched the first time it's asked for. A failed fetch is
 *  forgotten, so the next time the image shows it tries again. */
export function imageData(reference: string, fetch: FetchImage = fromBackend): Promise<string> {
  let data = fetched.get(reference);
  if (!data) {
    data = fetch(reference);
    fetched.set(reference, data);
    data.then((d) => loaded.set(reference, d), () => fetched.delete(reference));
  }
  return data;
}

/** The data URL behind `reference` if it has already arrived, so a redraw shows it at once. */
export function loadedImage(reference: string): string | undefined {
  return loaded.get(reference);
}

/** `text` with thread `thread`'s image references back in place as their data URLs, for text
 *  that leaves the window (sending a message again). */
export async function inlineImages(thread: string, text: string, fetch?: FetchImage): Promise<string> {
  const refs = [...text.matchAll(LINE)].map((m) => m[2]).filter((r) => imageRef(r)?.thread === thread);
  if (!refs.length) return text;
  const data = new Map(await Promise.all(refs.map(async (r) => [r, await imageData(r, fetch)] as const)));
  return text.replace(LINE, (whole, open: string, ref: string, close: string) => (data.has(ref) ? `${open}${data.get(ref)}${close}` : whole));
}

/** Forget every fetched image (tests). */
export function forgetImages() {
  fetched.clear();
  loaded.clear();
}
