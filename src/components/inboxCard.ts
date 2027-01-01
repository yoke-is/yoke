// The card an Inbox item opens, like a Hands list entry: what is needed from the person, why it waits
// on them, the recommended action, then the one step it needs: Approve when an approval is all that's
// left, else the place the step is done (the chat, a pull request, the Board). Where the item lives is
// always one press away, and Discuss is a link after them. Approve answers in place: a question
// gets "Approved. Go ahead." sent to the agent that asked, a blocked task gets it as a comment on
// the task with the Concierge told, as the Board's Approve does. Discuss opens a conversation with
// the project lead inside the card, kept out of the main chat until the person takes it there.
import { sendKeyHint, sendsNow } from "../sendKey";
import { call, inboxShown, render, select, setMode, setView, state } from "../app";
import { firstLine } from "../attention";
import { used } from "../called";
import { APPROVED, UNBLOCK, beadLabel, commentTicket, unblockPlan, type BeadDetail } from "../boardLogic";
import { cardLines, cardTurns, encodeCardChat, movedKeys, movedMessage, unmovedLines, type CardChat, type CardLine } from "../cardChatLogic";
import { chat, sendMessage, sendToLead, tellConcierge, threadTurns } from "../chat";
import { channelOfMessage, forChosenPeople, showChannel } from "./channelsPanel";
import { GENERAL } from "../channelsLogic";
import { callOwner, isGuestIn } from "../role";
import { sourceAt } from "../replySources";
import { chiefLabel, deliveryDetail, turns } from "../thread";
import { HOST_ONLY, hostOnlyIds, hostOnlyMark, sendingHostOnly } from "../imessageLogic";
import { encodeReply } from "../replyLogic";
import { button, h } from "../dom";
import { withSettingsLinks } from "../settingsLink";
import { askCard, approvalMessage, citedMessages, mergeAsk, mergePrs, stepPlace, taskCard, type InboxCard } from "../inboxCardLogic";
import { isUnconfirmed, kitchenLabel, peopleOnly, type Project, type UiError } from "../logic";
import type { Child } from "../dom";
import type { InboxItem } from "../inboxLogic";
import type { TaskNews } from "../taskNews";
import { readingMarker } from "../readingLogic";
import { chatTurns, showInChat } from "./chatView";
import { closeX } from "./closeX";
import { markdown } from "./markdownView";
import { leaveInboxFor } from "./inboxArrival";
import { messageReferences } from "./messageReference";
import { prPill, prText } from "./prPill";

/** `approved` runs once Approve has recorded the approval, even if the card was closed by then.
 *  `card` is set on a question asked inside another card's conversation: it opens that one. */
export type CardSource =
  | { kind: "ask"; item: InboxItem; discuss: () => void; approved?: () => void; card?: CardChat }
  | { kind: "task"; news: Pick<TaskNews, "project" | "id" | "title">; discuss: () => void; approved?: () => void };

let open: CardSource | null = null;
/** A blocked task's card, read from its project; a string while it couldn't be. */
let task: { detail: BeadDetail; card: InboxCard | null; inChat: boolean } | string | null = null;
/** Each pull request a blocked task's merge approval names, as GitHub confirmed it in the task's own
 *  project: `checking` until read, `unchecked` when it can't be read from this Mac (an invited
 *  person's), `stopped` while everything is, `missing` when GitHub didn't confirm it there. */
type MergeCheck =
  | { status: "checking"; number: number; repo: string | null }
  | { status: "confirmed"; number: number; repo: string; state: string }
  | { status: "unchecked"; number: number; repo: string | null }
  | { status: "stopped"; number: number; repo: string | null }
  | { status: "missing"; number: number; repo: string | null };
/** `many` when it names more than this many: too many to read from GitHub for one card. */
let merge: MergeCheck[] | "many" | null = null;
const MAX_CHECKED = 5;
/** The pull request the step itself names, when `merge` doesn't check it. */
let stepCheck: MergeCheck | null = null;
/** The open card whose approval is being sent; one at a time, whichever card is open meanwhile. */
let posting: number | null = null;
let done = "";
let problem = "";
let shown: HTMLElement | null = null;
let drawn = "";
let opener: HTMLElement | null = null;
/** Each open counts up, so an answer for a card since closed is dropped. */
let opening = 0;
/** Asks approved on their task whose Concierge wasn't told, by project, task and Unblock note: Approve
 *  again only tells it. A task blocked anew has a new note, so its approval is posted again. */
