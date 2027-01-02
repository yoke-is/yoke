import { filedUnsaid, helpTicket, helpTicketsVersion } from "./helpCard";
import { agentRequestControls } from "./agentRequestControls";
import { heldAgo } from "../heldLogic";
import { readingCard, readingMarker, type BeadFacts } from "../readingLogic";
import { readingAnswers, readingCard as readingCardView } from "./readingCard";
import { meetingsIn } from "../meetingLogic";
import { meetingCard, meetingsVersion } from "./meetingCard";
import { answersIn, readingsVersion } from "../readings";
import { agentChatLog, agentChatMac, agentChatMacs, agentPreview, interleaveByTime, logRow, projectChatEvents, type AgentChat } from "../agentChatLogic";
import { AGENT_LINE } from "../epicDiscussionLogic";
import { openAgentChatLog } from "./agentChatLogPanel";
import { chatPreferencePerson } from "../agentChatPreference";
import { agentPill, agentReferences, pillWords, repaintAgentPills } from "./agentReference";
import { mentionedAgent, seenAgents, type MentionWorld } from "../agentMentionLogic";
import { agents } from "../agents";
import { readsSame, setClocks } from "../arrivalRedraw";
import { openLive } from "./liveView";
import { closeSidePanels, openAgentPanel } from "./agentPanel";
import { messagePill, messageReferences } from "./messageReference";
import { call, initBeads, render, setView, state } from "../app";
import { keepAttachmentButton, keepMessageAction } from "./keepInLibrary";
import { drewAllAfterPress, earlierLabel, fillPage, laterLabel, listWindow, showAround, showEarlier, showLater, windowEnd, windowStart, type ListWindow } from "../listWindow";
import { beadIdsIn, beadLabel, pillDot, type Column } from "../boardLogic";
import { workLine, type WorkState } from "../workStateLogic";
import { beadChip } from "./beadChip";
import { writtenBy } from "../addAgent";
import { markIcon } from "./beadMark";
import { agentGroupsFrom, ownerAgentsFrom, askAgain, askInterrupt, cancelMessage, chat, deleteMessage, goOn, inWindow, interruptCook, interruptState, isAskingAgain, isCancelling, projectCooks, stillSending, threadTurns, writableAgents } from "../chat";
import { controlContext, factsContext, withContext } from "../context";
import { decodeCardChat, inCardOnly as saidInCard, movedKeys } from "../cardChatLogic";
import { isSelectionBlock } from "../drag/selection";
import { newChatPage, openNewChat } from "./newChat";
import { channelName, channelPeople, channelTurns, channelsOf, channelsPanel, currentChannel, groupsOf, hasChannels, limitedChannel, missingChannels, movableTo, moveThread, openListed, revealChannel, showChannel, threadNamed, type PinnedMessage } from "./channelsPanel";
import { channelOf, splitChannelTags } from "../channelsLogic";
import { HOST_ONLY, hostOnlyIds, imessageOrigin, withoutImessageMark } from "../imessageLogic";
import { hostOnlyLine } from "../channelsLogic";
import { button, focusKeyed, h, keepingFocus, mount, type Child } from "../dom";
import { pressInProgress } from "../pressHold";
import { onReaderScroll, READER_MS, STILL, whenStill } from "../scrollStill";
import { measureNarrowChat } from "../chatNarrow";
import { beadsLabel, kitchenLabel, peopleOnly, type KitchenStatus, type Project, type UiError } from "../logic";
import { environments } from "../registryLogic";
import { agentName, conciergeName, displayName, kindOf } from "../agentLogic";
import { retireText } from "../autoRetire";
import { cookMentionables, elapsed, notFiled, mentionables, mentionKey as handleKey, recipientMentions, pickupConfirmed, pickupDoubted, pickupUnsure, settledAsks, needsAnswer, eventKey, splitBeadIds, splitMentions, stripMarkers, waitingAsks, withoutStatusLine, waitState, waitingSince, retriesRanOut, isMine, authorName, authorPlace, queuedBehind, busyLeadLine, canDelete, sourceOfPart, SLOW_MS, AUTO_RETRIES, type ChatEvent, type Mentionable, type ReplyPart, type Turn, mentionSource, namesBead } from "../thread";
import { guestBanner, guestFacts, notSent, pendingTurns } from "../guest";
import { sendingTurns } from "./sendingTurns";
import { projectAccountableHost } from "./projectAccountable";
import { accountHandles, peopleMentions, wholeNames } from "../people";
import { isPersonMention, mentionAuthor, mentionsAny, spacedNameRuns, type PersonMention } from "../peopleMentionLogic";
import { groupMentions, isGroupMention, madeGroupMentions, reachesAgents, reachesPeople, type GroupMention } from "../groupMentionLogic";
import { browserStore, markOpened, mentionKey, mentionMarks, openedIn } from "../mentionMarksLogic";
import { initials } from "../memberAvatarsLogic";
import { photoKey, rosterKey } from "../ownerRoster";
import { memberAvatar, photoAt } from "../photos";
import { ownPhoto } from "../profile";
import { signedInPerson } from "../signin";
import { composer, replyTo, writeDecisionChange } from "./composer";
import { unblockDecision } from "./unblockDecision";
import { runAction, terminalDrawer } from "./terminalDrawer";
import { sessionNames } from "./sessionMembers";
import { agentFace, asFace, ownSpeaker, ownSpeakerKey } from "./messageFace";
import { helpCard, helpFace, helpOffers, isGreeting, placeHelpEmails } from "./helpCard";
import { HELP, isHelpTurn, offeredTicket, pendingTicket, readyHelpOffers, withoutTicket } from "../help";
import { markdown } from "./markdownView";
import { parseMarkdown } from "../markdown";
import { prText } from "./prPill";
import { saysPr } from "../prReferenceLogic";
import { withArci } from "./arciPill";
import { reviewBadge } from "./reviewBadge";
import { personFace, personPill, pressesPanel, repaintPersonPills } from "./personPill";
import { factsIn, placeBefore, togglePersonPanel } from "./personPanel";
import { redrawPersonCard } from "./personCard";
import { waitingRoom } from "./waitingRoom";
import { listedOwnerAgents } from "./ownerAgents";
import { fromOwnerAgent, isOwnerAgentMention, ownerAgentMentions } from "../ownerAgentsLogic";
import { agentAskCards } from "./agentAsks";
import { kindIcon } from "./kindIcon";
import { foldLabel, foldPosts, foldReplies, postFolds } from "../chatFoldLogic";
import { replyActions, quotedContext, type ReplyThread } from "./chatReply";
import { answersInThread, firstWords, groupTurns, mentionsFirst, nameFromAnswers, pageOf, privateIds, repliesLabel, summarize, threadLinkId, threadsIn, takesPart, threadsOf, threadText, threadTime, underRoot, type MyThread, type ThreadSummary, type Threads, type TurnGroup } from "../threadLogic";
import { closeThreadList, dropThread, newChatShown, openThread, pickThreads, pinnedThreads, setThread, threadsListed, threadsPick, threadUnread, type ThreadsPick } from "../threadOpen";
import { MOST, previewOn, type PreviewRow } from "./threadPreview";
import { mustMatch } from "../keptCheck";
import { eventCame, noting, read, same, stillTrue, type Made } from "../messageReads";
import { onlyRoomMarker } from "../thread";
import { decodeReply, quoteText, type ReplyReference } from "../replyLogic";
import { sourceAt } from "../replySources";
import { beingWritten, handoffOf } from "../frontLine";
import { followed, handoffWords, isLate, isReceived, waitsOn, type HandoffLine } from "../handoffLogic";
import { replyInThread, rootInThread } from "../threadLogic";
import { chatFilters, clearChatFilters, filteredWords, filterNeeds, filtersKey, filtersOn, fitsFilters, hasLink, hiddenWords, owedWords, pickChatFrom, startsAtEnd, toggleChatFlag, unfilterSent, wholeThread, type ChatFlag, type ThreadFacts } from "../chatFilterLogic";
import { filterControl, type Filter } from "./filterMenu";
import { folded, imageTools } from "./imageFeedback";
import { reactionAdd, reactionRow } from "./reactions";
import { isReaction, takenBack } from "../imageFeedbackLogic";
import type { ImageTools } from "./messageImage";
import { sentAttachments, sketchId, type SentFile } from "../attachLogic";
import { sentAttachmentStrip } from "./attachmentTile";
import { attachedButtons, downloadAll, messagePictures, pictureTools } from "./pictureActions";
import { editSketch } from "./attachments";
import { openChatScreenshot } from "./chatScreenshot";
import { chatNotice, unreachableBanner, unreachableProblem } from "./status";
import { chatRestart } from "./kitchenRestart";
import { firstChatGuide } from "./firstChatGuide";
import { teamLine } from "./team";
import { promptRail, type Rail, type RailAnswer, type RailPrompt } from "./promptRail";
import { watchMentionsRead } from "./mentionReading";
import { currentInbox, openInboxFor, openTaskAsk } from "./inboxView";
import { needsYouTasks } from "./needsYouTasks";
import { openAsksIn } from "../taskAsks";
import type { InboxItem } from "../inboxLogic";
import { agentNamesFrom, firstLine, mentionHandlesFrom, showMessagesWith, speaksToPerson } from "../attention";
import { promptCards as everyPromptCard } from "./promptCard";
import { realPrompts } from "../agentPrompts";
import { GENERAL } from "../channelsLogic";
import { channelsFrom } from "../attention";
import { mentionChannels } from "./channelsPanel";
import { roomMembers, waitingCards } from "../room";
import { listenButton, redrawListen } from "./listenButton";
import { chatHidden, chatShown, readNewReply } from "./readAloudSwitch";
import { copyButton, copyableReply } from "./copyButton";
import { withImages } from "../chatImages";
import { icon, iconButton } from "./icons";
import { msgMenu } from "./msgMenu";
import { canShareSecretItem, secretLinkButton } from "./secretLinkButton";
import { openAudit, openDialog, openJobs, openLinear } from "./dialogs";
import { ArrowDown, AtSign, Check, CircleDot, Link, MessageSquareWarning, Pin, Trash2, User } from "lucide";
import { memoryPill } from "./memoryReference";
import { unwrapPills } from "./pillParens";
import { splitMemoryKeys } from "../memoryLogic";
import { followedIn } from "./threadFollow";
import { splitLibraryRefs } from "../libraryRefLogic";
import { libraryCard, libraryPill } from "./libraryPill";
import { focusMemory, savedMemory, savedMemoryList, savedTrail } from "./memoryView";
import { connectionsRunning } from "../stopSignal";
import { deliveryDetail, deliveryUnconfirmed, FROM_LIST, lookedFor, noAnswerYet, unconfirmedSend } from "../thread";
import { aiStatusNow } from "./listenButton";
import { readAloudOffered } from "../speech/speaker";
import type { AgentState } from "../logic";
import { readAloudVoice } from "../voices";
import { browserGuest } from "../platform";
import { requestLine } from "../serverProjectLogic";
import { admittedOwner, callOwner, isGuestIn, joinedIn, onServer, ownProjects, roleIn, viewerIn } from "../role";
import { mayCancel } from "../steerLogic";
import { withSettingsLinks } from "../settingsLink";
import { readableTurns } from "./channelsPanel";
import { spelled } from "../spelledName";
import "../toolsInView";

/** Which board column's colour each work state's mark takes. */
const WORK_COLUMN: Record<WorkState, Column> = { received: "backlog", assigned: "backlog", working: "in_progress", blocked: "blocked", done: "done" };

// The thread's scroll box and its prompt rail are kept per project. A redraw of the same chat
// leaves them mounted; switching projects detaches them, which resets the box's scroll, so its
// position is put back after.
// Only the newest turns are drawn (see `listWindow`): a redraw costs about as much as the rows it draws.
/** `pinned`: the scrollTop of the latest jump to the end, while the view follows the end (until
 *  the reader scrolls elsewhere or the view is put somewhere else). `anchor`: the reader's place
 *  further up, until they scroll. `grown` watches the drawn thread's size and the view's, so the view follows
 *  growth the redraw didn't cause (an image's size arriving, a line more in the message box), at the end or at the anchor.
 *  `seen`: the messages (turns and replies, by id) of the channel on screen at the last draw, drawn
 *  or beyond the window. `unseen`: one not among them came while the reader wasn't at the end,
 *  which the `pill` offers to go to. `main` and `box` hold the thread on the page across redraws
 *  (see `mount`). `below`: how far the reader is from the end, held as `anchor` is where no message
 *  could be read for one.
 *  `next` puts the latest redraw's messages on the page, once the reader's position can be trusted
 *  (see `step`); `callOff` stops waiting for that. `pressed`: something in the thread is being
 *  pressed, whose redraw doesn't wait for a scroll to end. `filling` calls off the
 *  wait to draw older turns above a reader who left the end (see `fillAbove`). `postFolds`: the
 *  folded runs of posts on the page, by their first post. `slowAt`: when the last slow redraw ended.
 *  `places`: where the reader left each channel, by its id (see `changeChannel`).
 *  `pastGuide`: the reader scrolled to the end of an empty chat, past the first-chat guide's heading. */
interface Scroller { el: HTMLElement; rail: Rail; top: number; pastGuide?: boolean; win: ListWindow; places: Map<string, Place>; fromBottom: number | null; filling?: () => void; reading?: Anchor | null; below: number | null; factsOpen: boolean; pinned: number | null; anchor: Anchor | null; restore: ScrollRestore | null; back: Back | null; unseen: boolean; seen?: { channel: string; ids: Set<string> }; pill?: HTMLButtonElement; main?: HTMLElement; box?: HTMLElement; col?: HTMLElement; inputAt?: number; pressed?: boolean; next?: Next; callOff?: () => void; slowAt?: number; postFolds?: Map<string, HTMLElement>; grown?: ResizeObserver; earlier?: HTMLButtonElement; later?: HTMLButtonElement }
/** `kept`: the thread was on the page when the redraw began, so a redraw leaves it mounted, and
 *  `at` its scroll when `anchor` was read: a scroll under way (a trackpad's glide) moves it on. */
interface ScrollRestore { anchor: Anchor | null; target: string | null; refocus: boolean; kept: boolean; at: number }
/** What a redraw made, to go on the page in one step: `show` puts it there and answers with the
 *  message to go to, if one was asked for. `first`: the oldest turn it draws. */
interface Next { show: () => string | null; refocus: boolean; first: string | null }
/** Where the reader was reading when New messages or Send took the view to the end: its place
 *  (`anchor`, or `top` when that message is gone), what was on screen and when it was left. */
interface Back { anchor: Anchor; top: number; seen: Set<string>; at: number }
/** The reader's place as the top visible message and how far its top sits from the view's top.
 *  `id` names a reply by its event, not its place: a late progress note sorts before a turn's
 *  final reply, so `key` (`turn#n`) can name a different reply after a redraw. */
interface Anchor { id: string; key: string; offset: number }
/** Where the reader left a channel: the messages drawn and their place among them, and which they
 *  had there then, so what came in while they were away is offered as new. */
type Place = Pick<Scroller, "win" | "top" | "anchor" | "seen" | "unseen">;
const scrollers = new Map<string, Scroller>();
/** Where the browser clamps a view at the end: rounding a fractional scrollTop leaves up to a
 *  pixel, and any real scroll up moves further than that. */
const AT_END_PX = 1;
/** How long the thread is still before the reader's place is read again after a scroll. */
const SETTLED_MS = 150;
/** Whether the reader is scrolling the thread now. Nothing here writes the scroll position then: a
 *  write would stop a glide. The browser's own scroll anchoring stays off (`overflow-anchor: none` in styles.css):
 *  WebKit's moves the reader by the height of what is added below them. */
const readerScrolling = (s: Scroller) => s.inputAt !== undefined && performance.now() - s.inputAt < READER_MS;

/** How long the rail marks the place a reader left by pressing New messages or Send, and how long that mark then takes to fade. */
export const BACK_MS = 30_000;
export const BACK_FADE_MS = 4_000;

/** Turns added by each "Show earlier" press, and drawn once a reader scrolls up from the end. */
export const CHAT_PAGE = 100;
/** Turns drawn while the reader is at the end, where every message that arrives redraws them. */
export const CHAT_OPENING = 30;

/** A message to bring into view at the next draw of its project's thread (see `showInChat`). */
let jump: { project: string; key: string; until: number; thread?: boolean; focus?: boolean } | null = null;
/** How long a jump waits for its message to be drawn (the thread may still be loading); then it's dropped. */
export const JUMP_MS = 3000;
/** The message shown that way, highlighted until `until` across redraws, which rebuild it. */
let shown: { project: string; key: string; until: number } | null = null;
/** How long a message shown from elsewhere stays highlighted. */
export const SHOWN_MS = 2000;

/** Switch to the chat and bring one message into view, highlighted: `key` is a turn's id, or `turn#n` for its nth reply. `thread` opens its thread too, and `focus` puts the keyboard there. */
export function showInChat(project: string, key: string, onMissing?: () => void, thread = false, focus = false) {
  // The chat drops an agent's own line once it is answered; the agents' log keeps every one.
  if (key.startsWith(AGENT_LINE)) {
    setView("chat");
    openAgentChatLog(project);
    return;
  }
  closeThreadList();
  const requested = { project, key, until: onMissing ? Infinity : Date.now() + JUMP_MS, thread, focus };
  jump = requested;
  if (onMissing) setTimeout(() => {
    if (jump !== requested) return;
    jump = null;
    if (state.selected === project && state.mode.kind === "view" && state.view === "chat") onMissing();
  }, 10_000);
  // Pressed on a page of its own, such as People: the chat is drawn only once that is left.
  if (state.mode.kind !== "view") state.mode = { kind: "view" };
  setView("chat");
}

/** A waiting reply opens the question itself, rather than the message it replied to. */
export function answerKey(item: Pick<InboxItem, "key" | "at" | "text">, turn: Turn | undefined): string {
  const replies = turn?.replies ?? [];
  let fallback = item.key;
  for (let n = replies.length - 1; n >= 0; n--) {
    const r = replies[n];
    if (!r.isFinal || r.note || r.at !== item.at) continue;
    const key = `${item.key}#${n}`;
    if (r.text === item.text) return key;
    // Publishing a linked page can rewrite the reply's text between storage and rendering.
    if (fallback === item.key) fallback = key;
  }
  return fallback;
}

export function showAnswerInChat(item: InboxItem) {
  showInChat(item.project, answerKey(item, threadTurns(item.project).find((t) => t.id === item.key)));
}

/** The @-names drawn in chat. Owners and Collaborators can address the room's agents,
 *  including its Concierge. The host can also address other projects, Plow chats and Help. */
export function knownMentions(p: Project, by: "host" | "guest" = isGuestIn(p.id) ? "guest" : "host"): Mentionable[] {
  // Agents' names first, then people's, then the groups in whatever names are left, then the
  // Owners' own agents, whose names their people picked: none is Help's, which a guest writes to too,
  // nor one an agent here is shown by, which its pill answers to. A group someone made takes only a
  // name none of these has, so making one never changes who a message goes to.
  const withPeople = (cooks: Mentionable[]) => {
    const people = peopleMentions(p, cooks.map((k) => k.handle));
    const everyone = [...cooks, ...groupMentions(p.id, [...cooks, ...people].map((k) => k.handle)), ...people];
    const taken = [...everyone.map((k) => k.handle), ...rosterOf(p).map((a) => agentName(p, a, agents.aliases[p.id])), "help"];
    const owned = onServer(p.id) ? [] : ownerAgentMentions(listedOwnerAgents(p), taken);
    return [...everyone, ...madeGroupMentions(p.id, groupsOf(p.id), [...taken, ...owned.map((k) => k.handle)]), ...owned];
  };
  if (by === "guest") return withPeople([...(onServer(p.id) ? [] : mentionables([p])), ...cookMentionables(p.id, projectCooks(p))]);
  const joined = isGuestIn(p.id);
  return withPeople([...recipientMentions(p, joined ? [p] : ownProjects(), projectCooks), ...Object.keys(joined ? {} : chat.bots.aliases).map((a) => ({ handle: a, project: "", label: `@${a}` })), { handle: "help", project: "", label: HELP }]);
}

// The groups that send to every agent, unless a person has the name.
agentGroupsFrom((p) => knownMentions(p).filter((m) => isGroupMention(m) && reachesAgents(m.group)).map((m) => m.handle));

ownerAgentsFrom((p) => knownMentions(p).filter(isOwnerAgentMention));

// The viewer's own handles, as the chat marks them: none where an agent has the name. @all and
// @all-people mention every person, the viewer included.
export const ownHandles = (p: Project) => handlesOf(p, (m) => (isPersonMention(m) && !!m.person.self) || (isGroupMention(m) && reachesPeople(m.group)));
/** The viewer's own name's handles alone: what makes their own message a reminder to themself. */
export const selfHandles = (p: Project) => handlesOf(p, (m) => isPersonMention(m) && !!m.person.self);
function handlesOf(p: Project, own: (m: Mentionable) => boolean): string[] {
  const known = knownMentions(p);
  return [...known.filter(own).map((m) => m.handle), ...accountHandles(p, known.map((m) => m.handle))];
}
mentionHandlesFrom(ownHandles);
agentNamesFrom((p) => {
  const projects = isGuestIn(p.id) ? [p] : ownProjects();
  return {
    leads: projects.map(conciergeName),
    agents: [...mentionables(projects, p).map((m) => m.handle), ...projectCooks(p).flatMap((c) => [c.name, c.label]), ...sessionNames(p.id), ...(isGuestIn(p.id) ? [] : Object.keys(chat.bots.aliases))],
    // Clear of no one: a project can have the viewer's own name.
    viewer: [...ownHandles(p), ...peopleMentions(p, []).filter((m) => m.person.self).map((m) => m.handle), ...accountHandles(p, [])],
  };
});
channelsFrom({
  ...mentionChannels,
  listed(project) {
    const p = state.projects.find((x) => x.id === project);
    if (!p) return null;
    // New chat covers the channel, so none of its messages are on screen.
    if (newChatShown(project)) return () => false;
    if (!threadsListed(project)) return null;
    const root = openThread(project)?.root;
    return (id) => !!root && channelThreads(p).threads.top(id) === root;
  },
  folded(project) {
    const p = state.projects.find((x) => x.id === project);
    if (!p) return () => false;
    const { groups, threads } = channelThreads(p);
    const open = openThread(project)?.root;
    return (id, answer) => {
      const group = groups.find((g) => g.some((t) => t.id === id));
      if (!group) return false;
      const root = threads.top(id);
      const asked = group.find((t) => t.id === id)!;
      const inThread = root !== group[0].id || (answer !== null && replyInThread(asked, asked.replies.find((r) => r.key === answer)));
      return inThread && open !== root;
    };
  },
});
showMessagesWith((project, key) => showInChat(project, key));

/** `wholeNames(p)`, read once, when first needed: a long message asks for them at every run of its text. */
function wholeNamesOnce(p: Project): () => PersonMention[] {
  let names: PersonMention[] | undefined;
  return () => (names ??= wholeNames(p));
}

/** The people an @name in `p` can show, `known` being all it can name. A first name an agent has is the agent's. */
const shownPeople = (whole: readonly PersonMention[], known: readonly Mentionable[]) => [...whole, ...known.filter(isPersonMention)];

