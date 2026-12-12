import { initBeads, setView, state } from "../app";
import { openBead } from "../board";
import { columnTitle, STATUS_COLOR, type Column } from "../boardLogic";
import { askAgain, cancelMessage, chat, inWindow, isCancelling, projectCooks, threadTurns } from "../chat";
import { controlContext, factsContext, withContext } from "../context";
import { button, h } from "../dom";
import { beadsLabel, kitchenLabel, type KitchenStatus, type Project } from "../logic";
import { conciergeName } from "../agentLogic";
import { retireText } from "../autoRetire";
import { cookMentionables, elapsed, notFiled, mentionables, splitBeadIds, splitMentions, stripRoomMarker, waitState, isMine, authorName, queuedBehind, type Mentionable, type Turn } from "../thread";
import { guestBanner, guestFacts, pendingTurns } from "../guest";
import { composer } from "./composer";
import { terminalDrawer } from "./terminalDrawer";
import { helpCard, helpName } from "./helpCard";
import { HELP, isHelpTurn, pendingTicket, withoutTicket } from "../help";
import { markdown } from "./markdownView";
import { selectionTagLine } from "../drag/tag";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";
import { promptRail, type Rail, type RailPrompt } from "./promptRail";
import { copyButton, copyableReply } from "./copyButton";
import { iconButton } from "./icons";
import { Trash2 } from "lucide";

// The thread's scroll box and its prompt rail are kept per project: a render re-attaches
// them, and the browser resets a detached box's scroll, so its position is put back after.
const scrollers = new Map<string, { el: HTMLElement; rail: Rail; top: number; atBottom: boolean; mine: number }>();

/** A message asked for from elsewhere (a card's "Mentioned in chat"): shown once its thread draws. */
let jump: { project: string; key: string; until: number } | null = null;
/** The message jumped to, marked until `until` across renders (each one draws the thread anew). */
let marked: { project: string; key: string; until: number } | null = null;

/** Switch to the chat and scroll to message `key` (a `data-msg`) of `project`'s thread. */
export function jumpToMessage(project: string, key: string) {
  // A message that isn't drawn by then (gone, or its thread never loaded) is given up on,
  // so a later render can't scroll away from where the reader is.
  jump = { project, key, until: Date.now() + JUMP_WAIT_MS };
  setView("chat");
}

/** How long a message jumped to stays marked, and how long a jump waits for its message. */
const JUMPED_MS = 2000;
const JUMP_WAIT_MS = 3000;

/** Mockup A's centred column: the thread, then the composer. */
export function chatView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const s = scroller(p.id);
  const known = [...mentionables(state.projects), ...cookMentionables(p.id, projectCooks(p)), ...Object.keys(chat.bots.aliases).map((a) => ({ handle: a, project: "", label: `@${a}` })), { handle: "help", project: "", label: HELP }];
  const turns = threadTurns(p.id);
  // Jump to the end only for a new message of the human's own; replies arriving
  // while they read further up leave the view where it is.
  const mine = turns.filter((t) => isMine(t, chat.viewer)).length;
  const sentNew = mine > s.mine;
  s.mine = mine;
  const guest = state.role === "guest";
  const prompts: RailPrompt[] = [];
  s.el.replaceChildren(h("div", { class: "col" }, noticeLine(), guest ? guestFacts() : facts(p), ...turns.map((t) => turn(p, t, known, prompts)), ...pendingTurns(p), sendProblem(p)));
  const rail = s.rail;
  rail.update(prompts);
  queueMicrotask(() => {
    s.el.scrollTop = s.atBottom || sentNew ? s.el.scrollHeight : s.top;
    if (jump && Date.now() > jump.until) jump = null;
    const to = jump?.project === p.id ? s.el.querySelector<HTMLElement>(`[data-msg="${CSS.escape(jump.key)}"]`) : null;
    if (to) {
      to.scrollIntoView({ block: "center" });
      s.top = s.el.scrollTop;
      s.atBottom = false;
      marked = { project: p.id, key: jump!.key, until: Date.now() + JUMPED_MS };
      jump = null;
      setTimeout(() => s.el.querySelector(".msg.jumped")?.classList.remove("jumped"), JUMPED_MS);
    }
    if (marked?.project === p.id && Date.now() < marked.until) s.el.querySelector(`[data-msg="${CSS.escape(marked.key)}"]`)?.classList.add("jumped");
    rail.layout();
  });
  const body = h("div", { class: "thread-box" }, s.el, rail.el);
  return h("main", { class: "chat" }, problem ? unreachableBanner(p, problem) : guestBanner(), body, composer(p), terminalDrawer(p));
}

