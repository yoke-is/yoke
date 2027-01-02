import { call, render, setView, showNotice, state } from "../app";
import { used } from "../called";
import { cardFiles, cardFilesKey, cardTiles } from "./cardFiles";
import { agents } from "../agents";
import { agentName, taskBead } from "../agentLogic";
import { chat, lightFactsChange, messageAuthor, noteBeads, ownerAgentFor, projectCooks, sendMessage, stillSending, tellConcierge, threadTurns } from "../chat";
import { AGENT_LINE, discussionMessage, discussionOf, sendingLines } from "../epicDiscussionLogic";
import { agentChatLog } from "../agentChatLogic";
import { openAgentChatLog } from "./agentChatLogPanel";
import { workersOf } from "../ownerLogic";
import { lightCounts, type Bead } from "../boardLogic";
import { boardView as beadsBoard, stopBoard, type DetailPresentation } from "../board";
import { openLinear } from "./dialogs";
import { button, focusKeyed, h } from "../dom";
import { taskStartReason } from "../taskStartLogic";
import { peopleOnly, type Project, type UiError } from "../logic";
import { callOwner, accessIn, isGuestIn, joinedIn, onServer, roleIn, viewerIn } from "../role";
import { newMessageId } from "../messageIdLogic";
import { listedOwnerAgents } from "./ownerAgents";
import { authoredMentions, beadMentions, mentionKey } from "../thread";
import { isPersonMention } from "../peopleMentionLogic";
import { isGroupMention, reachesAgents } from "../groupMentionLogic";
import { isOwnerAgentMention } from "../ownerAgentsLogic";
import type { CardMentions } from "../cardComposer";
import { taskMedia } from "../taskMediaLogic";
import { knownMentions, memoryChip, messageStatus, withMentions } from "./chatView";
import { showTaskMessage } from "./taskMessage";
import { focusMemory, savedMemory } from "./memoryView";
import { agentIcon, mentionMarks, referTo } from "./composer";
import { mentionMenu } from "./mentionMenu";
import { noticeLine, unreachableBanner, unreachableProblem } from "./status";
import { pageDeployAccess } from "./pageDeploy";
import { epicDeployFor } from "./epicDeploy";
import { beadChip } from "./beadChip";
import { taskSession } from "./taskSession";
import { openTaskAsk } from "./inboxView";
import { copyAnswers, copyLines, refKind, type BdCopy, type CopyRef } from "../bdCopyLogic";
import { secretLinkButton } from "./secretLinkButton";
import "./projectDialog.css";
import { taskAsksVersion } from "../taskAsks";
import { voiceNoteButton } from "./voiceNoteButton";
import { mayAddToLibrary } from "./libraryView";
import { libraryRuns } from "./libraryPill";
import { browserGuest } from "../platform";
import { lastSyncLine, loadLastSync, saveLastSync, syncDoneWords, type LastSync, type SyncOutcome } from "./syncOutcomeLogic";

/** The board's own poll keeps the toolbar's blocked badge and the sidebar's status square current,
 *  and Chat's pills and work lines when Chat is showing beside a task (a change made in its
 *  drawer, such as an assignment, is read here first), and the task pills in the bd copy's note. */
export function onBeads(id: string, beads: Bead[], read?: number) {
  const changed = lightFactsChange(id, lightCounts(beads));
  const asks = taskAsksVersion(id);
  const news = noteBeads(id, beads, read);
  if (changed || asks !== taskAsksVersion(id) || (news && (state.view === "chat" || copyLines(copies.get(id) ?? null).length))) render();
}

/** Bead id → the agents on it, as the agents panel's task pills map them. */
function workers(p: Project) {
  const st = state.status.get(p.id);
  const list = st && typeof st === "object" && "agents" in st ? st.agents : [];
  const tickets = agents.briefs.get(p.id)?.tickets;
  const known = chat.beadIds.get(p.id) ?? new Set<string>();
  const claims = chat.beadClaims.get(p.id);
  return workersOf(list, (a) => agentName(p, a, agents.aliases[p.id]), (a) => taskBead(a, tickets, known, claims));
}

/** The project's agents by the names the agents panel shows. */
function roster(p: Project): string[] {
  const st = state.status.get(p.id);
  const list = st && typeof st === "object" && "agents" in st ? st.agents : [];
  return list.map((a) => agentName(p, a, agents.aliases[p.id]));
}