const untold = new Map<string, string>();

const project = (id: string) => state.projects.find((p) => p.id === id);
/** Whether project `id` has no agents, so no Concierge to tell or ask. */
const alone = (id: string) => {
  const p = project(id);
  return !!p && peopleOnly(p, state.status.get(id));
};

/** The card's conversation with the lead, open once Discuss was pressed. */
let talk: { el: HTMLElement; box: HTMLTextAreaElement; drawn: string; sending: boolean; problem: string } | null = null;

const projectOf = (source: CardSource) => (source.kind === "ask" ? source.item.project : source.news.project);

/** Which card a conversation belongs to: the same question or task opens the same one again. */
export function cardKey(source: CardSource): string {
  if (source.kind === "ask" && source.card) return source.card.card;
  return source.kind === "ask" ? `ask:${source.item.project}:${source.item.key}` : `task:${source.news.project}:${source.news.id}`;
}

function cardAbout(source: CardSource): string {
  if (source.kind === "ask" && source.card) return source.card.about;
  return source.kind === "ask"
    ? `${source.item.who} asks: ${firstLine(source.item.text, 400)}`
    : `Blocked task ${beadLabel(source.news.id, false)}: ${source.news.title}`;
}

const cardTitle = (source: CardSource) => (source.kind === "ask" ? (source.card ? source.card.about : `${source.item.who}'s question`) : source.news.title);
const inOtherCard = (source: CardSource) => source.kind === "ask" && !!source.card;

/** Cards whose conversation is on its way to the main chat: closing and reopening one can't post it twice. */
const moving = new Set<string>();

export function openInboxCard(source: CardSource) {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  open = source;
  task = null;
  merge = stepCheck = null;
  talk = null;
  done = problem = "";
  shown = null;
  drawn = "";
  const at = ++opening;
  if (source.kind === "ask" && source.card) startTalk(source);
  if (source.kind === "task") {
    // Its own blockers aren't loaded here; the Unblock note is what says what the person can do.
    void call<BeadDetail>("bead_show", { id: source.news.project, bead: source.news.id })
      .then((detail) => {
        const plan = unblockPlan(detail.bead, new Map([[detail.bead.id, detail.bead]]), detail.comments, true, undefined, alone(source.news.project));
        return { detail, card: taskCard(plan), inChat: !!plan?.inChat };
      })
      .then(
        (read) => {
          if (at !== opening) return;
          task = read;
          const prs = read.card ? mergePrs(read.card) : null;
          if (prs) checkMerge(source.news.project, prs, at);
          const step = read.card ? stepPlace(read.card.needs, () => false) : null;
          if (step?.kind === "pr" && !read.card!.approve && !mergeCheckOf(read.card!, step)) {
            stepCheck = { status: "checking", number: step.number, repo: step.repo };
            void checkPr(source.news.project, step).then((check) => {
              if (at !== opening) return;
              stepCheck = check;
              render();
            });
          }
          render();
        },
        () => {
          if (at !== opening) return;
          task = "This task couldn't be read.";
          render();
        },
      );
  }
  render();
}

/** Ask GitHub, through the task's own project, about each pull request its approval names. */
function checkMerge(projectId: string, prs: { repo: string | null; number: number }[], at: number) {
  if (prs.length > MAX_CHECKED) {
    merge = "many";
    return;
  }
  merge = prs.map((pr) => ({ status: "checking", number: pr.number, repo: pr.repo }));
  prs.forEach((pr, i) => void checkPr(projectId, pr).then((check) => {
    if (at !== opening || !Array.isArray(merge)) return;
    merge = merge.map((c, j) => (j === i ? check : c));
    render();
  }));
}

function checkPr(projectId: string, pr: { repo: string | null; number: number }): Promise<MergeCheck> {
  return call<{ repo: string; state: string | null }>("pull_request", { id: projectId, repo: pr.repo, number: pr.number }).then(
    (info): MergeCheck => (info?.state ? { status: "confirmed", number: pr.number, repo: info.repo, state: info.state } : { status: "missing", number: pr.number, repo: info?.repo ?? pr.repo }),
    (e): MergeCheck => {
      const kind = (e as UiError | null)?.kind;
      return { status: kind === "host_only" ? "unchecked" : kind === "stopped" ? "stopped" : "missing", number: pr.number, repo: pr.repo };
    },
  );
}

