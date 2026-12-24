// Sends a dragged selection, its picture and the details of what it covers, to an agent the person
// picks. Unlike a question asked in the Ask window, it shows in the chat, and so does the answer.

import { state } from "../app";
import { agentTone, conciergeName, displayName, kindOf } from "../agentLogic";
import { agents } from "../agents";
import { chat, sendToAgent } from "../chat";
import { viewing } from "../components/attachments";
import { channelOfMessage, currentChannel, limitedChannel } from "../components/channelsPanel";
import type { SendChoice, SendTo } from "../components/sendPanel";
import type { AgentState, Project } from "../logic";
import { newMessageId } from "../messageIdLogic";
import { isGuestIn } from "../role";
import { SEND_FAILED } from "../voice/backend";
import { GENERAL } from "../channelsLogic";
import { attachQuestionImage } from "./questionImage";

/** What goes when the person adds no words of their own. */
export const NO_WORDS = "Look at this part of Yoke.";

function nowOf(a: AgentState): SendChoice["now"] {
  const tone = agentTone(a);
  if (a.paused || tone === "blocked" || tone === "problem") return "not taking work";
  return tone === "ok" ? "working" : undefined;
}

/** The agents of `p` a selection drawn in `channel` can go to, then its Concierge; a channel that
 *  holds only some agents offers those alone. */
export function sendChoices(p: Project, channel: string | false): SendChoice[] {
  const status = state.status.get(p.id);
  const roster: AgentState[] = status && typeof status === "object" && "agents" in status ? status.agents : [];
  const only = channel ? limitedChannel(p.id, channel) : null;
  const choice = (a: AgentState, label: string, cook?: string): SendChoice =>
    ({ cook, label, kind: kindOf(a.backend)?.label, now: nowOf(a) });
  const cooks = roster.filter((a) => a.role !== "sous" && (!only || only.agents.includes(a.name)))
    .map((a) => choice(a, displayName(a.name, agents.aliases[p.id]), a.name));
  const lead = only ? [] : roster.filter((a) => a.role === "sous").map((a) => choice(a, conciergeName(p)));
  return [...cooks, ...lead];
}

/** Where a selection showing the messages `said` goes: their own channel, or with none the chat's on
 *  screen, else General; or why it can go nowhere, since others could read it there. */
async function channelUnder(p: Project, said: string[]): Promise<{ channel: string | false; refused?: string }> {
  const here = state.view === "chat" && state.mode.kind === "view" ? currentChannel(p.id) : false;
  const found = new Set(await Promise.all(said.map((s) => {
    const [project, key] = s.split(" ");
    return s === "here" ? here || GENERAL : key && project === p.id ? channelOfMessage(p.id, key) : null;
  })));
  if (found.has(null)) return { channel: false, refused: "it shows a message from outside this project’s channels, or one whose channel Yoke can’t tell. Select a part without it." };
  if (found.size > 1) return { channel: false, refused: "it shows messages from more than one channel. Select messages from one channel." };
  return { channel: [...found][0] ?? here };
}

/** Sends from the viewer's panel, or undefined when the person can write to no agent here. `block`
 *  describes the selection and `said` names the messages it shows, whose channel it stays in. */
export async function selectionSender(p: Project, name: string, block: string, said: string[]): Promise<SendTo | undefined> {
  const { channel, refused } = await channelUnder(p, said);
  const choices = () => sendChoices(p, channel);
  if (viewing(p.id) || !choices().length) return undefined;
  // Pressed again after a failure, the same message keeps its id, so it can't arrive twice.
  let tried: { key: string; id: string; text: string } | null = null;
  return {
    choices,
    placeholder: NO_WORDS,
    async send(to, words, picture) {
      if (refused) throw { kind: "send", message: refused };
      const said = `${to.cook ? `@${to.cook} ` : ""}${words.trim() || NO_WORDS}`;
      const key = JSON.stringify([said, picture]);
      if (tried?.key !== key) tried = { key, id: newMessageId(), text: await attachQuestionImage(p, said, name, picture) };
      if (!(await sendToAgent(p, to.cook, tried.text, block, channel, tried.id))) {
        const message = chat.sendError.get(p.id) ?? SEND_FAILED;
        // Said in the viewer, so the chat needn't as well.
        chat.sendError.delete(p.id);
        throw { kind: "send", message };
      }
      tried = null;
      if (isGuestIn(p.id)) return `Queued for ${to.label}. The chat shows when it gets there.`;
      const waits = to.now === "working" ? ", which is working: it waits its turn" : to.now ? ", which isn’t taking work now: it waits until that clears" : "";
      return `Queued for ${to.label}${waits}. The answer comes in the chat.`;
    },
  };
}
