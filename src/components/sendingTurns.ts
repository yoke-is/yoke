import { sentAttachments, type SentFile } from "../attachLogic";
import { chat, stillSending } from "../chat";
import { h } from "../dom";
import { sendingHostOnly } from "../imessageLogic";
import type { Project } from "../logic";
import { sentAttachmentStrip } from "./attachmentTile";
import { currentChannel } from "./channelsPanel";
import { quotedContext } from "./chatReply";
import { ownSpeaker } from "./messageFace";
import { attachedButtons, messagePictures, pictureTools } from "./pictureActions";
import { viewerIn } from "../role";
import { knownMentions, sentWords, showInChat, time } from "./chatView";

/** The words, pictures and files of a message on its way, drawn as the thread's own copy will be.
 *  `role` is who the viewer is in `p`: only the host's own files can be shown in Finder. */
export function sendingBubble(p: Project, m: { id: string; text: string }, role: "host" | "guest"): HTMLElement {
  const files = sentAttachments(m.text);
  const body = files ? files.body : m.text;
  const attached = attachedButtons(p.id, m.id, files?.files ?? [], messagePictures(body, files?.files));
  // Until the thread has the message, only the smaller picture inside it could be saved, not the
  // attached file: Copy alone, and Download comes with the thread's copy.
  const buttons = (f: SentFile) => (f.path ? attached(f).slice(0, 1) : attached(f));
  return h(
    "div",
    { class: "bubble" },
    ...sentWords(p, body, knownMentions(p, role), `${p.id}:${m.id}`, pictureTools(p.id, m.id)),
    files ? sentAttachmentStrip(files.files, p.id, role === "host", m.id, buttons) : null,
  );
}

/** The host's messages on their way to an agent, placed as the thread's own copy will be, so
 *  nothing moves when it takes over. `plain`: whether what one answers shows without its quote. */
export function sendingTurns(p: Project, here: (context: string | undefined) => boolean = () => true, plain: (context: string | undefined) => boolean = () => false): HTMLElement[] {
  const channel = currentChannel(p.id);
  return stillSending(p).filter((m) => m.channel === channel && here(m.context)).flatMap((m) => [
    h(
      "div",
      { class: "msg spoken me pending", ...sendingHostOnly(chat.threads.get(p.id), m) },
      h("div", { class: "who mine" }, ...ownSpeaker(viewerIn(p.id), p, `own ${m.id}`), h("span", { class: "who-at" }, time(m.at))),
      m.context && !plain(m.context)
        ? quotedContext(m.context, { project: p.id, events: () => chat.threads.get(p.id) ?? [], show: (k) => showInChat(p.id, k), choose: () => {} })
        : null,
      sendingBubble(p, m, "host"),
    ),
    h("div", { class: "working", role: "status" }, h("span", { class: "dots" }, h("i", {}), h("i", {}), h("i", {})), h("span", {}, "Sending…")),
  ]);
}