function scroller(id: string) {
  let s = scrollers.get(id);
  if (!s) {
    const el = h("div", { class: "thread" });
    const made = { el, rail: promptRail(el, []), top: 0, atBottom: true, mine: 0 };
    el.addEventListener("scroll", () => {
      if (!el.isConnected) return;
      made.top = el.scrollTop;
      made.atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    });
    scrollers.set(id, (s = made));
  }
  return s;
}

/** Forget thread views of projects that are gone. */
export function dropScrollers(keep: Set<string>) {
  for (const id of scrollers.keys()) if (!keep.has(id)) scrollers.delete(id);
}

function time(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function turn(p: Project, t: Turn, known: Mentionable[], prompts: RailPrompt[]): DocumentFragment {
  const f = document.createDocumentFragment();
  // A posted message has no asker: it is this project's Concierge speaking.
  const target = t.posted ? p : state.projects.find((x) => x.id === t.to);
  // Help's greeting is a bot line with no project, but it answers here.
  const elsewhere = !t.posted && t.to !== p.id && t.bot !== "help";
  const mine = isMine(t, chat.viewer);
  // Drag context names someone else with their role, so a guest called "me" isn't read as the viewer.
  const author = mine ? "me" : `${authorName(t.author)} (${t.author.role})`;
  const sent = h(
    "div",
    { class: mine ? "msg me" : "msg them", "data-msg": t.id },
    mine ? null : h("div", { class: "who" }, h("b", {}, authorName(t.author)), h("span", {}, `${t.author.role}, ${time(t.at)}`), copyButton(() => t.text, "Copy message")),
    t.context ? selectionTagLine(t.context) : null,
    h(
      "div",
      { class: "bubble" },
      ...markdown(t.text, (run) => splitMentions(run, known).map((r) => (r.mention ? h("span", { class: "mention" }, r.text) : r.text))),
      mine ? copyButton(() => t.text, "Copy message") : null,
    ),
  );
  if (!t.posted) {
    prompts.push({ el: sent, text: t.text, at: t.at, who: mine ? "You" : authorName(t.author) });
    f.append(withContext(sent, { kind: "chat-message", project: p.name, id: t.id, from: author, to: t.label, text: t.text }));
  }
  // Who answers: the bot, else that project's Concierge (the label, if its project is gone).
  const help = isHelpTurn(t);
  const name = help ? HELP : t.bot || t.cook || !target ? t.label : conciergeName(target);
  for (const [i, r] of t.replies.entries()) {
    if (r.note) {
      f.append(h("div", { class: "working note" }, r.text));
      continue;
    }
    const who = r.from || name;
    const where = `${t.bot && !help ? "via Plow, " : elsewhere ? `${target?.name ?? "another project"}, ` : ""}${time(r.at)}`;
    const msg = h(
      "div",
      { class: `msg${elsewhere ? " other" : ""}${r.isFinal ? "" : " progress"}`, "data-msg": `${t.id}#${i}` },
      h("div", { class: "who" }, who === HELP ? helpName() : h("b", {}, who), h("span", {}, `${where}${r.isFinal ? "" : " · progress"}`), copyButton(() => copyableReply(r.text), "Copy message")),
      ...paragraphs(p, withoutTicket(stripRoomMarker(r.text))),
    );
    f.append(withContext(msg, { kind: "chat-message", project: p.name, id: t.id, from: who, to: author, text: withoutTicket(stripRoomMarker(r.text)) }));
  }
  const ticket = pendingTicket(t);
  if (ticket) f.append(helpCard(p, t, ticket));
  // Only the viewer's own asks, and only once the project's bead ids have loaded.
  const ids = chat.beadIds.get(t.to);
  if (!help && mine && ids && notFiled(t, ids)) {
    f.append(h("div", { class: "working note not-filed", title: `No reply names a bead for this message, so ${name} may not have filed it.` }, "Not filed yet"));
  }
  if (t.bot) {
    if (chat.live.has(t.id) && !t.replies.some((r) => !r.note)) f.append(waitingLine(`Waiting for ${name}`, t.at, null));
    return f;
  }
  const wait = waitState(t, Date.now());
  if (!target) {
    if (!t.answered && inWindow(t)) f.append(h("div", { class: "working slow" }, `${t.label}'s project was removed from Yoke, so no answer will show here.`));
  } else if (wait === "cancelled") f.append(h("div", { class: "working note cancelled" }, "Cancelled"));
  else if (wait === "working") f.append(working(p, t, target, mine, name));
  else if (wait === "slow") {
    f.append(
      h(
        "div",
        { class: "working slow" },
        `No answer from ${name} after 10 minutes.`,
        // Asking again resends as the viewer, so only for their own messages.
        mine ? withContext(button("Ask again", () => askAgain(p, t), "link"), controlContext(`Send this message to ${name} again`, p)) : null,
      ),
    );
  }
  return f;
}

function working(p: Project, t: Turn, target: Project | undefined, mine: boolean, name: string): HTMLElement {
  const st = target ? state.status.get(target.id) : undefined;
  const all = st && st !== "loading" && !("kind" in st) ? (st as KitchenStatus).agents : undefined;
  if (t.cook) {
    // A cook works its tickets in turn: busy may be on something else, so this says only that.
    const cook = all?.find((a) => a.name === t.cook);
    const err = chat.pollError.get(t.id);
    const lead = !all ? `Waiting for ${name}` : !cook ? `${name} isn't in this project's kitchen any more` : cook.state === "busy" ? `Waiting for ${name}, who is busy` : `Waiting for ${name} to pick it up`;
    return waitingLine(lead, t.at, err ? ` · can't check for a reply right now (${err})` : null);
  }
  const sous = all?.find((a) => a.role === "sous");
  // A guest sees what their message waits behind, when the thread shows it.
  const ahead = state.role === "guest" && mine && target ? queuedBehind(threadTurns(target.id), t, chat.viewer, Date.now()) : null;
  const lead = ahead
    ? `Queued behind ${authorName(ahead.author)}'s message`
    : sous?.state === "busy"
      ? `${name} is working on it`
      : sous
        ? `Waiting for ${name} to pick it up`
        : `Waiting for ${name}`;
  const err = chat.pollError.get(t.id);
  // Only the host's own messages: the host's kitchen is the one told to drop it.
  const cancel = mine && state.role === "host" ? withContext(iconButton(Trash2, "Cancel this message", () => void cancelMessage(p, t), "cancel"), controlContext(`Cancel this message to ${name}`, p)) : null;
  if (cancel && isCancelling(t.id)) (cancel as HTMLButtonElement).disabled = true;
  return waitingLine(lead, t.at, err ? ` · can't check for a reply right now (${err})` : null, cancel);
}

function waitingLine(lead: string, since: number, problem: string | null, cancel: HTMLElement | null = null): HTMLElement {
  const clock = h("span", { "data-since": String(since) }, elapsed(Date.now() - since));
  const dots = h("span", { class: "dots" }, h("i", {}), h("i", {}), h("i", {}));
  return h(
    "div",
    { class: "working" },
    // Hovering the dots swaps them for the cancel button.
    cancel ? h("span", { class: "dots-cancel" }, dots, cancel) : dots,
    h("span", {}, `${lead}, `, clock),
    problem ? h("span", { class: "poll-error" }, problem) : null,
  );
}

/** Reply text as Markdown, with the project's bead ids as chips that open the card. */
function paragraphs(p: Project, text: string): HTMLElement[] {
  const known = chat.beadIds.get(p.id) ?? new Set<string>();
  const columns = chat.beadColumns.get(p.id);
  return markdown(text, (t) => splitBeadIds(t, known).map((r) => (r.bead ? beadChip(r.text, columns?.get(r.text)) : r.text)));
}

/** A bead pill with its column's status dot; clicking it opens the card on the board. */
export function beadChip(id: string, column?: Column): HTMLElement {
  const open = () => {
    setView("board");
    void openBead(id);
  };
  const pill = button([h("i", { class: `dot col-${column ?? "unknown"}`, "aria-hidden": "true", ...(column ? { style: `background: ${STATUS_COLOR[column]}` } : {}) }), id], open, "chip bead-pill");
  if (column) pill.title = `${columnTitle(column)} · open on the board`;
  return withContext(pill, controlContext(`Open bead ${id} on the board`));
}

function sendProblem(p: Project): HTMLElement | null {
  const e = chat.sendError.get(p.id);
  return e ? h("p", { class: "error" }, `Couldn't send: ${e}`) : null;
}

/** Keep every "working…" clock and auto-retire countdown current without a full render. */
export function tickClocks() {
  for (const el of document.querySelectorAll<HTMLElement>("[data-since]")) {
    el.textContent = elapsed(Date.now() - Number(el.dataset.since));
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-retires-at]")) {
    el.textContent = retireText(Math.max(0, Number(el.dataset.retiresAt) - Date.now()), el.dataset.show === "ring");
  }
}

function facts(p: Project): HTMLElement {
  const beads = state.beads.get(p.id);
  const label = beadsLabel(p.folder, beads);
  const canInit = beads === false && !!p.folder;
  return withContext(
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Concierge"),
      h("dd", {}, `${conciergeName(p)}, ${kitchenLabel(p)}`),
      h("dt", {}, "Folder"),
      h("dd", {}, p.folder || "not known yet"),
      h("dt", {}, "Beads"),
      h(
        "dd",
        {},
        label,
        canInit ? " · " : null,
        canInit ? withContext(button("Run bd init", () => initBeads(p), "link"), controlContext("Set up beads in this project's folder", p)) : null,
      ),
    ),
    factsContext(p, label),
  );
}
