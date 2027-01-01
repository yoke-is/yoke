// A message a task links: its description, comments, activity or discussion.
import { select, state } from "../app";
import { chat } from "../chat";
import type { Project } from "../logic";
import { openAgentChatLog } from "./agentChatLogPanel";
import { clearChatTask } from "./chatTaskPanel";
import { chatTurns, showInChat } from "./chatView";
import { toast } from "./toast";

/** Leave the task for the thread of a message it links. One that can't be shown says why, and the task stays.
 *  `leave` is called first when it can be shown, for a task open over a page outside its project. */
export function showTaskMessage(p: Project, key: string, leave?: () => void) {
  const id = key.split("#")[0];
  const events = chat.threads.get(p.id);
  // Agents' lines to each other are in their own log.
  if (events?.some((e) => e.type === "agent_chat" && e.id === id)) {
    leave?.();
    return openAgentChatLog(p.id);
  }
  const missing = () => toast("That message isn't in this chat, or it's in a channel you can't see.");
  if (events && !chatTurns(p).some((t) => t.id === id)) {
    if (events.some((e) => e.type === "cancelled" && e.deleted && e.id === id)) toast("That message was deleted.");
    else missing();
    return;
  }
  leave?.();
  // The task can be open over the chat it links to, or over another project's.
  clearChatTask();
  if (state.selected !== p.id) select(p.id);
  // The task drew `key` from the chat as it is now, so its place is its answer's own.
  showInChat(p.id, key, missing, true, true, false);
}