/** The agents Yoke tells of a task on whose Informed list they are, by handle and by the name
 *  the agents panel shows; null until the project's agents are read. */
function informedAgents(p: Project): string[] | null {
  const st = state.status.get(p.id);
  if (!st || typeof st !== "object" || !("agents" in st)) return null;
  return st.agents.filter((a) => a.role !== "sous").flatMap((a) => [a.name, agentName(p, a, agents.aliases[p.id])]);
}

/** The @-names that choose who a message here goes to, wherever they stand in it: agents, Concierges
 *  and, for the host, the groups that hold agents. */
const reached = (p: Project) =>
  knownMentions(p).filter((m) => (isGroupMention(m) ? !isGuestIn(p.id) && reachesAgents(m.group) : !isPersonMention(m) && !!m.project)).map((m) => m.handle);

/** Why a message that names an Owner's own agent asks no one: it isn't one `ownerAgentFor` sends to
 *  them, and names no one else who would get it. Null for any other words. */
function ownerAgentUnasked(p: Project, words: string): string | null {
  const owners = new Map(knownMentions(p).filter(isOwnerAgentMention).map((m) => [mentionKey(m.handle), m.handle]));
  const others = new Set(reached(p).map(mentionKey));
  const named = authoredMentions(words, (k) => owners.has(k) || others.has(k));
  const first = named.find((k) => owners.has(k));
  return first && !named.some((k) => others.has(k)) ? `To ask @${owners.get(first)}, start your message with its name.` : null;
}

/** Names in a card's message box, as the chat's box has them: the @ menu and the pills. */
function cardMentions(p: Project): CardMentions {
  // A post here starts with the card it is about, and a Plow chat takes only what starts with its name.
  const plow = (name: string) => Object.keys(chat.bots.aliases).some((a) => mentionKey(`@${a}`) === mentionKey(name));
  return {
    marks: (draft) => mentionMarks(p, draft),
    agentIcon,
    menu: (text, box) => mentionMenu({
      text,
      box,
      project: () => p,
      offers: (c) => c.insert !== null && !plow(c.name),
      // The chat holds a picked task beside the words; here it is written among them.
      accept: (c) => (c.bead ? `${c.name.slice(1)} ` : c.insert ?? undefined),
      write: (draft) => {
        text.value = draft;
        text.dispatchEvent(new Event("input", { bubbles: true }));
      },
    }),
  };
}

export function taskDetailsView(p: Project, close: () => void, showLabel: (label: string) => void, more: Omit<DetailPresentation, "close" | "showLabel"> = {}): HTMLElement {
  return content(p, {close, showLabel, ...more});
}