/** The merge check that reads `step`: the one the words name the same way. GitHub's answer gives the
 *  full repository, and another one's pull request can have the same number. */
function mergeCheckOf(card: InboxCard, step: { repo: string | null; number: number }): MergeCheck | undefined {
  const named = mergePrs(card)?.findIndex((pr) => pr.number === step.number && pr.repo?.toLowerCase() === step.repo?.toLowerCase()) ?? -1;
  return Array.isArray(merge) ? merge[named] : undefined;
}

/** Whether a pull request can be opened from here: an invited person's Yoke can't ask GitHub which
 *  repository a bare number is in. */
const reachable = (projectId: string, pr: { repo: string | null }) => !!pr.repo?.includes("/") || !isGuestIn(projectId);

/** A pull request GitHub gave no state for, as a link where it can be opened. */
function namedPr(pr: { repo: string | null; number: number }, projectId: string | null): Child {
  const name = pr.repo ? `${pr.repo} #${pr.number}` : `#${pr.number}`;
  return projectId && reachable(projectId, pr) ? button(name, () => void openPr(projectId, pr), "link") : name;
}

/** A confirmed pull request as a link, in the state the card's own check read: read again, it could
 *  say something else than the Approve beside it was offered for. */
function checkedPill(c: Extract<MergeCheck, { status: "confirmed" }>): HTMLElement {
  const answer = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
    cmd === "pull_request" ? ({ repo: c.repo, state: c.state, url: "" } as T) : call<T>(cmd, args);
  return prPill({ kind: "pr", text: `${c.repo} #${c.number}`, repo: c.repo, number: c.number }, null, answer);
}

/** What the card says of each pull request its approval names, and whether Approve may be offered:
 *  only once each is confirmed in this project, and, when it asks to merge, while one of them is open.
 *  `only` is the one Approve would merge, when the words ask for that and nothing else.
 *  `projectId` is null for a project no longer in Yoke, where nothing can be opened. */
function mergeLines(checks: MergeCheck[] | "many" | null, card: InboxCard | null, projectId: string | null): { lines: HTMLElement[]; approvable: boolean; only: number | null } {
  if (!checks) return { lines: [], approvable: true, only: null };
  if (checks === "many") {
    const all = ((card && mergePrs(card)) ?? []).flatMap((pr, i): Child[] => [i ? ", " : "", namedPr(pr, projectId)]);
    return { lines: [part("Pull requests it names", ...all, `. More than ${MAX_CHECKED}, too many to check here. Look at each before approving.`)], approvable: false, only: null };
  }
  const one = checks.length === 1;
  const ask = card ? mergeAsk(card) : "unclear";
  const merging = ask === "merge" || ask === "both";
  const over = (c: MergeCheck) => c.status === "confirmed" && c.state !== "open";
  // A merged one leaves the rest of what is asked to approve; a closed one was never merged.
  const rest = ask === "both" && checks.every((c) => c.status === "confirmed" && c.state === "merged");
  const nothing = merging && !rest && checks.every(over);
  const said = checks.map((c): { text: Child[]; ok: boolean } => {
    const named = namedPr(c, projectId);
    switch (c.status) {
      case "checking":
        return { text: [named, " · checking on GitHub…"], ok: false };
      case "confirmed":
        // Of several, the words don't say which is the one to merge, so each one's state is shown for
        // the person to weigh, and Approve goes only when none of them can be.
        return { text: [checkedPill(c), ...(merging && over(c) ? [", so there's nothing to merge"] : [])], ok: !nothing };
      // An invited person's Yoke can't read GitHub, so whether it is still open isn't known there either.
      case "unchecked":
        return { text: [named, ` · ${callOwner("only the owner's Mac reads GitHub, so it isn't checked here", projectId)}`], ok: true };
      case "stopped":
        return { text: [named, " · not checked on GitHub while everything is stopped"], ok: false };
      case "missing":
        return { text: [named, " · GitHub didn't confirm it for this project just now. Check it before approving; opening the card again checks again."], ok: false };
    }
  });
  const approvable = said.every((x) => x.ok);
  const only = ask === "merge" && one && checks[0].status === "confirmed" && approvable ? checks[0].number : null;
  // Beside an Approve that isn't a merge's, a state alone would read as the pull request being cleared.
  const its = one ? "its state was" : "their states were";
  const note = !checks.every((c) => c.status === "confirmed") ? ""
    : rest ? "Approve is for the rest of the request."
    : ask === "other" ? `Only ${its} checked. Approve is for the request above, not for merging ${one ? "it" : "them"}.`
    : ask === "unclear" ? `Only ${its} checked. The words don't make clear whether this asks to merge ${one ? "it" : "them"}, so read them before approving.`
    : "";
  const lines = one
    ? [part("Pull request", ...said[0].text, note && `. ${note}`)]
    : [h("div", { class: "inbox-card-part" }, h("strong", {}, "Pull requests it names"), ...said.map((x) => h("p", {}, ...x.text)), ...(note ? [h("p", {}, note)] : []))];
  return { lines, approvable, only };
}

