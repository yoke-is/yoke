// What an Inbox item is, as a small icon at the start of its row: a chat message, an epic or a task.

import { Layers, MessageSquare, SquareCheck } from "lucide";
import { chat } from "../chat";
import { h } from "../dom";
import { icon } from "./icons";

export type InboxKind = "chat" | "epic" | "task";

const SHAPE = { chat: MessageSquare, epic: Layers, task: SquareCheck } as const;
const NAME: Record<InboxKind, string> = { chat: "Chat", epic: "Epic", task: "Task" };

/** A bead's kind, as its project's Board read it: an epic only once the Board marked it one, so an
 *  epic not read yet shows as a task. Today's sources (task news, the needs-you list and Hands)
 *  each leave epics out, so that doesn't arise. */
export function beadKind(project: string, id: string): "epic" | "task" {
  return chat.beadMarks.get(project)?.get(id)?.epic ? "epic" : "task";
}

/** The kind's icon, named for screen readers. */
export function inboxKindIcon(kind: InboxKind): HTMLElement {
  // No tooltip of its own: hovering it shows its row's.
  return h("span", { class: `inbox-kind inbox-kind-${kind}`, role: "img", "aria-label": NAME[kind] }, icon(SHAPE[kind], 14));
}
