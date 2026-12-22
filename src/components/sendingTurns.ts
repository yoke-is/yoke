import { chat, stillSending } from "../chat";
import { h } from "../dom";
import type { Project } from "../logic";
import { currentChannel } from "./channelsPanel";
import { quotedContext } from "./chatReply";
import { showInChat, time } from "./chatView";

/** The host's messages on their way to an agent, placed as the thread's own copy will be, so
 *  nothing moves when it takes over. */
export function sendingTurns(p: Project): HTMLElement[] {
  const channel = currentChannel(p.id);
  return stillSending(p).filter((m) => m.channel === channel).flatMap((m) => [
    h(
      "div",
      { class: "msg me pending" },
      h("div", { class: "who mine" }, h("b", {}, "You"), h("span", {}, time(m.at))),
      m.context
        ? quotedContext(m.context, { project: p.id, events: () => chat.threads.get(p.id) ?? [], show: (k) => showInChat(p.id, k), choose: () => {} })
        : null,
      h("div", { class: "bubble" }, m.text),
    ),
    h("div", { class: "working", role: "status" }, h("span", { class: "dots" }, h("i", {}), h("i", {}), h("i", {})), h("span", {}, "Sending…")),
  ]);
}