/** Forget the card without drawing: it is closed, or the Inbox it sat over is gone. */
function forget() {
  open = null;
  task = null;
  merge = stepCheck = null;
  talk = null;
  shown = null;
  drawn = "";
  opening++;
}

export function closeInboxCard() {
  forget();
  render();
  const focus = opener;
  opener = null;
  queueMicrotask(() => focus?.isConnected && focus.focus({ preventScroll: true }));
}

/** Where a send from the card goes: a question's own channel, since its words may be for the people
 *  chosen there alone; a task's, General. Null when the question's channel can't be read. One to
 *  the lead stays there only for chosen people: a channel of chosen agents would refuse the lead,
 *  and what is said in it is everyone's anyway. */
async function cardChannel(p: Project, source: CardSource, toLead = false): Promise<string | false | null> {
  if (source.kind !== "ask" || isGuestIn(p.id)) return false;
  const channel = await channelOfMessage(p.id, source.item.key);
  return toLead && channel && !forChosenPeople(p.id, channel) ? false : channel;
}

/** Whether what the card asks is from a line only the host sees. */
const isHostOnly = (source: CardSource): boolean =>
  source.kind === "ask" && hostOnlyIds(chat.threads.get(source.item.project) ?? []).has(source.item.key.split("#")[0]!);

/** Record the approval: in the chat for a question, as a task comment for a blocked task. */
export async function approve(source: CardSource): Promise<boolean> {
  if (posting !== null) return false;
  const p = project(source.kind === "ask" ? source.item.project : source.news.project);
  const bead = task && typeof task !== "string" ? task.detail.bead : null;
  if (!p || (source.kind === "task" && !bead)) return false;
  const at = (posting = opening);
  problem = "";
  render();
  let ok = false;
  /** The approval reached the agent: sent to it, or posted on the task with the Concierge told. */
  let reached = false;
  let note = "";
  try {
    if (source.kind === "ask") {
      const channel = await cardChannel(p, source);
      // It repeats the recommendation: one in an answer to the host's iMessage goes with what it
      // quotes, so it stays with the host too.
      const { key, who, text } = source.item;
      const id = key.split("#")[0]!;
      const events = chat.threads.get(p.id) ?? [];
      const said = turns(events).find((t) => t.id === id)?.replies.findIndex((r) => r.text === text) ?? -1;
      const ref = said >= 0 && sourceAt(events, `${id}#${said}`);
      const quote = isHostOnly(source) ? encodeReply(ref || { id, source: `message|${id}`, from: who, text: firstLine(text, 400) }) : undefined;
      reached = ok = channel !== null && await sendMessage(p, approvalMessage(source.item.asker, askCard(source.item.text)), quote, false, undefined, [], channel);
      if (!ok) note = "The approval wasn't sent. Try again, or answer in the chat.";
    } else if (bead) {
      const comments = task && typeof task !== "string" ? task.detail.comments : [];
      // The note unblockPlan reads, found the same way.
      const unblock = [...comments].reverse().find((c) => UNBLOCK.test(c.text.replace(/\r\n?/g, "\n")));
      const key = JSON.stringify([p.id, bead.id, unblock?.created_at ?? null, unblock?.text ?? null]);
      const actor = untold.get(key) ?? (await call<string>("bead_write", { id: p.id, bead: bead.id, write: { kind: "comment", text: APPROVED } }));
      ok = true;
      untold.set(key, actor);
      // With no agents in the project there is nobody else to tell.
      reached = peopleOnly(p, state.status.get(p.id)) || await tellConcierge(p, commentTicket(bead, actor, APPROVED)).catch(() => false);
      if (reached) untold.delete(key);
      if (!reached) note = "Approved on the task, but the Concierge wasn't told. Open it on the Board and tell its agent.";
    }
  } catch (e) {
    note = isUnconfirmed(e)
      ? "Yoke can't tell whether the approval was saved. Look at the task's comments before approving again."
      : "The approval wasn't saved. Try again.";
  }
  posting = null;
  // Until the agent can know, the item stays listed: a failure on a card since closed shows there.
  if (reached) source.approved?.();
  // A card closed or replaced meanwhile keeps its own state.
  if (at === opening) {
    problem = note;
    if (ok) done = source.kind === "ask" ? `Approved. Sent to ${source.item.asker ?? source.item.who}.` : "Approved. Posted on the task.";
  }
  render();
  return ok;
}

