// The Library icon on an attachment and on an agent's reply: keeps a copy in the project's
// Library, so a good file or answer stays findable after the chat moves on.
import { Library } from "lucide";
import { call, render, state } from "../app";
import { libraryRights, replyTitle, type LibraryItem } from "../libraryLogic";
import type { UiError } from "../logic";
import { iconButton } from "./icons";
import { keptInLibrary } from "./libraryView";
import { toast } from "./toast";
import { roleIn } from "../role";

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
    toast(`Couldn't keep ${what} in the Library: ${(e as Partial<UiError>)?.message ?? "something went wrong."}`);
  } finally {
    keeping.delete(key);
  }
}

/** For a file the host's side attached to message `msg`: the core checks the message lists it. */
export function keepAttachmentButton(project: string, msg: string, path: string, name: string): HTMLButtonElement {
  return iconButton(Library, `Keep ${name} in the Library`, () => void keep(`${project}\n${msg}\n${path}`, project, name, () => call<LibraryItem>("library_add_attachment", { id: project, msg, path })), "attach-action lib-keep");
}

/** For an agent's reply, beside Copy; none for someone who can't add to the Library. */
export function keepReplyButton(project: string, reply: string, text: () => string): HTMLButtonElement | null {
  if (!libraryRights(roleIn(project), state.joined?.access).add) return null;
  return iconButton(Library, "Keep in the Library", () => {
    const words = text();
    const title = replyTitle(words);
    void keep(`${project}\n${reply}`, project, title, () => call<LibraryItem>("library_add", { id: project, item: { kind: "text", title, text: words } }));
  }, "lib-keep reply-keep");
}
