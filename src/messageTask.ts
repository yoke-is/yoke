// A chat message as a new task: its first line is the title, and the task quotes and links it.
import { replyTitle } from "./libraryLogic";

export interface MessageTask {
  title: string;
  /** The task's description. */
  words: string;
  /** The chat row it came from: a message's id, or its reply's `id#n`. */
  message: string;
}

/** The task that `text`, said by `who` in row `key`, makes. */
export function messageTask(key: string, who: string, text: string): MessageTask {
  const quote = text.trim().split(/\r\n?|\n/).map((l) => (l ? `> ${l}` : ">")).join("\n");
  // The card turns the id into a pill that shows the message in the chat.
  return { title: replyTitle(text, `Message from ${who}`), words: `From ${who}, msg-${key.split("#")[0]}\n\n${quote}`, message: key };
}
