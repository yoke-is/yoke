/** Under Yoke's post that what an invited person asked for is out (`shipped_post` in
 *  src-tauri/src/chat.rs): did it work? Works and Not yet each show the reply they make, and Send
 *  sends it in the thread as the person's own message, to an agent, who changes the task. */
import { render } from "../app";
import { projectCooks, sendMessage, chat, threadTurns } from "../chat";
import { channelAgent, GENERAL } from "../channelsLogic";
import { button, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { read } from "../messageReads";
import { decodeReply, encodeReply } from "../replyLogic";
import { sourceAt } from "../replySources";
import { isGuestIn, joinedIn, viewerIn } from "../role";
import { isMine, type Turn } from "../thread";
import { channelsOf, limitedChannel } from "./channelsPanel";

/** What the person is writing under a post, kept across redraws. */
interface Draft {
  works: boolean;
  note: HTMLTextAreaElement;
  sending: boolean;
}
const drafts = new Map<string, Draft>();

/** A post this old asks no more. */
const ASK_FOR_MS = 7 * 24 * 60 * 60_000;
const OURS = /^(?:@\S+ )?(?:It works|Not yet): /;

/** Whether to ask under `t`: the post answers this person's message, they can write here, and no
 *  reply of theirs made here stands. One that was cancelled, or didn't go, asks again. */
function asks(p: Project, t: Turn): boolean {
  const room = isGuestIn(p.id) ? joinedIn(p.id) : undefined;
  if (!t.shipped || !room?.admitted || room.removed || !["owner", "lead", "collaborator"].includes(room.access ?? "")) return false;
  if (Date.now() - t.at > ASK_FOR_MS) return false;
  const viewer = viewerIn(p.id);
  const answer = (x: { text: string; context?: string }) => OURS.test(x.text) && decodeReply(x.context)?.id === t.id;
  const turns = threadTurns(p.id);
  return turns.some((x) => x.id === t.answers && isMine(x, viewer))
    && !turns.some((x) => isMine(x, viewer) && !x.cancelled && !x.notSent && answer(x))
    && !room.outbox.some((x) => x.ack?.status !== "refused" && x.ack?.status !== "failed" && answer(x));
}

const list = (ids: readonly string[]) => ids.length < 2 ? ids.join("") : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;

/** The reply, whole: the task by its id, as the post has only its title, and what is asked for. */
function words(d: Draft, tasks: readonly string[], agent: string | undefined): string {
  const to = agent ? `@${agent} ` : "";
  if (d.works) return `${to}It works: ${list(tasks)}. Please add a note to the task${tasks.length > 1 ? "s" : ""} saying so. Nothing else is needed.`;
  const ask = tasks.length > 1 ? "Please reopen the one this is about, if it is closed" : "Please reopen it if it is closed";
  return `${to}Not yet: ${d.note.value.trim() || "…"}\n\nThis is about ${list(tasks)}. ${ask}, and add this note to it.`;
}

/** The question under posted turn `t`, or null when it isn't this person's to answer. */
export function shippedReply(p: Project, t: Turn): HTMLElement | null {
  if (!t.shipped || !read(() => asks(p, t))) return null;
  const tasks = t.shipped;
  const key = `${p.id}/${t.id}`;
  const focus = (control: string) => `shipped-reply-${control}:${key}`;
  const d = drafts.get(key);
  // So that the message is drawn again when its draft opens, goes or ends.
  read(() => JSON.stringify([drafts.get(key)?.works, drafts.get(key)?.sending]));
  const act = (label: string, f: () => void, next: string, cls = "shipped-answer") => {
    const b = button(label, () => void (drafts.get(key)?.sending || f()), cls);
    // Not `disabled`: that would drop the keyboard's place while the reply goes.
    if (d?.sending) b.setAttribute("aria-disabled", "true");
    return focusKeyed(b, focus(label), focus(next));
  };
  const open = (works: boolean) => () => {
    const note = h("textarea", { class: "shipped-note", rows: "2", maxlength: "4000", "aria-label": "What's still wrong?", placeholder: "What's still wrong?" });
    focusKeyed(note, focus("note"), focus("Not yet"));
    drafts.set(key, { works, note, sending: false });
    render();
    if (!works) note.focus();
  };
  const row = h("div", { class: "shipped-reply", "data-shipped-post": t.id }, h("span", {}, "Did it work?"));
  if (!d) {
    row.append(act("Works", open(true), "Send"), act("Not yet", open(false), "note"));
    return row;
  }
  const channel = channelsOf(p.id).placed[t.id] ?? GENERAL;
  const only = limitedChannel(p.id, channel);
  const agent = only ? channelAgent(only.agents, projectCooks(p))?.name : undefined;
  const shown = h("p", { class: "shipped-reply-words" }, words(d, tasks, agent));
  const send = async () => {
    const ref = sourceAt(chat.threads.get(p.id) ?? [], `${t.id}#0`);
    if (!ref || (!d.works && !d.note.value.trim())) return d.note.focus();
    d.sending = true;
    render();
    // No typed recipient: an agent or person the note names isn't who it goes to.
    const sent = await sendMessage(p, words(d, tasks, agent), encodeReply(ref), false, "", [], channel).catch(() => false);
    d.sending = false;
    if (sent) drafts.delete(key);
    else if (!chat.sendError.has(p.id)) chat.sendError.set(p.id, "Couldn't send your reply. Try again.");
    render();
  };
  const cancel = () => void (drafts.delete(key), render());
  d.note.readOnly = d.sending;
  d.note.oninput = () => shown.replaceChildren(words(d, tasks, agent));
  d.note.onkeydown = (e) => {
    const go = e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.repeat;
    if (e.key !== "Escape" && !go) return;
    e.preventDefault();
    e.stopPropagation();
    if (!d.sending) void (go ? send() : cancel());
  };
  row.append(h("div", { class: "shipped-reply-draft" }, d.works ? null : d.note, h("span", {}, "Your reply:"), shown,
    act("Send", () => void send(), "Works", "btn primary"), act("Cancel", cancel, d.works ? "Works" : "Not yet", "link")));
  return row;
}
