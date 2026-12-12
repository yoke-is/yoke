// Add agent's "Start a chat with an agent": the words, without DOM.
import type { PlowChat } from "./addAgent";

/** The first message Yoke's Plow agent sends to start the chat. */
export const START_TEXT = "Hi! This chat connects you to Yoke. Requests for you will come here.";

/** What `start_plow_chat` returns. */
export interface Started {
  chat: PlowChat;
  created: boolean;
}

/** The alias the new chat was saved under, or the one it already had. */
export interface Added {
  alias: string;
  existing: boolean;
}

/** One line under the form saying what starting the chat came to. */
export function startedNote(handle: string, s: Started, added: Added | null): string {
  if (!added) return `Plow texted ${handle}, but Plow doesn't know it as an agent, so Yoke didn't add it. A chat with a person is under Advanced.`;
  return added.existing ? `${s.chat.name} is already added as @${added.alias}.` : `Added @${added.alias}. Type @${added.alias} in any chat to talk to ${s.chat.name}.`;
}