/** Send the person's words to the lead, marked as said in this card. */
export async function sendInCard(source: CardSource, text: string): Promise<boolean> {
  const p = project(projectOf(source));
  if (!p || !text.trim() || !talk || talk.sending) return false;
  const at = opening;
  const t = talk;
  t.sending = true;
  t.problem = "";
  render();
  const channel = await cardChannel(p, source, true).catch(() => null);
  const ok = channel !== null && await sendToLead(p, text.trim(), encodeCardChat({ card: cardKey(source), about: cardAbout(source) }), channel).catch(() => false);
  t.sending = false;
  if (ok) {
    used("message_sent");
    if (t.box.value.trim() === text.trim()) t.box.value = "";
  } else if (channel === null) {
    t.problem = "Couldn't tell which channel this question is in, so nothing was sent. Try again.";
  } else {
    t.problem = chat.sendError.get(p.id) ?? "The message wasn't sent. Try again.";
    chat.sendError.delete(p.id);
  }
  if (at === opening) render();
  return ok;
}

/** What takes `lines` of a card's conversation to the main chat. */
const moveOf = (source: CardSource, lines: CardLine[]) => ({
  text: movedMessage(cardTitle(source), lines),
  context: encodeCardChat({ card: cardKey(source), about: cardAbout(source), moved: lines.map((l) => l.key) }),
});

/** Post what was said in the card to the main chat, in the open, then show that chat. */
export async function takeToChat(source: CardSource): Promise<boolean> {
  const p = project(projectOf(source));
  if (!p || !talk || talk.sending) return false;
  const key = cardKey(source);
  const lines = unmovedLines(threadTurns(p.id), key);
  if (!lines.length || moving.has(key)) return false;
  const at = opening;
  const t = talk;
  t.sending = true;
  t.problem = "";
  moving.add(key);
  render();
  const post = moveOf(source, lines);
  const channel = await cardChannel(p, source, true).catch(() => null);
  const ok = channel !== null && await sendToLead(p, post.text, post.context, channel)
    .catch(() => false);
  moving.delete(key);
  t.sending = false;
  if (!ok) {
    t.problem = channel === null ? "Couldn't tell which channel this question is in, so nothing was posted. Try again." : chat.sendError.get(p.id) ?? "It wasn't posted to the main chat. Try again.";
    chat.sendError.delete(p.id);
    render();
    return false;
  }
  // Posted; a card closed or replaced meanwhile doesn't pull the person away from where they are now.
  if (at !== opening) {
    render();
    return true;
  }
  closeInboxCard();
  leaveInboxFor(p.id);
  setMode({ kind: "view" });
  select(p.id);
  showChannel(p.id, channel || GENERAL);
  setView("chat");
  return true;
}

function startTalk(source: CardSource) {
  if (talk) return;
  const box = h("textarea", { rows: "2", "aria-label": "Message to the project lead" });
  const form = h("form", { class: "card-chat-box" }, box, h("button", { type: "submit" }, "Send"));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void sendInCard(source, box.value);
  });
  box.addEventListener("keydown", (e) => {
    if (!sendsNow(e)) return;
    e.preventDefault();
    void sendInCard(source, box.value);
  });
  const el = h("section", { class: "card-chat", "aria-label": "Discussion with the project lead" }, h("div", { class: "card-chat-lines" }), form, sendKeyHint(), h("div", { class: "card-chat-foot" }));
  talk = { el, box, drawn: "", sending: false, problem: "" };
  render();
  requestAnimationFrame(() => box.isConnected && box.focus({ preventScroll: true }));
}