/** A mention of one of the project's people: their face and the name they were mentioned by, set
 *  as an agent's pill is. The @ stays in the pill's text, so a copy of the message keeps it, but
 *  takes no room. In a project this Mac runs, it opens their side panel, as their name on a message does, and
 *  pressed again closes it; one with no panel to open (`mentionAuthor`) doesn't press. */
function personMentionPill(p: Project, m: PersonMention, written: string): HTMLElement {
  const face = memberAvatar(initials(m.label), m.label, m.person.self ? ownPhoto() : photoAt(m.person.photo), null);
  const name = written.replace(/^@/, "");
  const words = h("span", { class: "person-name" }, ...(name !== written ? [h("span", { class: "mention-at" }, "@")] : []), name);
  const look = `mention person-mention${m.person.self ? " you" : ""}`;
  const who = mentionAuthor(m.person, isGuestIn(p.id));
  if (!who) return h("span", { class: look, title: spelled(m.label) }, face, words);
  const pill = pressesPanel(button([face, words], () => togglePersonPanel(p, who), look), p, who);
  // Not a `title`: its tooltip would show beside their card (personCard.ts).
  pill.setAttribute("aria-description", spelled(m.label));
  return pill;
}

/** A group's @name, marked as the reader's when it reaches them. */
const groupMentionPill = (group: GroupMention, written: string) =>
  h("span", { class: `mention${reachesPeople(group.group) ? " you" : ""}`, title: group.label }, written);

/** `ownHandles`, worked out once for each draw: it takes a list of everyone in the project. */
const drawnHandles = new WeakMap<object, string[]>();
function handlesInDraw(p: Project): string[] {
  if (drawing?.project !== p.id) return ownHandles(p);
  const me = drawnHandles.get(drawing) ?? ownHandles(p);
  drawnHandles.set(drawing, me);
  return me;
}

/** Sets apart a message that @-mentions the reader, by the rule that marks it blue in the rail. In what an
 *  `agent` wrote, that is also their whole name with its spaces, which is drawn as their pill. */
function namesYou(p: Project, text: string, own: boolean, agent = false): string {
  if (!text.includes("@")) return "";
  const written = () => agent && spacedNameRuns(mentionSource(text), knownMentions(p).filter(isPersonMention)).some((run) => typeof run !== "string" && run.mention.person.self);
  return mentionsAny(text, own ? selfHandles(p) : handlesInDraw(p)) || written() ? " names-you" : "";
}

/** What an @name in `p` can name, as the window knows it now. */
export function mentionWorld(p: Project): MentionWorld {
  return {
    projects: state.projects,
    known: knownMentions(p),
    roster: (id) => {
      const status = state.status.get(id);
      return status && typeof status === "object" && "agents" in status ? status.agents : [];
    },
    aliases: (id) => agents.aliases[id],
    bots: Object.keys(chat.bots.aliases),
  };
}

/** The pill of the agent named by `written` (its @name), or null when it names no agent: one of
 *  `p`'s, another project's Concierge or agent, or a Plow chat's. Every agent's pill looks alike:
 *  its runtime's icon and its name, the name it goes by in whatever case it was typed. */
function agentMentionPill(p: Project, written: string): HTMLElement | null {
  const found = mentionedAgent(p, written, mentionWorld(p));
  if (!found) return null;
  const said = `@${found.name}`;
  const project = state.projects.find((x) => x.id === found.project);
  if (found.agent && project) return agentPill(project, found.agent, said, openAgentPanel);
  // One whose roster isn't read here (or a Plow chat's) has no live view or state to show.
  return h("span", { class: "chip agent-pill", title: found.name }, ...pillWords(kindOf(found.kind), said));
}

/** Whether what was said inside an Inbox card stays there: all but the viewer's own message whose
 *  arrival Yoke couldn't confirm and that has no answer past the wait, which only the chat offers to
 *  ask again, or that Yoke couldn't send; it stays once asked again, until answered. One already
 *  taken to the chat is there in the message that took it. A card writes to its own project's lead,
 *  so `t.to` is the thread it is in. */
const inCardOnly = (t: Turn) => saidInCard(t)
  && !(isMine(t, viewerIn(t.to)) && (t.onceNotSent || Date.now() - t.at >= SLOW_MS && t.unconfirmed !== undefined) && !t.answered && !t.cancelled
    && !movedKeys(threadTurns(t.to).filter((x) => !x.cancelled), decodeCardChat(t.context)!.card)?.has(t.id));

/** Questions asked about a selection, which stay in their Ask window: all but one the person may
 *  need to act on once the Ask window is closed (an answer waiting on them, one that couldn't be sent
 *  or no answer past the wait, which the chat offers to ask again), and one where Help offered a
 *  ticket, whose card and link only the chat shows. */
function askWindowOnly(p: Project, now = Date.now()): Set<string> {
  const asked = threadTurns(p.id).filter((t) => isSelectionBlock(t.context) && !offeredTicket(t) && (t.answered || t.cancelled || !t.onceNotSent && now - t.at < SLOW_MS)).map((t) => t.id);
  if (!asked.length) return new Set();
  const waiting = new Set(waitingAsks(chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p)).map((e) => e.id));
  return new Set(asked.filter((id) => !waiting.has(id)));
}

/** The thread the chat shows: everything but what was said inside an Inbox card and not moved
 *  here, and what stays in an Ask window. */
export const chatTurns = (p: Project) => {
  const askOnly = askWindowOnly(p);
  return readableTurns(p.id, threadTurns(p.id)).filter((t) => !inCardOnly(t) && !askOnly.has(t.id));
};

/** What the chat shows: the channel on screen. */
const mainTurns = (p: Project) => channelTurns(p.id, chatTurns(p));

/** The channel on screen's messages in `p`, in threads. */
function channelThreads(p: Project, turns = mainTurns(p)) {
  const { groups, firstId } = groupTurns(turns);
  const threads = threadsIn(groups, firstId);
  return { groups, firstId, threads };
}

/** How the channel draws the message a thread hangs from: a posted one is its first reply. */
const topKey = (turns: readonly Turn[], id: string) => (turns.find((t) => t.id === id)?.posted ? `${id}#0` : id);

/** Open the thread message `id` is in beside the chat. False when it has none: Help's, or a message
 *  that isn't in the channel on screen. */
export function openThreadOf(p: Project, id: string, show?: string): boolean {
  const { groups, threads } = channelThreads(p);
  const root = groups.find(([first]) => first.id === threads.top(id))?.[0];
  if (!root || isHelpTurn(root)) return false;
  setThread(p.id, root.id, show);
  return true;
}

/** Whether `t` is between a person and this project's Concierge. */
const withLead = (p: Project, t: Turn) => t.posted || (t.to === p.id && !t.cook && !t.bot);

/** What a message written in the thread under `root` answers: the newest answer there, so it goes to
 *  whoever gave it, else the message the thread hangs from. A posted message goes to the Concierge,
 *  so a newer one is it only where the thread was with this project's Concierge already, or while it
 *  waits on the person; never in a channel the Concierge isn't in. Marked as the thread's own
 *  choice. */
export function threadReply(p: Project, root: string): ReplyReference | null {
  const { groups, threads } = channelThreads(p);
  const top = groups.find(([first]) => first.id === root);
  if (!top) return null;
  let newest = { at: -Infinity, key: topKey(top, root), lead: withLead(p, top[0]) };
  const all = [top, ...(threads.under.get(root) ?? [])].flat();
  for (const t of all) {
    if (answersInThread(t)) t.replies.forEach((r, n) => { if (r.isFinal && !r.note && !onlyRoomMarker(r.text) && r.at >= newest.at) newest = { at: r.at, key: `${t.id}#${n}`, lead: withLead(p, t) }; });
  }
  const events = chat.threads.get(p.id) ?? [];
  const posts = limitedChannel(p.id) ? [] : all.filter((t) => t.posted && t.id !== root && t.at >= newest.at);
  const waiting = posts.length && !newest.lead ? new Set(waitingAsks(events, viewerIn(p.id), writableAgents(p)).map((e) => e.id)) : null;
  for (const t of posts) {
    if ((!waiting || waiting.has(t.id)) && t.at >= newest.at) newest = { ...newest, at: t.at, key: `${t.id}#0` };
  }
  const ref = sourceAt(events, newest.key) ?? sourceAt(events, topKey(top, root));
  return ref && { ...ref, unchosen: true };
}

/** Who started a thread, as its From filter keys and names them. */
function starter(p: Project, [first]: TurnGroup): { key: string; name: string } {
  if (isMine(first, viewerIn(p.id))) return { key: "you", name: "You" };
  if (first.posted) {
    const agent = first.replies[0]?.from || first.cook;
    return { key: `agent|${agent || ""}`, name: agent || answererOf(p, first) };
  }
  const { role, id, name } = first.author;
  return { key: `person|${role}|${id ?? name}`, name: factsIn(p, first.author).name };
}

/** What each filter asks of the threads in `p`. */
function threadFacts(p: Project, threads: Threads): (top: TurnGroup) => ThreadFacts {
  const due = waitingOn(p);
  const viewer = viewerIn(p.id);
  const me = ownHandles(p);
  const pinned = new Set(pinnedThreads(p.id));
  let mentions: Set<string> | null = null;
  return (top) => {
    const turns = wholeThread(top, threads.under);
    return { from: () => starter(p, top).key, is: {
      needs: () => turns.some((t) => due.has(t.id)),
      unread: () => {
        const sum = summarize(top, threads.under.get(top[0].id) ?? [], (t) => isMine(t, viewer), p.id);
        if (sum?.lastOther && threadUnread(p.id, top[0].id, sum.lastOther)) return true;
        mentions ??= new Set(unopenedMentions(p, mainTurns(p), inboxAnswers(p)).map((t) => t.id));
        return turns.some((t) => mentions!.has(t.id));
      },
      mine: () => takesPart(turns, viewer, me),
      link: () => hasLink(turns),
      pinned: () => pinned.has(top[0].id),
    } };
  };
}

/** What the filters last left in the channel on screen. */
let filtered: { key: string; ids: Set<string>; all: number; /** Hidden, and waiting on the person. */ owed: number } | null = null;
const filteredKey = (p: Project) => JSON.stringify([p.id, currentChannel(p.id), filtersKey(chatFilters(p.id, currentChannel(p.id)))]);

/** The threads of `tops` that the channel's filters leave. What waits on the person outside any thread (an agent
 *  at a prompt, someone asking to join) isn't theirs to hide. One open beside the chat stays while it is read,
 *  since opening it can be what makes it fit no more. */
function filterThreads(p: Project, tops: TurnGroup[], threads: Threads): TurnGroup[] {
  const f = chatFilters(p.id, currentChannel(p.id));
  if (!filtersKey(f)) {
    filtered = null;
    return tops;
  }
  const key = filteredKey(p);
  const facts = threadFacts(p, threads);
  const reading = openThread(p.id)?.root;
  const stays = filtered?.key === key && !!reading && filtered.ids.has(reading) ? reading : null;
  const shown = tops.filter((top) => top[0].id === stays || fitsFilters(f, facts(top)));
  const ids = new Set(shown.map(([first]) => first.id));
  filtered = { key, ids, all: tops.length, owed: tops.filter((top) => !ids.has(top[0].id) && facts(top).is.needs()).length };
  return shown;
}

/** A message asked for from elsewhere is shown even when the filters hide it: they come off. */
function unfilterForJump(p: Project) {
  const channel = currentChannel(p.id);
  if (jump?.project !== p.id || Date.now() >= jump.until || !chat.threads.has(p.id) || !filtersKey(chatFilters(p.id, channel))) return;
  const { groups, threads } = channelThreads(p);
  const root = threads.top(jump.key.split("#")[0]);
  const shown = filterThreads(p, groups.filter(([first]) => threads.top(first.id) === first.id), threads);
  if (!shown.some(([first]) => first.id === root)) clearChatFilters(p.id, channel);
}

/** The person sent a message in the channel itself: it goes to its end, out of its filters, which could
 *  hide what they just wrote. */
export function sentInChannel(project: string) {
  if (unfilterSent(project, currentChannel(project))) render();
  else chatToEnd(project);
}

const clearFilters = (p: Project) => {
  clearChatFilters(p.id, currentChannel(p.id));
  render();
};

/** Under a filtered channel: how many threads it leaves out, how many of those need the person, and the way to each. */
function hiddenByFilters(p: Project): HTMLElement | null {
  const now = filtered?.key === filteredKey(p) ? filtered : null;
  if (!now || (now.ids.size === now.all && now.all)) return null;
  return h("p", { class: "filter-hidden" }, now.ids.size ? null : "No threads fit these filters. ", now.all ? `${hiddenWords(now.all - now.ids.size)} ` : null,
    now.owed ? focusKeyed(button(owedWords(now.owed), () => {
      filterNeeds(p.id, currentChannel(p.id));
      render();
    }, "link filter-owed"), "filter-owed", "filter-hidden-clear", "filter:chat") : null, now.owed ? " · " : null,
    focusKeyed(button("Clear filters", () => clearFilters(p), "link"), "filter-hidden-clear", "filter:chat"));
}

/** The filters Chat's menu offers for the channel on screen. */
function chatFilterList(p: Project): Filter[] {
  const channel = currentChannel(p.id);
  const f = chatFilters(p.id, channel);
  const { groups, threads } = channelThreads(p);
  const tops = groups.filter(([first]) => threads.top(first.id) === first.id);
  const facts = threadFacts(p, threads);
  const flag = (key: ChatFlag, label: string, glyph: Filter["icon"]): Filter => ({ key, label, icon: glyph, on: f.flags.has(key), press: () => {
    toggleChatFlag(p.id, channel, key);
    render();
  } });
  const people = new Map(tops.map((top) => starter(p, top)).map(({ key, name }) => [key, name]));
  return [
    { ...flag("needs", "Needs your answer", MessageSquareWarning), count: tops.filter((top) => facts(top).is.needs()).length },
    { key: "from", label: "From", icon: User, on: f.from !== null, options: [...people].sort(([a, x], [b, y]) => Number(b === "you") - Number(a === "you") || x.localeCompare(y)).map(([key, label]) => ({ key, label, on: f.from === key, press: () => {
      pickChatFrom(p.id, channel, key);
      render();
    } })) },
    flag("unread", "Unread", CircleDot),
    flag("mine", "Includes me", AtSign),
    flag("link", "Has a link", Link),
    flag("pinned", "Pinned", Pin),
  ];
}

/** Chat's filters for its bar, with what they leave while any is on. None beside a page shown in place of the channel. */
export function chatFilterBar(p: Project): { words: HTMLElement | null; control: HTMLElement } | null {
  if (threadsListed(p.id) || newChatShown(p.id) || !chat.threads.has(p.id)) return null;
  const on = filtersOn(chatFilters(p.id, currentChannel(p.id)));
  const now = on && filtered?.key === filteredKey(p) ? filtered : null;
  return {
    words: now && h("span", { class: "chat-filtered", title: `${filteredWords(now.ids.size, now.all)} shown` }, h("b", {}, "Filtered:"), ` ${filteredWords(now.ids.size, now.all)}`),
    control: filterControl("chat", on, () => chatFilterList(p), () => clearFilters(p)),
  };
}

