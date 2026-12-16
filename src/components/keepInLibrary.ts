// The Library icon on an attachment and on an agent's reply: keeps a copy in the project's
// Library, so a good file or answer stays findable after the chat moves on.
import { Library } from "lucide";
import { call, state } from "../app";
import { libraryRights, replyTitle, type LibraryItem } from "../libraryLogic";
import type { UiError } from "../logic";
import { iconButton } from "./icons";
import { keptInLibrary } from "./libraryView";
import { toast } from "./toast";

async function keep(project: string, what: string, add: () => Promise<LibraryItem>) {
  try {
    const item = await add();
    keptInLibrary(project, item);
    toast(`Kept ${item.title} in the Library.`);
  } catch (e) {
    toast(`Couldn't keep ${what} in the Library: ${(e as Partial<UiError>)?.message ?? "something went wrong."}`);
  }
}

/** For a file the host's side attached to message `msg`: the core checks the message lists it. */
export function keepAttachmentButton(project: string, msg: string, path: string, name: string): HTMLButtonElement {
  return iconButton(Library, `Keep ${name} in the Library`, () => void keep(project, name, () => call<LibraryItem>("library_add_attachment", { id: project, msg, path })), "attach-action lib-keep");
}

/** For an agent's reply, beside Copy; none for someone who can't add to the Library. */
export function keepReplyButton(project: string, text: () => string): HTMLButtonElement | null {
  if (!libraryRights(state.role, state.joined?.access).add) return null;
  return iconButton(Library, "Keep in the Library", () => {
    const words = text();
    const title = replyTitle(words);
    void keep(project, title, () => call<LibraryItem>("library_add", { id: project, item: { kind: "text", title, text: words } }));
  }, "lib-keep reply-keep");
}