/** Redraw the conversation's lines and footer when they change; the box keeps its words and focus. */
function drawTalk(source: CardSource) {
  if (!talk) return;
  const p = project(projectOf(source));
  const turns = p ? threadTurns(p.id) : [];
  const key = cardKey(source);
  const lines = cardLines(cardTurns(turns, key));
  const moved = movedKeys(turns, key) !== null;
  const unmoved = unmovedLines(turns, key).length > 0;
  const lead = p ? chiefLabel(p) : "the project lead";
  const open = cardTurns(turns, key).filter((t) => !t.answered && !t.cancelled);
  const going = open.filter((t) => !t.notSent);
  const waiting = [
    ...(going.length < open.length ? [`Not sent to ${lead}. Ask again in the chat.`] : []),
    ...(going.length ? [`${going.every((t) => t.sending) ? "Sending to" : "Waiting for"} ${lead}…`] : []),
  ];
  const events = (p && chat.threads.get(p.id)) ?? [];
  const alone = HOST_ONLY in sendingHostOnly(events, moveOf(source, unmovedLines(turns, key)));
  const unsure = Object.fromEntries(cardTurns(turns, key).flatMap((t) => {
    const detail = deliveryDetail(events, t, lead);
    return detail ? [[t.id, detail]] : [];
  }));
  const inFlight = moving.has(key);
  const sig = JSON.stringify([lines, moved, unmoved, alone, waiting, unsure, talk.sending, talk.problem, lead, inFlight]);
  const button_ = talk.el.querySelector<HTMLButtonElement>(".card-chat-box button")!;
  button_.disabled = talk.sending;
  if (sig === talk.drawn) return;
  talk.drawn = sig;
  const list = talk.el.querySelector(".card-chat-lines")!;
  list.replaceChildren(
    ...(lines.length ? [] : [h("p", { class: "muted" }, `These go to ${lead}. They stay in this card, not the main chat, until you take them there. One that may not have arrived also shows in your chat after 10 minutes with no answer.`)]),
    ...lines.map((l) => h("div", { class: l.reply ? "card-chat-line reply" : "card-chat-line", "data-msg": l.key, ...hostOnlyMark(events, l.key), ...(unsure[l.key] ? { title: unsure[l.key] } : {}) }, h("b", {}, l.who), ...markdown(l.text, undefined, undefined, `card:${l.key}`, undefined, p?.id ?? null))),
    ...waiting.map((words) => h("p", { class: "muted", role: "status" }, words)),
  );
  list.scrollTop = list.scrollHeight;
  const foot = talk.el.querySelector(".card-chat-foot")!;
  const move = Object.assign(button("Take it to the main chat", () => void takeToChat(source)), {
    // An answer still to come goes with the next move.
    disabled: !unmoved || talk.sending || inFlight,
    title: moved && !unmoved ? "Everything said here is in the main chat already" : alone ? "Posts what was said here to the project's chat, where only you see it" : "Posts what was said here to the project's chat, where everyone in it can read it",
  });
  foot.replaceChildren(
    ...(talk.problem ? [h("p", { class: "notice", role: "status" }, ...withSettingsLinks(talk.problem))] : []),
    ...(moved ? [h("p", { class: "muted" }, "Taken to the main chat.")] : []),
    move,
  );
}

function part(title: string, ...text: Child[]): HTMLElement {
  return h("div", { class: "inbox-card-part" }, h("strong", {}, title), h("p", {}, ...text));
}

/** The turns the project's chat shows: what was said only inside an Inbox card isn't there to open. */
const shownTurns = (projectId: string) => {
  const p = project(projectId);
  return p ? chatTurns(p) : [];
};
const inThread = (projectId: string) => (id: string) => shownTurns(projectId).some((t) => t.id === id);

/** Leave the Inbox for a message in the project's chat, or for the chat alone. */
function openChat(projectId: string, key?: string) {
  closeInboxCard();
  leaveInboxFor(projectId);
  setMode({ kind: "view" });
  select(projectId);
  if (key) showInChat(projectId, key);
  else setView("chat");
}

/** The card's words, with the messages in this chat and, unless the card lists its pull requests
 *  apart (`prs` false), the pull requests they name as links. */
function linked(text: string, projectId: string, prs: boolean): Child[] {
  const words = (t: string): Child[] => messageReferences(t, (id) => openChat(projectId, id), undefined, inThread(projectId));
  return prs ? prText(text, projectId, words) : words(text);
}

