// The Plow chats added in Add agents, at the foot of the agent panel: each one by the @name
// that reaches it, so a chat just added shows where the person can see it.
import { chat } from "../chat";
import { h } from "../dom";
import type { Project } from "../logic";
import { isGuestIn } from "../role";
import { agentTypeIcon } from "./agentTypeIcon";

/** Null for a guest (the aliases are the host's) or when no Plow chat is added. */
export function plowChatsGroup(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  const aliases = Object.keys(chat.bots?.aliases ?? {}).sort();
  if (!aliases.length) return null;
  return h(
    "section",
    { class: "plow-group" },
    h("h2", {}, "Plow chats"),
    h("ul", { class: "plow-chats" }, ...aliases.map(row)),
    h("p", { class: "note" }, "Type a name in any chat to message it."),
  );
}

function row(alias: string): HTMLElement {
  const who = h(
    "span",
    { class: "plow-who", title: `@${alias}, a Plow chat. Yoke can't see its status.` },
    agentTypeIcon("plow"),
    h("span", { class: "name" }, `@${alias}`),
  );
  // Not an agent row: Yoke can't see a Plow chat's state, and agent counts leave it out.
  return h("li", { class: "plow-chat" }, who);
}