/** The chat's one column: the thread, then the composer. */
export function chatView(p: Project): HTMLElement {
  const problem = unreachableProblem(p);
  const s = scroller(p.id);
  const began = performance.now();
  const pendingRestore = s.restore;
  // A reply can redraw the thread before the browser dispatches the user's scroll event.
  rememberScroll(s, true);
  // Read here, before anything changes, so it lays nothing out.
  const wasAt = s.el.scrollTop;
  const left = pendingRestore ?? placeNow(s);
  const known = knownMentions(p, "host");
  // A message asked for from elsewhere opens the channel it is in. An agent's line that waits on the
  // person is in every one.
  const channelsRead = jump?.project !== p.id || (chat.threads.get(p.id) ?? []).some((e) => e.type === "agent_chat" && e.id === jump?.key) || revealChannel(p.id, jump.key, jump);
  unfilterForJump(p);
  // Filtered, a channel is a list of its own: turning a filter on starts at its end, and turning them all
  // off goes back to where the reader was.
  const filters = chatFilters(p.id, currentChannel(p.id));
  const listKey = currentChannel(p.id) + filtersKey(filters);
  const switched = !!s.seen && s.seen.channel !== listKey;
  if (!filtersOn(filters) && startsAtEnd(p.id, currentChannel(p.id))) s.places.delete(listKey);
  const place = switched ? changeChannel(s, left, listKey) : left;
  // The channel list, drawn with this redraw, takes a message on screen out of this channel.
  const drawn = switched ? [] : [...(s.seen?.ids ?? [])].filter((id) => !id.includes("#")).map((id) => ({ id }));
  const refiled = channelTurns(p.id, readableTurns(p.id, drawn)).length < drawn.length;
  // What the reader asked for doesn't wait for a scroll before it to end: another channel, a
  // message to go to, what a press in the thread changed. Older messages already waiting for it
  // (`next`) go on waiting.
  const asked = !!s.pressed || (s.fromBottom !== null && !s.next) || jump?.project === p.id || switched;
  if (asked) s.inputAt = undefined;
  const turns = mainTurns(p);
  const { groups: all, threads } = channelThreads(p, turns);
  // What answers a message is in its thread, not here.
  const unfiltered = all.filter(([first]) => threads.top(first.id) === first.id);
  const viewer = viewerIn(p.id);
  const answers = currentInbox().answer.filter((item) => item.project === p.id);
  const answerIds = new Set(answers.map((item) => item.key));
  if (jump && Date.now() >= jump.until) jump = null;
  if (jump?.project === p.id) {
    const id = jump.key.split("#")[0];
    const t = turns.find((x) => x.id === id);
    const root = threads.top(id);
    if (t && (jump.key.includes("#") ? replyInThread(t, t.replies[Number(jump.key.split("#")[1])]) : false) || (t && !unfiltered.some((group) => group.includes(t)))) {
      setThread(p.id, root, jump.key.includes("#") ? jump.key : topKey(turns, id));
      jump.key = topKey(turns, root);
    } else if (t && jump.thread && !isHelpTurn(t)) setThread(p.id, root);
    else if (t && openThread(p.id)?.root !== root) dropThread();
    const opened = openThread(p.id);
    if (t && jump.focus && opened) {
      opened.focus = true;
      jump.focus = false;
    }
  }
  const reading = openThread(p.id);
  if (reading && chat.threads.has(p.id) && !unfiltered.some(([first]) => first.id === reading.root)) dropThread();
  const groups = filterThreads(p, unfiltered, threads);
  // A message asked for from elsewhere is drawn even when it is older than the window.
  // So is a Concierge question (a reply, post or bot line) still waiting on the person: its event
  // id is its turn's id. Waiting agent lines are placed separately (see `chatMessages`).
  const asks = openAsks(p);
  const wanted = asks.filter((e) => e.type !== "agent_chat").map((e) => threads.top(e.id));
  for (const key of answerIds) wanted.push(threads.top(key));
  // So is the first message of a thread where the viewer's own didn't go.
  if (isGuestIn(p.id)) for (const m of channelTurns(p.id, joinedIn(p.id)?.outbox ?? [])) {
    const root = notSent(m) ? threads.goesTo(m.context) : null;
    if (root) wanted.push(root);
  }
  // An unopened message that @-mentions the viewer isn't: it can be thousands of messages back, and
  // each redraw costs about as much as what it draws. Its mark waits at the rail's end (`show`).
  const mentioned = mentionMarks(turns, viewer, ownHandles(p), openedIn(browserStore(), p.id), answerIds, Date.now(), selfHandles(p));
  // Nor is a message Yoke has stopped asking about unanswered, which stays so however old it gets.
  const unanswered = unansweredMarks(p, turns);
  // The place New messages or Send left stays drawn while its mark can take the reader back there.
  const backId = s.back?.anchor.key.split("#")[0];
  if (backId) wanted.push(threads.top(backId));
  const ids = groups.map(([first]) => first.id);
  if (jump?.project === p.id) {
    const id = jump.key.split("#")[0];
    showAround(s.win, ids, threads.top(id));
  }
  const start = windowStart(s.win, ids, wanted);
  const end = windowEnd(s.win, ids);
  const made = { ...s.win };
  s.earlier ??= button("", () => earlier(s), "link chat-earlier");
  s.earlier.textContent = earlierLabel(s.win, start);
  s.later ??= button("", () => {
    const { groups: now, threads } = channelThreads(p);
    showLater(s.win, filterThreads(p, now.filter(([first]) => threads.top(first.id) === first.id), threads).map(([first]) => first.id));
    render();
  }, "link chat-earlier chat-later");
  s.later.textContent = laterLabel(s.win, ids.length - end);
  const refocus = drewAllAfterPress(s.win, start);
  const guest = isGuestIn(p.id);
  const prompts: RailPrompt[] = [];
  chatShown(p.id, s.el.isConnected);
  // The column stays and only what changed in it is swapped, so the browser keeps the reader's place.
  const col = (s.col ??= h("div", { class: "col" }));
  // The messages are the slow part, made ahead of the change to the page. The rest is made with it:
  // some of it holds fields kept across redraws, which making it takes off the page.
  const messages = windowed(p, groups, start, end, wanted, s.later, known, prompts, answerIds, threads);
  const historyLine = start ? null : historyStart(p);
  s.pill ??= newMessagesPill(p.id);
  const seen = { channel: listKey, ids: new Set(groups.flat().flatMap((t) => [t.id, ...t.replies.filter((r) => !replyInThread(t, r)).map((r) => r.key)])) };
  const inChannelItself = (context: string | undefined) => threads.goesTo(context) === null;
  const show = (): string | null => {
    // A filter's list is short, and asked for: nothing in it folds.
    const thread = filtersOn(filters) ? messages : withPostsFolded(s, messages, place.kept ? null : place.anchor);
    mount(col, sameAsBefore(col, [filtersOn(filters) ? null : h("div", { class: "facts-box" }, guest ? guestFacts(p) : facts(p)), ...(start ? [s.earlier!] : []), historyLine, ...thread, startHere(p), ...pendingTurns(p, inChannelItself), ...sendingTurns(p, inChannelItself), ...promptCards(p), ...waitingCards(p), ...agentAskCards(p), hiddenByFilters(p), activityProblem(p), sendProblem(p)]));
    placeHelpEmails(col);
    redrawListen(col);
    if (s.el.firstChild !== col || s.el.childNodes.length !== 1) s.el.replaceChildren(col);
    s.grown?.disconnect();
    s.grown?.observe(col);
    // The view too: a message box that grows takes its room.
    s.grown?.observe(s.el);
    noteUnseen(s, seen);
    s.seen = seen;
    onPage.set(s, made);
    const rail = s.rail;
    const msg = (key: string) => s.el.querySelector<HTMLElement>(`[data-msg="${CSS.escape(key)}"]`);
    // One in a thread is marked at the message its thread hangs from.
    const near = (key: string) => msg(key) ?? msg(topKey(turns, threads.top(key.split("#")[0])));
    const ticks = answers.flatMap((item): RailAnswer[] => {
      const key = answerKey(item, turns.find((t) => t.id === item.key));
      const el = near(key);
      return el ? [{ el, label: `Needs you: ${firstLine(item.text, 160)}`, open: () => showInChat(p.id, key) }] : [];
    });
    const mentionTick = (el: RailAnswer["el"], t: Turn, more = 0): RailAnswer => ({ el, mention: true, label: `Mentions you: ${firstLine(t.text, 160)}${more ? ` (and ${more} more ${el === "start" ? "above" : "below"})` : ""}`, open: () => {
      markOpened(browserStore(), p.id, mentionKey(t));
      showInChat(p.id, t.id);
    } });
    const above: { at: number; t: Turn }[] = [], below: typeof above = [];
    for (const t of mentioned) {
      const el = near(t.id);
      if (el) ticks.push(mentionTick(el, t));
      else {
        const at = ids.indexOf(threads.top(t.id));
        if (at >= 0) (at < start ? above : below).push({ at, t });
      }
    }
    const unansweredTick = (el: RailAnswer["el"], { t, tries, started }: Unanswered, more = 0): RailAnswer => ({ el, unanswered: true, label: `No ${started ? "finished " : ""}answer when Yoke stopped asking, despite ${tries} retries: ${firstLine(t.text, 160)}${more ? ` (and ${more} more ${el === "start" ? "above" : "below"})` : ""}`, open: () => showInChat(p.id, t.id) });
    const redAbove: { at: number; u: Unanswered }[] = [], redBelow: typeof redAbove = [];
    for (const u of unanswered) {
      const el = near(u.t.id);
      if (el) ticks.push(unansweredTick(el, u));
      else {
        const at = ids.indexOf(threads.top(u.t.id));
        if (at >= 0) (at < start ? redAbove : redBelow).push({ at, u });
      }
    }
    ticks.sort((a, b) => (a.el as HTMLElement).compareDocumentPosition(b.el as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    // One mark for all of those past an end, for the nearest: a mark each would push the others from
    // where their messages are.
    above.sort((a, b) => b.at - a.at);
    below.sort((a, b) => a.at - b.at);
    if (above.length) ticks.unshift(mentionTick("start", above[0].t, above.length - 1));
    if (below.length) ticks.push(mentionTick("end", below[0].t, below.length - 1));
    redAbove.sort((a, b) => b.at - a.at);
    redBelow.sort((a, b) => a.at - b.at);
    if (redAbove.length) ticks.unshift(unansweredTick("start", redAbove[0].u, redAbove.length - 1));
    if (redBelow.length) ticks.push(unansweredTick("end", redBelow[0].u, redBelow.length - 1));
    rail.update(prompts, ticks);
    // Reading a mention clears it, as opening its mark does.
    watchMentions = () => watchMentionsRead(s.el, mentioned.flatMap((t) => {
      const inPanel = msg(t.id) ? null : inThreadPanel(t.id);
      const el = inPanel ?? msg(t.id);
      return el ? [watchedMention(p, t, el, inPanel?.closest(".thread-list") ?? undefined)] : [];
    }), () => s.el.isConnected && !s.el.closest<HTMLElement>("main")?.inert && chatInFront(p));
    watchMentions();
    const left = s.back && anchorIn(s.el, s.back.anchor);
    rail.back(s.back && left ? { el: left, at: s.back.at, stay: BACK_MS, fade: BACK_FADE_MS, open: () => goBack(s) } : null);
    // A recipient's bare id opens the shared bubble. A posted message is drawn as its first reply.
    const target = jump?.project === p.id && channelsRead
      ? msg(jump.key) ?? (jump.key.includes("#") ? null : near(jump.key))
      : null;
    if (target) {
      unfold(target);
      shown = { project: p.id, key: target.dataset.msg!, until: Date.now() + SHOWN_MS };
      jump = null;
      const was = shown;
      setTimeout(() => {
        // The timer can outlive the page (a test file's environment torn down).
        if (shown !== was || typeof document === "undefined") return;
        shown = null;
        scrollers.get(was.project)?.el.querySelector(`[data-msg="${CSS.escape(was.key)}"]`)?.classList.remove("shown");
      }, SHOWN_MS);
    }
    if (shown?.project === p.id && Date.now() < shown.until) msg(shown.key)?.classList.add("shown");
    return target?.dataset.msg ?? null;
  };
  if (!place.kept || refiled || (!STILL.ms && !readerScrolling(s))) {
    // Nobody is scrolling a thread, or a channel, that is only now coming onto the page. A message
    // that isn't this channel's goes with the list's change, even from under a scroll.
    s.next = undefined;
    const target = show();
    // Selection can redraw a reattached thread before its scroll is restored. Use the
    // final draw's elements and keep the reader's place from before the first redraw.
    s.restore = { ...place, target: target ?? place.target, refocus: refocus || place.refocus };
    if (!pendingRestore) queueMicrotask(() => {
      if (switched) tookLong(s, began);
      putBack(s);
    });
  } else {
    noteUnseen(s, seen);
    s.next = { show, refocus: refocus || !!s.next?.refocus, first: made.first };
    // After the rest of the window is drawn, so the time that takes counts as this redraw's.
    queueMicrotask(() => {
      // WebKit's layout after a redraw of the message box can move a reader near the end up. Left so,
      // it would read as their own scroll.
      const lost = wasAt - s.el.scrollTop;
      if (lost >= 1 && !readerScrolling(s)) s.el.scrollBy({ top: lost, behavior: "instant" });
      if (tookLong(s, began) || !asked) waitToStep(s);
      else step(s);
    });
  }
  const body = (s.box ??= h("div", { class: "thread-box" }));
  mount(body, [channelsNav(p, answerIds, asks), s.el, s.rail.el, s.pill]);
  const main = (s.main ??= h("main", {}));
  // `narrow` (chatNarrow.ts) stays on: drawing the message box below can set its contenteditable, for
  // which Chromium lays the page out at once. Without the mark the thread would get another width
  // there, and Chromium drops a smooth scroll under way when it does.
  for (const name of main.getAttributeNames()) if (name !== "class") main.removeAttribute(name);
  main.className = main.classList.contains("narrow") ? "chat narrow" : "chat";
  mount(main, [problem ? unreachableBanner(p, problem) : chatRestart(p) ?? guestBanner(p), teamLine(p), body, chatNotice(), composer(p), terminalDrawer(p)]);
  return main;
}

/** The cards of agents stopped at a prompt, at the end of General alone: what an agent's terminal asks was
 *  written in no channel. In any other, General's count and the Inbox say one waits. */
const promptCards = (p: Project): HTMLElement[] => (currentChannel(p.id) === GENERAL ? everyPromptCard(p) : []);

/** The channels beside the chat, or beside the list of threads. */
function channelsNav(p: Project, answerIds: ReadonlySet<string>, asks: readonly { id: string }[]): HTMLElement | null {
  if (!hasChannels(p.id)) return missingChannels(p.id);
  // What waits on the person, by message id, so a channel not on screen still says it has some.
  const unsent = isGuestIn(p.id) ? joinedIn(p.id)?.outbox ?? [] : [];
  // Placed in no channel, so counted in General, where its card is.
  const atPrompt = realPrompts(p.id);
  // A message that @-mentions them is counted apart, in blue: it asks for their attention, not their answer.
  const waitingIds = new Set([...unsent.filter(notSent).map((m) => m.id), ...answerIds, ...asks.map((e) => e.id), ...atPrompt.map((x) => x.id)]);
  const mentionIds = new Set(unopenedMentions(p, chatTurns(p), answerIds).map((t) => t.id));
  const people = channelPeople(p);
  // A Viewer can't write in a channel or start a direct message.
  const viewer = isGuestIn(p.id) && joinedIn(p.id)?.access === "viewer";
  return channelsPanel(p, [...chatTurns(p), ...unsent, ...atPrompt], waitingIds, projectCooks(p), people, mentionIds, myThreads(p).filter((t) => listedUnread(p, t)).length, viewer ? undefined : () => void openNewChat(p), pinnedMessages(p));
}

/** The messages the viewer pinned that the chat has: one deleted, or in a channel they can't read, is left out. */
function pinnedMessages(p: Project): PinnedMessage[] {
  const ids = pinnedThreads(p.id);
  if (!ids.length) return [];
  const turns = chatTurns(p);
  const view = channelsOf(p.id);
  const hostOnly = hostOnlyIds(chat.threads.get(p.id) ?? []);
  // Each channel's threads once, however many of them are pinned.
  const threads = new Map<string, ReturnType<typeof channelThreads>>();
  return ids.flatMap((id) => {
    const root = turns.find((t) => t.id === id);
    if (!root) return [];
    const channel = channelOf(root, view);
    const there = threads.get(channel) ?? channelThreads(p, turns.filter((t) => channelOf(t, view) === channel));
    threads.set(channel, there);
    return [{ id, channel, about: threadTitle(p, id, there).name, show: topKey([root], id), hostOnly: hostOnly.has(id) }];
  });
}

const unopenedMentions = (p: Project, turns: readonly Turn[], answerIds: ReadonlySet<string>) =>
  mentionMarks(turns, viewerIn(p.id), ownHandles(p), openedIn(browserStore(), p.id), answerIds, Date.now(), selfHandles(p));

/** Everything sent in the thread under `root`, in the channel on screen. */
export function turnsUnder(p: Project, root: string): Turn[] {
  const { groups, threads } = channelThreads(p);
  return [...groups.filter(([t]) => t.id === root), ...(threads.under.get(root) ?? [])].flat();
}

/** The threads the viewer is in or follows as last worked out, kept while no message, channel, name or follow changed. */
let inThreads: { events: unknown; view: unknown; key: string; threads: MyThread[] } | null = null;
export function myThreads(p: Project): MyThread[] {
  const events = chat.threads.get(p.id);
  const view = channelsOf(p.id);
  const me = ownHandles(p);
  const askOnly = askWindowOnly(p);
  const viewer = viewerIn(p.id);
  const followed = followedIn(p);
  const key = JSON.stringify([p.id, viewer.role, viewer.id, me, [...askOnly], [...followed]]);
  if (!inThreads || inThreads.events !== events || inThreads.view !== view || inThreads.key !== key) inThreads = { events, view, key, threads: threadsOf(chatTurns(p), view, viewer, me, p.id, followed) };
  return inThreads.threads;
}

/** One open on screen is being read: its panel, drawn after the list, marks it so. */
export const listedUnread = (p: Project, { root, sum }: MyThread) =>
  !(openThread(p.id)?.root === root.id && document.visibilityState === "visible") && !!sum.lastOther && threadUnread(p.id, root.id, sum.lastOther);

/** How many threads the list shows at first, and adds with each press of its last button. */
const THREADS_PAGE = 50;
/** `drawn`: the threads listed since it was opened, which stay however far down they are. */
let list: { project: string; main: HTMLElement; box: HTMLElement; el: HTMLElement; drawn: Set<string> } | null = null;

/** The messages in `p` that the viewer's Inbox lists for an answer. It lists only their own projects'. */
const inboxAnswers = (p: Project): ReadonlySet<string> => new Set(currentInbox().answer.filter((item) => item.project === p.id).map((item) => item.key));
const openAsks = (p: Project) => openAsksIn(p.id, chat.threads.get(p.id) ?? [], viewerIn(p.id), writableAgents(p));
/** The newest question among `asks` in a thread made of `turns`, and where the thread draws it. */
function askIn(turns: readonly Turn[], asks: readonly ChatEvent[]): { turn: Turn; text: string; key: string } | null {
  for (const e of asks) {
    const turn = e.type !== "agent_chat" && "text" in e ? turns.find((t) => t.id === e.id) : undefined;
    if (turn && "text" in e) return { turn, text: e.text ?? "", key: turn.posted ? `${e.id}#0` : answerKey({ key: e.id, at: e.at, text: e.text ?? "" }, turn) };
  }
  return null;
}
/** Every message in `p` that waits on the viewer, as the channels count them: one that asks, or one their
 *  reply to didn't go. */
const waitingOn = (p: Project, answers = inboxAnswers(p), asks = openAsks(p)): ReadonlySet<string> => new Set([...answers, ...asks.map((e) => e.id),
  ...(isGuestIn(p.id) ? joinedIn(p.id)?.outbox ?? [] : []).filter(notSent).map((m) => decodeReply(m.context)?.id ?? "")]);

/** The threads the list shows, as picked above it. */
function pickedThreads(p: Project): MyThread[] {
  const { all, mentions } = threadsPick();
  const threads = all ? myThreads(p) : myThreads(p).filter((t) => listedUnread(p, t));
  return mentions ? mentionsFirst(threads) : threads;
}

function repick(change: Partial<ThreadsPick>) {
  pickThreads(change);
  // The new list starts from its first page.
  list?.drawn.clear();
  render();
}

/** Two of the list's choices side by side, the one in use pressed. */
function threadsChoice(label: string, sides: [string, Partial<ThreadsPick>][]): HTMLElement {
  const now = threadsPick();
  return h("div", { class: "modes", role: "group", "aria-label": label }, ...sides.map(([words, change]) => {
    const on = (Object.keys(change) as (keyof ThreadsPick)[]).every((k) => now[k] === change[k]);
    const b = focusKeyed(button(words, () => repick(change), ""), `threads-pick:${words}`);
    b.setAttribute("aria-pressed", String(on));
    return b;
  }));
}

/** The threads the viewer is in or follows, in every channel, in place of the channel: each opens beside them. */
export function threadsView(p: Project): HTMLElement {
  if (list?.project !== p.id) {
    const el = h("section", { class: "threads-list", "aria-label": "Threads" });
    list = { project: p.id, main: h("main", { class: "chat" }), box: h("div", { class: "thread-box" }), el, drawn: new Set() };
  }
  const { main, box, el } = list;
  const now = list;
  if (!main.isConnected) now.drawn = new Set();
  const answerIds = inboxAnswers(p);
  const asks = openAsks(p);
  const due = waitingOn(p, answerIds, asks);
  const all = pickedThreads(p);
  const owed = threadsPick().all ? 0 : myThreads(p).filter((t) => !listedUnread(p, t) && threadWaits(t, due)).length;
  const shown = pageOf(all, THREADS_PAGE, (t) => now.drawn.has(t.root.id) || threadWaits(t, due) || listedUnread(p, t));
  for (const t of shown) now.drawn.add(t.root.id);
  // Replies waiting to be read aloud are the channel's, which is off screen.
  chatHidden();
  mount(el, sameAsBefore(el, [
    h("h2", {}, "Threads"),
    h("div", { class: "threads-picks" },
      threadsChoice("Which threads", [["Unread", { all: false }], ["All", { all: true }]]),
      threadsChoice("Order", [["Most recent", { mentions: false }], ["Mentions first", { mentions: true }]])),
    ...(owed ? [button(owed === 1 ? "1 thread you've read needs you" : `${owed} threads you've read need you`, () => {
      repick({ all: true });
      // The line is gone from All, and the keyboard's place with it.
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('.threads-picks [aria-pressed="true"]')?.focus({ preventScroll: true });
    }, "link threads-owed")] : []),
    ...(all.length ? [] : [h("p", { class: "note" }, myThreads(p).length ? "No unread threads. Pick All to see the rest." : "No threads yet. Ones you start, reply in, follow or are mentioned in show here.")]),
    ...shown.map((t) => threadRow(p, t, due, asks)),
    ...(all.length > shown.length ? [button(`Show ${Math.min(THREADS_PAGE, all.length - shown.length)} more`, () => {
      // Read at the press: a redraw keeps a button that looks the same, with this handler.
      for (const t of pickedThreads(p).filter((t) => !now.drawn.has(t.root.id)).slice(0, THREADS_PAGE)) now.drawn.add(t.root.id);
      render();
    }, "link threads-more")] : []),
  ]));
  mount(box, [channelsNav(p, answerIds, asks), el]);
  const problem = unreachableProblem(p);
  mount(main, [problem ? unreachableBanner(p, problem) : chatRestart(p) ?? guestBanner(p), teamLine(p), box, chatNotice(), terminalDrawer(p)]);
  // Only the thread open beside the list can be read here.
  const mentioned = unopenedMentions(p, chatTurns(p), answerIds);
  watchMentions = () => watchMentionsRead(null, mentioned.flatMap((t) => {
    const found = inThreadPanel(t.id);
    return found ? [watchedMention(p, t, found, found.closest(".thread-list") ?? undefined)] : [];
  }), () => main.isConnected && chatInFront(p));
  watchMentions();
  return main;
}

let writing: { project: string; main: HTMLElement; box: HTMLElement } | null = null;
/** New chat, in place of the channel, with the channels still beside it. */
export function newChatView(p: Project): HTMLElement {
  if (writing?.project !== p.id) writing = { project: p.id, main: h("main", { class: "chat" }), box: h("div", { class: "thread-box" }) };
  const { main, box } = writing;
  // Replies waiting to be read aloud are the channel's, which is off screen.
  chatHidden();
  watchMentionsRead(null, [], () => false);
  mount(box, [channelsNav(p, inboxAnswers(p), openAsks(p)), newChatPage(p)]);
  const problem = unreachableProblem(p);
  mount(main, [problem ? unreachableBanner(p, problem) : chatRestart(p) ?? guestBanner(p), teamLine(p), box, chatNotice(), terminalDrawer(p)]);
  return main;
}

const threadWaits = (t: MyThread, due: ReadonlySet<string>) => t.turns.some((x) => due.has(x.id));

/** Whether someone's @-mention of the viewer in `t` is one they haven't read: neither the thread since, nor that message in its channel. */
const namedUnread = (p: Project, t: MyThread) =>
  listedUnread(p, t) && threadUnread(p.id, t.root.id, t.named) && !t.turns.some((x) => x.at === t.named && openedIn(browserStore(), p.id).has(mentionKey(x)));

function threadRow(p: Project, t: MyThread, due: ReadonlySet<string>, asks: readonly ChatEvent[]): HTMLElement {
  const { root, channel, sum } = t;
  const unread = listedUnread(p, t);
  const waiting = threadWaits(t, due);
  const ask = askIn(t.turns, asks);
  // The task the question is about, whose card says what it needs. A guest can't read its comments.
  const named = ask && !isGuestIn(p.id) ? needsYouTasks(p.id).filter((id) => namesBead(stripMarkers(ask.text), id)) : [];
  const task = named.length === 1 ? named[0] : null;
  const name = channelName(p.id, channel);
  const by = sum.newest!.by;
  const who = sum.newest!.own ? "You" : "person" in by ? factsIn(p, by.person).name : by.agent || answererOf(p, by.turn);
  const words = (text: string) => firstLine(quoteText(withoutStatusLine(withoutTicket(sentWithFiles(text)))), 200);
  const open = openThread(p.id)?.root === root.id;
  const count = h("span", { class: "threads-count" },
    h("span", { class: "thread-faces" }, ...sum.who.slice(0, 5).map((w) => participantFace(p, w))),
    repliesLabel(sum.count),
    unread ? h("span", { class: "threads-new" }, "New") : null);
  const row: HTMLElement = focusKeyed(button([
    h("span", { class: "threads-where" }, h("span", { class: "threads-channel" }, `#${name}`), h("span", { class: "threads-when" }, lastReplyAt(sum.last))),
    h("span", { class: "threads-about" }, threadTitle(p, root.id, channelThreads(p, t.turns)).name),
    h("span", { class: "threads-last" }, h("b", {}, `${ask ? answererOf(p, ask.turn) : who}: `), words(ask?.text ?? sum.newest!.text)),
    h("span", { class: "threads-foot" }, count,
      waiting && !task ? h("span", { class: "threads-needs-you" }, "Needs you") : null),
  ], () => {
    const held = document.activeElement === row;
    openListed(p.id, channel, root.id, askIn(t.turns, openAsks(p))?.key);
    // A list of only unread threads loses the row just pressed, and the keyboard's place with it.
    if (held && document.activeElement === document.body) document.querySelector<HTMLElement>(".thread-panel .thread-list")?.focus({ preventScroll: true });
  }, `threads-item${unread ? " unread" : ""}${open ? " current" : ""}`), `thread:${p.id}|${root.id}`);
  row.dataset.thread = root.id;
  // Its channel may not be the one on screen.
  threadPreview(count, p, root.id, () => myThreads(p).find((x) => x.root.id === root.id)?.turns ?? []);
  const hostOnly = hostOnlyIds(chat.threads.get(p.id) ?? []);
  if (t.turns.some((x) => hostOnly.has(x.id))) row.setAttribute(HOST_ONLY, "");
  if (open) row.setAttribute("aria-current", "true");
  if (namedUnread(p, t)) {
    row.classList.add("names-you");
    row.querySelector(".threads-new")!.textContent = "New mention";
  }
  if (!task) return row;
  // Beside the row, since a button can't hold another.
  const needs = focusKeyed(button("Needs you", () => openTaskAsk(p.id, task), "threads-needs-you"), `thread-ask:${p.id}|${root.id}`);
  needs.title = `Open what ${beadLabel(task, false)} needs from you`;
  return h("div", { class: "threads-asking" }, row, needs);
}

/** Shown while messages that came in wait below a reader further up: it goes to the end, and the
 *  rail's gray dot marks where they were. */
function newMessagesPill(project: string): HTMLButtonElement {
  const pill = button([icon(ArrowDown, 14), "New messages"], () => {
    chatToEnd(project);
    render();
  }, "chat-new-messages");
  pill.hidden = true;
  return pill;
}

/** The person pressed Send or New messages: `project`'s chat goes to its end, and follows it from
 *  there. The rail's gray dot marks where they were, if that was further up. */
export function chatToEnd(project: string) {
  const s = scrollers.get(project);
  if (!s) return;
  rememberScroll(s);
  const place = s.win.atBottom ? null : topVisible(s.el, true);
  if (place) leftAt(project, s, { anchor: place, top: s.el.scrollTop, seen: onScreen(s), at: Date.now() });
  s.unseen = false;
  if (s.pill) s.pill.hidden = true;
  s.anchor = s.below = null;
  s.win.atBottom = true;
  pressing(s);
  pin(s);
  // Chromium moves a smooth scroll one last step on the next frame, after this has ended it.
  requestAnimationFrame(() => {
    if (s.inputAt !== undefined || !s.el.isConnected) return;
    s.win.atBottom = true;
    pin(s);
  });
}

/** The message groups from `start` to `end`. A window that stops short of the end ends with
 *  `later`, then any group still waiting on the person beyond the window. */
function windowed(p: Project, groups: TurnGroup[], start: number, end: number, waiting: string[], later: HTMLElement, known: Mentionable[], prompts: RailPrompt[], answerIds: ReadonlySet<string>, threads: Threads): Node[] {
  if (end >= groups.length) return chatMessages(p, groups.slice(start), known, prompts, answerIds, threads);
  const wait = new Set(waiting);
  const beyond = groups.slice(end).filter(([first]) => wait.has(first.id));
  const nodes = chatMessages(p, [...groups.slice(start, end), ...beyond], known, prompts, answerIds, threads);
  const from = new Set(beyond.flatMap((group) => group.map((t) => t.id)));
  const at = nodes.findIndex((n) => n instanceof Element && from.has((n.getAttribute("data-msg") ?? n.querySelector("[data-msg]")?.getAttribute("data-msg") ?? "").split("#")[0]));
  nodes.splice(at < 0 ? nodes.length : at, 0, later);
  return nodes;
}

/** The messages of `groups` with the line for each one's thread, and timestamped agent lines between.
 *  What is in the threads is drawn too, since a new answer is read aloud from it. */
function chatMessages(p: Project, groups: TurnGroup[], known: Mentionable[], prompts: RailPrompt[], answerIds: ReadonlySet<string>, threads: Threads): Node[] {
  const rows: { at: number; node: Node }[] = [];
  drawing = { project: p.id, threads };
  const { draw, done } = keeper(p, p.id, known);
  const settledPosts = settledAsks(chat.threads.get(p.id) ?? []);
  for (const top of groups) {
    const replies = threads.under.get(top[0].id) ?? [];
    const turns = [top, ...replies].flatMap((group) => group.map((t) => ({ t, group, k: draw(t, group) })));
    const newest = replies.at(-1);
    const stuck = !!newest && isMine(newest[0], viewerIn(p.id)) && turns.some(({ group, k }) => group === newest && k.nodes.some((n) => n instanceof Element && n.matches(".working.slow, .interrupted-wait")));
    let bar = threadBar(p, top, replies, answerIds, threadSending(p, threads, top[0].id) ?? (stuck ? { text: "No answer yet" } : null));
    // A post with a thread doesn't fold: its replies, and an answer they wait for, show only on this line.
    const threaded = !!bar;
    for (const { t, group, k } of turns) {
      let at = t.at;
      for (const replay of k.after) replay(group === top ? prompts : []);
      const r = t.posted && group === top ? t.replies[0] : undefined;
      if (r) {
        const post = { id: r.key, key: `${p.id}|${r.key}`, name: r.from || conciergeName(p), agent: agentFor(p, t, r.from), folds: !threaded && postFolds(r, settledPosts.has(r.key)) };
        for (const node of k.nodes) posts.set(node, post);
      }
      for (const node of k.nodes) {
        if (group !== top || inThread.has(node)) continue;
        const msgKey = node instanceof HTMLElement ? node.dataset.msg : undefined;
        if (msgKey?.startsWith(`${t.id}#`)) at = t.replies[Number(msgKey.slice(t.id.length + 1))]?.at ?? at;
        rows.push({ at, node });
        if (bar && msgKey) {
          rows.push({ at, node: bar });
          bar = null;
        }
      }
    }
  }
  // Routine agent traffic lives in the agent-to-agent chat log; only lines waiting on this viewer stay here.
  const stored = chat.threads.get(p.id) ?? [];
  const shown = new Map(agentChatLog(projectChatEvents(stored, viewerIn(p.id), writableAgents(p))).map((e) => [e.id, e]));
  const asks = agentChatLog(stored).filter((e) => shown.has(e.id) || answerIds.has(e.id)).map((e) => shown.get(e.id) ?? e);
  done();
  return interleaveByTime(rows, asks.map((e) => ({ at: e.at, node: focusKept(agentMessage(p, e, true), `chat:${e.id}`) }))).map((r) => r.node);
}

/** Mark the controls in `el`, an agent line drawn anew on each redraw, so the one with focus keeps it.
 *  `place` is unique on the page: the chat and the agent log can show the same line. */
export function focusKept(el: HTMLElement, place: string): HTMLElement {
  const seen = new Map<string, number>();
  for (const c of el.querySelectorAll<HTMLElement>("button, a[href], summary")) {
    if (c.dataset.focusKey) continue;
    // A task's or pull request's pill says its state too, which can change while it has focus.
    const name = c.closest<HTMLElement>("[data-bead-id]")?.dataset.beadId ?? c.querySelector(".pr-label")?.textContent ?? c.getAttribute("aria-label") ?? c.textContent ?? "";
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    focusKeyed(c, `line:${place}:${name}:${n}`);
  }
  return el;
}

/** The post each of its nodes is of, as last drawn. */
const posts = new WeakMap<Node, { id: string; key: string; name: string; agent: AgentState | undefined; folds: boolean }>();

/** The messages the reader has on screen, but for those in a fold. */
function onScreen(s: Scroller): Set<string> {
  // Off the page nothing is on screen, and its layout isn't the one it comes back in.
  const view = s.el.isConnected ? s.el.getBoundingClientRect() : null;
  // By key, since a post whose note or reactions changed is drawn anew and isn't on the page yet.
  return new Set([...s.el.querySelectorAll<HTMLElement>("[data-anchor]")].filter((m) => {
    if (!view || m.closest(".chat-fold")) return false;
    // The note that it was settled, below it, is part of it.
    const note = m.nextElementSibling?.classList.contains("settled") ? m.nextElementSibling : m;
    return note.getBoundingClientRect().bottom > view.top && m.getBoundingClientRect().top < view.bottom;
  }).map((m) => m.dataset.anchor!));
}

/** `nodes` with each run of messages agents posted unasked folded under one line, but the newest.
 *  It moves messages that are on the page, so only the step that puts a redraw there calls it. One
 *  the reader has on screen isn't folded: it would go while they read it. Nor is one that was there
 *  when New messages or Send took them to the end, while the rail's gray dot can take them back, nor
 *  the one they come back to (`back`) in a channel or thread that was off the page, unless in a line
 *  they opened. */
function withPostsFolded(s: Scroller, nodes: Node[], back: Anchor | null): Node[] {
  const reading = new Set([...onScreen(s), ...(s.back?.seen ?? [])]);
  // A post is one row, whatever is drawn with it (the note that its question was settled).
  const rows: Node[][] = [];
  for (const node of nodes) {
    const post = posts.get(node);
    if (post && rows.length && posts.get(rows[rows.length - 1][0]) === post) rows[rows.length - 1].push(node);
    else rows.push([node]);
  }
  const pieces = () => foldPosts(rows, (row) => {
    const post = posts.get(row[0]);
    return post && post.folds && !reading.has(post.id);
  });
  const opened = (piece: Node[] | Node[][]) => {
    const run = Array.isArray(piece[0]) ? (piece as Node[][]).map((row) => posts.get(row[0])!) : [];
    return run.some((x) => x.id === back?.id) && run.some((x) => openFolds.has(x.key));
  };
  if (back && !pieces().some(opened)) reading.add(back.id);
  const folds = new Map<string, HTMLElement>();
  const out = pieces().flatMap((piece) => {
    if (!Array.isArray(piece[0])) return piece as Node[];
    const run = piece as Node[][];
    const of = run.map((row) => posts.get(row[0])!);
    const held = run.flat();
    const was = s.postFolds?.get(of[0].key);
    const body = was?.querySelector(":scope > .chat-fold-body");
    // The same posts keep their line, so a redraw replaces nothing.
    const same = body && body.childNodes.length === held.length && held.every((node, i) => body.childNodes[i] === node);
    const fold = same ? was! : updatesFold(of.map((x) => x.key), of.map((x) => x.name), of.map((x) => x.agent), held);
    fold.classList.add("of-posts");
    folds.set(of[0].key, fold);
    return [fold];
  });
  s.postFolds = folds;
  return out;
}

/** Whether Yoke is in front with `p`'s chat on screen. */
const chatInFront = (p: Project) => (isGuestIn(p.id) || state.selected === p.id) && state.mode.kind === "view" && state.view === "chat" && document.visibilityState === "visible" && document.hasFocus();

/** Reading the mention `t`, drawn as `el`, clears its mark. */
const watchedMention = (p: Project, t: Turn, el: HTMLElement, root?: Element) => ({ root, key: `${p.id}|${mentionKey(t)}`, el, open: () => {
  markOpened(browserStore(), p.id, mentionKey(t));
  render();
} });

/** Watches the drawn mentions for being read; the thread panel does it again once it is drawn. */
export let watchMentions = () => {};
const inThreadPanel = (key: string) => document.querySelector<HTMLElement>(`.thread-panel .thread-list [data-msg="${CSS.escape(key)}"]`);

/** The nodes that are answers to a message, which its thread shows and the channel doesn't. */
const inThread = new WeakSet<Node>();
const bars = new Map<string, HTMLElement>();

/** How the viewer's own messages on their way to a thread stand; one that didn't go comes first. */
function threadSending(p: Project, threads: Threads, root: string): { text: string; bad?: boolean } | null {
  const here = (m: { context?: string }) => threads.goesTo(m.context) === root;
  const mine = isGuestIn(p.id) ? channelTurns(p.id, joinedIn(p.id)?.outbox ?? []).filter(here) : [];
  if (mine.some(notSent)) return { text: "Not sent", bad: true };
  if (mine.some((m) => m.ack?.status === "held")) return { text: "Waiting for approval" };
  return mine.length || stillSending(p).some(here) ? { text: "Sending…" } : null;
}

/** Under a message with a thread: who is in it, how many replies, when the last came. */
function threadBar(p: Project, top: TurnGroup, replies: TurnGroup[], answerIds: ReadonlySet<string>, state: { text: string; bad?: boolean } | null): HTMLElement | null {
  const viewer = viewerIn(p.id);
  const sum = summarize(top, replies, (t) => isMine(t, viewer), p.id);
  if (!sum && !state) return null;
  const root = top[0].id;
  const here = [top, ...replies].flatMap((group) => group.filter((t) => underRoot(t, top[0].id)));
  const waiting = here.some((t) => answerIds.has(t.id));
  const unread = !!sum?.lastOther && threadUnread(p.id, root, sum.lastOther);
  const label = sum ? repliesLabel(sum.count) : "Your reply";
  const el = focusKeyed(button([
    h("span", { class: "thread-faces" }, ...(sum?.who ?? []).slice(0, 5).map((who) => participantFace(p, who))),
    h("b", {}, label),
    waiting ? h("span", { class: "thread-waiting" }, "Needs your answer") : null,
    state ? h("span", { class: state.bad ? "thread-waiting" : "thread-state" }, state.text) : null,
    sum?.count ? h("span", { class: "thread-last" }, `Last reply ${lastReplyAt(sum.last)}`) : null,
  ].filter((n) => n !== null), () => {
    setThread(p.id, root, askIn(here, openAsks(p))?.key);
    render();
  }, `thread-bar${unread ? " unread" : ""}`), `thread:${p.id}|${root}`);
  el.setAttribute("aria-label", `${unread ? "New: " : ""}${label} in thread${waiting ? ", needs your answer" : ""}${state ? `, ${state.text.toLowerCase()}` : ""}`);
  el.dataset.thread = root;
  threadPreview(el, p, root);
  const was = bars.get(`${p.id}|${root}`);
  if (was?.isEqualNode(el)) return was;
  bars.set(`${p.id}|${root}`, el);
  return el;
}

/** Give `line` the preview of the thread under `root`, which is among `turns`: the channel's on screen unless given. */
function threadPreview(line: HTMLElement, p: Project, root: string, turns?: () => Turn[]) {
  previewOn(line, {
    key: `thread:${p.id}|${root}`,
    version: () => chat.threads.get(p.id),
    read: () => threadPreviewRows(p, root, turns?.()),
    words: (text) => unwrapPills(beadRuns(p, text)),
    open: () => line.click(),
    shown: () => openThread(p.id)?.root === root,
  });
}

/** The replies in the thread under `root` as its preview shows them: who, when and the plain words. The
 *  latest progress on an answer is among them until the answer comes. */
function threadPreviewRows(p: Project, root: string, turns?: Turn[]): { rows: PreviewRow[]; count: number } {
  const { groups, threads } = channelThreads(p, turns);
  const top = groups.find(([t]) => t.id === root);
  if (!top) return { rows: [], count: 0 };
  return previewRows(p, root, rootInThread(top), threads);
}

function previewRows(p: Project, root: string, top: TurnGroup, threads: Threads): { rows: PreviewRow[]; count: number } {
  const viewer = viewerIn(p.id);
  const replies = threads.under.get(root) ?? [];
  // Put into words only for those shown: a thread can hold thousands.
  const rows: { key: string; who: string; at: number; words: () => string; progress: boolean }[] = [];
  const add = (key: string, who: string, at: number, words: () => string, progress = false) => rows.push({ key, who, at, words, progress });
  for (const group of [top, ...replies]) {
    const [first] = group;
    if (group !== top && !first.posted) add(first.id, isMine(first, viewer) ? "You" : factsIn(p, first.author).name, first.at, () => quoteText(sentWithFiles(first.text)));
    for (const t of group) {
      const said = underRoot(t, root) ? t.replies.filter((r) => !r.note && !onlyRoomMarker(r.text)) : [];
      const answered = said.some((r) => r.isFinal);
      for (const r of said) if (r.isFinal || (!answered && r === said.at(-1))) add(r.key, r.from || answerName(p, t, group), r.at, () => quoteText(withoutTicket(r.text)), !r.isFinal);
    }
  }
  rows.sort((a, b) => a.at - b.at);
  return { rows: rows.slice(-MOST).map(({ key, who, at, words, progress }) => ({ key, who, when: lastReplyAt(at), text: words(), progress })), count: summarize(top, replies, (t) => isMine(t, viewer), p.id)?.count ?? 0 };
}

export function lastReplyAt(at: number): string {
  const today = new Date().toDateString() === new Date(at).toDateString();
  return today ? time(at) : new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** A person's photo or initials, or the mark of what runs an agent, each named as its messages are. */
function participantFace(p: Project, who: ThreadSummary["who"][number]): HTMLElement {
  if ("person" in who) {
    const viewer = viewerIn(p.id);
    const self = who.person.role === viewer.role && (viewer.role === "host" || who.person.id === viewer.id) ? signedInPerson() : null;
    const face = factsIn(p, who.person);
    const name = self?.name || face.name;
    const el = memberAvatar(initials(name), name, self ? ownPhoto() : photoAt(face.photo), null);
    el.title = name;
    return el;
  }
  const { turn } = who;
  const target = turn.posted ? p : state.projects.find((x) => x.id === turn.to);
  const agent = agentFor(target ?? p, turn, who.agent || undefined);
  const name = who.agent && who.agent !== turn.cook ? who.agent : turn.bot || turn.cook || !target ? turn.label : conciergeName(target);
  const kind = kindOf(agent?.backend);
  if (!kind) return memberAvatar(initials(name), name);
  const mark = kindIcon(kind);
  mark.title = name;
  mark.setAttribute("aria-label", name);
  return h("span", { class: "thread-agent" }, mark);
}

/** The open thread's messages: the first, what answers it, and what is still being sent. How the
 *  first stands ("Filed as…") is after its answer, or under it once others have replied. Null once it is gone. */
export function threadMessages(p: Project, root: string): { top: Node[]; replies: Node[]; notes: Node[]; sum: ThreadSummary | null } | null {
  const { groups, threads } = channelThreads(p);
  const first = groups.find(([t]) => t.id === root);
  if (!first) return null;
  drawing = { project: p.id, threads, panel: true };
  const { draw, done } = keeper(p, `${p.id}|thread`, knownMentions(p, "host"));
  const replies = threads.under.get(root) ?? [];
  const top: Node[] = [];
  const notes: Node[] = [];
  const rows: { at: number; node: Node }[] = [];
  for (const group of [first, ...replies]) for (const t of group) {
    let at = t.at;
    for (const node of draw(t, group).nodes) {
      const msgKey = node instanceof HTMLElement ? node.dataset.msg : undefined;
      if (group === first && !inThread.has(node)) (msgKey ? top : notes).push(node);
      else {
        if (msgKey?.startsWith(`${t.id}#`)) at = t.replies[Number(msgKey.slice(t.id.length + 1))]?.at ?? at;
        rows.push({ at, node });
      }
    }
  }
  done();
  const mine = (context: string | undefined) => threads.goesTo(context) === root;
  const viewer = viewerIn(p.id);
  return {
    top: replies.length ? [...top, ...notes] : top,
    replies: rows.sort((a, b) => a.at - b.at).map((r) => r.node),
    notes: [...(replies.length ? [] : notes), ...pendingTurns(p, mine), ...sendingTurns(p, mine)],
    sum: summarize(first, replies, (t) => isMine(t, viewer), p.id),
  };
}

/** The words of a sent message, with its files by name. */
function sentWithFiles(text: string): string {
  const files = sentAttachments(text);
  if (!files) return text;
  const names = files.files.map(({ name }) => name ? `[Attachment: ${name}]` : "[Attachment]");
  return [files.body, ...names].filter(Boolean).join("\n\n");
}

/** Who answers `t`, told apart from another in its group with the same name. */
function answerName(p: Project, t: Turn, group: TurnGroup): string {
  const label = answererOf(p, t);
  if (!group.some((other) => other !== t && other.label === t.label)) return label;
  return `${label} (${t.cook ? `@${t.cook}` : state.projects.find((x) => x.id === t.to)?.name ?? t.to})`;
}

/** Who answers `t`: the bot, else that project's Concierge (the label, if its project is gone). */
export function answererOf(p: Project, t: Turn): string {
  const target = t.posted ? p : state.projects.find((x) => x.id === t.to);
  return isHelpTurn(t) ? HELP : t.bot || t.cook || !target ? t.label : conciergeName(target);
}

/** What the thread under `root` is called: the host's name for it, else its answers', else its first
 *  words. `may`: whether this person can rename it. The host's own iMessages stay unnamed by hand,
 *  since a name goes to everyone in the channel. */
export function threadTitle(p: Project, root: string, { groups, threads } = channelThreads(p)): { name: string; named: boolean; may: boolean } {
  const first = groups.find(([t]) => t.id === root)?.[0];
  const name = threadNamed(p.id, root) || nameFromAnswers(chat.threads.get(p.id) ?? [], threads, root, isGuestIn(p.id));
  const words = first?.posted ? first.replies[0]?.text ?? "" : sentWithFiles(first?.text ?? "");
  return { name: name || firstWords(words), named: !!name, may: !isGuestIn(p.id) && mayShare(p, root) };
}

const mayShare = (p: Project, id: string) => read(() => !privateIds(chat.threads.get(p.id) ?? []).has(id));

/** The secret link to the whole thread under `root`, as it is when pressed, without what only the
 *  host may see. None for a thread that hangs from such a message. */
export function threadSecretLink(p: Project, root: string): HTMLButtonElement | null {
  return mayShare(p, root) ? secretLinkButton(p.id, () => {
    const { groups, threads } = channelThreads(p);
    const rows: { who: string; at: number; text: string }[] = [];
    for (const group of [...groups.filter(([t]) => t.id === root), ...(threads.under.get(root) ?? [])]) {
      const [first] = group;
      if (!group.every((t) => mayShare(p, t.id)) || first.interrupted) continue;
      if (!first.posted) rows.push({ who: authorName(first.author), at: first.at, text: stripMarkers(sentWithFiles(first.text)) });
      for (const t of group) for (const r of t.steered ? [] : t.replies) {
        if (!r.note) rows.push({ who: r.from || answererOf(p, t), at: r.at, text: withoutTicket(stripMarkers(r.text)) });
      }
    }
    const title = threadTitle(p, root);
    // The first stays first, whatever the clocks of those who answered it say.
    const [top, ...rest] = rows;
    if (!top) return { kind: "message", id: threadLinkId(root), title: "Thread", text: "" };
    return { kind: "message", id: threadLinkId(root), title: `${title.named ? `${title.name} · ` : ""}Thread started by ${top.who}, ${threadTime(top.at)}`, author: top.who, text: threadText([top, ...rest.sort((a, b) => a.at - b.at)]) };
  }) : null;
}

/** Off rebuilds every turn on each draw, as before turns were kept: for benchmarks (dev/benchThread.mjs).
 *  `made` counts the turns drawn. `check`, in tests, draws each kept turn again too, and throws when it
 *  comes out otherwise: it read something neither the thread's reads nor `worldKey` cover. */
export const keepTurns = { on: true, made: 0, check: import.meta.env.MODE === "test" || import.meta.env.VITE_CHECK_KEPT === "1" };

/** Whether what `t` quotes is in the thread it is drawn in, so the quote says nothing new, or is
 *  Yoke's note that a message may not have arrived, which is no message. One of a single image still
 *  says which. */
function quotesItsThread(p: Project, t: Turn): boolean {
  const ref = decodeReply(t.context);
  if (ref?.text.startsWith("Yoke couldn't confirm that ") && read(() => (chat.threads.get(p.id) ?? []).some((e) => e.id === ref.id && unconfirmedSend(e) !== undefined))) return true;
  return !!ref && ref.image === undefined && read(() => drawing?.project === p.id && drawing.threads.top(t.id) !== t.id && drawing.threads.top(ref.id) === drawing.threads.top(t.id));
}

/** The threads of the messages being drawn, and whether they go in the thread panel rather than the chat. */
let drawing: { project: string; threads: Threads; panel?: boolean } | null = null;

/** What a turn's build did besides making nodes, done again each draw it is kept. */
type Replay = (prompts: RailPrompt[]) => void;
/** A turn's nodes from a draw, and what they were made from: the turn, the sends of its message, and
 *  what they read (`keeps` is false for a turn still changing, which is drawn anew). */
interface Kept { t: Turn; sends: unknown; made: Made; nodes: Node[]; after: Replay[] }
/** Each project's turns from its last draw, by turn id, the thread's events then, and the world
 *  they were drawn in. A settled turn is kept without being drawn while it, what it read of the thread
 *  (messageReads.ts) and its world are the same (agent pill colours and whether a person pill's panel
 *  is open are repainted); any other turn is drawn, and keeps its old nodes when it comes out the same. */
const kept = new Map<string, { world: string; events: ChatEvent[] | undefined; turns: Map<string, Kept> }>();

/** Draws the turns of one redraw of `place` (a project's channel or its open thread), keeping the
 *  nodes of each that comes out as it was. `done` keeps what was drawn for the next redraw. */
function keeper(p: Project, place: string, known: Mentionable[]): { draw: (t: Turn, group: TurnGroup) => Kept; done: () => void } {
  const roster = rosterOf(p);
  const world = worldKey(p, known, roster);
  // Each change to the thread sets a new array.
  const events = chat.threads.get(p.id);
  // Anything else changed: every turn is drawn anew, and one that comes out as it was keeps its nodes.
  const drawn = kept.get(place);
  const last = drawn?.world === world ? drawn.turns : undefined;
  const now = new Map<string, Kept>();
  const make = (t: Turn, group: TurnGroup, after: Replay[]) => {
    const fresh = turn(p, t, known, after, group);
    // The channel can show this message too: the buttons of its page cards and pasted texts are told apart by place.
    if (place !== p.id) for (const b of fresh.querySelectorAll<HTMLElement>(":is(.page-preview, .paste-sent) [data-focus-key]")) b.dataset.focusKey = `${place} ${b.dataset.focusKey}`;
    return fresh;
  };
  return {
    draw(t, group) {
      const keeps = keepTurns.on && settled(t);
      // Which of its agents this one is, and what each is called, shows on the message.
      const sends = group.map((x) => [x.id, x.label, x.to, x.cook]);
      let k = keeps ? last?.get(t.id) : undefined;
      if (k?.made.keeps && same(k.t, t) && same(k.sends, sends) && stillTrue(k.made) && (drawn!.events === events || eventCame(k.made))) {
        repaintAgentPills(p, k.nodes, roster, projectRoster);
        repaintPersonPills(p, k.nodes);
        if (import.meta.env.DEV && keepTurns.check) mustMatch(t.id, k.nodes, [...make(t, group, []).childNodes]);
      } else {
        const after: Replay[] = [];
        keepTurns.made++;
        const { value: fresh, made } = noting(keeps, () => make(t, group, after));
        const nodes = [...fresh.childNodes];
        const was = drawn?.turns.get(t.id);
        // Drawn the same as last time, but for its clocks: the nodes on the page stay, so the message
        // being read is never replaced, and with them what points at them.
        const stays = was && sameNodes(was.nodes, nodes);
        if (stays) was.nodes.forEach((n, i) => setClocks(n, nodes[i]));
        k = stays
          ? { t, sends, made: { ...made, later: was.made.later }, nodes: was.nodes, after: was.after }
          : { t, sends, made, nodes, after };
      }
      now.set(t.id, k);
      return k;
    },
    done() {
      kept.set(place, { world, events, turns: now });
      for (const id of kept.keys()) if (!state.projects.some((x) => x.id === id.split("|")[0])) kept.delete(id);
    },
  };
}

/** `nodes` with each new element that the column already shows drawn the same (the project's
 *  details, a card) swapped for the one on the page, so a redraw replaces nothing it didn't change.
 *  Messages are left to `chatMessages`, which keeps a turn's nodes together with its replays. */
function sameAsBefore(col: HTMLElement, nodes: Child[]): Child[] {
  const message = (e: Element) => e.hasAttribute("data-msg") || e.querySelector("[data-msg]") !== null;
  const slot = (e: Element) => e.className;
  const shown = new Map<string, Element[]>();
  for (const c of col.children) if (!message(c)) shown.set(slot(c), [...(shown.get(slot(c)) ?? []), c]);
  return nodes.map((n) => {
    if (!(n instanceof Element) || n.parentNode === col || message(n)) return n;
    const like = shown.get(slot(n));
    const i = like?.findIndex((c) => c.isEqualNode(n)) ?? -1;
    return i < 0 ? n : like!.splice(i, 1)[0];
  });
}

/** Whether two draws of a turn made the same nodes, but for how far its clocks have moved. */
function sameNodes(was: Node[], now: Node[]): boolean {
  return was.length === now.length && was.every((n, i) => readsSame(n, now[i]));
}

const ids = new WeakMap<object, number>();
let nextId = 0;
/** A stand-in for an object's identity in a key: maps the backend sets anew on each change. */
const identity = (o: object | undefined) => {
  if (!o) return 0;
  let n = ids.get(o);
  if (n === undefined) ids.set(o, (n = ++nextId));
  return n;
};

function rosterOf(p: Project): AgentState[] {
  const status = state.status.get(p.id);
  return status && typeof status === "object" && "agents" in status ? status.agents : [];
}

const leadOf = (p: Project): AgentState | undefined => rosterOf(p).find((a) => a.role === "sous");

/** A project by its id, with its roster: for an agent pill of another project's agent. */
function projectRoster(id: string): [Project, AgentState[]] | undefined {
  const q = state.projects.find((x) => x.id === id);
  return q ? [q, rosterOf(q)] : undefined;
}

/** Everything outside the thread that a message's nodes are drawn from, other than agent colours. */
function worldKey(p: Project, known: Mentionable[], roster: AgentState[]): string {
  const beadMaps = [chat.beadIds, chat.beadColumns, chat.beadNeedsYou, chat.beadHeld, chat.beadMarks, chat.beadPriority, chat.beadSizes, chat.filedFor, chat.workFor, chat.beadOwners];
  return JSON.stringify([
    viewerIn(p.id),
    roleIn(p.id),
    state.projects,
    Object.keys(chat.bots.aliases),
    known.map((m) => [m.handle, m.label]),
    wholeNames(p).map((m) => m.label),
    // Which of them name the reader, whose messages are set apart.
    ownHandles(p),
    // Every project's: a message can name another's agent, or have gone to its Concierge.
    state.projects.map((x) => (x.id === p.id ? roster : rosterOf(x)).map((a) => [a.name, a.role, a.backend])),
    readyHelpOffers().map((o) => o.key),
    helpTicketsVersion(),
    agents.aliases,
    state.projects.map((x) => beadMaps.map((m) => identity(m.get(x.id)))),
    [...chat.beadReadPending].sort(),
    identity(savedMemoryList(p.id)),
    channelsOf(p.id).channels.map((c) => [c.id, c.name]),
    channelsOf(p.id).host_only,
    readAloudOffered(aiStatusNow()),
    connectionsRunning(),
    readingsVersion(),
    meetingsVersion(),
    canShareSecretItem(p.id),
    // Who the host is, on their messages to a guest; their photo loads after those are first drawn.
    joinedIn(p.id)?.host,
    // Whether they may add a message to the Library.
    joinedIn(p.id)?.access,
    // The other people's names and photos, on their messages to the host or an invited Owner;
    // each photo loads after those are first drawn.
    isGuestIn(p.id) ? rosterKey(p.id) : photoKey(roomMembers(p) ?? []),
    !!photoAt(joinedIn(p.id)?.host?.photo),
    // The viewer's own, on theirs.
    ownSpeakerKey(viewerIn(p.id)),
  ]);
}

/** A turn with nothing live in it: no clock, wait line or pending help ticket. */
function settled(t: Turn): boolean {
  if (pendingTicket(t)) return false;
  if (t.bot) return !chat.live.has(t.id);
  // A turn to a project since removed says so only while unanswered, and only in its window.
  if (!t.posted && !state.projects.some((x) => x.id === t.to)) return t.answered;
  const wait = isReaction(t) && !t.cancelled ? "answered" : waitState(t, Date.now());
  return wait === "answered" || wait === "cancelled";
}

/** A log row's text as elements: its pills, and a span for each stretch of text, which can then give
 *  way to them in a narrow log. A pill for what `lead` or an earlier pill already names would only
 *  take the text's room, so it stays text. */
function rowText(runs: Child[], lead: Element | null): Child[] {
  const label = (el: Element | null) => el?.querySelector(".pill-id, .pr-label")?.textContent ?? "";
  const name = (said: string) => said.replace(/^PR\s*/i, "");
  const seen = new Set([name(label(lead))]);
  return runs.map((run) => {
    if (!(run instanceof Element)) return h("span", {}, run);
    const said = label(run);
    if (said && seen.has(name(said))) return h("span", {}, said);
    seen.add(name(said));
    return run;
  });
}

/** What the agent log's rows are drawn from besides each line itself, other than agent colours and
 *  pull request states: a kept row has those brought up to date in place. */
export const agentLogWorld = (p: Project): string => `${state.view} ${worldKey(p, [], rosterOf(p))}`;

/** Above the host's message from iMessage: where it came from and when it was sent, since it can
 *  reach Yoke late. Seen only by the host: such messages never leave this Mac. */
function imessageNote({ text, quotesImessage }: Turn): HTMLElement | null {
  if (quotesImessage) return h("div", { class: "imessage-origin" }, "Only you see this: it quotes your iMessage");
  const from = imessageOrigin(text);
  if (!from) return null;
  return h("div", { class: "imessage-origin" }, from.sent === null ? "From iMessage" : `From iMessage · sent ${time(from.sent)}`);
}

/** One agent line. `cache` keeps each collapsed row's element, so its open state, focus and pills
 *  survive redraws; `fresh` draws a kept row again, because what it was drawn from changed. `place`
 *  tells the agent log's copy of a line from the chat's. */
export function agentMessage(p: Project, e: AgentChat, needsYou: boolean, cache = new Map<string, HTMLDetailsElement>(), fresh = true, place = ""): HTMLElement {
  const text = stripMarkers(e.text);
  const only: Record<string, string> = e.reply_to && hostOnlyIds(chat.threads.get(p.id) ?? []).has(e.reply_to) ? { [HOST_ONLY]: "" } : {};
  const context = { kind: "chat-message" as const, project: p.name, id: e.id, from: e.from.name, to: e.to.name, text };
  const pill = (agent: AgentChat["from"]): Node => {
    // An agent in this swarm is the pill that opens its live screen, as anywhere else in the chat.
    const [live, ...rest] = agent.project === p.id ? agentRuns(p, [agent.name], () => []) : [];
    if (live instanceof Node && !rest.length) return live;
    return h("span", { class: "chat-agent-pill", title: [agent.name, agentChatMac(agent, state.projects), state.projects.find((p) => p.id === agent.project)?.name].filter(Boolean).join(" · ") }, agent.name);
  };
  // "hired" and "clocked_out" are the stored activity names; people read "added" and "stopped".
  const direction = () => typeof e.observed === "boolean" && (e.activity === "hired" || e.activity === "clocked_out")
    ? h("span", { class: "agent-chat-direction" }, pill(e.to), h("span", {}, e.activity === "hired" ? "joined the roster" : "left the roster"))
    : h("span", { class: "agent-chat-direction" }, pill(e.from), h("span", {}, e.activity === "hired" ? "added" : e.activity === "clocked_out" ? "stopped" : "→"), pill(e.to));
  const where = agentChatMacs(e, state.projects);
  const copyText = () => withImages(p.id, text);
  const drawnIn = place || "chat";
  const tools = () => [...downloadAll(p.id, e.id, messagePictures(text), drawnIn), copyButton(copyText, "Copy message"), msgMenu(copyText, undefined, keepRow(p.id, e.id, () => text, "Message"))];
  if (needsYou) {
    // It waits on the person reading it, whichever agent it was written to; its card says what's
    // needed, why, the recommended action, and offers Approve or Discuss.
    // Loaded on use: the card's module reaches back into this one.
    const card = () => void import("./inboxCard").then(({ openInboxCard }) => {
      openInboxFor(p.id);
      openInboxCard({ kind: "ask", item: { project: p.id, projectName: p.name, key: e.id, at: e.at, who: e.from.name, asker: e.from.name, text: e.text, agent: true }, discuss: () => showInChat(p.id, e.id) });
    }).catch(() => showInChat(p.id, e.id));
    return withContext(h("div", { class: "msg agent-needs-you", "data-msg": e.id, ...only },
      h("div", { class: "who" }, h("b", { class: "agent-needs-label" }, "Needs you"), h("span", { class: "agent-chat-direction" }, pill(e.from), h("span", {}, "→"), h("span", { class: "chat-agent-pill" }, "you")), button("Open card", card, "agent-needs-card")),
      h("div", { class: "who" }, h("span", {}, [where, time(e.at)].filter(Boolean).join(" · ")), ...tools()), ...paragraphs(p, text, `${p.id}:${place}${e.id}`, pictureTools(p.id, e.id, drawnIn))), context);
  }
  // Reuse the native disclosure: its open state and keyboard focus survive polling redraws.
  const key = JSON.stringify([chatPreferencePerson(), e.id]);
  let row = cache.get(key);
  if (!row) {
    row = h("details", { class: "msg agent-chat", "data-msg": e.id, ...only }, h("summary"), h("div", { class: "agent-chat-body" }));
    // A pill opens what it names; the rest of the line opens the line.
    row.querySelector("summary")!.addEventListener("click", (ev) => { if ((ev.target as Element).closest("button, .chip")) ev.preventDefault(); }, true);
    cache.set(key, row);
    fresh = true;
  }
  const summary = row.querySelector("summary")!;
  // Closed, a line is one stop for the Tab key; opened, its pills are stops too.
  const stops = () => { for (const b of summary.querySelectorAll("button")) b.tabIndex = row!.open ? 0 : -1; };
  if (fresh) {
    const { task, text: said } = logRow(e, chat.beadIds.get(p.id) ?? new Set());
    const label = e.activity === "ticket" ? "Ticket" : e.activity === "report" ? "Report" : null;
    const lead = task ? beadChip(task, p.id) : label ? h("span", { class: "agent-activity-label" }, label) : null;
    summary.replaceChildren(...[
      h("time", { class: "agent-chat-time", title: new Date(e.at).toLocaleString() }, time(e.at, "2-digit")),
      direction(),
      lead,
      where && h("span", { class: "agent-chat-mac", title: where }, where),
      h("span", { class: "agent-chat-preview" }, ...rowText(prText(said, p.id, (t) => unwrapPills(beadRuns(p, t)), call, saysPr(agentPreview(e)), true), lead)),
    ].filter((n) => n instanceof HTMLElement));
    stops();
  } else repaintAgentPills(p, [summary], rosterOf(p), projectRoster);
  // A question its agent later settled says so where it stands, also once its line was drawn.
  const settledBy = needsAnswer(e.text) ? settledAsks(chat.threads.get(p.id) ?? []).get(eventKey(e)) : undefined;
  const shownBy = summary.querySelector<HTMLElement>(".agent-chat-settled");
  if (shownBy?.dataset.by !== settledBy) {
    shownBy?.remove();
    if (settledBy !== undefined) {
      // The line that settled it is a later line of the same log, so it opens there.
      const mark = settledNote(p, settledBy, "span", "agent-chat-settled", (id) => {
        const line = row!.parentElement?.querySelector<HTMLElement>(`:scope > [data-msg="${CSS.escape(id)}"]`);
        if (!line) return;
        line.scrollIntoView({ block: "nearest" });
        if (line instanceof HTMLDetailsElement) {
          line.open = true;
          line.querySelector<HTMLElement>(":scope > summary")!.focus();
        } else {
          // A settling line that asks something new is a "Needs you" row, which holds controls
          // of its own: the keyboard goes to the row itself.
          line.tabIndex = -1;
          line.focus();
        }
      });
      mark.dataset.by = settledBy;
      summary.append(mark);
      stops();
    }
  }
  const body = row.querySelector<HTMLElement>(".agent-chat-body")!;
  const controls = row;
  const draw = () => body.replaceChildren(h("div", { class: "who" }, where ? h("span", {}, where) : null, ...tools()), ...paragraphs(p, text, `${p.id}:${place}${e.id}`, pictureTools(p.id, e.id, drawnIn)), ...[agentRequestControls(p, e, controls)].filter((n): n is HTMLElement => n !== null));
  row.ontoggle = () => { stops(); if (row!.open) draw(); else body.replaceChildren(); };
  if (row.open) draw(); else body.replaceChildren();
  return withContext(row, context);
}

/** That the question above was settled by its own agent, with the message that settled it. */
function settledNote(p: Project, by: string, tag: "div" | "span" = "div", cls = "working note settled", show = (key: string) => showInChat(p.id, key)): HTMLElement {
  return h(tag, { class: cls }, "Settled in ", messagePill(by, show));
}

/** What the reader is reading, while the thread is laid out: the first message that starts in the
 *  upper half of the view, else the one the view starts inside. A message cut off at the top can
 *  still change height (a picture there loads only once it shows), which would move the one being
 *  read below it; one that fills most of the view is where the reader is reading, so it holds.
 *  With `cutOnly`, the message the view starts inside, which the rail's gray dot marks. */
function topVisible(el: HTMLElement, cutOnly = false): Anchor | null {
  if (!el.isConnected || !el.clientHeight) return null;
  const view = el.getBoundingClientRect();
  let cut: Anchor | null = null;
  for (const m of el.querySelectorAll<HTMLElement>("[data-msg]")) {
    // A message inside a closed fold isn't laid out.
    if (m.closest(".chat-fold:not([open])")) continue;
    const r = m.getBoundingClientRect();
    if (r.bottom <= view.top) continue;
    const at = { id: anchorId(m), key: m.dataset.msg!, offset: r.top - view.top };
    if (!cutOnly && r.top >= view.top - 0.5) {
      if (r.top >= view.bottom) return cut;
      return r.top < view.top + view.height / 2 || !cut ? at : cut;
    }
    cut ??= at;
    if (cutOnly) return cut;
  }
  return cut;
}

/** The anchor kept from the last redraw until the reader moves (`rememberScroll` drops it then) or
 *  its message goes. One read afresh would carry along the scroll position's rounding to whole
 *  pixels, and any change of layout that hasn't been put right yet (`grew`). */
function steadyAnchor(s: Scroller): Anchor | null {
  return s.anchor && anchorIn(s.el, s.anchor) ? s.anchor : topVisible(s.el);
}

const anchorId = (m: HTMLElement) => m.dataset.anchor ?? m.dataset.msg!;

/** The anchor's message after a redraw, else whatever now has its `data-msg`. */
function anchorIn(el: HTMLElement, anchor: Anchor): HTMLElement | null {
  const id = CSS.escape(anchor.id);
  return el.querySelector<HTMLElement>(`[data-anchor="${id}"], [data-msg="${id}"]:not([data-anchor])`) ?? el.querySelector<HTMLElement>(`[data-msg="${CSS.escape(anchor.key)}"]`);
}

/** Scroll so the anchor's message sits where it was; nothing is written when it already does. */
function holdAnchor(el: HTMLElement, anchor: Anchor) {
  const found = anchorIn(el, anchor);
  // An update that folded away since is held by its fold's line.
  const m = found?.closest<HTMLElement>(".chat-fold:not([open])") ?? found;
  if (!m) return;
  const shift = m.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
  // By a distance, not to a position: WebKit can have taken scroll steps this page hasn't heard of
  // yet, which a written position would undo.
  if (Math.abs(shift) >= 0.5) el.scrollBy({ top: Math.round(el.scrollTop + shift) - el.scrollTop, behavior: "instant" });
}

/** Where the reader is, read before a redraw changes the thread.
 *  Turns above the reader can grow in a redraw (a late note, a re-rendered pill), so the place
 *  is kept by the message at the top of the view rather than by a distance from the top. A
 *  reader at the very top stays there, to see the notice and project details above the turns.
 *  A thread off the page has the place last read: it can come back at another width, where its old
 *  scroll position is another message, or past the end. */
function placeNow(s: Scroller): ScrollRestore {
  return { anchor: s.win.atBottom || s.top <= AT_END_PX ? null : s.el.isConnected ? steadyAnchor(s) : s.anchor, target: null, refocus: false, kept: s.el.isConnected, at: s.el.scrollTop };
}

/** Keep the reader's place (`left`) in the channel on screen, and take up the one they left in
 *  channel `to`: its end, the first time. */
function changeChannel(s: Scroller, left: ScrollRestore, to: string): ScrollRestore {
  const { win, top, seen, unseen } = s;
  s.places.set(seen!.channel, { win, top, seen, unseen, anchor: left.anchor });
  const back: Place = s.places.get(to) ?? { win: listWindow(CHAT_PAGE, CHAT_OPENING), top: 0, anchor: null, unseen: false };
  s.filling?.();
  s.filling = undefined;
  s.fromBottom = s.reading = s.anchor = null;
  s.win = back.win;
  s.top = back.top;
  s.seen = back.seen;
  s.unseen = back.unseen;
  return { anchor: back.anchor, target: null, refocus: false, kept: false, at: 0 };
}

// The chat moves by itself in one step only (`step`): it puts what a redraw made on the page and
// corrects the view for it (`putBack`), or for what grew without one (`regrow`), in one short piece
// of work, and only when the position it reads is the reader's own. A redraw can hold the page for
// seconds while macOS goes on scrolling it, so after one the step waits (`waitToStep`). Everything
// else that moves the chat is something the reader pressed, or the reading aloud they follow.

/** Take the step once the reader's position has arrived, they aren't scrolling, and no press is
 *  under way that the step would take the element of. */
function waitToStep(s: Scroller) {
  s.callOff ??= whenStill(s.el, () => readerScrolling(s) || pressInProgress(), () => {
    s.callOff = undefined;
    step(s);
  });
}

function step(s: Scroller) {
  // One off the page is drawn anew when it comes back.
  if (!s.el.isConnected) return void (s.next = undefined);
  // Where the reader is comes first: one found to have left the end keeps what `next` would drop (`leaveEnd`).
  regrow(s);
  const { next } = s;
  if (!next) return;
  rememberScroll(s, true);
  s.next = undefined;
  // They left the end while the step waited, and it would take older turns away from around them:
  // what they have on the page is drawn again instead, with what came in.
  if (!s.win.atBottom && next.first !== s.win.first) return render();
  // Gone back to the end while the step waited, they follow it instead.
  if (s.win.atBottom) s.fromBottom = s.reading = null;
  else if (s.fromBottom !== null) readEarlier(s);
  const place = placeNow(s);
  let target: string | null = null;
  const room = s.fromBottom === null ? makeRoom(s) : 0;
  keepingFocus(() => { target = next.show(); });
  s.restore = { ...place, target, refocus: next.refocus };
  if (target !== null) dropRoom(s);
  putBack(s, target === null ? room : 0);
  // Not a redraw of the window, which tells the card itself. Told once the names are where they stay.
  redrawPersonCard(true);
}

/** Room below the thread for a step taken at the end or near it, and how much; `putBack` drops it. A
 *  thread that gets shorter (older turns leave the window as new ones come in, or a waiting line
 *  becomes a shorter bar) would otherwise be moved up by the browser, to a position: that undoes a
 *  scroll the page hasn't heard of, as a written one does, and reads as the reader's own move. */
function makeRoom({ el, col }: Scroller): number {
  if (!col) return 0;
  const before = el.scrollHeight;
  col.style.paddingBottom = `${before}px`;
  return el.scrollHeight - before;
}

function dropRoom({ col }: Scroller) {
  if (col) col.style.paddingBottom = "";
}

/** Whether the work begun at `began` was long enough to miss the reader scrolling, noted for what
 *  grows right after it. */
function tookLong(s: Scroller, began: number): boolean {
  const now = performance.now();
  const long = STILL.ms > 0 && now - began > STILL.ms;
  if (long) s.slowAt = now;
  return long;
}

function putBack(s: Scroller, room = 0) {
  const { restore, reading } = s;
  const fromBottom = s.fromBottom;
  s.restore = null;
  s.fromBottom = s.reading = null;
  s.anchor = null;
  s.below = null;
  if (!restore || !s.el.isConnected) return;
  if (!restore.kept && s.main) measureNarrowChat(s.main);
  const destination = restore.target === null ? null : s.el.querySelector(`[data-msg="${CSS.escape(restore.target)}"]`);
  if (destination) {
    destination.scrollIntoView({ block: "center" });
    s.top = s.el.scrollTop;
    s.win.atBottom = false;
    s.pinned = null;
  } else if (fromBottom !== null) {
    // Earlier messages were drawn above. What came in below is drawn too, and moves the end: go by
    // the message they read.
    if (reading && anchorIn(s.el, reading)) s.anchor = reading;
    else s.below = fromBottom;
    s.pinned = null;
    hold(s);
    // WebKit decodes even a data-URL picture after the redraw, and its stand-in takes its height
    // only then.
    for (const img of s.el.querySelectorAll<HTMLImageElement>(".message-image.sized img")) {
      if (typeof img.decode === "function") img.decode().then(() => grew(s), () => grew(s));
    }
  } else if (s.win.atBottom) pin(s, room);
  else {
    // A thread kept on the page is still where the reader has it: what moved since the anchor was
    // read is theirs, and only growth above it is put right. One taken off the page lost its
    // scroll, so it is put back.
    const moved = restore.kept ? s.el.scrollTop - restore.at : 0;
    if (!restore.kept) s.el.scrollTop = s.top;
    s.anchor = restore.anchor && { ...restore.anchor, offset: restore.anchor.offset - moved };
    s.pinned = null;
    hold(s);
    if (room) {
      dropRoom(s);
      s.top = s.el.scrollTop;
    }
    // The redraw took that message away: keep the place by another from here on.
    if (s.anchor && !anchorIn(s.el, s.anchor)) s.anchor = topVisible(s.el);
  }
  // The button that had focus is gone: put the keyboard on the oldest message instead.
  const first = restore.refocus ? s.el.querySelector<HTMLElement>(".msg[data-msg]") : null;
  if (first) {
    first.tabIndex = -1;
    first.focus({ preventScroll: true });
  }
  s.rail.layout();
}

/** Put the kept place where the reader had it. */
function hold(s: Scroller) {
  if (s.anchor) holdAnchor(s.el, s.anchor);
  else if (s.below !== null) s.el.scrollTop = s.el.scrollHeight - s.below;
  s.top = s.el.scrollTop;
}

/** The thread grew without a redraw (a picture's size arriving). Corrected before the next frame
 *  shows it, unless the reader's position can't be trusted yet or a step is on its way anyway. */
function grew(s: Scroller) {
  if (!s.el.isConnected || s.restore) return;
  if (readerScrolling(s) || (s.slowAt !== undefined && performance.now() - s.slowAt < 2 * STILL.ms)) return waitToStep(s);
  regrow(s);
}

/** Keep the end, or the reader's place, through growth, unless they have scrolled since. */
function regrow(s: Scroller) {
  if (s.pinned === null) {
    if (Math.abs(s.el.scrollTop - s.top) < 1) hold(s);
    return;
  }
  rememberScroll(s, true);
  if (s.pinned !== null) pin(s);
}

/** Offer New messages when `seen` holds one that wasn't there before, to a reader further up:
 *  whatever arrives leaves them where they are. Only pressing Send takes them there (`chatToEnd`). */
function noteUnseen(s: Scroller, seen: NonNullable<Scroller["seen"]>) {
  if (s.seen && !s.win.atBottom && [...seen.ids].some((id) => !s.seen!.ids.has(id))) s.unseen = true;
  if (s.pill) s.pill.hidden = !s.unseen || s.win.atBottom;
}

/** The reader is pressing something in the thread: what that redraws is drawn at once, with the
 *  glide before it still running or not. */
function pressing(s: Scroller) {
  s.inputAt = undefined;
  s.pressed = true;
  setTimeout(() => { s.pressed = false; }, 0);
}

/** Mark `back` as the place the reader left, replacing any earlier mark, until it has faded. */
function leftAt(project: string, s: Scroller, back: Back) {
  s.back = back;
  setTimeout(() => {
    if (s.back !== back) return;
    s.back = null;
    if (scrollers.get(project) === s) s.rail.back(null);
  }, BACK_MS + BACK_FADE_MS);
}

/** Put the reader back where they were when they sent, as they had it. */
function goBack(s: Scroller) {
  const back = s.back;
  if (!back) return;
  s.back = null;
  s.rail.back(null);
  s.pinned = null;
  s.win.atBottom = false;
  if (anchorIn(s.el, back.anchor)) {
    holdAnchor(s.el, back.anchor);
    s.anchor = back.anchor;
  } else s.el.scrollTop = back.top;
  s.top = s.el.scrollTop;
}

/** Where the reader is as older turns are drawn above them, at the very top too. */
function readEarlier(s: Scroller) {
  s.fromBottom = s.el.scrollHeight - s.el.scrollTop;
  s.reading = topVisible(s.el);
}

/** Draw a page of older turns above, keeping the reader's place. */
function earlier(s: Scroller) {
  readEarlier(s);
  showEarlier(s.win);
  render();
}

/** The reader left the end: draw the rest of a page above them, keeping their place. They pressed
 *  nothing, so it waits until they have stopped, and for nothing if they went back or away. */
function fillAbove(s: Scroller) {
  s.filling ??= whenStill(s.el, () => readerScrolling(s) || pressInProgress(), () => {
    s.filling = undefined;
    if (s.restore || !s.el.isConnected || !s.earlier?.isConnected) return;
    rememberScroll(s, true);
    // While Show earlier is on screen they stay with it and the project's details above it, which
    // the older messages would carry away.
    if (s.earlier.offsetTop + s.earlier.offsetHeight >= s.top || !fillPage(s.win)) return;
    readEarlier(s);
    render();
  });
}

/** The window of turns on the page, which a scroller's own `win` is ahead of until the step. */
const onPage = new WeakMap<Scroller, ListWindow>();

/** The reader isn't at the end any more. A redraw made while they were holds only the newest turns:
 *  one still waiting for its step hasn't taken the others off the page, so they stay. */
function leaveEnd(s: Scroller) {
  const drawn = onPage.get(s);
  if (s.win.atBottom && s.next && drawn) {
    const { first, shown, last } = drawn;
    Object.assign(s.win, { first, shown, last });
  }
  s.win.atBottom = false;
}

function rememberScroll(s: Scroller, beforeLayoutChange = false) {
  const el = s.el;
  // Until the queued restore runs, a reattached box can report its reset position.
  if (s.restore || !el.isConnected) return;
  const top = el.scrollTop;
  if (top === s.pinned || (beforeLayoutChange && s.pinned === null && top === s.top)) return;
  const height = el.clientHeight;
  if (beforeLayoutChange && height === 0) return;
  // The reader moved, so the place kept for them is gone; a redraw reads a new one. Dropped here,
  // where the move is taken in: a redraw can read it before its scroll event, which then sees none.
  if (Math.abs(top - s.top) >= 1) s.anchor = s.below = null;
  const atEnd = el.scrollHeight - top - height <= AT_END_PX;
  // Down to the end is the reader's; a thread that got shorter only ever moves up to it.
  if (atEnd && top > (s.pinned ?? s.top) && (toGuide(s) ?? 0) <= -1) s.pastGuide = true;
  s.top = top;
  // The end of a window that stops short of the thread's end isn't the newest message.
  if (atEnd && !s.win.last) s.win.atBottom = true;
  else leaveEnd(s);
  s.pinned = atEnd ? s.top : null;
  if (s.win.atBottom) {
    s.unseen = false;
    if (s.pill) s.pill.hidden = true;
  }
}

function scroller(id: string): Scroller {
  let s = scrollers.get(id);
  if (!s) {
    // Its scroll is this file's to keep (see `ScrollRestore`), not the window redraw's.
    const el = h("div", { class: "thread", "data-scroll-managed": "true" });
    const made: Scroller = { el, rail: promptRail(el, []), top: 0, win: listWindow(CHAT_PAGE, CHAT_OPENING), places: new Map(), fromBottom: null, factsOpen: false, pinned: null, anchor: null, below: null, restore: null, back: null, unseen: false };
    let still: ReturnType<typeof setTimeout> | undefined;
    onReaderScroll(el, () => { made.inputAt = performance.now(); });
    el.addEventListener("click", () => pressing(made), true);
    el.addEventListener("scroll", () => {
      if (made.restore) return;
      rememberScroll(made);
      // Once they stop, their new place is kept too, so what grows above it without a redraw (a
      // pull request's state, a picture) leaves it where it is. Not during the scroll: putting the
      // view right then would stop a glide. A reader at the very top stays there, as a redraw keeps them.
      clearTimeout(still);
      still = setTimeout(() => {
        if (!made.win.atBottom) fillAbove(made);
        if (made.restore || made.pinned !== null || made.top <= AT_END_PX || !el.isConnected || Math.abs(el.scrollTop - made.top) >= 1) return;
        // One still kept may be waiting for growth above it to be put right: a new one would lose that.
        made.anchor ??= steadyAnchor(made);
      }, SETTLED_MS);
    });
    // A row the reader opens grows the thread too, but they want it where they opened it.
    el.addEventListener("click", (e) => {
      if (!(e.target as Element | null)?.closest?.("summary")) return;
      made.pinned = null;
      made.anchor = made.below = null;
      leaveEnd(made);
      made.top = el.scrollTop;
    });
    // WebKit can give a picture above the reader its height after the redraw put them back: put
    // them back again as it loads, before the next frame, and on any other growth.
    el.addEventListener("load", () => { if (made.pinned === null) grew(made); }, true);
    if (typeof ResizeObserver !== "undefined") made.grown = new ResizeObserver(() => { if (el.clientHeight) grew(made); });
    scrollers.set(id, (s = made));
  }
  return s;
}

/** Room left above the first-chat guide's heading when the view starts there. */
const GUIDE_GAP_PX = 12;

/** How far the first-chat guide's heading is from the top of the view, or null when the view belongs at
 *  the end: no guide, something under it that waits on the person, or they scrolled past the heading. */
function toGuide({ el, col, pastGuide }: Scroller): number | null {
  const start = col?.lastElementChild;
  if (pastGuide || !start?.querySelector(".chat-guide")) return null;
  return start.getBoundingClientRect().top - el.getBoundingClientRect().top - GUIDE_GAP_PX;
}

/** Go to the end, above any `room` made below it, or to the first-chat guide's heading when the end
 *  would hide it. By the distance left, and not at all when there: see `holdAnchor`. */
function pin(s: Scroller, room = 0) {
  const { el } = s;
  const end = el.scrollHeight - room - el.clientHeight - el.scrollTop;
  const guide = toGuide(s);
  const short = guide === null ? end : Math.min(end, guide);
  if (Math.abs(short) >= 1) el.scrollBy({ top: short, behavior: "instant" });
  if (room) dropRoom(s);
  s.pinned = el.scrollTop;
}

/** Forget thread views of projects that are gone. */
export function dropScrollers(keep: Set<string>) {
  for (const id of scrollers.keys()) if (!keep.has(id)) scrollers.delete(id);
}

export function time(at: number, hour: "numeric" | "2-digit" = "numeric"): string {
  return new Date(at).toLocaleTimeString([], { hour, minute: "2-digit" });
}

/** Whether only the host sees row `key`: a message's id, or its reply's `id#n`. */
const hostOnlyRow = (project: string, key: string): boolean => read(() => hostOnlyIds(chat.threads.get(project) ?? []).has(key.split("#")[0]!));

/** Keeps a row's words in the Library, but for a row only the host sees, which the core refuses
 *  (`add_here`), since the project's people see the Library. */
const keepRow: typeof keepMessageAction = (project, key, text, title) =>
  hostOnlyRow(project, key) ? null : keepMessageAction(project, key, text, title);

/** Move to channel: offered on a thread's first message, which its replies go with. */
const moveOf = (p: Project, id: string) => ({
  to: () => (channelThreads(p).threads.top(id) === id ? movableTo(p.id, id) : []),
  run: (channel: string) => void moveThread(p.id, id, channel, () => showInChat(p.id, id)),
});

function messageSecretLink(p: Project, id: string, author: string, read: () => string): HTMLButtonElement | null {
  // The core refuses a link to a message only the host sees (`shared_message`).
  if (!mayShare(p, id.split("#")[0])) return null;
  const share = secretLinkButton(p.id, () => ({
    kind: "message",
    id,
    title: `Message from ${author}`,
    author,
    text: stripMarkers(read()),
  }), "secret-link-button message-secret-link", "styled");
  return share && focusKeyed(share, `message-secret-link:${p.id}:${id}`);
}

/** The pill a known @name in a message draws as: a person's, an agent's or a group's. `whole` is
 *  `wholeNames(p)`. */
function mentionPill(p: Project, roster: readonly Mentionable[], written: string, whole: readonly PersonMention[]): HTMLElement {
  const person = shownPeople(whole, roster).find((k) => handleKey(k.handle) === handleKey(written.slice(1)));
  if (person) return personMentionPill(p, person, written);
  const group = roster.filter(isGroupMention).find((k) => k.handle === written.slice(1).toLowerCase());
  // An agent's @name is its pill, as a reply's mention of it is: pressing it opens the agent.
  return group ? groupMentionPill(group, written) : agentMentionPill(p, written) ?? h("span", { class: "mention" }, written);
}

/** `text` with each @name the chat knows as its pill, and the rest as `plain` draws it. `leave` is called
 *  before a pill opens someone's panel, for a task open over a page that shows none. */
export function withMentions(p: Project, text: string, plain: (text: string) => (Node | string)[], leave?: () => void): (Node | string)[] {
  if (!text.includes("@")) return plain(text);
  const [roster, whole] = [knownMentions(p, "host"), wholeNames(p)];
  const opens = (pill: HTMLElement) => {
    if (leave && pill.matches("button")) pill.addEventListener("click", () => {
      leave();
      // One left open in that chat would be shut by the pill's press, not shown.
      closeSidePanels(p.id);
    }, true);
    return pill;
  };
  // A person's whole name first, or its first word would name an agent.
  return spacedNameRuns(text, whole).flatMap((run) => typeof run !== "string" ? [opens(personMentionPill(p, run.mention, run.text))]
    : splitMentions(run, roster).flatMap((r) => (r.mention ? [opens(mentionPill(p, roster, r.text, whole))] : plain(r.text))));
}

/** A sent message's words as its bubble draws them: Markdown, with people, agents, groups and tasks as pills,
 *  then a card for each Library item they name. */
export function sentWords(p: Project, body: string, roster: Mentionable[], scope: string, tools?: ReturnType<typeof imageTools>, owner?: object): HTMLElement[] {
  // Mark whole source mentions before Markdown splits adjacent text into separate runs.
  let marker = "\uE000";
  for (let suffix = 0; body.includes(marker); suffix++) marker = `\uE000${suffix}\uE001`;
  const handles: { text: string; person?: PersonMention }[] = [];
  const mark = (text: string, person?: PersonMention) => `${marker}${handles.push({ text, person }) - 1}${marker}`;
  const people = wholeNamesOnce(p);
  // A person's whole name first, or its first word would name an agent. Markdown's _ can touch either end of it.
  const source = body.includes("@") ? mentionSource(body).replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, " ") : "";
  let at = 0;
  const marked = (source ? spacedNameRuns(source, people()) : [body]).map((run) => {
    const text = body.slice(at, (at += (typeof run === "string" ? run : run.text).length));
    if (typeof run !== "string") return mark(text, run.mention);
    return splitMentions(text, roster).map((r) => (r.mention ? mark(r.text) : r.text)).join("");
  }).join("");
  const markedMention = new RegExp(`${marker}(\\d+)${marker}`, "g");
  const literal = (run: string) => run.replace(markedMention, (_, index) => handles[Number(index)].text);
  const paint = withArci((run) => run.split(marker).flatMap((part, i) => {
    if (!part) return [];
    if (i % 2) {
      const { text: written, person } = handles[Number(part)];
      return [person ? personMentionPill(p, person, written) : mentionPill(p, roster, written, people())];
    }
    return agentRuns(p, unwrapPills(beadRuns(p, part)), people);
  }));
  const words = markdown(parseMarkdown(marked, owner), paint, undefined, scope, tools, p.id, literal);
  const named = new Set(words.flatMap((w) => [...w.querySelectorAll<HTMLElement>(".lib-pill")].map((pill) => pill.dataset.libraryItem!)));
  if (!named.size) return words;
  const cards = h("div", { class: "attach-strip sent" }, ...[...named].map((id) => focusKeyed(libraryCard(p, id), `library-card:${scope}:${id}`)));
  // With no words but the items, the cards say it all.
  return splitLibraryRefs(body).every((r) => r.item || !r.text.trim()) ? [cards] : [...words, cards];
}

/** A turn's nodes; each status line under the message (`.working`) names it in `data-for`, since it sits beside the message's node, not inside. */
function turn(p: Project, t: Turn, known: Mentionable[], after: Replay[], group: TurnGroup): DocumentFragment {
  const f = turnNodes(p, t, known, after, group);
  const why = read(() => deliveryDetail(chat.threads.get(p.id) ?? [], t, answererOf(p, t)));
  for (const el of f.children) if (el.classList.contains("working")) {
    el.setAttribute("data-for", t.id);
    if (why && !el.hasAttribute("title")) el.setAttribute("title", why);
  }
  return f;
}

function turnNodes(p: Project, t: Turn, known: Mentionable[], after: Replay[], group: TurnGroup): DocumentFragment {
  const f = document.createDocumentFragment();
  if (t.interrupted) {
    f.append(interruptedNote(p, t));
    return f;
  }
  const replies: ReplyThread = {
    project: p.id,
    events: () => chat.threads.get(p.id) ?? [],
    choose: (ref) => replyTo(p, ref),
    thread: !isHelpTurn(t),
    show: (key) => showInChat(p.id, key),
  };
  // A posted message has no asker: it is this project's Concierge speaking.
  const target = t.posted ? p : state.projects.find((x) => x.id === t.to);
  // Help's greeting is a bot line with no project, but it answers here.
  const elsewhere = !t.posted && t.to !== p.id && t.bot !== "help";
  const mine = isMine(t, viewerIn(p.id));
  const only: Record<string, string> = hostOnlyRow(p.id, t.id) ? { [HOST_ONLY]: "" } : {};
  // Drag context names someone else with their role, so a guest called "me" isn't read as the viewer.
  const author = mine ? "me" : `${authorName(t.author)} (${authorPlace(t.author)})`;
  const grouped = group.length > 1;
  if (!t.posted && t === group[0]) {
    // What the message carries shows as thumbnails under its words, not as its list of paths.
    const files = sentAttachments(t.text);
    // The words the host wrote, without the mark of one that came from iMessage.
    const body = withoutImessageMark(files ? files.body : t.text);
    const roster = t.author.role === "guest" ? knownMentions(p, "guest") : known;
    // The host's own window, for a file the host attached: a guest can name any path.
    const hostFiles = roleIn(p.id) === "host" && t.author.role === "host";
    // Keep reads the file on this Mac, so only in a project here (`attached_in` in library.rs).
    const keepable = hostFiles && p.kitchen.host === "local" && !hostOnlyRow(p.id, t.id);
    const editFile = (f: SentFile) => {
      const sketch = hostFiles ? sketchId(f.path) : undefined;
      return sketch ? () => void editSketch(p, sketch, f.name) : undefined;
    };
    // Each other person's message carries their photo, or their initials.
    const face = mine ? null : factsIn(p, t.author);
    const copySent = () => withImages(p.id, withoutImessageMark(t.text));
    const sentText = () => sentWithFiles(withoutImessageMark(t.text));
    // The message as the thread has it now: a kept row outlives the turns it was drawn from.
    const sends = () => {
      const ids = new Set(group.map((x) => x.id));
      return threadTurns(p.id).filter((x) => ids.has(x.id));
    };
    // A file is on this Mac only for one the host attached in a project here.
    const pictures = messagePictures(body, files?.files, hostFiles && p.kitchen.host === "local" ? t.id : undefined, sourceOfPart(t));
    const beside = drawing?.panel ? "thread" : "chat";
    const attached = attachedButtons(p.id, t.id, files?.files ?? [], pictures, beside);
    const sentTools = [...downloadAll(p.id, t.id, pictures, beside), copyButton(copySent, "Copy message"), ...replyActions(t.id, copySent, replies, {
      share: messageSecretLink(p, t.id, authorName(t.author), sentText),
      addToLibrary: keepRow(p.id, t.id, sentText, "Message"),
      move: moveOf(p, t.id),
      remove: mine ? {
        allowed: () => { const now = sends(); return now.length === group.length && canDelete(now, viewerIn(p.id), Date.now()); },
        run: () => void deleteMessage(p, sends()),
        // No wait line carries Cancel for a message to people, and Delete is the host's alone, until a reply.
        noAgent: !t.label,
        ...(t.toPeople && !t.noAgent && (isGuestIn(p.id) || t.replies.some((r) => !r.note)) ? {
          cancels: { label: "Cancel this message", title: "Tells the agent that got it too to drop it. People can still read it." },
          allowed: () => { const now = sends()[0]; return !!now && !now.answered && !now.cancelled && inWindow(now) && !isCancelling(now.id) && (!isGuestIn(p.id) || mayCancel("guest", joinedIn(p.id) ?? null, browserGuest)); },
          run: () => void cancelMessage(p, t),
        } : {}),
      } : null,
    })];
    // An open thread's first message shows in the channel too.
    const again = drawing?.panel && read(() => drawing?.threads.top(t.id) === t.id);
    const sent = h(
      "div",
      { class: `msg spoken ${mine ? "me" : "them"}${namesYou(p, t.text, mine)}`, "data-msg": t.id, ...only },
      mine ? h("div", { class: "who mine" }, ...ownSpeaker(t.author, p, `${again ? "thread:" : ""}own ${t.group_id ?? t.id}`), h("span", { class: "who-at" }, time(t.at)), h("div", { class: "who-tools" }, ...sentTools)) : h("div", { class: "who" }, face ? personFace(p, t.author, asFace(memberAvatar(initials(face.name), face.name, photoAt(face.photo), null))) : null, personPill(p, t.author), h("span", { class: "who-at" }, `${onServer(p.id) ? "" : read(() => placeBefore(p, t.author))}${time(t.at)}`), h("div", { class: "who-tools" }, listenButton(`${p.id}:${t.id}`, (): Element | null => sent.querySelector(":scope > .bubble")), reactionAdd(p, t.id), ...sentTools)),
      t.context && !quotesItsThread(p, t) ? quotedContext(t.context, replies) : null,
      h(
        "div",
        { class: "bubble" },
        imessageNote(t),
        ...sentWords(p, body, roster, `${p.id}:${t.id}`, mine ? pictureTools(p.id, t.id, beside) : imageTools(p, t.id, drawing?.panel), sourceOfPart(t)),
        // A guest's message names its files itself: the host's Finder never goes where a guest points it.
        files ? sentAttachmentStrip(
          files.files, p.id, hostFiles, t.id,
          (f) => [...attached(f), ...(keepable && f.path ? [keepAttachmentButton(p.id, t.id, f.path, f.name)] : [])],
          (image, opener, step) => openChatScreenshot(p, t.id, image, opener, step), editFile,
        ) : null,
        isReaction(t) && read(() => takenBack(folded(chat.threads.get(p.id) ?? []), t)) ? h("div", { class: "taken-back" }, "Taken back") : null,
      ),
      mine && group.some((x) => isReceived(x, Date.now(), !!onServer(p.id))) ? receivedLine(p) : null,
      reactionRow(p, t.id),
    );
    after.push((prompts) => prompts.push({ el: sent, text: t.text, at: t.at, who: mine ? "You" : authorName(t.author) }));
    const recipients = group.map((member) => member.label).join(", ");
    f.append(withContext(sent, { kind: "chat-message", project: p.name, id: t.id, from: author, to: recipients, text: t.text }));
  }
  if (t.steered) {
    f.append(steeredNote(p, t));
    return f;
  }
  const help = isHelpTurn(t);
  const name = answerName(p, t, group);
  const replyNodes = (n: number, r: ReplyPart): Node[] => {
    // One span: the line is a flex row, which would set each pill apart from the words around it.
    if (r.note) {
      let mentions: Mentionable[] | undefined;
      return [h("div", { class: "working note" }, h("span", {}, ...agentRuns(p, mentionRuns(p, [r.text], () => (mentions ??= knownMentions(p))))))];
    }
    if (onlyRoomMarker(r.text)) return [];
    const out: Node[] = [];
    const who = r.from || name;
    const replyKey = `${t.id}#${n}`;
    const display = withoutStatusLine(withoutTicket(stripMarkers(r.text)));
    const named = namesYou(p, display, false, true);
    // A Plow chat's reply can be a person's words, so it is never drawn as routine.
    const loud = (!!t.bot && !help && !fromOwnerAgent(r.from, t.bot)) || speaksToPerson(r.text, () => named !== "");
    const copyReply = () => withImages(p.id, copyableReply(r.text));
    // An alias that no longer reaches a Plow chat may have answered some other way.
    const where = `${t.bot && !help ? (t.bot in chat.bots.aliases ? "via Plow, " : "") : elsewhere ? `${target?.name ?? "another project"}, ` : ""}${time(r.at)}`;
    // The Concierge's word that two people's asks need one reading: both asks show above its
    // proposal. Only for this project's own work, whose asks are in this thread.
    const reading = r.isFinal && !t.bot && !elsewhere && readingMarker(r.text) ? read(() => readingCard(r.text, t.id, r.at, chat.threads.get(p.id) ?? [], readingFacts(p.id), roleIn(p.id) === "host" ? answersIn(p.id) ?? [] : [])) : null;
    const agent = agentFor(target ?? p, t, r.from);
    const msg = h(
      "div",
      { class: `msg spoken${loud ? " needs-person" : ""}${elsewhere ? " other" : ""}${r.isFinal ? "" : " progress"}${reading ? " one-reading" : ""}${t.posted ? "" : " under-ask"}${named}`, "data-msg": replyKey, "data-anchor": r.key, ...only },
      h("div", { class: "who" },
        help ? asFace(helpFace())
          // A Plow chat can answer with a person's words, and nothing here says which it was.
          : t.bot ? asFace(memberAvatar(initials(who), who, null, null))
          : agentFace(kindOf(agent?.backend)),
        h("b", {}, who),
        r.isFinal && !help ? answerRole(agent) : null,
        h("span", { class: "who-at" }, `${where}${r.isFinal || r.front ? "" : " · progress"}`, r.model ? h("span", { class: "who-model", title: `Written by ${r.model}` }, ` · ${writtenBy(r.model)}`) : null),
        reviewBadge(r.review),
        h("div", { class: "who-tools" },
          r.isFinal ? listenButton(`${p.id}:${replyKey}`, (): Element | null => msg.querySelector(":scope > .reply-body"), readAloudVoice) : null,
          reactionAdd(p, replyKey),
          ...downloadAll(p.id, replyKey, messagePictures(display, [], undefined, sourceOfPart(r)), drawing?.panel ? "thread" : "chat"),
          copyButton(copyReply, "Copy message"),
          ...replyActions(replyKey, copyReply, replies, {
            share: messageSecretLink(p, replyKey, who, () => display),
            addToLibrary: keepRow(p.id, replyKey, () => copyableReply(r.text)),
            move: t.posted && n === 0 ? moveOf(p, t.id) : null,
          }))),
      reading ? readingCardView(target ?? p, reading, who, (id) => showInChat(p.id, id)) : null,
      h("div", { class: "reply-body" }, ...paragraphs(p, display, `${p.id}:${replyKey}`, imageTools(p, replyKey, drawing?.panel), sourceOfPart(r))),
      who === HELP && isGreeting(r.text) ? helpOffers(p) : null,
      ...(r.isFinal && !t.bot ? meetingsIn(r.text).map((m) => meetingCard(m, t.id, r.at)) : []),
      reactionRow(p, replyKey),
      roleIn(p.id) === "host" && !t.bot && r.isFinal ? unblockDecision(r.text, summary => writeDecisionChange(p, replyKey, summary)) : null,
    );
    if (reading && roleIn(p.id) === "host") msg.querySelector(":scope > .reply-body")!.after(...[readingAnswers(target ?? p, reading, display, msg)].filter((n) => n !== null));
    out.push(withContext(msg, { kind: "chat-message", project: p.name, id: t.id, from: who, to: author, text: display }));
    const hostOnly = r.isFinal ? hostOnlyLine(channelsOf(p.id), t.id, r.at) : null;
    if (hostOnly) out.push(h("div", { class: "working note host-only" }, hostOnly));
    const settledBy = r.isFinal && needsAnswer(r.text) ? read(() => settledAsks(chat.threads.get(p.id) ?? []).get(r.key)) : undefined;
    if (settledBy !== undefined) out.push(settledNote(p, settledBy));
    if (r.isFinal) after.push(() => readNewReply(`${p.id}:${t.id}@${r.at}`, r.at, `${p.id}:${t.id}#${n}`, () => (msg.isConnected ? msg : inThreadPanel(replyKey) ?? msg).querySelector(":scope > .reply-body"), readAloudVoice));
    return out;
  };
  for (const piece of foldReplies(t.replies)) {
    const nodes = piece.kind === "reply" ? replyNodes(piece.at, t.replies[piece.at]) : [updatesFold(piece.at.map((n) => `${p.id}|${t.replies[n].key}`), piece.at.map((n) => t.replies[n].from || name), piece.at.map((n) => agentFor(target ?? p, t, t.replies[n].from)), piece.at.flatMap((n) => replyNodes(n, t.replies[n])))];
    // Notes give a message no thread to open, so how an agent outside the project's own stands (waiting
    // for its person, or why it didn't answer) stays under the message until something follows it.
    const stands = !!t.bot && piece.kind === "reply" && piece.at === t.replies.length - 1 && !!t.replies[piece.at].note;
    const front = piece.kind === "reply" && !!t.replies[piece.at].front;
    if (answersInThread(t) && !stands && !front) for (const node of nodes) inThread.add(node);
    // An ordinary message there, not an update on the work.
    if (front) for (const node of nodes) if (node instanceof Element) node.classList.remove("progress");
    f.append(...nodes);
  }
  const partial = beingWritten(t);
  if (partial !== undefined) f.append(writingNow(p, t, target ?? p, partial));
  const ticket = pendingTicket(t);
  // Help is the host's, so filing its ticket is theirs.
  if (ticket && !isGuestIn(p.id) && !filedUnsaid(t)) f.append(helpCard(p, t, ticket));
  const filedTicket = isGuestIn(p.id) ? null : helpTicket(t);
  if (filedTicket) f.append(filedTicket);
  // Beads that cite this message but that no reply names: shown under the answer, so filed work is tied to its ask.
  const filed = help ? [] : (chat.filedFor.get(t.to)?.get(t.id) ?? []);
  const named = new Set(filed.length ? t.replies.flatMap((r) => beadIdsIn(r.text, filed)) : []);
  const unnamed = filed.filter((id) => !named.has(id));
  if (t.answered && unnamed.length) {
    f.append(h("div", { class: "working note filed" }, grouped ? `For ${name}, filed as ` : "Filed as ", ...unnamed.flatMap((id, i) => [i ? " " : "", beadChip(id, t.to)])));
  }
  // How far the ask has got, from the tasks filed for it; a reply alone never says done.
  const marks = chat.beadMarks.get(t.to);
  const tasks = help ? [] : (chat.workFor.get(t.to)?.get(t.id) ?? []);
  const work = tasks.length ? workLine(tasks, chat.beadColumns.get(t.to) ?? new Map(), chat.beadOwners.get(t.to) ?? new Map(), chat.beadNeedsYou.get(t.to), (id) => beadLabel(id, marks?.get(id)?.epic)) : null;
  if (work) {
    const column = WORK_COLUMN[work.state];
    const mark = { epic: false, color: pillDot(column, work.needsYou), words: work.words };
    f.append(h("div", { class: "working note work-state", title: work.why }, markIcon(mark, column), grouped ? `${name}: ${work.words}` : work.words));
  }
  // Only the viewer's own asks, and only once a task list has been read: until then `beadIds` can
  // hold an empty set, and `filedFor` nothing.
  const ids = chat.beadIds.get(t.to);
  const server = onServer(p.id);
  if (!help && !server && mine && !isReaction(t) && ids && chat.filedFor.has(t.to) && !chat.beadReadPending.has(t.to) && !read(() => !!chat.beadsUnread.get(t.to)?.has(t.id)) && notFiled(t, ids, filed)) {
    f.append(h("div", { class: "working note not-filed", title: `No reply names a bead for this message, so ${name} may not have filed it.` }, grouped ? `${name}: not filed yet` : "Not filed yet"));
  }
  f.append(waitNodes(p, t, name, grouped));
  return f;
}

/** What the chat says under message `t` while its answer from `name` is awaited, or that it was cancelled. */
function waitNodes(p: Project, t: Turn, name: string, grouped: boolean): DocumentFragment {
  const f = document.createDocumentFragment();
  const target = state.projects.find((x) => x.id === t.to);
  const mine = isMine(t, viewerIn(p.id));
  const server = onServer(p.id);
  if (t.bot) {
    if (chat.live.has(t.id) && !t.replies.some((r) => !r.note)) f.append(waitingLine(`Waiting for ${name}`, t.at, null));
    return f;
  }
  // A reaction is feedback: an answer may come, but nobody waits on one.
  const waited = isReaction(t) && !t.cancelled ? "answered" : waitState(t, Date.now());
  const tried = waited === "working" || waited === "slow" ? noAnswerYet(t, Date.now()) : null;
  // However long it has been, nothing is asked of the person while Yoke goes on asking by itself. Past
  // its day no poll says otherwise, so what the last one said no longer counts.
  const asking = chat.stillAsking.get(p.id);
  const looked = (waited === "slow" || !!tried) && lookedFor(t, Date.now());
  // One it couldn't confirm arrived, and hasn't asked about since, the person is told of all the same:
  // while the agent's Mac doesn't answer, Yoke can't ask.
  const trying = looked && !!asking?.has(t.id) && !deliveryUnconfirmed(chat.threads.get(p.id) ?? [], t);
  // Just opened, Yoke hasn't said yet: only the wait shows, not that no answer came. Yoke doesn't
  // ask about an interrupted message, so nothing is left to hear.
  const unknown = looked && !asking && !tried?.stopped && roleIn(p.id) === "host" && !(t.cook && stoppedSince(chat.threads.get(p.id) ?? [], t));
  const wait = (trying || unknown) && waited === "slow" ? "working" : waited;
  // Its agent is on it, so Yoke isn't asking: a count of its own tries would read as a failing send.
  const atWork = !!asking?.has(t.id) && !!chat.atWork.get(p.id)?.has(t.id) && lookedFor(t, Date.now()) && !!t.askedAgain?.retry && !isAskingAgain(t.id);
  // Shown above the wait it restarted, so the person sees their press took.
  const again = (wait === "working" || wait === "slow") && !atWork ? askedAgainNote(t, name, grouped, trying) : [];
  // After a few of Yoke's own tries, in that line's place: that there is still no answer.
  const none = trying || unknown ? null : tried;
  const told = none && !isAskingAgain(t.id) ? triesLine(p, t, none, mine, name, grouped) : null;
  const saved = target && !server && (wait === "working" || wait === "slow") ? handoffOf(p.id, t.id) : undefined;
  const standing = saved && followed(t, saved);
  // The agent it was written to was interrupted, and is the one it still waits on.
  const interrupted = (wait === "working" || wait === "slow") && !!t.cook && stoppedSince(chat.threads.get(p.id) ?? [], t) && (!standing || waitsOn(standing) === t.cook);
  const handoff = interrupted ? undefined : standing;
  if (handoff) f.append(...again, handoffLine(p, t, handoff, target!, mine, name, grouped, wait === "slow"));
  else if (server) {
    // Only a message to an agent waits on anything; what people write to each other doesn't.
    const line = t.cook ? requestLine(read(() => onServer(p.id)?.requests[t.id]), name, t.answered) : null;
    if (line) f.append(h("div", { class: "working note" }, line));
  } else if (!target) {
    if (!t.answered && inWindow(t)) f.append(h("div", { class: "working slow" }, `${t.label}'s project was removed from Yoke, so no answer will show here.`));
  } else if (wait === "cancelled") f.append(h("div", { class: "working note cancelled" }, grouped ? `Cancelled for ${name}` : "Cancelled"));
  else if (t.sending && !t.answered && !t.toPeople) f.append(...again, working(p, t, target, mine, name, grouped));
  else if (t.notSent && !t.answered && !t.toPeople) f.append(...again, h("div", { class: "working slow" }, `Not sent to ${name}.`, mine ? askAgainButton(p, t, name, grouped) : null, mine && roleIn(p.id) === "host" ? cancelLink(p, t, name, grouped) : null));
  else if (t.handedOff && (wait === "working" || wait === "slow")) {
    if (mine && roleIn(p.id) === "host") {
      const cancel = withContext(iconButton(Trash2, "Cancel this message", () => void cancelMessage(p, t), "cancel"), controlContext("Cancel this message", p));
      (cancel as HTMLButtonElement).disabled = isCancelling(t.id);
      f.append(h("div", { class: "working" }, cancel));
    }
  }
  else if (interrupted) f.append(...again, interruptedWait(p, t, name, wait === "slow" && mine, grouped));
  else if (told && none?.over) f.append(told);
  // While Yoke looks for the answer, the wait goes on, with its Cancel.
  else if (wait === "working" || (wait === "slow" && none)) {
    const line = working(p, t, target, mine, name, grouped);
    if (atWork) line.title = `Yoke last asked again on its own at ${time(t.askedAgain!.at)}. It won't while ${name} is on this.`;
    f.append(...(told ? [told] : again), line);
  }
  else if (wait === "slow") {
    f.append(
      ...again,
      h(
        "div",
        { class: "working slow" },
        `No answer from ${name} after 10 minutes.`,
        // Only on the viewer's own message, and only for the host (askAgainButton checks that).
        mine ? askAgainButton(p, t, name, grouped) : null,
      ),
    );
  }
  return f;
}

/** Who has the message sent as `ids` (one turn for each agent it went to), for its place in a card's
 *  discussion: what happened to it, and the chat's own lines while an answer is awaited. In a project
 *  on the server only a message to an agent has a state, and its line there says all but "Answered".
 *  One written to people has none anywhere: no agent has it.
 *  One still being sent, or that didn't go, has only its line: no agent has it. */
export function messageStatus(p: Project, ids: readonly string[]): { words: string; lines: HTMLElement[] } | null {
  const server = !!onServer(p.id);
  const sent = threadTurns(p.id).filter((t) => ids.includes(t.id) && (!server || !!t.cook) && !t.toPeople && !t.posted && !t.bot && !t.steered && !t.interrupted && t.author.role !== "notice" && !isHelpTurn(t) && !isReaction(t));
  if (!sent.length) return null;
  const events = chat.threads.get(p.id) ?? [];
  const said = sent.map((t) => {
    const name = answererOf(p, t);
    const lines = [...waitNodes(p, t, name, sent.length > 1).children] as HTMLElement[];
    const words = t.replies.some((r) => r.isFinal && !r.note) ? `Answered by ${name}` : t.cancelled || server || t.sending || t.notSent ? "" : pickupConfirmed(events, t.id) ? `Picked up by ${name}` : `Sent to ${name}`;
    return { words, lines };
  });
  return { words: said.map((x) => x.words).filter(Boolean).join(" · "), lines: said.flatMap((x) => x.lines) };
}

/** That there is no answer though Yoke has asked again a few times, with the press to ask now. It says
 *  when Yoke last asked, not when it asks next: a try that falls due can still be held back. Once
 *  stopped it speaks of that moment, since an answer that came later may not have been looked for. */
function triesLine(p: Project, t: Turn, none: NonNullable<ReturnType<typeof noAnswerYet>>, mine: boolean, name: string, grouped: boolean): HTMLElement {
  const answered = none.started ? "finished answering" : "answered";
  return h(
    "div",
    { class: "working slow", ...(none.stopped ? {} : { title: `Yoke asks again on its own, less and less often, for about a day. It waits while everything is stopped or ${name} can't take it.` }) },
    none.stopped ? `When Yoke stopped asking: no ${none.started ? "finished " : ""}answer from ${name} despite ${none.tries} retries${t.askedByHand ? " since you asked" : ""}.` : `${name} hasn't ${answered}. Yoke has asked again ${none.tries} times${t.askedByHand ? " since you did" : ""}, last at ${time(none.at)}.`,
    mine ? askAgainButton(p, t, name, grouped) : null,
  );
}

/** The press that asks `name` again for an answer to `t`; held while that is under way. The host's
 *  alone: their app reads the agent's queue to remind it instead of sending a second copy, which an
 *  invited person's Yoke can't ask the host's app to do. */
function askAgainButton(p: Project, t: Turn, name: string, grouped: boolean): HTMLElement | null {
  if (roleIn(p.id) !== "host") return null;
  const b = withContext(button(grouped ? `Ask ${name} again` : "Ask again", () => void askAgain(p, t), "link ask-again"), controlContext(`Ask ${name} again for an answer to this message`, p));
  (b as HTMLButtonElement).disabled = isAskingAgain(t.id);
  return b;
}

/** That `t` was asked again, and when: what the person sees right after pressing Ask again.
 *  `trying`: there is still no answer, and Yoke goes on asking by itself. */
function askedAgainNote(t: Turn, name: string, grouped: boolean, trying: boolean): HTMLElement[] {
  const who = grouped ? `${name}: ` : "";
  if (isAskingAgain(t.id)) return [h("div", { class: "working note asked-again" }, `${who}Asking again…`)];
  if (!t.askedAgain) return [];
  const { at, resent, retry } = t.askedAgain;
  const how = resent ? `${name} may not have had it, so it was sent again` : `${name} still had it, so it was reminded of it`;
  if (retry) return [h("div", { class: "working note asked-again", title: `Yoke asked again on its own: ${how}` }, `${who}${trying ? "Still trying: retry" : "Retry"} ${retry} of ${AUTO_RETRIES} at ${time(at)}`)];
  return [h("div", { class: "working note asked-again", title: how }, `${who}Asked again at ${time(at)}`)];
}

interface Unanswered { t: Turn; tries: number; started: boolean }

/** The host's messages with no answer once Yoke has stopped asking, once each: one to several agents
 *  is one mark. Only those whose own line says so (`triesLine`), so the two always agree. */
function unansweredMarks(p: Project, turns: readonly Turn[]): Unanswered[] {
  if (roleIn(p.id) !== "host" || onServer(p.id)) return [];
  const viewer = viewerIn(p.id);
  const now = Date.now();
  const seen = new Set<string>();
  return turns.flatMap((t) => {
    const key = t.group_id ?? t.id;
    const none = seen.has(key) || !isMine(t, viewer) ? null : retriesRanOut(t, now);
    if (!none || t.bot || t.handedOff || isReaction(t) || isAskingAgain(t.id) || !state.projects.some((x) => x.id === t.to)) return [];
    if (t.cook && stoppedSince(chat.threads.get(p.id) ?? [], t)) return [];
    seen.add(key);
    return [{ t, tries: none.tries, started: none.started }];
  });
}

/** Which disclosures of routine updates are open, by project and first update: a redraw keeps them,
 *  also when the answer joins one to the updates before it. */
const openFolds = new Set<string>();

/** A run of routine progress updates as one keyboard-reachable line, "3 agent updates · AD", with
 *  each sender's kind; it opens in place to the updates themselves, in order, with their actions. */
function updatesFold(keys: string[], names: string[], senders: (AgentState | undefined)[], nodes: Node[]): HTMLElement {
  const key = keys[0];
  const kinds = [...new Map(senders.flatMap((a) => { const k = kindOf(a?.backend); return k ? [[k.key, k] as const] : []; })).values()];
  const summary = focusKeyed(h("summary", { class: "chat-fold-line" }, ...kinds.map(kindIcon), ...foldLabel(names).split(/(?= · )/).map((part) => h("span", {}, part))), `chat-fold:${key}`);
  const box = h("details", { class: "chat-fold", "data-fold": key }, summary, h("div", { class: "chat-fold-body" }, ...nodes)) as HTMLDetailsElement;
  box.open = read(() => keys.some((k) => openFolds.has(k)));
  const keep = (open: boolean) => void (open ? openFolds.add(key) : keys.forEach((k) => openFolds.delete(k)));
  // A press is kept at once, so a redraw before the toggle event lands doesn't undo it.
  summary.addEventListener("click", (e) => void (e.defaultPrevented || keep(!box.open)));
  box.addEventListener("toggle", () => keep(box.open));
  return box;
}

/** Open the fold that holds `el`, if one does, so a message asked for is in view. */
function unfold(el: HTMLElement) {
  const box = el.closest<HTMLDetailsElement>(".chat-fold");
  if (!box) return;
  openFolds.add(box.dataset.fold!);
  box.open = true;
}

/** The roster agent in `p` that sent a reply of `t`: the one it names, else the turn's agent, else
 *  the project's Concierge. A bot's replies come from outside the swarm. */
function agentFor(p: Project, t: Turn, from: string | undefined): AgentState | undefined {
  if (t.bot) return undefined;
  const roster = rosterOf(p);
  const name = from || t.cook;
  const named = name ? roster.find((a) => a.name === name) : undefined;
  // The lead's name now, or its name when the front line wrote as it.
  const lead = !name || from === conciergeName(p) || t.replies.some((r) => r.front && r.from === from);
  return named ?? (lead ? leadOf(p) : undefined);
}

/** Who gave an answer, beside their name: the project's Concierge or one of its agents. Nothing when
 *  the roster doesn't say. */
function answerRole(a: AgentState | undefined): HTMLElement | null {
  return a ? h("span", { class: "answer-role" }, a.role === "sous" ? "Concierge" : "Agent") : null;
}

/** What the chat knows of a project's beads, for a one-reading card. */
function readingFacts(project: string): BeadFacts {
  const marks = chat.beadMarks.get(project);
  const columns = chat.beadColumns.get(project);
  const owners = chat.beadOwners.get(project);
  return {
    ids: chat.beadIds.get(project) ?? new Set(),
    epic: (id) => marks?.get(id)?.epic,
    held: chat.beadHeld.get(project) ?? new Set(),
    column: (id) => columns?.get(id),
    owner: (id) => owners?.get(id),
  };
}

/** What a steer did: typed into the agent's work under way, or left in its input when Enter failed. */
function steeredNote(p: Project, t: Turn): HTMLElement {
  if (t.steered === "entered") return h("div", { class: "working note steered" }, `Steered: typed into ${t.label}'s current work`);
  const look = t.cook && roleIn(p.id) === "host" ? button("Open live view", () => openLive(p, t.cook!), "link") : null;
  return h("div", { class: "working slow steered" }, `Typed into ${t.label}'s input, but Enter didn't go through. `, look);
}

/** Whether the turn's cook is busy now, by its swarm's latest status. */
function busy(t: Turn): boolean {
  const st = state.status.get(t.to);
  const all = st && st !== "loading" && !("kind" in st) ? (st as KitchenStatus).agents : undefined;
  return !!t.cook && all?.find((a) => a.name === t.cook)?.state === "busy";
}

/** The host's Interrupt for the turn's busy cook: a first press asks, since Escape can't be taken back. */
function interruptControl(p: Project, t: Turn, name: string): HTMLElement | null {
  if (roleIn(p.id) !== "host" || !t.cook) return null;
  const now = interruptState(t.id);
  if (now === "pressing") return h("span", { class: "interrupt" }, ` · Interrupting ${name}…`);
  if (now === "confirm")
    return h(
      "span",
      { class: "interrupt confirm" },
      `Escape ends ${name}'s current turn mid-step, and the step under way is lost. `,
      button("Interrupt", () => void interruptCook(p, t.to, t.cook!, t.id), "link"),
      " ",
      button("Keep working", () => askInterrupt(t.id, false), "link"),
    );
  return h("span", { class: "interrupt" }, " · ", withContext(button("Interrupt", () => askInterrupt(t.id, true), "link"), controlContext(`Interrupt ${name}'s current turn`, p)));
}

/** Whether the cook `t` waits on was interrupted after `t` was sent, and since then neither steered nor
 *  asked for `t` again, which has it answer after all. */
function stoppedSince(events: readonly ChatEvent[], t: Turn): boolean {
  // When it was interrupted, 0 while nothing says it still is.
  let stopped = 0;
  for (const e of events) {
    // This line is written once the ask has gone, with when that began: an interrupt made meanwhile is
    // already read, and came after it.
    // One the waiting list sent without a ticket may never have reached its agent.
    if (e.type === "asked_again" && e.id === t.id && e.at > stopped && !(e.retry === FROM_LIST && !e.ticket)) stopped = 0;
    if ((e.type !== "interrupted" && e.type !== "steered") || e.at <= t.at || e.cook !== t.cook || e.to !== t.to) continue;
    if (e.type === "interrupted") stopped = Math.max(stopped, e.at);
    // A steer whose Enter failed sits in the agent's input: it hasn't been told anything yet.
    else if (e.entered) stopped = 0;
  }
  return stopped > 0;
}

/** A message whose agent was interrupted: no answer until it's told to go on, and the way to tell it.
 *  Only the latest such message offers it, and only while the agent is idle: busy, it's on other
 *  work, which a "go on" would be typed into. */
function interruptedWait(p: Project, t: Turn, name: string, slow: boolean, grouped: boolean): HTMLElement {
  const later = threadTurns(p.id).some((x) => x.cook === t.cook && x.to === t.to && x.at > t.at && !x.answered && !x.cancelled);
  // "Go on" is a steer: the host's, or an admitted Owner's, which the host's app takes when the agent
  // lets that person's requests through and otherwise refuses with its reason. No steer goes from a browser.
  const steers = roleIn(p.id) === "host" || (!!admittedOwner(p.id) && !browserGuest);
  const back = steers && !later && !busy(t) ? button("Tell it to go on", () => void goOn(p, t.to, t.cook!), "link") : null;
  // Past 10 minutes, the host can still ask again about their own message, as for any left unanswered.
  const again = slow ? askAgainButton(p, t, name, grouped) : null;
  return h("div", { class: "working note interrupted-wait" }, `${name} was interrupted, so no answer will come until it's told to go on. `, back, back && again ? " " : null, again);
}

/** A recorded interrupt: what Escape cost. It's history, so it offers nothing to press. */
function interruptedNote(p: Project, t: Turn): HTMLElement {
  const who = isMine(t, viewerIn(p.id)) ? "You" : authorName(t.author);
  return h(
    "div",
    { class: "working note interrupted", "data-msg": t.id },
    `${who} interrupted ${t.label} at ${time(t.at)}. Escape ended its turn mid-step: what it was doing right then stopped unfinished, and it won't report on its task until it's told to go on. Changes it had already made stay.`,
  );
}

function working(p: Project, t: Turn, target: Project | undefined, mine: boolean, name: string, grouped: boolean): HTMLElement {
  const st = target ? state.status.get(target.id) : undefined;
  const all = st && st !== "loading" && !("kind" in st) ? (st as KitchenStatus).agents : undefined;
  // Only this person's own messages; in a joined project the project owner's app drops it for them.
  const cancel = mine && mayCancel(roleIn(p.id), isGuestIn(p.id) ? joinedIn(p.id) ?? null : null, browserGuest) ? withContext(iconButton(Trash2, grouped ? `Cancel message to ${name}` : "Cancel this message", () => void cancelMessage(p, t), "cancel"), controlContext(`Cancel this message to ${name}`, p)) : null;
  if (cancel && isCancelling(t.id)) (cancel as HTMLButtonElement).disabled = true;
  if (t.sending) return waitingLine(`Sending to ${name}`, waitingSince(t), null, cancel);
  // After this long, none of "to pick it up", "has it" and "working on it" is still known: an agent can take a
  // message and end its turn with no word, or be busy with another by now.
  const long = waitState(t, Date.now()) === "slow";
  // The front line passed it on: who has it now isn't in the thread.
  const passed = t.replies.some((r) => r.front);
  const prompt = chat.atPrompt.get(p.id)?.has(t.id) ? `Waiting for ${name}, who is stopped at a prompt` : null;
  if (t.cook) {
    // A cook works its tickets in turn: busy may be on something else, so this says only that.
    // Escape ended the turn this waits on, so no answer comes until the agent is told to go on.
    const cook = all?.find((a) => a.name === t.cook);
    const err = chat.pollError.get(t.id);
    // Idle after a word on it, it isn't working on it, but it did pick it up, or may have.
    const events = chat.threads.get(p.id) ?? [];
    const said = pickupConfirmed(events, t.id) || pickupUnsure(events, t.id);
    const lead = !all ? `Waiting for ${name}` : !cook ? `${name} isn't in this project's swarm any more` : prompt ? prompt : cook.state === "busy" ? `Waiting for ${name}, who is busy` : said || passed || long ? `Waiting for ${name}` : `Waiting for ${name} to pick it up`;
    return waitingLine(lead, waitingSince(t), err ? ` · can't check for a reply right now (${err})` : null, cancel, cook?.state === "busy" ? interruptControl(p, t, name) : null);
  }
  const sous = all?.find((a) => a.role === "sous");
  // An agent stuck at a sign-in screen looks busy with the very message it isn't working on.
  const doubted = sous?.state === "busy" && pickupDoubted(chat.threads.get(p.id) ?? [], t.id);
  // Busy may be on someone else's message: only a pickup note or a progress reply says it's this
  // one, and only while the lead is still busy. Idle or blocked after one, it isn't working on it,
  // but it did pick it up.
  const picked = !doubted && pickupConfirmed(chat.threads.get(p.id) ?? [], t.id);
  const confirmed = sous?.state === "busy" && picked;
  // Yoke cut the ticket short: the lead may have started on it.
  const unsure = !picked && pickupUnsure(chat.threads.get(p.id) ?? [], t.id);
  // A guest sees what their message waits behind, when the thread shows it.
  const ahead = !picked && !unsure && isGuestIn(p.id) && mine && target ? queuedBehind(threadTurns(target.id), t, viewerIn(p.id), Date.now(), isReaction) : null;
  // The host's own message is a ticket in the lead's queue; a guest's may still wait for the host.
  const readAt = target ? state.statusReadAt?.get(target.id) : undefined;
  const queued = readAt !== undefined && readAt >= t.at ? sous?.queued : null;
  const lead = prompt ? prompt : confirmed && !long
    ? `${name} is working on it`
    : ahead
      ? `Queued behind ${authorName(ahead.author)}'s message`
      : !sous || doubted || picked || unsure || passed || long && sous.state !== "busy"
        ? `Waiting for ${name}`
        : sous.state === "busy"
          ? isGuestIn(p.id) || long ? `Waiting for ${name}, who is busy` : busyLeadLine(name, queued)
          : `Waiting for ${name} to pick it up`;
  const err = chat.pollError.get(t.id);
  return waitingLine(lead, waitingSince(t), err ? ` · can't check for a reply right now (${err})` : null, cancel);
}

/** Under the viewer's own message: it is saved where the project is kept, whoever has it next. */
function receivedLine(p: Project): HTMLElement {
  const where = onServer(p.id) ? "in the project" : isGuestIn(p.id) ? "on the owner's Mac" : "on this Mac";
  return h("div", { class: "received", title: `Saved ${where}` }, icon(Check, 13), "Received");
}

/** The front line's reply as it is written, in the lead's name, whoever the message names. The thread
 *  has its own copy once it is whole. */
function writingNow(p: Project, t: Turn, target: Project, text: string): HTMLElement {
  const named = namesYou(p, stripMarkers(text), false, true);
  const loud = speaksToPerson(text, () => named !== "");
  return h("div", { class: `msg spoken under-ask being-written${loud ? " needs-person" : ""}${named}`, "aria-busy": "true" },
    h("div", { class: "who" }, agentFace(kindOf(leadOf(target)?.backend)), h("b", {}, conciergeName(target)), h("span", { class: "who-at" }, time(Date.now()))),
    h("div", { class: "reply-body" }, ...paragraphs(p, stripMarkers(text), `${p.id}:${t.id}#writing`)));
}

/** The one line on how a message the front line took stands, changed in place as its handoff goes on. */
function handoffLine(p: Project, t: Turn, line: HandoffLine, target: Project, mine: boolean, name: string, grouped: boolean, slow: boolean): HTMLElement {
  const roster = rosterOf(target);
  const has = roster.find((a) => a.name === line.to);
  const called = !line.to || line.to === "sous" ? conciergeName(target) : agentName(target, has ?? { name: line.to }, agents.aliases[target.id]);
  const to = has?.role === "researcher" ? called.replace(/^r/, "R") : called;
  // Kitchen can call an agent busy and say beside it that it is held.
  const on = roster.find((a) => a.name === waitsOn(line));
  const blocked = on?.state === "blocked" || !!on?.blocked;
  const active = roster.find((a) => a.role === "sous")?.active;
  // An agent has had it this long with no answer, and the lead isn't writing one from the findings.
  const long = slow && isLate(t, line, Date.now()) && !(line.lead_ticket && line.lead_ticket === active && !blocked);
  // It takes no more tickets. A roster read before it was given this may be from before it joined.
  const known = roster.length > 0 && (state.statusReadAt?.get(target.id) ?? 0) > (line.since ?? Infinity);
  const gone = !!line.to && line.to !== "sous" && known && !has && ["sent", "picked_up", "unconfirmed"].includes(line.stage);
  const words = (gone ? `${to} isn't in this project's swarm any more` : handoffWords(line, conciergeName(target), to, active, time, blocked)) + (long && !gone ? " · no answer after 10 minutes" : "");
  const err = chat.pollError.get(t.id);
  const own = mine && roleIn(p.id) === "host";
  // While the lead's own request to answer from the findings may still be in its queue, Yoke says when to ask.
  // Yoke can't take back words in a ticket, or what the lead gave on itself, so only the person can go on.
  const stuck = gone && (line.unseen || !!line.given);
  const ask = stuck ? (own ? cancelLink(p, t, name, grouped) : null) : (line.ask || (long && !line.given && line.stage !== "findings_in")) && own ? askAgainButton(p, t, name, grouped) : null;
  const cancel = own ? iconButton(Trash2, "Cancel this message", () => void cancelMessage(p, t), "cancel") : null;
  if (cancel) (cancel as HTMLButtonElement).disabled = isCancelling(t.id);
  return h("div", { class: "working handoff" }, waitingDots(cancel && withContext(cancel, controlContext("Cancel this message", p))), h("span", {}, words), ask,
    err ? h("span", { class: "poll-error" }, ` · can't check for a reply right now (${err})`) : null,
    t.cook && on?.name === t.cook && on.state === "busy" && !blocked ? interruptControl(p, t, name) : null);
}

/** Cancel in words, for a message with no dots to hover: nothing sends it until the person asks. */
function cancelLink(p: Project, t: Turn, name: string, grouped: boolean): HTMLElement {
  const b = withContext(button(grouped ? `Cancel for ${name}` : "Cancel", () => void cancelMessage(p, t), "link"), controlContext("Cancel this message", p));
  (b as HTMLButtonElement).disabled = isCancelling(t.id);
  return b;
}

/** Hovering the dots swaps them for the cancel button. */
function waitingDots(cancel: HTMLElement | null): HTMLElement {
  const dots = h("span", { class: "dots" }, h("i", {}), h("i", {}), h("i", {}));
  return cancel ? h("span", { class: "dots-cancel" }, dots, cancel) : dots;
}

function waitingLine(lead: string, since: number, problem: string | null, cancel: HTMLElement | null = null, interrupt: HTMLElement | null = null): HTMLElement {
  const clock = h("span", { "data-since": String(since) }, elapsed(Date.now() - since));
  return h(
    "div",
    { class: "working" },
    waitingDots(cancel),
    h("span", {}, `${lead}, `, clock),
    problem ? h("span", { class: "poll-error" }, problem) : null,
    interrupt,
  );
}

/** The project's bead ids in `text` as chips that open the card; the rest stays text. */
function beadRuns(p: Project, text: string): (Node | string)[] {
  return splitLibraryRefs(text).flatMap((r) => (r.item ? [libraryPill(p.id, r.item)] : beadRunsOnly(p, r.text)));
}

/** Asked on every redraw, since it is what has the list read again for a memory it lacks. */
const memoryNamed = (project: string, key: string) => read(() => savedMemory(project, key));

function beadRunsOnly(p: Project, text: string): (Node | string)[] {
  const known = chat.beadIds.get(p.id) ?? new Set<string>();
  return splitMemoryKeys(text, (key) => !!memoryNamed(p.id, key)).flatMap((m) => m.key ? [memoryChip(m.key, p.id)] : messageReferences(m.text, (id) => showInChat(p.id, id), (t) => splitBeadIds(t, known).map((r) => (r.bead ? beadChip(r.text, p.id) : r.text))));
}

/** `text` with each of the project's channels named in it as a pill that shows that channel. One
 *  an invited person can't read stays text for them, as do all from a host who shares none. */
function channelRuns(p: Project, text: string): (Node | string)[] {
  if (!hasChannels(p.id) || !text.includes("#")) return [text];
  return splitChannelTags(text, channelsOf(p.id).channels).map(({ text: t, channel }) => {
    if (!channel) return t;
    const pill = button(t, () => showChannel(p.id, channel), "mention channel-mention");
    pill.title = "Show this channel";
    return pill;
  });
}

/** Decorate only prose left over after task, memory and message references. An agent that has left
 *  is named by its own name or the one it was given, which are kept after it goes. The whole names
 *  of `people` stay text. */
function agentRuns(p: Project, runs: (Node | string)[], people = wholeNamesOnce(p)): (Node | string)[] {
  const status = state.status.get(p.id);
  const roster = status && typeof status === "object" && "agents" in status ? status.agents : [];
  // Only those named here, or an agent new to the project would have every message with an @ made again.
  const had = (run: string) => {
    const written = run.toLowerCase();
    return read(() => [...seenAgents(p.id, chat.threads.get(p.id) ?? [])].flatMap((name) => [...new Set([name, displayName(name, agents.aliases[p.id])])]).filter((name) => written.includes(`@${name.toLowerCase()}`)));
  };
  const isPerson = (name: string) => people().some((m) => [m.handle, m.label].some((n) => handleKey(n) === handleKey(name)));
  const named = (run: string) => agentReferences(p, run, roster, agents.aliases[p.id], openAgentPanel, run.includes("@") ? had(run) : [], isPerson);
  return runs.flatMap((run) => (typeof run === "string" ? channelRuns(p, run) : [run]))
    .flatMap((run) => typeof run === "string" ? spacedNameRuns(run, people(), true).flatMap((r) => (typeof r === "string" ? named(r) : [r.text])) : [run]);
}

/** Text an agent wrote, with each @-mention the chat knows drawn as a typed message draws it:
 *  a person's pill, an agent's pill, a group's name. Agents write people's names as they read
 *  them, so "@Mark Ku" is Mark Ku's pill. `known` is read once per message, when first needed. */
function mentionRuns(p: Project, runs: (Node | string)[], known: () => Mentionable[], whole = wholeNamesOnce(p)): (Node | string)[] {
  return runs.flatMap((run) => {
    if (typeof run !== "string" || !run.includes("@")) return [run];
    const people = shownPeople(whole(), known());
    return spacedNameRuns(run, whole()).flatMap((spaced) => {
      if (typeof spaced !== "string") return [personMentionPill(p, spaced.mention, spaced.text)];
      return splitMentions(spaced, known()).map(({ text, mention }) => {
        if (!mention) return text;
        const handle = text.slice(1);
        const person = people.find((k) => handleKey(k.handle) === handleKey(handle));
        if (person) return personMentionPill(p, person, text);
        const group = known().filter(isGroupMention).find((k) => k.handle === handle.toLowerCase());
        if (group) return groupMentionPill(group, text);
        // An agent the roster names is drawn below, by name with or without its @.
        return agentMentionPill(p, text) ?? text;
      });
    });
  });
}

/** Reply text as Markdown, with the project's bead ids as chips that open the card and
 *  `mem:<key>` as memory pills that open it in the Memory view. An agent wrote it, so a bare
 *  `#1234` that GitHub confirms is a pull request becomes its pill. */
function paragraphs(p: Project, text: string, scope: string, images?: ImageTools, owner?: object): HTMLElement[] {
  let mentions: Mentionable[] | undefined;
  const known = () => (mentions ??= knownMentions(p));
  const people = wholeNamesOnce(p);
  return markdown(
    parseMarkdown(text, owner),
    withArci((t) =>
      // Memory keys first: a key may be a bead id (mem:srch-44), and then it's the key.
      // Plain confirmation phrases only; Markdown code remains literal.
      agentRuns(p, mentionRuns(p, unwrapPills(splitMemoryKeys(t.replace(/(?:Saved as|added to memory)\s+(mem:([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?))/gi, (whole, ref: string, key: string) => memoryNamed(p.id, key) ? `Memory saved ${ref}` : whole)).flatMap((m) =>
        m.key ? [memoryChip(m.key, p.id)] : beadRuns(p, m.text),
      )), known, people), people)),
    runAction(p),
    scope,
    images,
    p.id,
    undefined,
    /* agent */ true,
  );
}

/** A saved memory's pill: the memory icon in green and its key, with who defined it and when
 *  in its detail. The host's opens it in the Memory view to edit; a guest has no Memory view
 *  (nor the project's memories), so theirs is only a label. */
export function memoryChip(key: string, project: string): HTMLElement {
  if (isGuestIn(project)) return memoryPill(key, undefined, { project });
  const m = memoryNamed(project, key);
  const stored = m?.key ?? key;
  const pill = memoryPill(stored, () => {
    focusMemory(stored);
    setView("memory");
  }, { project, text: m?.text, trail: m ? `From ${savedTrail(m) ?? "someone not on record"}.` : null });
  return withContext(pill, controlContext(`Open memory ${pill.textContent} in the Memory view`));
}

/** Where an invited person's chat begins. The relay hands a new device the last day at most, and what
 *  was said before the project was shared never leaves the host's Mac (`Rooms::create`), so without
 *  this an old project's chat reads as empty or broken. */
function historyStart(p: Project): HTMLElement | null {
  if (!isGuestIn(p.id) || onServer(p.id) || !joinedIn(p.id)?.admitted) return null;
  return h("p", { class: "muted history-start" }, callOwner("Chat here starts at most a day before this device first connected. Anything earlier stays with the owner.", p.id));
}

/** A new project's empty chat: what to ask, with examples until they are hidden, and the host's way to invite people. In someone else's
 *  project, what it waits for. */
function startHere(p: Project): HTMLElement | null {
  const events = chat.threads.get(p.id);
  if (isGuestIn(p.id)) return waitingRoom(p, "chat");
  if (!events || stillSending(p).length) return null;
  // Questions asked about a selection stay in their Ask window, so they leave the chat empty.
  const asked = askWindowOnly(p);
  if (events.some((e) => !asked.has((e as { id?: string }).id ?? ""))) return null;
  return h(
    "div",
    { class: "chat-start" },
    h("h2", {}, peopleOnly(p, state.status.get(p.id)) ? "Say something to the people here" : `Ask ${p.chief?.trim() || "the Concierge"} for something`),
    // Its examples are requests to a Concierge.
    peopleOnly(p, state.status.get(p.id)) ? null : firstChatGuide(p),
    h("p", { class: "muted" }, state.relayUp
      ? "Type below, or invite people."
      // relayUp is also false before the first check has answered, so this can't say sharing is down.
      : "Type below. You can invite people once Yoke connects to sharing."),
    // Until the room relay answers, an invite could only fail.
    state.relayUp ? h(
      "div",
      { class: "actions" },
      withContext(focusKeyed(button("Invite people", () => openDialog("invite", p.id), "btn primary"), "start-invite"), controlContext(`Invite someone to ${p.name}'s chat`, p)),
    ) : null,
  );
}

function activityProblem(p: Project): HTMLElement | null {
  const e = chat.activityError.get(p.id);
  return e ? h("p", { class: "muted activity-problem" }, e) : null;
}

function sendProblem(p: Project): HTMLElement | null {
  const e = chat.sendError.get(p.id);
  return e ? h("p", { class: "error" }, "Couldn't send: ", ...withSettingsLinks(e)) : null;
}

/** Keep every "working…" clock and auto-retire countdown current without a full render. */
export function tickClocks() {
  for (const el of document.querySelectorAll<HTMLElement>("[data-since]")) {
    el.textContent = elapsed(Date.now() - Number(el.dataset.since));
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-held-at]")) {
    el.textContent = heldAgo(Number(el.dataset.heldAt));
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-retires-at]")) {
    const left = Math.max(0, Number(el.dataset.retiresAt) - Date.now());
    el.textContent = retireText(left);
  }
}

/** This Mac's projects in the person's browser, while Yoke runs: Yoke's own page or Plow's. */
function localWeb(p: Project): HTMLElement {
  const status = h("span", { class: "error", role: "status" });
  const open = (plow: boolean) => button(plow ? "Open Plow" : "Open Yoke", () => {
    status.textContent = "";
    void call("open_local_web", { id: p.id, plow }).catch((e) => { status.textContent = ` ${(e as UiError).message}`; });
  }, plow ? "link local-web-plow" : "link local-web-yoke");
  return h("span", {}, open(false), " · ", open(true), status);
}

function facts(p: Project): HTMLElement {
  const beads = state.beads.get(p.id);
  const linear = p.task_tracker === "linear";
  const postgres = p.task_tracker === "postgres";
  const label = linear ? "Linear" : postgres ? "Postgres" : `Beads · ${beadsLabel(p.folder, beads)}`;
  const canInit = !linear && !postgres && beads === false && !!p.folder;
  const content = withContext(
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Concierge"),
      h("dd", {}, peopleOnly(p, state.status.get(p.id)) ? "None yet" : `${conciergeName(p)}, ${kitchenLabel(p)}`),
      h("dt", {}, "Folder"),
      h("dd", {}, p.folder || "not known yet"),
      ...(isGuestIn(p.id) ? [] : [
        h("dt", {}, "Project ID"),
        h("dd", {}, h("code", { class: "project-id" }, p.id), " ", copyButton(() => p.id, "Copy the project ID")),
        h("dt", {}, "Environment"),
        h("dd", {}, environments[p.storage?.environment ?? "local"]),
        h("dt", {}, "Local web"),
        h("dd", {}, localWeb(p)),
      ]),
      h("dt", {}, "Tasks"),
      h(
        "dd",
        {},
        label,
        canInit ? " · " : null,
        canInit ? withContext(button("Run bd init", () => initBeads(p), "link"), controlContext("Set up beads in this project's folder", p)) : null,
        linear ? " · " : null,
        linear ? button("Manage Linear", () => openLinear(p.id), "link") : null,
      ),
      h("dt", {}, "Jobs"),
      h("dd", {}, withContext(button("Set up jobs", () => openJobs(p.id), "link"), controlContext("Lead agents and their rules for this project", p))),
      ...(isGuestIn(p.id) ? [] : [
        h("dt", {}, "Audit log"),
        h("dd", {}, withContext(button("Open the audit log", () => openAudit(p.id), "link"), controlContext("Everything that happened in this project, and who answers for it", p))),
      ]),
      h("dt", {}, "Accountable"),
      h("dd", {}, projectAccountableHost(p)),
    ),
    factsContext(p, label),
  );
  const saved = scroller(p.id);
  const details = h("details", { class: "project-facts" }, h("summary", {}, "Project details"), content);
  details.open = saved.factsOpen || beads === false || (beads !== undefined && typeof beads === "object");
  details.addEventListener("toggle", () => { if (details.isConnected) saved.factsOpen = details.open; });
  // The press is kept at once, as updatesFold does: a redraw held during it comes before the toggle
  // event and rebuilds this.
  details.querySelector("summary")?.addEventListener("click", (e) => {
    if (!e.defaultPrevented) saved.factsOpen = !details.open;
  });
  return details;
}