/** Open a pull request on GitHub, asking which repository a bare number is in. */
async function openPr(projectId: string, pr: { repo: string | null; number: number }) {
  const at = opening;
  problem = "";
  try {
    const repo = pr.repo?.includes("/") ? pr.repo : (await call<{ repo: string } | null>("pull_request", { id: projectId, repo: pr.repo, number: pr.number, destinationOnly: true }))?.repo;
    if (!repo) throw new Error("no repository");
    await call("open_url", { url: `https://github.com/${repo}/pull/${pr.number}` });
  } catch {
    if (at === opening) problem = `PR #${pr.number} couldn't be opened. Open the task on the Board instead.`;
  }
  if (at === opening) render();
}

/** Where a card that Approve doesn't settle sends the person. `wait` while that isn't known yet. */
type Lead = { kind: "wait"; number?: number } | { kind: "chat"; key?: string } | { kind: "pr"; repo: string | null; number: number } | { kind: "place" };

function leadOf(source: CardSource, card: InboxCard | null): Lead {
  if (source.kind === "ask") return { kind: "place" };
  if (task === null) return { kind: "wait" };
  const { project: id } = source.news;
  if (!card || typeof task === "string" || !project(id)) return { kind: "place" };
  // A pull request on a card that asks for no approval is only named there: its step says where to go.
  if (card.approve && Array.isArray(merge)) {
    if (merge.some((c) => c.status === "checking")) return { kind: "wait" };
    // The one GitHub didn't confirm is the one to look at; a merged or closed one needs nothing there.
    const look = merge.find((c) => c.status !== "confirmed" && reachable(id, c));
    return look ? { kind: "pr", repo: look.repo, number: look.number } : { kind: "place" };
  }
  // Too many to check: each is a link on the card, and none is known to be open.
  if (card.approve && merge === "many") return { kind: "place" };
  if (task.inChat) {
    const names = [source.news.id, beadLabel(source.news.id, false), beadLabel(source.news.id, true)];
    const asked = shownTurns(id).flatMap((t) => t.replies).filter((r) => names.includes(readingMarker(r.text)?.bead ?? "")).at(-1);
    return { kind: "chat", ...(asked ? { key: asked.key } : {}) };
  }
  const step = stepPlace(card.needs, inThread(id));
  if (step?.kind === "message") return { kind: "chat", key: step.id };
  if (step?.kind !== "pr" || !reachable(id, step)) return { kind: "place" };
  const check = mergeCheckOf(card, step) ?? stepCheck;
  if (check?.status === "checking") return { kind: "wait", number: step.number };
  return check?.status === "confirmed" && check.state !== "open" ? { kind: "place" } : step;
}

function cardOf(source: CardSource): { title: string; where: string; card: InboxCard | null; note: string } {
  if (source.kind === "ask") return { title: `${source.item.who} asks`, where: source.item.projectName, card: askCard(source.item.text, inOtherCard(source)), note: "" };
  const p = project(source.news.project);
  // Where its swarm runs too, so two projects of one name can't be confused.
  const where = p ? `${p.name} · ${kitchenLabel(p)}` : "This project isn't in Yoke any more.";
  if (task === null) return { title: source.news.title, where, card: null, note: "Reading the task…" };
  if (typeof task === "string") return { title: source.news.title, where, card: null, note: task };
  return { title: source.news.title, where, card: task.card, note: task.card ? "" : "This task isn't blocked any more." };
}

