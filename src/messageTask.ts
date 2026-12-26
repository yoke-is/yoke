// A chat message as a new task: its first line is the title, and the task quotes and links it.
import { replyTitle } from "./libraryLogic";
import { isUnconfirmed, plainWords } from "./logic";

export interface MessageTask {
  title: string;
  /** The task's description. */
  words: string;
  /** The chat row it came from: a message's id, or its reply's `id#n`. */
  message: string;
}

/** The task that `text`, said by `who` in row `key`, makes. */
export function messageTask(key: string, who: string, text: string): MessageTask {
  // A picture goes by its caption: a card can't show one, and it is a local reference or its bytes.
  const said = text.replace(/!\[([^\]\r\n]*)\]\((?:data:image\/|yoke-image:)[^)\s]*\)/gi, (_, caption: string) => `[Image: ${caption || "image"}]`).trim();
  const quote = said.split(/\r\n?|\n/).map((l) => (l ? `> ${l}` : ">")).join("\n");
  // The card turns the key into a pill that shows the message, or that reply, in the chat.
  return { title: replyTitle(said, `Message from ${who}`), words: `From ${who}, msg-${key}\n\n${quote}`, message: key };
}

/** What to say when adding a task failed with `e`: one that may have been added isn't called a failure. */
export const notAdded = (call: Parameters<typeof plainWords>[0], e: unknown): string =>
  isUnconfirmed(e)
    ? "Yoke can't tell whether the task was added. Look in Backlog before you try again."
    : `Couldn't add the task: ${plainWords(call, e, { from: "Yoke", failed: "something went wrong." })}`;