function content(p: Project, presentation?: DetailPresentation) {
  const noAgents = () => peopleOnly(p, state.status.get(p.id));
  // A project on the server has no Concierge to tell: its people and agents see the change itself.
  return beadsBoard(p, call, isGuestIn(p.id), async (text) => !!onServer(p.id) || (!noAgents() && tellConcierge(p, text)), (beads, read) => onBeads(p.id, beads, read), {
    noAgents,
    review: (id) => openTaskAsk(p.id, id),
    server: () => {
      const s = onServer(p.id);
      return s && { leases: s.leases ?? {}, write: !!joinedIn(p.id)?.admitted && accessIn(p.id) !== "viewer", people: s.people.filter((x) => x.admitted && x.role !== "viewer").map((x) => x.name) };
    },
    pageAccess: () => pageDeployAccess(p.id, roleIn(p.id) !== "host"),
    epicDeploy: (epic) => epicDeployFor(p, epic),
    mentions: (id) => beadMentions(threadTurns(p.id), id),
    discussion: (id) => [...discussionOf(threadTurns(p.id), id, agentChatLog(chat.threads.get(p.id) ?? []), viewerIn(p.id)), ...sendingLines(stillSending(p), id, viewerIn(p.id))],
    withMentions: (text, plain) => withMentions(p, text, plain, presentation?.leave),
    messageStatus: (sends) => messageStatus(p, sends),
    cardMentions: cardMentions(p),
    // A Viewer reads the discussion; anyone who may write in the chat may post to it.
    mayDiscuss: () => accessIn(p.id) !== "viewer",
    cardFiles: (id, epic) => cardFiles(p, id, epic),
    cardFilesKey: (id) => cardFilesKey(p, id),
    cardTiles: (id) => cardTiles(p, id),
    session: (b) => taskSession(p, b, presentation?.leave),
    discuss: async (id, words, epic, holder) => {
      // Words to an Owner's own agent are for it alone, never for the agent that has the card.
      const owned = ownerAgentFor(p, words.trim());
      const unasked = owned ? null : ownerAgentUnasked(p, words);
      if (unasked) return unasked;
      const { message, recipient } = discussionMessage(id, words, projectCooks(p), epic, owned ? null : holder, reached(p), isGuestIn(p.id));
      // The chat says why a message didn't go; the panel says it too, never an earlier send's reason.
      chat.sendError.delete(p.id);
      if (!(await sendMessage(p, message, undefined, false, recipient, [], false, newMessageId()))) return chat.sendError.get(p.id) ?? "Not sent.";
      used("message_sent");
      return null;
    },
    // The web app has no speech model and no Library recording: no voice notes there.
    voiceNote: browserGuest ? undefined : (id, insert) => voiceNoteButton(() => ({ key: `card:${p.id}:${id}`, project: p, insert, mayRecord: mayAddToLibrary(p) })),
    library: (text) => libraryRuns(p.id, text),
    messageAuthor: (id) => messageAuthor(p.id, id),
    media: (id, sources) => taskMedia(threadTurns(p.id), id, sources),
    // An agent's line to another agent is kept in the agent-to-agent chat log, not the chat.
    show: (key) => {
      if (!key.startsWith(AGENT_LINE)) return showTaskMessage(p, key, presentation?.leave);
      presentation?.leave?.();
      openAgentChatLog(p.id);
    },
    refer: (id) => {
      presentation?.leave?.();
      referTo(p, id);
    },
    secretLink: (read) => secretLinkButton(p.id, read),
    memory: isGuestIn(p.id) ? undefined : (key) => { presentation?.leave?.(); focusMemory(key); setView("memory"); },
    omittedBeads: () => (isGuestIn(p.id) ? (joinedIn(p.id)?.omitted_open_beads ?? joinedIn(p.id)?.omitted_beads ?? 0) : 0),
    tasksLeftOut: () => isGuestIn(p.id) && !!joinedIn(p.id)?.omitted_beads,
  }, () => workers(p), () => (noAgents() ? (listedOwnerAgents(p).length ? null : "This project has no agents yet.") : taskStartReason(state.status.get(p.id))), presentation, () => roster(p), () => informedAgents(p));
}

const syncing = new Set<string>();
/** Each project's last sync, kept beside its button until the next one, across relaunches too. */
const lastSyncs = new Map<string, LastSync | null>();
const lastSyncOf = (id: string) => {
  if (!lastSyncs.has(id)) lastSyncs.set(id, loadLastSync(id));
  return lastSyncs.get(id) ?? null;
};
const keepLastSync = (id: string, last: LastSync) => {
  lastSyncs.set(id, last);
  saveLastSync(id, last);
};
export function syncButton(p: Project) {
  const tracker = p.task_tracker ?? "beads";
  const label = tracker === "linear" ? "Linear sync" : tracker === "postgres" ? "Refresh" : "GitHub sync";
  const sync = async () => {
    if (syncing.has(p.id)) return;
    syncing.add(p.id);
    render();
    try {
      const outcome = await call<SyncOutcome>("sync_project_tasks", { id:p.id, tracker });
      // A sync that finished keeps the finished style even when Beads noted an error: what moved
      // did move, and the words say what Beads reported.
      keepLastSync(p.id, { at: Date.now(), words: syncDoneWords(label, outcome), failed: false });
      if (state.selected === p.id) stopBoard();
    } catch (e) {
      keepLastSync(p.id, { at: Date.now(), words: (e as UiError).message || "Sync failed. Check the project tracker.", failed: true });
    } finally {
      syncing.delete(p.id);
      render();
    }
  };
  const start = () => {
    if (tracker !== "beads") return void sync();
    const dialog = h("dialog", { class: "project-dialog", "aria-label": label },
      h("h2", {}, "Sync with GitHub Issues?"),
      h("p", {}, `Beads will import GitHub issues and publish local tasks from ${p.name} to its configured GitHub repository. Anyone with access to that repository can read those issues.`),
      h("div", { class:"project-dialog-actions" },
        button("Cancel", () => dialog.close()),
        button("Sync with GitHub", () => { dialog.close(); void sync(); }, "primary")));
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  };
  const b = focusKeyed(button(syncing.has(p.id) ? "Syncing…" : label, start, "btn"), `board-sync:${p.id}`);
  b.disabled = syncing.has(p.id);
  const last = lastSyncOf(p.id);
  const words = syncing.has(p.id)
    ? tracker === "beads" ? "Syncing with GitHub. This can take up to 2 minutes." : "Syncing…"
    : last ? lastSyncLine(last) : "";
  if (!words) return b;
  const line = h("span", { class: `board-sync-outcome${last?.failed && !syncing.has(p.id) ? " failed" : ""}`, role: "status", id: `board-sync-outcome-${p.id}` }, words);
  b.setAttribute("aria-describedby", line.id);
  return h("span", { class: "board-sync" }, b, line);
}