/** The open card over the Inbox, or null. */
export function inboxCardOverlay(): HTMLElement | null {
  // A question's card opens over its project's Catch up too.
  const onCatchUp = open?.kind === "ask" && state.mode.kind === "view" && state.view === "catchup" && state.selected === open.item.project;
  if (open && !inboxShown() && !onCatchUp) forget();
  if (!open) return null;
  const source = open;
  if (!shown) {
    const dialog = h("div", { class: "whats-new dialog hands inbox-card", role: "dialog", "aria-modal": "true", "aria-label": "What this needs from you", ...(source.kind === "ask" ? hostOnlyMark(chat.threads.get(source.item.project), source.item.key) : {}) }, closeX(closeInboxCard), h("div", { class: "inbox-card-body" }), h("div", { class: "inbox-card-talk" }));
    shown = h("div", { class: "whats-new-scrim" }, dialog);
    shown.addEventListener("click", (e) => e.target === shown && closeInboxCard());
    // Handled here, so the window's Escape doesn't also leave the Inbox.
    shown.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      closeInboxCard();
    });
    const el = shown;
    requestAnimationFrame(() => el.isConnected && el.querySelector<HTMLButtonElement>(".inbox-card-actions button, button")?.focus({ preventScroll: true }));
  }
  const { title, where, card, note } = cardOf(source);
  const sending = posting !== null;
  const talkSlot = shown.querySelector(".inbox-card-talk")!;
  if (talk && talk.el.parentElement !== talkSlot) talkSlot.replaceChildren(talk.el);
  if (!talk && talkSlot.firstChild) talkSlot.replaceChildren();
  drawTalk(source);
  // A blocked task's merge approval offers Approve only once each pull request it names is confirmed
  // in this project (or named as the note gives it, for an invited person, whose Yoke can't read
  // GitHub), and only while the project is still in Yoke.
  const known = source.kind !== "task" || !!project(source.news.project);
  const id = projectOf(source);
  const unled = alone(id);
  const checked = source.kind === "task" ? mergeLines(merge, card, known ? id : null) : { lines: [], approvable: true, only: null };
  const lead = leadOf(source, card);
  const cited = card ? citedMessages([card.needs, card.why, card.recommend].join("\n")).map(inThread(id)) : [];
  const key = JSON.stringify([title, where, card, note, sending, done, problem, !!talk, merge, known, lead, cited, unled]);
  if (key !== drawn) {
    drawn = key;
    // A question asked inside a card's conversation is answered there, not with Approve.
    const approveButton = card?.approve && !done && !inOtherCard(source) && checked.approvable && known
      ? Object.assign(button(posting === opening ? "Approving…" : checked.only !== null ? `Approve merge #${checked.only}` : "Approve", () => void approve(source), "approve"), { disabled: sending, title: sending && posting !== opening ? "Waiting for the earlier approval to finish" : source.kind === "ask" ? `Sends "${approvalMessage(source.item.asker, card)}"` : `Posts "${APPROVED}" on the task${unled ? "" : "; the Concierge is told too"}` })
      : null;
    const leads = !approveButton && !done;
    // Held in the lead's place until it is known, as wide as what may follow, so no button turns
    // into Approve under a press.
    const waited = card?.approve ? (Array.isArray(merge) && merge.length === 1 && mergeAsk(card) === "merge" ? `Approve merge #${merge[0].number}` : "Approve") : lead.kind === "wait" && lead.number ? `Open PR #${lead.number}` : "";
    const step = !leads || inOtherCard(source) ? null
      : lead.kind === "wait" ? h("button", { type: "button", disabled: "", "data-holds": waited }, "Checking…")
      : lead.kind === "chat" ? button("Show in the chat", () => openChat(id, lead.key))
      : lead.kind === "pr" ? button(`Open PR #${lead.number}`, () => void openPr(id, lead))
      : null;
    // The item's own place is on every card but one asked inside another card's conversation.
    const place = inOtherCard(source) ? null
      : button(source.kind === "ask" ? "Show in the chat" : "Open on the Board", () => { closeInboxCard(); source.discuss(); }, leads && !step ? "" : "second");
    const discuss = inOtherCard(source) || talk ? null : button("Discuss", () => startTalk(source), "link");
    // A redraw replaces the button that had focus. The one that says the same gets it back; else it goes
    // where Enter does no harm, never to Approve. It stays in the card, so Escape still closes it.
    const had = shown.contains(document.activeElement) ? document.activeElement!.textContent : null;
    queueMicrotask(() => {
      if (had === null || !shown?.isConnected || shown.contains(document.activeElement)) return;
      const same = [...shown.querySelectorAll<HTMLButtonElement>(".inbox-card-body button")].find((b) => !b.disabled && b.textContent === had);
      (same ?? place ?? talk?.box)?.focus({ preventScroll: true });
    });
    const say = (text: string) => (known ? linked(text, id, !checked.lines.length) : [text]);
    shown.querySelector(".inbox-card-body")!.replaceChildren(
      h("h2", {}, title),
      h("p", { class: "muted" }, where),
      ...(card ? [part("What it needs from you", ...say(card.needs)), ...checked.lines, part("Why it's waiting", ...say(card.why)), part("Recommended", ...say(card.recommend))] : []),
      ...(note ? [h("p", { class: "muted" }, note)] : []),
      ...[done, problem].filter(Boolean).map((text) => h("p", { class: "notice", role: "status" }, text)),
      h("div", { class: "inbox-card-actions" }, ...[approveButton, step, place, discuss].filter((b): b is HTMLButtonElement => !!b)),
    );
  }
  return shown;
}
