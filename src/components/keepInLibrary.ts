// Keeping an attachment or message saves a copy in the project's
// Library, so a good file or answer stays findable after the chat moves on.
import { Library } from "lucide";
import { call, render } from "../app";
import { blobToBase64 } from "../base64";
import { withImages } from "../chatImages";
import { libraryRights, replyTitle, type LibraryItem } from "../libraryLogic";
import { plainWords } from "../logic";
import { iconButton } from "./icons";
import { keptInLibrary } from "./libraryView";
import { toast } from "./toast";
import { joinedIn, roleIn } from "../role";
import { browserGuest } from "../platform";

/** What's being kept right now, so a second click doesn't keep a second copy. */
const keeping = new Set<string>();

async function keep(key: string, project: string, what: string, add: () => Promise<LibraryItem | null>) {
  if (keeping.has(key)) return;
  keeping.add(key);
  try {
    const item = await add();
    if (!item) return;
    keptInLibrary(project, item);
    toast(`Kept ${item.title} in the Library.`);
    render();
  } catch (e) {
    toast(`Couldn't keep ${what} in the Library: ${plainWords(call, e, { from: "Yoke", failed: "something went wrong." })}`);
  } finally {
    keeping.delete(key);
  }
}

/** For a file the host's side attached to message `msg`: the core checks the message lists it. */
export function keepAttachmentButton(project: string, msg: string, path: string, name: string): HTMLButtonElement {
  return iconButton(Library, `Keep ${name} in the Library`, () => void keep(`${project}\n${msg}\n${path}`, project, name, () => call<LibraryItem>("library_add_attachment", { id: project, msg, path })), "attach-action lib-keep");
}

/** The longest name a snapshot takes: with ".png" it fits the Library's title (`TITLE` in library.rs). */
const SNAPSHOT_NAME = 190;

/** Keep a picture of a sketch named `name`. Its media type says it is a sketch, which the Library
 *  labels it with; a host whose Yoke doesn't know that keeps the picture without the label.
 *  `channel` is the one it was drawn in (null when nobody knows) and `message` the chat row it
 *  started from: the core refuses what not everyone in the project may see (`add_here` in library.rs). */
export function keepSketchSnapshot(project: string, name: string, png: () => Promise<Blob>, channel: string | null, message?: string) {
  const title = `${[...name].slice(0, SNAPSHOT_NAME).join("")}.png`;
  void keep(`${project}\nsketch`, project, title, async () => call<LibraryItem>("library_add", { id: project, item: { kind: "file", title, mime: "image/png; yoke=sketch", data: await blobToBase64(await png()) }, drawn: { channel }, ...(message ? { message } : {}) }));
}

/** Keep the picture of the sketch `sketch`, just attached, before its message is sent. The core
 *  takes each sketch once, so sending it adds no second copy; if this fails, sending tries again. */
export function keepAttachedSketch(project: string, sketch: string, name: string) {
  void keep(`${project}\nsketch\n${sketch}`, project, name, () => call<LibraryItem | null>("library_add_sketch", { id: project, sketch, title: name }));
}

/** A desktop message menu can save text when the person's role allows it. */
export function keepMessageAction(project: string, message: string, text: () => string, fallbackTitle?: string): (() => void) | null {
  if (browserGuest || !libraryRights(roleIn(project), joinedIn(project)?.access).add) return null;
  return () => {
    const words = text();
    const title = replyTitle(words, fallbackTitle);
    void keep(`${project}\n${message}`, project, title, async () => call<LibraryItem>("library_add", { id: project, item: { kind: "text", title, text: await withImages(project, words) }, message }));
  };
}