/** This Mac's bd copy of each moved project, as its last pass left it, when the Board last heard
 *  back, and which asks are still out. */
const copies = new Map<string, BdCopy | null>();
const copyHeard = new Map<string, number>();
const copyAsking = new Set<string>();
const answers = copyAnswers();

/** A task, epic or memory the note names, as its pill; its id alone while this Mac can't tell which it is. */
function copyRef(p: Project, ref: CopyRef): HTMLElement | string {
  const isMemory = !!ref.either && savedMemory(p.id, ref.id)?.key === ref.id;
  const kind = refKind(ref, !!chat.beadMarks.get(p.id)?.has(ref.id), isMemory);
  if (kind === "unknown") return ref.id;
  const pill = kind === "task" ? beadChip(ref.id, p.id) : memoryChip(ref.id, p.id);
  focusKeyed(pill.querySelector<HTMLElement>(".pill-open") ?? pill, `bd-copy:${p.id}:${ref.id}`);
  return pill;
}

/** What the host should know about this Mac's bd copy of a moved project. Opening the Board brings
 *  the copy up to date first, then again 30 seconds after each answer, one ask at a time. */
function copyNote(p: Project): HTMLElement | null {
  if (isGuestIn(p.id)) return null;
  if (!copyAsking.has(p.id) && Date.now() - (copyHeard.get(p.id) ?? 0) > 30_000) {
    copyAsking.add(p.id);
    const current = answers.asked(p.id);
    call<BdCopy | null>("bd_mirror_now", { id: p.id })
      .then((c) => {
        if (!current()) return;
        copies.set(p.id, c);
        if (state.selected === p.id) render();
      })
      // Refused while everything is stopped, or the project's server is out of reach: what the
      // last pass found still shows.
      .catch(() => {})
      .finally(() => { copyAsking.delete(p.id); copyHeard.set(p.id, Date.now()); });
  }
  const copy = copies.get(p.id) ?? null;
  const lines = copyLines(copy);
  if (!lines.length) return null;
  const shown = copy?.put_back ?? [];
  const seen = shown.length
    ? focusKeyed(button("Got it", async () => {
        try {
          copies.set(p.id, await answers.seen(p.id, call<BdCopy>("bd_mirror_seen", { id: p.id, ids: shown })));
        } catch (e) {
          showNotice((e as UiError).message);
        }
        render();
      }, "btn bd-copy-seen"), `bd-copy-seen:${p.id}`)
    : null;
  return h("div", { class: "notice bd-copy" }, ...lines.map((l) => h("p", {}, ...l.map((part) => (typeof part === "string" ? part : copyRef(p, part))))), seen);
}

/** Mockup C's board (epic strip, four lanes, card drawer) under the shared toolbar. */
export function boardView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const omitted = isGuestIn(p.id) ? (joinedIn(p.id)?.omitted_beads ?? 0) : 0;
  const note = omitted ? h("p", { class: "notice" }, `${omitted} more task${omitted === 1 ? "" : "s"} on ${callOwner("the owner", p.id)}'s board didn't fit and aren't shown here.`) : null;
  const linear = p.task_tracker === "linear";
  const tracker = isGuestIn(p.id) ? null :
    h("div", { class: "board-tracker" }, linear ? "Tasks in Linear" : p.task_tracker === "postgres" ? "Tasks in Postgres" : "Tasks in Beads",
      linear ? focusKeyed(button("Manage Linear", () => openLinear(p.id), "link"), `board-linear:${p.id}`) : null, syncButton(p));
  return h("main", { class: "board" }, problem ? unreachableBanner(p, problem) : null, noticeLine(), note, copyNote(p), tracker, content(p));
}
