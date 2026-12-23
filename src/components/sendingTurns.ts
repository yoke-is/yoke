import { sentAttachments } from "../attachLogic";
import { chat, stillSending } from "../chat";
import { h } from "../dom";
import { HOST_ONLY, hostOnlyIds } from "../imessageLogic";
import type { Project } from "../logic";
import { sentAttachmentStrip } from "./attachmentTile";
import { currentChannel } from "./channelsPanel";
import { quotedContext } from "./chatReply";
import { knownMentions, sentWords, showInChat, time } from "./chatView";

/** The host's messages on their way to an agent, placed as the thread's own copy will be, so
 *  nothing moves when it takes over. */
export function sendingTurns(p: Project, here: (context: string | undefined) => boolean = () => true): HTMLElement[] {
  const channel = currentChannel(p.id);
  return stillSending(p).filter((m) => m.channel === channel && here(m.context)).flatMap((m) => {
    const files = sentAttachments(m.text);
    // Naming one of the lines only the host sees makes it one too, once the thread has it.
    const said = `${m.text}\n${m.context ?? ""}`;
    const only: Record<string, string> = [...hostOnlyIds(chat.threads.get(p.id) ?? [])].some((id) => said.includes(id)) ? { [HOST_ONLY]: "" } : {};
    return [
      h(
        "div",
        { class: "msg me pending", ...only },
        h("div", { class: "who mine" }, h("b", {}, "You"), h("span", {}, time(m.at))),
        m.context
          ? quotedContext(m.context, { project: p.id, events: () => chat.threads.get(p.id) ?? [], show: (k) => showInChat(p.id, k), choose: () => {} })
          : null,
        h(
          "div",
          { class: "bubble" },
          ...sentWords(p, files ? files.body : m.text, knownMentions(p, "host"), `${p.id}:${m.id}`),
          files ? sentAttachmentStrip(files.files, p.id, true, m.id) : null,
        ),
      ),
      h("div", { class: "working", role: "status" }, h("span", { class: "dots" }, h("i", {}), h("i", {}), h("i", {})), h("span", {}, "Sending…")),
    ];
  });
}
