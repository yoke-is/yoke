// Keeping an attachment or message saves a copy in the project's
// Library, so a good file or answer stays findable after the chat moves on.
import { Library } from "lucide";
import { call, render, state } from "../app";
import { libraryRights, replyTitle, type LibraryItem } from "../libraryLogic";
import { plainWords } from "../logic";
import { iconButton } from "./icons";
import { keptInLibrary } from "./libraryView";
import { toast } from "./toast";
import { roleIn } from "../role";
import { browserGuest } from "../platform";

/** What's being kept right now, so a second click doesn't keep a second copy. */
const keeping = new Set<string>();

async function keep(key: string, project: string, what: string, add: () => Promise<LibraryItem>) {
  if (keeping.has(key)) return;
  keeping.add(key);
  try {
    const item = await add();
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

/** A desktop message menu can save text when the person's role allows it. */
export function keepMessageAction(project: string, message: string, text: () => string, fallbackTitle?: string): (() => void) | null {
  if (browserGuest || !libraryRights(roleIn(project), state.joined?.access).add) return null;
  return () => {
    const words = text();
    const title = replyTitle(words, fallbackTitle);
    void keep(`${project}\n${message}`, project, title, () => call<LibraryItem>("library_add", { id: project, item: { kind: "text", title, text: words } }));
  };
}
