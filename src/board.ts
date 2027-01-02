// The board view: Backlog · Blocked · In progress · Done, each epic in the lane its
// tasks put it in, and a card panel. Cards drag between columns; a move, a
// rename or a comment is written to the bead and every move or comment is also
// sent to the project's Concierge, which tells the agent that holds it. Owns
// its polling; main.ts mounts it.
import { used } from "./called";
import { callOwner } from "./role";
import { roleName } from "./roleNames";
import { blockedFor, noteBlockStarts } from "./blockedFor";
import type { RiskSettings } from "./autonomyLogic";
import { button, focusAgain, focusKeyed, onLeave } from "./dom";
import { browserGuest } from "./platform";
import { holdWhileSelecting, selectingDone } from "./pressHold";
import { ARCI, ARCI_HELP } from "./arciLogic";
import { cardComposer, type CardComposer, type CardMentions } from "./cardComposer";
import { voiceMoved } from "./voice/holder";
import { newItem, newItemForm, type NewKind } from "./components/newItem";
import { holderPicker, statusPicker } from "./components/serverTask";
import { restorePeopleSuggestions, taskPeoplePicker, type PersonFace } from "./components/taskPeoplePicker";
import "./board.css";
import "./boardEpicPills.css";
import { markdownTable } from "./components/markdownTable";
import { headingEl } from "./components/markdownView";
import { blockedDialog, type BlockedDetail, type BlockedDialog } from "./components/blockedDialog";
import { taskIdPill, type TaskPillOptions } from "./components/taskIdPill";
import { watchEpicPillOverflow } from "./epicPillOverflow";
import { RISK_LEVELS, riskOf, type RiskLevel } from "./riskLogic";
import { prPill, prText, rereadPrPills } from "./components/prPill";
import { assigneeChoices } from "./assigneeLogic";
import { readProjectAccountable } from "./projectAccountableLogic";
import { accountableChoices, accountableFor, accountablePeople, chosenOption, defaultLabel, PROJECT, sentChoices, sentDefaults, sentPicks, type AccountableFrom, type Member, type MemberNames, type MessageAuthor } from "./accountableLogic";
import { informedNote, type ArciLists } from "./arciNotice";
import { arciKey, arciLabeller, arciName, arciPerson, resolveArci, type ArciEntry } from "./arciPeople";
import { taskPanelResize, stopTaskPanelResize } from "./taskPanelResize";
import { keepingScroll, redrawing } from "./scroll";
import { cardDraft, cardDraftsStand, cardFailure, cardPostGoing, clearCardFailure, keepCardDraft, setCardFailure } from "./cardDrafts";
import { taskTextRuns } from "./taskTextLogic";
import { prReferences, saysPr } from "./prReferenceLogic";
import { chiclet } from "./components/chiclet";
import { epicBoard } from "./components/epicBoard";
import { closesOnEscape } from "./components/sidePanel";
import { shouldFollow } from "./agentLogic";
import { STALE_CHOICES, STALE_UNITS, keptByStale, lastMoved, lastUpdateText, readStaleFilter, type StaleFilter, type StaleUnit } from "./boardAgeLogic";
import { hiddenByKindText, keptByKind, readBoardKinds, toggleBoardKind, type BoardKind, type BoardKinds } from "./boardKindsLogic";
import { anyFacet, hiddenByFacetsText, keptByFacets, NO_FACETS, PRIORITY_VALUES, readBoardFacets, SIZE_CODES, type BoardFacets } from "./boardFacetsLogic";
import { Check, ChevronDown, GitMerge, GitPullRequest, MessageSquare, Plus, Rocket, Undo2, X } from "lucide";
import { taskShipping } from "./shipStage";
import { shippedIn, type Shipping } from "./shipStageLogic";
import {
  beadLabel,
  COLUMNS,
  claimableNow,
  deferredKey,
  inLineOrder,
  placeInLine,
  workOrder,
  PRIORITIES,
  DROP_STATUS,
  isEpic,
  NEEDS_YOU,
  laneSummary,
  summarizeEpic,
  blockedWhy,
  needsYou,
  buildBoard,
  columnOf,
  columnTitle,
  STATUS_COLOR,
  commentTicket,
  posted,
  type Posted,
  unlisted,
  splitComments,
  auditLog,
  createdEntry,
  type AccountableChange,
  moveComment,
  moveTicket,
  epicDrop,
  epicStartTicket,
  epicStopQuestion,
  epicStopTicket,
  epicWithdrawTicket,
  sameTasks,
  startRefusal,
  moveTo,
  epicRankOrder,
  isNoBeads,
  rankWrites,
  undoRankWrites,
  priorityLabel,
  sameBeads,
  readBeadsAnswer,
  plainLabels,
  sizeOf,
  type Bead,
  type BeadsAnswer,
  type BeadDetail,
  type FieldChange,
  type Column,
  type EpicSummary,
  type RankWrite,
  beadMark,
  statusColumn,
  unblockPlan,
  APPROVED,
  citedMessages,
} from "./boardLogic";
import { hostOnlyMark, sendingHostOnly } from "./imessageLogic";
import { discussionSignature, withComments, type DiscussionLine } from "./epicDiscussionLogic";
import { CanvasIcon, icon } from "./components/icons";
import type { SecretLinkTarget } from "./components/secretLinkButton";
import { codeBlock, codeChip, codeRuns } from "./components/codeSnippet";
import { taskAlone } from "./components/taskAlone";
import { docLink } from "./components/docLink";
import { dragCaptureOn } from "./drag/capturePreference";
import { isDrag } from "./drag/selection";
import { beadContext, CONTEXT_ATTR, epicContext } from "./context";
import { isUnconfirmed, isUnreachable, plainWords, type Project, type UiError } from "./logic";
import { leaseLines, leaseMark, type TaskLease } from "./serverProjectLogic";
import { attachedCanvases, canvasPath, hasCanvas, newCanvasId, sendTicket } from "./canvas/canvasLogic";
import { workerLine, type Worker } from "./ownerLogic";
import type { CanvasPanel, LivePanel } from "./canvas/panel";
import type { CanvasAdapter } from "./canvas/adapter";
import { inlineText, type BeadMention } from "./thread";
import { ONE_READING, readingsIn } from "./readingLogic";
import { chat } from "./chat";
import { parseMarkdown, readImageLine, type Block, type Inline } from "./markdown";
import { memoryReferences } from "./components/memoryReference";
import { decorateMessageReferences, messagePill } from "./components/messageReference";
import { distinctMedia, taskMedia, type TaskMedia } from "./taskMediaLogic";
import { connectionsRunning } from "./stopSignal";
import { taskMediaGrid } from "./components/taskMedia";
import type { PageAccess } from "./components/pagePreview";
import { publishedPage } from "./pagePublicationLogic";
import { forgetDetail, forgetList, keepList, lastList, keepDetail, lastDetail } from "./beadLists";
import { beadsRead } from "./beadsReads";
import { spelled } from "./spelledName";
import { KEEP_SHOWN, NEEDS_YOU_HELP, NEEDS_YOU_TITLE, needsDisclosure } from "./components/needsDisclosure";
import { termHelp } from "./components/termHelp";
import { tasksAwaited } from "./components/waitingRoom";
import { withHelpAsk } from "./components/helpAsk";
import { mergePrs, taskCard } from "./inboxCardLogic";
import { liveServerMove, liveServerMoveKey } from "./room";
import { HELD } from "./navScroll";

export type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
/** Sends a ticket to the project's Concierge. */
export type Tell = (text: string) => Promise<boolean>;
/** How long a move's toast (and its Undo) stays. */
export const TOAST_MS = 8000;
/** Said of an epic, in place of its counts, while the host's snapshot leaves tasks out. */
const NOT_ALL_SHOWN = "Some tasks may not be shown";

/** The chat messages that name a bead, and a way to show one in the chat. */
export interface ChatLinks {
  /** The project has no agents, so a change here has nobody to be told of. */
  noAgents?: () => boolean;
  /** Open the card a merge is approved on, which checks its pull request on GitHub first. */
  review?: (id: string) => void;
  /** The project is on the server: whether this person may change its tasks, who may hold one, and
   *  which of them a Mac took. */
  server?: () => { write: boolean; people: string[]; leases?: Record<string, TaskLease> } | undefined;
  pageAccess?: () => Pick<PageAccess, "publications" | "deploy">;
  /** An epic's Deploy section, where the person may deploy this project; none otherwise. */
  epicDeploy?: (epic: string) => HTMLElement | null;
  media?: (id: string, sources: string[]) => TaskMedia[];
  mentions: (id: string) => BeadMention[];
  show: (key: string) => void;
  /** Start a chat message about a bead ("re: <id> "), shown in the chat. */
  refer?: (id: string) => void;
  /** On a guest's board: whether any task, open or closed, didn't fit the snapshot. */
  tasksLeftOut?: () => boolean;
  /** On a guest's board: how many of the host's open tasks didn't fit the snapshot. */
  omittedBeads?: () => number;
  secretLink?: (read: () => Omit<SecretLinkTarget, "project">) => HTMLButtonElement | null;
  memory?: (key: string) => void;
  /** Who sent a chat message, when a person did: a task filed from it is theirs to be Accountable for. */
  messageAuthor?: MessageAuthor;
  /** A task's or epic's discussion: the chat's messages about it, oldest first. */
  discussion?: (id: string) => DiscussionLine[];
  /** Post words to a task's or epic's discussion, as a chat message about it: null once sent, else why not. */
  discuss?: (id: string, words: string, epic: boolean, holder: string | null) => Promise<string | null>;
  /** Names in the box those words are written in: the @ menu and pills. */
  cardMentions?: CardMentions;
  /** Chat text with each known @name as its pill, the rest as `plain` draws it. */
  withMentions?: (text: string, plain: (text: string) => (Node | string)[]) => (Node | string)[];
  /** Who has a message there (`sends`, its turns): in words, and the chat's lines while it waits. */
  messageStatus?: (sends: readonly string[]) => { words: string; lines: HTMLElement[] } | null;
  /** Whether this person may post there now: a Viewer only reads. */
  mayDiscuss?: () => boolean;
  /** A task's or epic's Files: what was added on it, kept in the Library. Null when there's none to show. */
  cardFiles?: (id: string, epic: boolean) => HTMLElement | null;
  /** What that section shows, so an open card redraws when it changes. */
  cardFilesKey?: (id: string) => string;
  /** A tile for each file added on a task or epic, to list them on another card. */
  cardTiles?: (id: string) => HTMLElement[];
  /** The way to the session of the agent that worked on a task, or why there is none. */
  session?: (b: Bead) => HTMLElement;
}
const NO_LINKS: ChatLinks = { mentions: () => [], show: () => {} };

export const POLL_MS = 4000;
/** How often a card's "Last update" counts on, and the stale filter looks again. */
export const AGE_TICK_MS = 5000;
const STALE_KEY = "yoke.board.stale.";
const KINDS_KEY = "yoke.board.kinds.";
const FACETS_KEY = "yoke.board.facets.";
/** How wide an open card's panel is before its properties sit beside its description: a panel at
 *  its usual half of a 1280 px window. */
const WIDE_PANEL_PX = 620;
/** In a shorter window the properties would leave ARCI out of view, so any panel stays narrow. */
const WIDE_WINDOW_HEIGHT_PX = 720;
/** The longer side of a canvas's picture above a card's comments, in px (drawn at 2x for sharpness). */
const PREVIEW_PX = 480;
/** The rank menu's tallest (it scrolls past this) and each row's height, in px; board.css agrees. */
const RANK_MENU_MAX = 320;
const RANK_ROW = 28;
/** Done can grow without end; show the most recent and count the rest. */
const DONE_SHOWN = 40;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string | null | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

/** A people row that nobody fills and this window can't fill: a dash, read out as "Nobody". */
function nobody(): HTMLElement {
  return h("span", { class: "muted arci-nobody", title: "Nobody", "aria-label": "Nobody" }, "—");
}

/** Left undone after a change nobody can tell was made. */
const UNTOLD = ", so it didn't tell the Concierge";

function asUiError(e: unknown): UiError {
  if (e && typeof e === "object" && "message" in e) {
    const o = e as { kind?: unknown; message?: unknown };
    return { kind: typeof o.kind === "string" ? o.kind : "failed", message: String(o.message) };
  }
  return { kind: "failed", message: String(e) };
}

export interface DetailPresentation {
  close(): void;
  showLabel(label: string): void;
  /** Called before a link in the task opens another view of its project. */
  leave?(): void;
  /** What a blocked task needs leads the card, above its description, whoever it waits on. */
  needsFirst?: boolean;
  /** An approval was posted on this task, and the Concierge was told if the project has agents. */
  approved?(id: string): void;
}

const NO_BEADS: Bead[] = [];
const knownIn = new WeakMap<Bead[], { byId: Map<string, Bead>; ids: ReadonlySet<string> }>();

const NOBODY_RESPONSIBLE = "Pick who is Responsible to start it.";

class Board {
  readonly el = h("section", { class: "board-view", "aria-label": "Board" });
  private readonly resize = taskPanelResize(this.el);
  /** What each render redraws. The canvas sits beside it, so a render never remounts the editor. */
  private readonly content = h("div", { class: "board-content" });
  /** The open card's canvas, if Canvas is active. */
  private canvas: CanvasPanel | null = null;
  /** Pictures of attached canvases by `bead/canvas`: an object URL, or "" when there's none to show. */
  private readonly previews = new Map<string, string>();
  /** Each drawn stage line's read, run again as the ages tick. */
  private readonly shipReads = new WeakMap<Element, () => void>();
  /** On a guest's Mac: the canvases the host says each card has; "asking" until it answers, null if it didn't. */
  private readonly hostCanvases = new Map<string, string[] | null | "asking">();
  private readonly previewing = new Set<string>();
  /** Bumped per `bead/canvas` when its picture goes stale, so a load already under way for it is dropped. */
  private readonly previewGen = new Map<string, number>();
  /** The canvas editor's code, loaded once for every picture. */
  private adapter: Promise<CanvasAdapter> | null = null;
  /** A canvas whose code is still loading; a newer open or a close replaces it. */
  private opening: object | null = null;
  /** Settles once every closed canvas has saved. */
  private closing: Promise<void> = Promise.resolve();
  private beads: Bead[] | undefined;
  /** The beads are the last board's list, not yet confirmed by a poll of this one. */
  private stale = false;
  /** A card the invite link opened on (`b=`): opened with its first canvas once the host's list shows it. */
  private landingCanvas: string | null = null;
  /** The last read failed. Over a list already shown it is a notice; with none, the page. */
  private error: UiError | null = null;
  /** Open epics in rank order as the lanes were last drawn: an epic card's #N is its place here. */
  private ranks: string[] = [];
  /** A label picked in a task's panel: the lanes show only tasks carrying it, until cleared. */
  labelFilter: string | null = null;
  /** "Not updated in": In progress shows only tasks that haven't moved for this long. */
  private staleFilter: StaleFilter = { key: "any" };
  /** Which kinds of card the lanes show: epics, tasks or both. */
  private kinds: BoardKinds = { epics: true, tasks: true };
  /** One size, priority or risk the lanes are narrowed to. */
  private facets: BoardFacets = { ...NO_FACETS };
  /** The filter buttons, shown beside the Board tab (see `boardFilters`), and the menu open there. */
  readonly filtersEl = h("div", { class: "board-filters", role: "group", "aria-label": "Filter" });
  private filterOpen: string | null = null;
  private readonly closeFilters = (ev: Event) => {
    if (this.filterOpen && !this.filtersEl.contains(ev.target as Node)) this.openFilter(null);
  };
  /** Escape closes an open filter menu wherever the focus is; from inside it, focus goes back to its button. */
  private readonly escapeFilters = (ev: KeyboardEvent) => {
    if (!this.filterOpen || ev.key !== "Escape") return;
    const inside = this.filtersEl.contains(ev.target as Node);
    if (inside) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    this.openFilter(null, inside ? `filter-${this.filterOpen}` : undefined);
  };
  /** Task id → its newest comment's time, which `updated_at` doesn't count (host only). */
  private lastComments = new Map<string, string>();
  /** In-progress tasks whose comments were read at least once; one found to have none counts. */
  private agesRead = new Set<string>();
  /** On a guest's board, task id → the newest comment time the host last sent for it, null for none. */
  private sentComments = new Map<string, string | null>();
  /** The list version whose comment times were read, and whether a read runs or is owed. */
  private lastCommentsVersion: string | null | undefined = undefined;
  private readingComments = false;
  /** The latest comment-time read got no task's comments; the next poll asks again. Shown while a card has no age for it (`agesFailed`). */
  private commentsFailed = false;
  private commentsOwed = false;
  /** Blocked task id → its comments, read again only when bd counts a new one (host only), so a
   *  panel still waiting on bd's read of the whole task can draw its Unblock note. */
  private blockedComments = new Map<string, BeadDetail["comments"]>();
  /** The list version whose blocked tasks' comments were read, and whether a read runs or is owed. */
  private blockedVersion: string | null | undefined = undefined;
  private readingBlocked = false;
  private blockedOwed = false;
  /** Task id → its comments from a read of them alone, started when its panel opened with no copy. */
  private panelComments = new Map<string, BeadDetail["comments"]>();
  /** In-progress tasks the stale filter hides now. */
  private staleHidden = 0;
  /** On a guest's board, each claimable task's place in the agents' line. */
  private order = new Map<string, number>();
  private ageTimer: number | undefined;
  /** In-progress ids drawn, and which of them the stale filter kept: a tick redraws when that changes. */
  private drawnStale = "";
  private detail: { id: string; data: BeadDetail | UiError | null } | null = null;
  /** The open card's latest read failed while its last good copy stays shown. */
  private detailError: UiError | null = null;
  /** Cards being read: a copy shown meanwhile says so, and Try again waits for the read. */
  private readonly readingDetails = new Set<string>();
  /** Epics a task's card is reading now: a poll doesn't start another read of one. */
  private readonly readingEpics = new Set<string>();
  /** The epic canvases the open task's card last drew, so any read of that epic, whoever
   *  started it, redraws the card only when they changed. */
  private drawnEpicCanvases: { epic: string; key: string } | null = null;
  /** Open cards a list poll is reading again; the next poll waits for that read. */
  private readonly reloading = new Map<string, object>();
  /** Each card's latest read started. bd may take minutes, so an older read can answer after
   *  a newer one; only the latest is applied. */
  private readonly detailReads = new Map<string, number>();
  /** The host's name, the room's people and whether the relay can take an invite: the Responsible and Accountable pickers' choices. */
  private people: { host: string; hostId?: string; hostPhoto?: (() => string | null) | null; members: (Member & { photo?: string | null })[]; memberNames?: MemberNames; canInvite: boolean } | null = null;
  /** Bead id → the person the host chose as Accountable (a member by id with their name, the
   *  host by name); the rest use the default. */
  private accountable: Record<string, ArciEntry> = {};
  /** A guest's room: the host's name and who may be Accountable, as the host sent them with
   *  the tasks, and whether this guest may change it; null until the host has. */
  private roomAccountable: { host: string; people: string[]; choices: ArciEntry[]; canChange: boolean; defaults: Record<string, { name: string; from: AccountableFrom }> } | null = null;
  /** Tasks whose Accountable is being saved: their picker waits. */
  private readonly accounting = new Set<string>();
  /** Bead id → who is Consulted and who is Informed; tasks with neither aren't here. */
  private lists: Record<string, ArciLists> = {};
  /** Tasks whose Consulted or Informed list is being saved: their controls wait. */
  private readonly listing = new Set<string>();
  /** Like `accountableGen`, for the lists. */
  private listGen = 0;
  /** Bumped when a pick starts and when its save settles: a list read that overlapped either is dropped. */
  private accountableGen = 0;
  private timer: number | undefined;
  /** The poll in flight, if any; only its owner clears it. */
  private inflight: object | null = null;
  private stopped = false;
  /** A control in the open card is pressed: a redraw now would take it off the page before its
   *  release, and the browser would send its click nowhere. */
  private pressed = false;
  /** The title being typed with an input method: a redraw now would end the word being composed. */
  private composing: HTMLInputElement | null = null;
  /** A redraw asked for while a control was pressed or a word composed, drawn once that ends. */
  private pressedRedraw = false;
  /** `bd init` is running: polls pause and the button stays disabled. */
  private initing = false;
  /** Bumped by `bd init`, so a poll that started before it is ignored. */
  private generation = 0;
  /** Focus the drawer's close button only when a bead is first opened. */
  private focusDrawer = false;
  /** The open priority menu: whose, and where in the board it sits. */
  private menu: { id: string; from: string[]; top: number; left: number } | null = null;
  /** A one-line note over the board, e.g. a priority change that failed. */
  private flash: string | null = null;
  /** The panel's audit log is open; closed again for each card opened. */
  private auditOpen = false;
  /** Bead id → each change of who is Accountable for it, for its audit log, or "failed" when it
   *  couldn't be read; absent while the first read is out. */
  private accountableChanges = new Map<string, AccountableChange[] | "failed">();
  /** Bead id → each change bd recorded to its status, priority, assignee or labels, and each claim,
   *  for its audit log, or "failed" when it couldn't be read; absent while the first read is out. */
  private fieldChanges = new Map<string, FieldChange[] | "failed">();
  /** Bead id → the latest history read asked for, so an older answer can't replace a newer one. */
  private changeReads = new Map<string, number>();
  /** What each risk level means, as the host wrote it in Settings; read once, when a chip first shows. */
  private riskMeanings: Partial<Record<RiskLevel["code"], string>> | null = null;
  private riskMeaningsAsked = false;
  private drawnMedia: TaskMedia[] = [];
  /** The discussion the open panel last drew, so a new line in the chat redraws it. */
  private drawnDiscussion = "";
  private drawnFiles = "";
  private note: { text: string; undo?: () => void; timer?: number } | null = null;
  /** A card dropped on Blocked, waiting for its optional reason. */
  private blocking: Bead | null = null;
  /** An epic dropped back on Backlog, waiting for a yes before its work stops. */
  private stopping: { epic: Bead; tasks: Bead[]; after: Column } | null = null;
  /** A title or comment write is in flight; each control waits only for its own. */
  private renaming = false;
  private posting = false;
  /** Comments bd took from this window that its reads of the task don't list yet, by task. */
  private postedHere = new Map<string, Posted[]>();
  /** Priorities set here and not yet settled by bd: a poll that ran before can't undo them. */
  private pending = new Map<string, number>();
  /** bd's last list as it came, and its version: a poll that finds it unchanged reads it again. */
  private listed: { version: string | null; beads: Bead[] } | null = null;
  /** The open rank menu: whose, and where in the board it sits. */
  private rankMenu: { id: string; top: number; left: number } | null = null;
  /** Epic ranks being written: shown over polls until the writes finish. */
  private pendingRanks = new Map<string, number | null>();
  /** Rank batches run one after another; how many are queued or running. */
  private rankQueue: Promise<unknown> = Promise.resolve();
  private rankBatches = 0;
  /** A batch failed: the ones queued behind it are dropped until the queue is empty. */
  private rankFailed = false;
  /** The agents on each card as last drawn, and that map as text, so a poll can tell it changed. */
  private onCards: ReadonlyMap<string, Worker[]> = new Map();
  private onCardsKey = "";
  /** What the cards and the open task last said about the Macs that took them. */
  private drawnLeases = "";
  /** The host left tasks out, so this window can't count an epic's. */
  private drawnLeftOut = false;
  /** Tasks whose Stop or Allow again is on its way. */
  private leasing = new Set<string>();
  /** `deferredKey` when last drawn. */
  private drawnDeferred = "";
  private drawnStartReason: string | null = null;
  /** The state of the move to the live server the open task's Needs you offers, as drawn; null when it offers none. */
  private drawnMove: string | null = null;
  /** The open task's session line, as drawn. */
  private drawnSession: { of: Bead; html: string } | null = null;
  /** What the drawn "not here yet" said of tasks on their way; null when it said they can't come now. */
  private drawnAwaited: string | null = null;
  private stopPillOverflow = () => {};
  private sharedItem: { id: string; kind: "task" | "epic"; onMissing: () => void } | null = null;

  constructor(
    readonly project: Project,
    private readonly call: Call,
    /** A guest's room: tasks come from the host's snapshot, which has no folder or comments. */
    private readonly room = false,
    private readonly tell: Tell = async () => false,
    /** Told each list of beads a poll brings. Bound when the board is made: a later `boardView` call's is ignored. */
    private readonly onBeads: (beads: Bead[], read: number) => void = () => {},
    private readonly links: ChatLinks = NO_LINKS,
    /** Bead id → the agents on it now, read at each render. */
    private readonly workers: () => ReadonlyMap<string, Worker[]> = () => new Map(),
    private readonly startReason: () => string | null = () => null,
    readonly presentation?: DetailPresentation,
    /** The project's agents by name, read at each render: who besides people can be Responsible. */
    private readonly roster: () => string[] = () => [],
    /** The project's agents other than its Concierge, by handle and by display name: those Yoke
     *  tells when they're on a task's Informed list; null until the agents are known. */
    private readonly informedAgents: () => string[] | null = () => [],
  ) {
    if (presentation) {
      this.el.classList.add("task-panel", "panel");
      this.el.setAttribute("aria-label", "Task details panel");
    }
    this.el.dataset.scrollScope = `board:${project.id}`;
    this.el.append(this.content);
    this.el.addEventListener("click", (ev) => {
      if (this.menu && !(ev.target as Element).closest?.(".prio-menu, .prio")) this.closeMenu();
      if (this.rankMenu && !(ev.target as Element).closest?.(".rank-menu, .rank")) this.closeMenu();
    }, true);
    document.addEventListener("click", this.closeFilters, true);
    document.addEventListener("keydown", this.escapeFilters, true);
    this.el.addEventListener("pointerdown", (ev) => this.holdRedraws(ev), true);
    // Tabbing out of an open menu closes it; a redraw that drops the focused item names no new target.
    this.filtersEl.addEventListener("focusout", (ev) => {
      const to = ev.relatedTarget as Node | null;
      if (this.filterOpen && to && !this.filtersEl.contains(to)) this.openFilter(null);
    });
    this.el.addEventListener("keydown", (ev) => {
      if (!(this.menu || this.rankMenu) || ev.key !== "Escape") return;
      ev.preventDefault();
      this.closeMenu();
    });
    // bd takes a second or more to list; a board starts from the project's last list (its own
    // last poll, or the chat's read) until it answers.
    if (!room) this.beads = lastList(project);
    this.staleFilter = savedStaleFilter(project.id);
    this.kinds = savedKinds(project.id);
    this.facets = savedFacets(project.id);
    this.stale = !!this.beads;
    this.render();
  }

  start() {
    this.refresh();
    // The Linear API shares a request and complexity budget across the user’s apps.
    this.timer = window.setInterval(() => {
      if (!document.hidden) this.refresh();
    }, this.project.task_tracker === "linear" ? 30_000 : POLL_MS);
    this.ageTimer = window.setInterval(() => {
      if (!document.hidden) this.tickAges();
    }, AGE_TICK_MS);
  }

  stop() {
    this.stopped = true;
    this.watchChat(null);
    this.descSize?.disconnect();
    this.leaveComposer();
    this.blockedOpen?.dialog.close();
    document.removeEventListener("click", this.closeFilters, true);
    document.removeEventListener("keydown", this.escapeFilters, true);
    this.filtersEl.remove();
    stopTaskPanelResize(this.el);
    this.stopPillOverflow();
    window.clearInterval(this.timer);
    window.clearInterval(this.ageTimer);
    // The board is going away: save what it can, and close the canvas whatever the answer.
    void this.closeCanvas(true);
    for (const key of [...this.previews.keys()]) this.forgetPreview(key);
  }

  async refresh() {
    if (this.inflight || this.stopped || this.initing) return;
    const token = {};
    this.inflight = token;
    const gen = this.generation;
    try {
      const known = this.listed?.version ?? null;
      const read = beadsRead();
      const came = await this.call<BeadsAnswer>("beads_list", { id: this.project.id, known: known ?? "" });
      const answer = readBeadsAnswer(came, known);
      if (this.stopped || gen !== this.generation) return;
      noteBlockStarts(this.project.id, came);
      // Unchanged: the list already held, taken as if it had come again.
      const listed = answer.beads ?? this.listed?.beads;
      if (!listed) throw new Error("The task list came back without its tasks.");
      this.listed = { version: answer.version, beads: listed };
      let beads = listed.map((b) => this.withPending(b));
      const same = sameBeads(this.beads, beads);
      // The array already shown, kept: whoever reads it next (the chat) sees nothing changed.
      if (same && this.beads) beads = this.beads;
      // An agent moving between cards redraws them too, not only a change in bd. Anything else a
      // card shows that can change while the list doesn't needs its key here or a `tickAges` read.
      const changed = !same || this.stale || this.error !== null || workersKey(this.workers()) !== this.onCardsKey || deferredKey(beads) !== this.drawnDeferred || this.leasesKey() !== this.drawnLeases || !!this.links.tasksLeftOut?.() !== this.drawnLeftOut || (!!this.detail && this.startReason() !== this.drawnStartReason);
      this.beads = beads;
      if (!this.room) keepList(this.project, beads);
      else this.keepSentComments(beads);
      this.stale = false;
      this.error = null;
      if (changed) this.render();
      if (!this.room && this.commentsStale()) void this.readLastComments();
      if (!this.room && this.blockedStale()) void this.readBlockedComments();
      if (landing !== null) this.returningTo = null;
      this.land(beads);
      this.landShared(beads);
      this.reopen(beads);
      this.onBeads(beads, read);
      // The host's latest Accountable choices came with these tasks.
      if (this.room && this.detail) void this.loadRoomAccountable().then((changed) => changed && this.detail && this.render());
      // A guest may have changed who is Accountable since the host's open task was drawn.
      else if (this.detail) void this.reloadAccountable();
      // The open card's thread: an agent answers there with `bd comment`.
      // Not while the card is already being read: a slower, older answer could land last.
      if (this.detail && !this.snapshot && !this.renaming && !this.posting && !this.readingDetails.has(this.detail.id) && !this.reloading.has(this.detail.id)) void this.reload(this.detail.id);
    } catch (e) {
      if (this.stopped || gen !== this.generation) return;
      const err = asUiError(e);
      // A list bd can't confirm isn't offered to the next board either, unless bd was only
      // slow or out of reach: then it is still the last good list.
      if (!isUnreachable(err)) forgetList(this.project);
      this.listed = null;
      this.stale = false;
      const same = this.error !== null && this.error.kind === err.kind && this.error.message === err.message;
      this.error = err;
      if (!same) this.render();
      // Tasks the host hasn't sent yet may still come: `openShared` gives up by itself.
      if (!this.room || err.kind !== "not_ready") this.missShared();
    } finally {
      if (this.inflight === token) this.inflight = null;
    }
  }

  /** A polled bead with what this window has set and bd hasn't settled yet. */
  private withPending(b: Bead): Bead {
    if (this.pending.has(b.id)) b = { ...b, priority: this.pending.get(b.id)! };
    if (this.pendingRanks.has(b.id)) b = { ...b, rank: this.pendingRanks.get(b.id)! };
    return b;
  }

  /** `focus`: move the focus to the card, as when the person opens it. */
  async open(id: string, focus = true) {
    this.returningTo = null;
    this.sharedItem = null;
    if (this.canvas && this.canvas.bead !== id && !(await this.closeCanvas())) return;
    if (this.canvas?.bead !== id) this.opening = null;
    if (this.detail?.id !== id) {
      this.peopleOpen = null;
      this.auditOpen = false;
      this.descOpen = false;
      this.arciClosed = false;
    }
    // Another card opened by hand: the invite's canvas doesn't open over it later.
    if (this.landingCanvas !== id) this.landingCanvas = null;
    // A picture that couldn't be drawn last time is tried again.
    for (const [key, url] of [...this.previews]) if (url === "") this.previews.delete(key);
    // A guest asks the host again each time: a canvas may have been added since.
    this.hostCanvases.delete(id);
    // A card read before is shown as it was while bd reads it again.
    this.detail = { id, data: this.snapshot ? null : (lastDetail(this.project, id) ?? null) };
    this.detailError = null;
    this.focusDrawer = focus;
    boardMoved();
    // A guest's card is drawn from the snapshot as it is at each render.
    if (this.snapshot) {
      // Who is Accountable came with the host's tasks.
      void this.loadRoomAccountable().then((changed) => changed && this.detail?.id === id && this.render());
      return this.render();
    }
    if (!this.room) void this.loadPeople();
    void this.readEpicOf(id);
    const read = this.readDetail(id);
    // With no copy to show, the comments alone are one bd read, quicker than the whole task's two.
    this.panelComments.delete(id);
    if (this.detail.data === null && !this.room) void this.readPanelComments(id);
    this.render();
    await read;
  }

  /** Read an open card; a failure keeps a copy already shown and says so beside it. `id` is
   *  marked as being read before the first await, so a render right after says so. */
  private async readDetail(id: string) {
    if (this.readingDetails.has(id)) return;
    this.readingDetails.add(id);
    const latest = this.startRead(this.detailReads, id);
    try {
      void this.readAccountableChanges(id);
      const d = await this.call<BeadDetail>("bead_show", { id: this.project.id, bead: id });
      if (!latest()) return;
      keepDetail(this.project, id, d);
      this.panelComments.delete(id);
      if (this.detail?.id === id) {
        this.detail.data = d;
        this.detailError = null;
      }
    } catch (e) {
      if (!latest()) return;
      const err = asUiError(e);
      // Only a slow or unreachable bd leaves the copy standing; any other answer may mean the
      // task is gone.
      if (!isUnreachable(err)) forgetDetail(this.project, id);
      if (this.detail?.id === id) {
        if (isUnreachable(err) && this.detail.data && !("kind" in this.detail.data)) this.detailError = err;
        else {
          this.detail.data = err;
          this.detailError = null;
        }
      }
    } finally {
      this.readingDetails.delete(id);
      this.render();
    }
  }

  /** Note a read of `id` starting, in `reads`; the answer says whether it is still the latest. */
  private startRead(reads: Map<string, number>, id: string): () => boolean {
    const n = (reads.get(id) ?? 0) + 1;
    reads.set(id, n);
    return () => reads.get(id) === n;
  }

  /** Read again at each card: someone may have joined the room since. */
  private async loadPeople() {
    const gen = this.accountableGen;
    const lgen = this.listGen;
    const [host, room, relayUp, chosen, lists, hostId, hostPhoto] = await Promise.all([
      this.call<string>("host_name").catch(() => ""),
      this.call<{ members?: Member[]; member_names?: MemberNames } | null>("room_view", { id: this.project.id }).catch(() => null),
      import("./app").then((m) => !!m.state?.relayUp, () => false),
      this.room ? null : this.call<Record<string, ArciEntry> | null>("accountable_list", { id: this.project.id }).catch(() => null),
      this.room ? null : this.call<Record<string, ArciLists> | null>("arci_lists", { id: this.project.id }).catch(() => null),
      this.room ? undefined : import("./signin").then((m) => m.signedInPerson()?.user_id, () => undefined),
      this.room ? null : import("./profile").then((m) => m.ownPhoto, () => null),
    ]);
    const members = Array.isArray(room?.members) ? room.members.filter((m) => typeof m?.name === "string") : [];
    this.people = { host: typeof host === "string" ? host : "", hostId, hostPhoto, members, memberNames: room?.member_names, canInvite: relayUp };
    if (chosen && typeof chosen === "object" && gen === this.accountableGen && !this.accounting.size) this.accountable = { ...chosen };
    if (lists && typeof lists === "object" && lgen === this.listGen && !this.listing.size) this.lists = { ...lists };
    if (this.detail) this.render();
  }

  /** A guest's Accountable choices, from the host's latest tasks; true when they changed. */
  private async loadRoomAccountable(): Promise<boolean> {
    const gen = this.accountableGen;
    const [sent, access] = await Promise.all([
      this.call<{ host?: unknown; people?: unknown; choices?: unknown; chosen?: unknown; chosen_ids?: unknown; defaults?: unknown; project?: unknown } | null>("room_accountable", { id: this.project.id }).catch(() => null),
      import("./app").then((m) => m.state?.joined?.find((v) => v.room === this.project.id)?.access, () => undefined),
    ]);
    const before = JSON.stringify([this.roomAccountable, this.accountable]);
    if (!sent || typeof sent.host !== "string" || !Array.isArray(sent.people)) this.roomAccountable = null;
    else {
      const people = sent.people.filter((n): n is string => typeof n === "string");
      const choices = sentChoices(sent.choices, people);
      this.roomAccountable = { host: sent.host, people, choices, canChange: access === "owner" || access === "lead" || access === "collaborator", defaults: sentDefaults(sent.defaults) };
      if (gen === this.accountableGen && !this.accounting.size) {
        const picks = sentPicks(sent.chosen, sent.chosen_ids);
        // The project's own Accountable person, whom a task with no other default falls back to.
        const project = readProjectAccountable(sent.project);
        if (project?.chosen) picks[PROJECT] = project.id ? { id: project.id, name: project.name } : project.name;
        this.accountable = picks;
      }
    }
    return JSON.stringify([this.roomAccountable, this.accountable]) !== before;
  }

  /** Tasks whose assignee is being saved: their picker waits, so the one before is always what bd holds. */
  private readonly assigning = new Set<string>();

  /** Assign the task in bd, shown at once; Undo puts the one before back. */
  private async assign(b: Bead, to: string) {
    const before = b.assignee ?? "";
    if (to === before || this.assigning.has(b.id)) return;
    const set = (who: string) => {
      this.beads = this.beads?.map((x) => (x.id === b.id ? { ...x, assignee: who || null } : x));
      if (this.detail?.id === b.id && this.detail.data && !("kind" in this.detail.data)) this.detail.data.bead.assignee = who || null;
    };
    this.assigning.add(b.id);
    set(to);
    this.render();
    const { by, unsure } = await this.attempt(b.id, { kind: "assignee", assignee: to });
    const ok = by !== null;
    if (ok) used("task_changed");
    this.assigning.delete(b.id);
    if (!ok && !unsure) set(before);
    this.render();
    if (!ok) return;
    this.toast(to ? `Assigned to ${spelled(to)}.` : "No one is assigned now.", () => void this.assign({ ...b, assignee: to || null }, before));
    this.reread();
  }

  /** Who a people field's pill shows for `entry`: their name, or `shown` when the label must tell
   *  them from a namesake or say they left, and their photo when this board knows it (the host's
   *  own, or a member's found by id or by a name no one else has). */
  private faceOf(entry: ArciEntry, shown?: string): PersonFace | undefined {
    const name = arciName(entry).trim();
    if (!name) return undefined;
    const p = this.people;
    if (!p) return { name, shown };
    const id = typeof entry === "string" ? undefined : entry.id;
    if (id ? id === p.hostId : name.toLowerCase() === p.host.trim().toLowerCase()) return { name, shown, src: p.hostPhoto?.() };
    const named = p.members.filter((m) => m.admitted && m.name.trim().toLowerCase() === name.toLowerCase());
    const member = id ? p.members.find((m) => m.id === id) : named.length === 1 ? named[0] : undefined;
    return { name, shown, photo: member?.photo };
  }

  private assigneePicker(b: Bead, worker?: Worker): HTMLElement {
    const p = this.people;
    const { people, agents, others, invite } = assigneeChoices(p?.host ?? "", p?.members ?? [], b.assignee, !!p?.canInvite, this.roster());
    const options = (names: string[], group?: string) => names.map((name) => ({ name, group, face: this.faceOf(name), pick: () => void this.assign(b, name) }));
    const choices = [
      ...options(people, agents.length || others.length ? "People" : undefined),
      ...options(agents, "Agents"),
      ...options(others, "Other"),
      ...(invite ? [{ name: "+ Invite people", pick: (input: HTMLInputElement) => {
        // The dialog returns focus to the replacement input if the drawer has redrawn.
        void import("./components/dialogs").then((m) => (focusAgain(input), m.openDialog("invite", this.project.id)));
      } }] : []),
    ];
    const current = [...people, ...agents, ...others].find((name) => name.toLowerCase() === (b.assignee ?? "").trim().toLowerCase());
    const key = `assignee-pick:${b.id}`;
    const pick = taskPeoplePicker({
      key, label: "Responsible", inputClass: "assignee-pick",
      names: current ? [current] : [], faces: current ? [this.faceOf(current)] : [],
      choices,
      busy: this.assigning.has(b.id), remove: () => void this.assign(b, ""),
      chipTitle: worker ? workerLine([worker]) : undefined,
    });
    if (worker || (current && agents.includes(current))) pick.classList.add("task-agent-pick");
    return pick;
  }

  /** The people field whose name box was opened, by the box's key: by removing the one shown, or
   *  by +. One at a time, and only on the task that is open. */
  private peopleOpen: string | null = null;
  /** The box + is opening on this draw, which lists who can be added as it takes focus. */
  private peopleSuggest: string | null = null;

  /** The open card's ARCI rows are put away, to leave the chat more room. */
  private arciClosed = false;

  /** The four ARCI rows of `b`'s panel, each with its letter, whose tooltip says the role, and the
   *  role's word for screen readers alone: who is Accountable, who is
   *  Responsible, whom to Consult and whom to Inform. A row the window can't show (a guest's board
   *  holds no Consult or Inform lists) is left out. */
  private peopleRows(b: Bead, byId: ReadonlyMap<string, Bead>, worker?: Worker): HTMLElement {
    const row = (letter: keyof typeof ARCI, field: string, label: string, key: string | null, ...value: (Node | string | null)[]) => {
      const l = letter.toLowerCase();
      return h("div", { class: `arci-row arci-row-${l} ${field}` },
        h("span", { class: `arci arci-${l}`, title: ARCI_HELP[letter], "aria-hidden": "true" }, letter),
        // A label names the box only while there is one; otherwise it labels the row's people.
        key && value.some((v) => v instanceof HTMLElement && v.querySelector(`input[id="${CSS.escape(key)}"]`))
          ? h("label", { for: key, class: "arci-row-label visually-hidden", id: `${field}-label:${b.id}` }, label)
          : h("span", { class: "arci-row-label visually-hidden", id: `${field}-label:${b.id}` }, label),
        h("div", { class: "arci-row-value", role: "group", "aria-labelledby": `${field}-label:${b.id}` }, ...value));
    };
    const toggle = h("button", { type: "button", class: "arci-toggle", "aria-expanded": String(!this.arciClosed), "data-focus-key": "arci-toggle" }, "ARCI");
    toggle.addEventListener("click", () => {
      this.arciClosed = !this.arciClosed;
      this.render();
    });
    // Folded, it still says why nobody can start the task.
    if (this.arciClosed) return h("div", { class: "task-assignee arci-rows folded" }, h("h3", {}, toggle), this.startAvailability(b, true));
    const a = this.accountableRow(b, byId);
    const lists = this.arciRows(b, byId);
    return h("div", { class: "task-assignee arci-rows" },
      h("h3", {}, toggle),
      a ? row("A", "accountable-label", "Accountable", a.readOnly ? null : `accountable-pick:${b.id}`, a.pick) : null,
      row("R", "assignee-label", "Responsible", this.room || this.server ? null : `assignee-pick:${b.id}`, this.assigneeRow(b, worker), this.startAvailability(b)),
      lists ? row("C", "arci-consulted", "Consult", `consulted-pick:${b.id}`, lists.consulted) : null,
      lists ? row("I", "arci-informed", "Inform", `informed-pick:${b.id}`, ...lists.informed) : null,
    );
  }

  /** Who is Accountable for `b`, picked among the project's people. A guest's board shows the
   *  host's choice as the host sent it, and no row before it has rather than a guess; only an
   *  Owner or Collaborator may change it there. */
  private accountableRow(b: Bead, byId: ReadonlyMap<string, Bead>): { pick: HTMLElement; readOnly: boolean } | null {
    const p = this.people;
    const sent = this.roomAccountable;
    if (this.room ? !sent : !p) return null;
    const host = sent && this.room ? sent.host : p!.host;
    const people = sent && this.room ? sent.people : accountablePeople(host, p!.members);
    const chosen = this.accountable;
    // A guest's copy of the chat can lack the message a task was filed from, or read its author
    // differently, so a default that would come from one is left to the host's Mac, not guessed.
    let cites = false;
    const author: MessageAuthor = this.room ? () => ((cites = true), null) : (this.links.messageAuthor ?? (() => null));
    const identity = !this.room && p ? { members: p.members, priorNames: p.memberNames, hostId: p.hostId } : undefined;
    const guessed = accountableFor(b, byId, { ...chosen, [b.id]: "" }, people, host, author, identity);
    // Any level that fell to a cited message, the task's own or its epic's, could have changed it:
    // the host's Mac sends its own answer for those, and a host that doesn't is left to.
    const told = this.room && cites && sent && Object.hasOwn(sent.defaults, b.id) ? sent.defaults[b.id] : undefined;
    const fallback = told ?? guessed;
    const unsure = this.room && cites && !told;
    const ownerRepeated = fallback.from === "host" && fallback.name.toLowerCase() === b.assignee?.trim().toLowerCase();
    const defaultOption = unsure ? callOwner("Default (the project owner's Mac works it out)") : ownerRepeated ? "Project owner" : defaultLabel(fallback);
    // One option per person: two who share a name are told apart by their role, then their id.
    const choices = sent && this.room ? sent.choices : accountableChoices(host, p!.members);
    const roles = new Map((this.room ? [] : p!.members).map((m) => [m.id, m.role ?? "collaborator"]));
    const label = arciLabeller(choices, (entry) => {
      if (typeof entry === "string") return entry.toLowerCase() === host.toLowerCase() ? "project owner" : undefined;
      const role = roles.get(entry.id);
      return role ? roleName(role) : undefined;
    });
    const selected = chosenOption(chosen[b.id], choices, host, this.room ? undefined : p?.memberNames);
    const readOnly = !!this.room && !sent?.canChange;
    const key = `accountable-pick:${b.id}`;
    // Accountable is always a person: removing who is shown opens the box to pick another, and
    // changes nothing until someone is picked. A manual choice can go back to the default there.
    const open = !readOnly && this.peopleOpen === key;
    // The save draws the pick at once; the same pick saves nothing, so close the box here too.
    const pickAndClose = (entry: ArciEntry) => {
      this.peopleOpen = null;
      void this.makeAccountable(b, entry);
      this.render();
    };
    const pick = taskPeoplePicker({
      key, label: "Accountable", inputClass: "accountable-pick",
      names: open ? [] : [selected === undefined ? defaultOption : label(selected)],
      // A default's source ("asked in chat") stays in the tooltip; a namesake's role stays shown.
      faces: open ? [] : [selected === undefined ? (unsure ? undefined : this.faceOf(fallback.name)) : this.faceOf(selected, label(selected))],
      choices: [
        ...(selected === undefined ? [] : [{ name: defaultOption, face: unsure ? undefined : this.faceOf(fallback.name), pick: () => pickAndClose("") }]),
        ...choices.map((entry) => ({ name: label(entry), face: this.faceOf(entry, label(entry)), pick: () => pickAndClose(entry) })),
      ],
      remove: () => {
        this.peopleOpen = key;
        this.render();
      },
      muted: selected === undefined, open,
      close: open ? () => {
        this.peopleOpen = null;
        this.render();
      } : undefined,
      busy: this.accounting.has(b.id), readOnly,
      title: readOnly ? "Accountable: always a person. Only Admins and Collaborators can change it."
        : "Accountable: always a person. Agents can't change it.",
    });
    return { pick, readOnly };
  }

  /** Each change of who is Accountable for `id`, and each change bd recorded to its fields,
   *  redrawn into its open page when they differ. */
  private async readAccountableChanges(id: string) {
    if (this.room) return;
    const latest = this.startRead(this.changeReads, id);
    const [answer, recorded] = await Promise.all([
      this.call<AccountableChange[]>("accountable_history", { id: this.project.id, bead: id }).catch(() => null),
      this.call<FieldChange[]>("bead_field_changes", { id: this.project.id, bead: id }).catch(() => null),
    ]);
    if (!latest()) return;
    const changes = Array.isArray(answer) ? answer : "failed";
    const fields = Array.isArray(recorded) ? recorded : "failed";
    // Every poll reads them again: the same answer leaves the log, and the focus in it, alone.
    if (JSON.stringify([changes, fields]) === JSON.stringify([this.accountableChanges.get(id), this.fieldChanges.get(id)])) return;
    this.accountableChanges.set(id, changes);
    this.fieldChanges.set(id, fields);
    // Only the log changes: replace it alone, so focus and a half-written comment stay put.
    const data = this.detail?.id === id ? this.detail.data : null;
    const shown = this.el.querySelector(".drawer .task-audit");
    if (data && !("kind" in data) && shown) shown.replaceWith(this.auditSection(data.bead, splitComments(data.comments).notes));
  }

  /** Save who is Accountable for `b`, shown at once; Undo puts the one before back. */
  /** The change goes through only if the task's choice is still what this window showed, so
   *  neither a pick from a stale view nor an Undo (`undoOf`, what it undoes, and `version`, the
   *  task's change count after it) takes away a change someone made since. */
  private async makeAccountable(b: Bead, to: ArciEntry, undoOf?: ArciEntry, version?: number) {
    const before = this.accountable[b.id] ?? "";
    const same = (x: ArciEntry, y: ArciEntry) => (arciName(x).trim() ? arciKey(x) : "") === (arciName(y).trim() ? arciKey(y) : "");
    if (same(to, before) || this.accounting.has(b.id)) return;
    const set = (who: ArciEntry) => {
      const next = { ...this.accountable };
      if (arciName(who).trim()) next[b.id] = who;
      else delete next[b.id];
      this.accountable = next;
    };
    const shown = undoOf ?? before;
    const idOf = (e: ArciEntry) => (typeof e === "string" ? undefined : e.id);
    const ids = { ...(idOf(to) ? { member: idOf(to) } : {}), ...(idOf(shown) ? { expect_member: idOf(shown) } : {}) };
    this.accounting.add(b.id);
    this.accountableGen++;
    set(to);
    this.render();
    let ok = true;
    type Done = { changed?: unknown; before?: unknown; before_id?: unknown; undo?: unknown; version?: unknown };
    let done: Done | null = null;
    try {
      done = await this.call<Done | null>("accountable_set", { id: this.project.id, bead: b.id, name: arciName(to), expect: arciName(shown), ...ids, ...(version === undefined ? {} : { version }) });
    } catch (e) {
      ok = false;
      this.toast(`Couldn't change who is Accountable for ${this.label(b)}: ${plainWords(this.call, e, { from: "Yoke", failed: "something went wrong." })}`);
    }
    this.accounting.delete(b.id);
    this.accountableGen++;
    if (!ok) set(before);
    // The change history stays on the host's Mac: a guest's board doesn't read it.
    else if (!this.room) await this.readAccountableChanges(b.id);
    this.render();
    if (!ok) {
      // Someone may have changed it since: show who it is now rather than this window's guess.
      void (this.room ? this.loadRoomAccountable().then((c) => c && this.render()) : this.reloadAccountable());
      return;
    }
    // Someone else had already made the same choice: there's nothing of this window's to undo.
    const name = spelled(arciName(to));
    if (done?.changed === false) return this.toast(name ? `${name} was already Accountable.` : "Accountable was already the default.");
    const message = name ? `${name} is Accountable now.` : "Accountable is back to the default.";
    // A host whose Yoke can't check an Undo first: none is offered that would only be refused.
    if (done?.undo === false) return this.toast(message);
    // Undo puts back what the host had, which may not be what this window last showed.
    const was: ArciEntry = typeof done?.before !== "string" ? before
      : typeof done.before_id === "string" && done.before_id ? { id: done.before_id, name: done.before } : done.before;
    const changes = typeof done?.version === "number" ? done.version : undefined;
    this.toast(message, () => void this.makeAccountable(b, was, to, changes));
  }

  /** The host's own picks, read again; a pick being saved here keeps what this window shows. */
  private async reloadAccountable() {
    const gen = this.accountableGen;
    const chosen = await this.call<Record<string, ArciEntry> | null>("accountable_list", { id: this.project.id }).catch(() => null);
    if (!chosen || typeof chosen !== "object" || gen !== this.accountableGen || this.accounting.size) return;
    if (JSON.stringify(chosen) === JSON.stringify(this.accountable)) return;
    this.accountable = { ...chosen };
    if (this.detail) this.render();
  }

  /** Fetch an open card again, drawing it only if it changed. */
  private async reload(id: string) {
    void this.readEpicOf(id);
    const latest = this.startRead(this.detailReads, id);
    // Marked, so the next list poll doesn't start another read that would outdate this one.
    const mark = {};
    this.reloading.set(id, mark);
    try {
      void this.readAccountableChanges(id);
      const d = await this.call<BeadDetail>("bead_show", { id: this.project.id, bead: id });
      if (!latest()) return;
      keepDetail(this.project, id, d);
      // The panel's own comments-only read is older than this one.
      this.panelComments.delete(id);
      // A task card open under this epic shows what its read found.
      this.epicRead(id);
      if (this.detail?.id !== id) return;
      const fixed = this.detailError !== null;
      this.detailError = null;
      if (!fixed && JSON.stringify(d) === JSON.stringify(this.detail.data)) return;
      this.detail.data = d;
      this.render();
    } catch (e) {
      if (!latest()) return;
      // The last good copy stays while bd is slow or out of reach; the next poll tries again.
      // Any other failure may mean the task is gone, so it isn't offered on the next open, and
      // a panel with no copy of bd's shows bd's answer rather than the list's copy.
      const err = asUiError(e);
      if (isUnreachable(err)) return;
      forgetDetail(this.project, id);
      if (this.detail?.id === id && (this.detail.data === null || "kind" in this.detail.data)) {
        this.detail.data = err;
        this.render();
      }
    } finally {
      if (this.reloading.get(id) === mark) this.reloading.delete(id);
    }
  }

  /** Write to a bead; returns the name it was recorded under, or null after showing why not.
   *  `unsaid`: what the caller leaves undone when nobody can tell whether it was made. */
  private async write(bead: string, write: Record<string, string | number | null>, unsaid = ""): Promise<string | null> {
    return (await this.attempt(bead, write, unsaid)).by;
  }

  /** `write`, telling a change that wasn't made from one that may have been (`unsure`), whose bead
   *  is read again at once. */
  private async attempt(bead: string, write: Record<string, string | number | null>, unsaid = ""): Promise<{ by: string | null; unsure?: true }> {
    try {
      return { by: await this.call<string>("bead_write", { id: this.project.id, bead, write }) };
    } catch (e) {
      if (!isUnconfirmed(e)) {
        this.toast(`Couldn't change ${this.label(bead)}: ${plainWords(this.call, e)}`);
        return { by: null };
      }
      this.toast(`Yoke can't tell whether that change to ${this.label(bead)} was made${unsaid}.`);
      void this.reread();
      if (this.detail?.id === bead) void this.reload(bead);
      return { by: null, unsure: true };
    }
  }

  /** Move a card to `to`: status, a comment saying so, and a ticket to the Concierge.
   *  An action that writes to several beads after a question or an Undo starts from `fresh()`
   *  instead, and checks each bead against it before writing. */
  async move(b: Bead, to: Column, reason = "") {
    const byId = new Map((this.beads ?? []).map((x) => [x.id, x]));
    const from = columnOf(b, byId);
    if (from === to) return false;
    // A blocker or a blocked/stalled label keeps the card in Blocked whatever its status says.
    // Nobody Responsible is checked below, so it's ignored here (a stand-in owner).
    if (columnOf({ ...b, assignee: b.assignee?.trim() || "someone", status: DROP_STATUS[to], labels: to === "blocked" ? b.labels : b.labels.filter((l) => l !== "needs-you") }, byId) !== to) {
      this.toast(`Can't move ${this.label(b)} to ${columnTitle(to)}: ${blockedWhy(b, byId)}.`);
      return false;
    }
    const refusal = to === "in_progress" ? startRefusal(b) : null;
    if (refusal) {
      this.toast(`Can't move ${this.label(b)} to In progress: ${refusal}`);
      return false;
    }
    const actor = await this.write(b.id, { kind: "status", status: DROP_STATUS[to] }, UNTOLD);
    if (actor === null) return false;
    // Undo of Done: closing it took this off.
    if (to === "blocked" && b.labels.includes(NEEDS_YOU)) await this.write(b.id, { kind: "label", label: NEEDS_YOU });
    used("task_moved");
    await this.write(b.id, { kind: "comment", text: moveComment(to, actor, reason) });
    const told = await this.tell(moveTicket(b, to, reason));
    this.toast(`Moved ${this.label(b)} to ${columnTitle(to)}.${this.untold(told)}`, () => void this.moveBack(b, from, to));
    await this.reread();
    return true;
  }

  /** Undo of a move: `b`, as it was in `from`, gets its status back, and its needs-you, which leaving
   *  Blocked took off. One that changed since the move, or needs you now and didn't before it, is left alone. */
  private async moveBack(b: Bead, from: Column, moved: Column) {
    const now = await this.fresh();
    if (!now) return this.toast(`Couldn't read the board, so ${this.label(b)} was left as it is.`);
    const cur = now.get(b.id);
    const asked = cur?.labels.includes(NEEDS_YOU) && !b.labels.includes(NEEDS_YOU);
    if (asked || cur?.status !== DROP_STATUS[moved] || (cur.assignee ?? "") !== (b.assignee ?? "")) return this.toast(`${this.label(b)} was left as it is: it changed since you moved it.`);
    const known = Object.values(DROP_STATUS).includes(b.status) ? b.status : DROP_STATUS[from];
    // In progress is refused while nobody is Responsible; such a task waits in Backlog as an open one does.
    const status = known === "in_progress" && startRefusal(b) ? "open" : known;
    const actor = await this.write(b.id, { kind: "status", status }, UNTOLD);
    if (actor === null) return;
    used("task_moved");
    const asks = from === "blocked" && b.labels.includes(NEEDS_YOU);
    const marked = !asks || (await this.write(b.id, { kind: "label", label: NEEDS_YOU })) !== null;
    await this.write(b.id, { kind: "comment", text: moveComment(from, actor, "undone") });
    const told = await this.tell(moveTicket(b, from));
    this.toast(`Moved ${this.label(b)} back${marked ? ` to ${columnTitle(from)}` : ", but couldn't mark that it needs you again"}.${this.untold(told)}`);
    await this.reread();
  }

  /** Poll now, dropping a poll that started before the write. */
  private reread() {
    this.generation += 1;
    this.inflight = null;
    return this.refresh();
  }

  /** How a person reads a bead's id: task-… or epic-…, never the raw bd id (AGENTS.md). */
  private label(of: Bead | string): string {
    if (typeof of !== "string") return beadLabel(of.id, isEpic(of));
    // Only an id: a bead not in the loaded list (mid-refresh, just removed) reads as a task.
    const b = this.beads?.find((x) => x.id === of);
    return beadLabel(of, b ? isEpic(b) : false);
  }

  private toast(text: string, undo?: () => void) {
    window.clearTimeout(this.note?.timer);
    const timer = window.setTimeout(() => {
      if (this.note?.timer !== timer) return;
      this.note = null;
      this.render();
    }, TOAST_MS);
    this.note = { text, undo, timer };
    this.render();
  }

  async rename(b: Bead, title: string) {
    if (!title.trim() || title.trim() === b.title || this.renaming) return;
    this.renaming = true;
    const ok = (await this.write(b.id, { kind: "title", title })) !== null;
    if (ok) used("task_changed");
    this.renaming = false;
    if (ok && this.detail?.id === b.id && this.detail.data && !("kind" in this.detail.data)) this.detail.data.bead.title = title.trim();
    // A panel drawn from the list's copy shows the new title too.
    if (ok) this.beads = this.beads?.map((x) => (x.id === b.id ? { ...x, title: title.trim() } : x));
    this.reread();
    this.render();
  }

  /** Post a comment on the bead and send it to the Concierge for the agent that holds it. */
  async comment(b: Bead, text: string) {
    if (!text.trim() || this.posting) return;
    this.posting = true;
    this.render();
    const actor = await this.write(b.id, { kind: "comment", text }, UNTOLD);
    this.posting = false;
    if (actor !== null) {
      // bd holds it now: it shows on the task at once, whatever the read back or the ticket take.
      const listed = this.detail?.id === b.id && this.detail.data && !("kind" in this.detail.data) ? this.detail.data.comments : [];
      const mine = posted({ author: actor, text: text.trim(), created_at: new Date().toISOString() }, listed);
      this.postedHere.set(b.id, [...(this.postedHere.get(b.id) ?? []), mine]);
      this.render();
      void this.tell(commentTicket(b, actor, text)).then(
        (told) => {
          if (!told && !this.links.noAgents?.()) this.toast("Posted, but couldn't tell the Concierge.");
          else if (text === APPROVED) this.presentation?.approved?.(b.id);
        },
        () => this.toast("Posted, but couldn't tell the Concierge."),
      );
      await this.reload(b.id);
    }
    this.render();
  }

  /** A task's comments as bd last listed them, with any posted here that it doesn't list yet. */
  private withPosted(id: string, listed: BeadDetail["comments"]): BeadDetail["comments"] {
    const mine = unlisted(this.postedHere.get(id) ?? [], listed);
    if (mine.length) this.postedHere.set(id, mine);
    else this.postedHere.delete(id);
    return [...listed, ...mine.map((p) => p.comment)];
  }

  /** A card from the host's snapshot: loading until it arrives. */
  private shared(id: string): BeadDetail | UiError | null {
    if (!this.beads) return null;
    const bead = this.beads.find((b) => b.id === id);
    return bead ? { bead, comments: [] } : { kind: "failed", message: callOwner("This task isn't in what the project owner has shared.") };
  }

  private readonly adding = { epic: newItem(), task: newItem() };

  private get server() {
    return this.links.server?.();
  }

  /** The tasks are the host's snapshot alone: no comments, and nothing to read again. */
  private get snapshot(): boolean {
    return this.room && !this.server;
  }

  /** This person can't change a task here. */
  private get fixed(): boolean {
    return this.room && !this.server?.write;
  }

  /** This person can add tasks and epics here. Yoke adds none to a Postgres or Linear Board. */
  private get addable(): boolean {
    if (this.fixed || !this.beads) return false;
    return !!this.server || (this.project.task_tracker ?? "beads") === "beads";
  }

  get openTask(): string | null {
    return this.detail?.id ?? null;
  }

  /** What the Board shows that it should show again when the person comes back to it. */
  get leaving(): { card: string | null; label: string | null } {
    return { card: this.openTask ?? this.returningTo, label: this.labelFilter };
  }

  /** The card to open again once the list is read, unless another is opened first. */
  private returningTo: string | null = null;

  comeBack(card: string | null, label: string | null) {
    this.returningTo = card;
    this.labelFilter = label;
    this.render();
    // Once this Board is on the page: opening the card notes the place, with the scroll there.
    queueMicrotask(() => {
      if (!this.stopped && this.beads?.some((b) => b.id === this.returningTo)) this.reopen(this.beads);
    });
  }

  private reopen(beads: Bead[]) {
    const id = this.returningTo;
    // A guest's first list can come before the host's snapshot: wait for one with tasks.
    if (id === null || !beads.length) return;
    this.returningTo = null;
    if (beads.some((b) => b.id === id)) void this.open(id, false);
  }

  closeTask(): Promise<boolean> {
    this.returningTo = null;
    return this.detail ? this.close() : Promise.resolve(true);
  }

  /** False when the canvas couldn't save, so the panel stays open. `label`: narrow the lanes to it too. */
  private async close(label: string | null = null): Promise<boolean> {
    if (!(await this.closeCanvas())) return false;
    this.detail = null;
    if (label !== null) this.labelFilter = label;
    this.render();
    this.presentation?.close();
    boardMoved();
    return true;
  }

  /** Open one of the card's sketches over the whole window: `canvas`, one
   *  already added to it, or with none a new, blank one (never on a guest's Mac,
   *  which can't add one). */
  private async openCanvas(id: string, canvas?: string) {
    if (this.room && canvas === undefined) return;
    if (this.opening || (this.canvas?.bead === id && (canvas === undefined || this.canvas.canvas === canvas))) return;
    const active = document.activeElement;
    if (this.canvas && !(await this.closeCanvas())) return;
    const kind = (this.beads ?? []).find((b) => b.id === id)?.issue_type === "epic" ? "epic" : "task";
    const name = canvas ?? newCanvasId();
    const opening = (this.opening = {});
    // A canvas just closed may still be saving: its file is read once that save lands.
    Promise.all([import("./canvas/panel"), this.closing, canvas === undefined ? null : this.liveCanvas(id, canvas)])
      .then(([{ CanvasPanel }, , live]) => {
        if (this.opening !== opening || this.stopped) return;
        this.opening = null;
        const data = this.snapshot ? this.shared(id) : this.detail?.id === id ? this.detail.data : null;
        const head = this.taskHeader(id, data, true);
        const panel = new CanvasPanel(id, this.project.id, this.call, head, {
          words: callOwner,
          canvas: name,
          attached: canvas !== undefined,
          kind,
          onAttached: () =>
            void this.attachedCanvas(id, name)
              .then(() => this.goLive(id, name))
              .catch(() => {}),
          onClose: () => void this.returnFromCanvas(),
          onDiscard: () => void this.closeCanvas(true),
          noAgents: () => !!this.links.noAgents?.(),
          onSent: this.room ? undefined : (dir, picture) => this.sentCanvas(id, dir, picture),
          // A guest's Send goes through the host, like a message: Admit and Hold apply.
          askHost: this.room && !browserGuest ? (drew) => this.call("guest_canvas_ask", { id: this.project.id, bead: id, canvas: name, drew }) : undefined,
          // Invite people, from this canvas: its link opens on this canvas of this card.
          onShare: this.room ? undefined : () => void import("./components/dialogs").then((m) => m.openDialog("invite", this.project.id, id, name)),
          live,
        });
        this.canvas = panel;
        closesOnEscape(panel.el, () => void this.returnFromCanvas());
        this.el.append(panel.el);
        const transferFocus = active instanceof HTMLElement && this.content.contains(active) && document.activeElement === active;
        this.render();
        if (transferFocus) head.querySelector<HTMLButtonElement>(".task-canvas-toggle")?.focus({ preventScroll: true });
        void panel.start();
      })
      .catch((e) => {
        if (this.opening !== opening) return;
        this.opening = null;
        this.toast(`Couldn't open the sketch: ${plainWords(this.call, e, { from: "Yoke", failed: "it didn't load." })}`);
      });
  }

  /** A canvas just added while this project has a room opens again shared live, so
   *  guests' edits and this tab's never race to its file. */
  private async goLive(bead: string, canvas: string) {
    if (this.room) return;
    (await import("./canvas/live")).forgetAdded(this.project.id, bead);
    if (this.canvas?.bead !== bead || this.canvas.canvas !== canvas) return;
    if (!(await this.call<unknown>("room_view", { id: this.project.id }).catch(() => null))) return;
    if (this.canvas?.canvas === canvas && (await this.closeCanvas())) await this.openCanvas(bead, canvas);
  }

  /** In a room an added canvas is shared live: a guest's always, the host's when this project has a room open. */
  private async liveCanvas(bead: string, canvas: string): Promise<LivePanel | null> {
    if (this.room) return (await import("./canvas/live")).guestPanel(this.project.id, this.call, bead, canvas);
    const room = await this.call<unknown>("room_view", { id: this.project.id }).catch(() => null);
    return room ? (await import("./canvas/live")).hostPanel(this.project.id, this.call, bead, canvas) : null;
  }

  /** The card an invite link names, once the beads first arrive; a card the host hasn't
   *  shared leaves the guest on the board. */
  private land(beads: Bead[]) {
    const id = landing;
    // A guest's first list can come before the host's snapshot: wait for one with tasks.
    if (id === null || (this.room && !beads.length)) return;
    landing = null;
    if (!beads.some((b) => b.id === id)) return landingMissed();
    if (this.room && landingInvite) this.landingCanvas = id;
    void this.open(id);
  }

  openShared(id: string, kind: "task" | "epic", onMissing: () => void) {
    this.returningTo = null;
    const target = { id, kind, onMissing };
    this.sharedItem = target;
    // A list from before this board opened may lack a task made since, so only finding the item
    // there is enough to open it; not finding it waits for bd's fresh read.
    if (this.beads && (!this.stale || this.beads.some((b) => isShared(b, target)))) this.landShared(this.beads);
    else void this.refresh();
    // A host's list decides, however long a big project's first read takes. A guest's board can
    // wait on a host snapshot that never comes, so only that one gives up.
    if (this.room) setTimeout(() => {
      if (!this.stopped && this.sharedItem === target) this.missShared();
    }, 10_000);
  }

  private missShared() {
    const target = this.sharedItem;
    this.sharedItem = null;
    target?.onMissing();
  }

  private landShared(beads: Bead[]) {
    // An empty guest list can mean the host's snapshot hasn't arrived yet.
    if (!this.sharedItem || (this.room && !beads.length)) return;
    const target = this.sharedItem;
    this.sharedItem = null;
    if (beads.some((b) => isShared(b, target))) void this.open(target.id);
    else target.onMissing();
  }

  /** A guest's view of a card's canvases: the host says which there are, and each opens shared live. */
  private hostCanvasesSection(bead: string): HTMLElement | null {
    const ids = this.hostCanvases.get(bead);
    if (ids === undefined) {
      this.hostCanvases.set(bead, "asking");
      void import("./canvas/live")
        .then((m) => m.guestCanvases(this.project.id, this.call, bead))
        .catch(() => null)
        .then((got) => {
          if (this.stopped || this.hostCanvases.get(bead) !== "asking") return;
          this.hostCanvases.set(bead, got);
          this.render();
          if (this.landingCanvas === bead) {
            this.landingCanvas = null;
            // The link's canvas only if the host lists it: the link is anyone's to edit.
            if (got?.length) void this.openCanvas(bead, got.find((c) => c === landingCanvasId) ?? got[0]);
            landingCanvasId = null;
          }
        });
    }
    if (ids === undefined || ids === "asking") return h("p", { class: "muted" }, callOwner("Asking the project owner for this task's sketches…"));
    if (ids === null) return h("p", { class: "muted" }, callOwner("The project owner didn't say which sketches this task has. Open it again to ask again."));
    if (!ids.length) return null;
    const buttons = ids.map((canvas, i) => {
      const b = h("button", { type: "button", class: "canvas-thumb", "data-canvas": canvas }, `Sketch ${i + 1}`);
      b.addEventListener("click", () => void this.openCanvas(bead, canvas));
      return b;
    });
    return h("section", { class: "canvases" }, h("h3", {}, `Sketches (${ids.length})`), h("div", { class: "canvas-thumbs" }, ...buttons));
  }

  private async returnFromCanvas() {
    if (!(await this.closeCanvas())) return;
    (this.content.querySelector<HTMLButtonElement>(".task-canvas-toggle")
      ?? this.content.querySelector<HTMLButtonElement>(".drawer button.close"))?.focus({ preventScroll: true });
  }

  /** Back to the card's details. The canvas saves first; if it can't, it stays open
   *  saying why, and this answers false, unless `force` closes it anyway. */
  private async closeCanvas(force = false): Promise<boolean> {
    this.opening = null;
    const c = this.canvas;
    if (!c) return true;
    const closed = c.close(force);
    this.closing = Promise.all([this.closing, closed]).then(() => {});
    if (!(await closed)) return false;
    if (this.canvas === c) this.canvas = null;
    // Its picture is redrawn from what was saved.
    this.forgetPreview(`${c.bead}/${c.canvas}`);
    this.render();
    return true;
  }

  /** A canvas was sent to agents: its comment is on the card, and the Concierge gets the ticket. */
  private async sentCanvas(bead: string, dir: string, picture: boolean): Promise<boolean> {
    this.reread();
    return this.tell(sendTicket(bead, dir, picture));
  }

  /** What a change adds when the Concierge wasn't told of it: nothing where there is none to tell. */
  private untold(told: boolean): string {
    return told || this.links.noAgents?.() ? "" : " Couldn't tell the Concierge.";
  }

  /** A canvas was just added to `bead`: tell the Concierge like any new comment, so the agent on it sees it. */
  private async attachedCanvas(bead: string, canvas: string) {
    this.reread();
    let d: BeadDetail;
    try {
      d = await this.call<BeadDetail>("bead_show", { id: this.project.id, bead });
    } catch {
      this.toast("Added, but couldn't tell the Concierge.");
      return;
    }
    if (this.detail?.id === bead) this.detail.data = d;
    const rel = canvasPath(bead, canvas);
    const c = [...d.comments].reverse().find((x) => x.text.includes(rel));
    if ((!c || !(await this.tell(commentTicket(d.bead, c.author || "Someone", c.text)))) && !this.links.noAgents?.()) this.toast("Added, but couldn't tell the Concierge.");
    this.render();
  }

  private forgetPreview(key: string) {
    this.previewGen.set(key, (this.previewGen.get(key) ?? 0) + 1);
    this.previewing.delete(key);
    const url = this.previews.get(key);
    if (url) URL.revokeObjectURL(url);
    this.previews.delete(key);
  }

  /** The canvases added to a card, as pictures above its comments; each opens for editing. */
  private canvasesSection(bead: string, comments: readonly { text: string }[]): HTMLElement | null {
    const ids = attachedCanvases(bead, comments);
    if (!ids.length) return null;
    return h("section", { class: "canvases" }, h("h3", {}, `Sketches (${ids.length})`), this.canvasThumbs(bead, ids));
  }

  /** `bead`'s canvases `ids` as pictures, each opening that canvas of `bead` for editing. */
  private canvasThumbs(bead: string, ids: readonly string[]): HTMLElement {
    const thumbs = ids.map((canvas, i) => {
      const key = `${bead}/${canvas}`;
      const url = this.previews.get(key);
      if (url === undefined) void this.loadPreview(bead, canvas);
      const label = `Open sketch ${i + 1}`;
      const face = url ? h("img", { src: url, alt: "" }) : h("span", { class: "muted" }, url === "" ? "No picture" : "Loading…");
      const b = h("button", { type: "button", class: "canvas-thumb", "data-canvas": canvas, "aria-label": label, title: label }, face);
      b.addEventListener("click", () => void this.openCanvas(bead, canvas));
      return b;
    });
    return h("div", { class: "canvas-thumbs" }, ...thumbs);
  }

  /**
   * What a card takes from the epic it sits under, on the card itself: the epic, a link to its
   * Discussion (on the epic's card, where it is posted to), its canvases, each opening as the
   * epic's, and the files added on it. A card under a task takes nothing. The epic's comments,
   * which name its canvases, are read with the card (`readEpicOf`), never by a redraw.
   */
  private inheritedSection(epic: Bead | undefined, byId: Map<string, Bead>): HTMLElement | null {
    if (!epic || !isEpic(epic)) return null;
    const discussion = button("Its Discussion", () => void this.open(epic.id), "link epic-discussion-open");
    const ids = this.epicCanvases(epic.id);
    this.drawnEpicCanvases = { epic: epic.id, key: JSON.stringify(ids) };
    const files = this.links.cardTiles?.(epic.id) ?? [];
    return h("section", { class: "task-section from-epic", "data-task-section": "from-epic" },
      h("h3", {}, "From its epic"),
      h("p", {}, this.identityPill(epic, byId), " ", epic.title, " · ", discussion),
      ids.length ? h("p", { class: "muted from-epic-canvases" }, `Its sketches (${ids.length})`) : null,
      ids.length ? this.canvasThumbs(epic.id, ids) : null,
      files.length ? h("p", { class: "muted from-epic-files" }, `Its files (${files.length})`) : null,
      files.length ? h("div", { class: "card-files-tiles" }, ...files) : null);
  }

  /** The canvases of `epic` as last read. */
  private epicCanvases(epic: string): string[] {
    const read = lastDetail(this.project, epic);
    return read ? attachedCanvases(epic, read.comments) : [];
  }

  /** Redraw the open task's card when its epic's canvases, as last read, aren't what it drew. */
  private epicRead(epic: string) {
    const drawn = this.drawnEpicCanvases;
    const parent = this.beads?.find((b) => b.id === this.detail?.id)?.parent;
    if (!drawn || drawn.epic !== epic || parent !== epic) return;
    if (JSON.stringify(this.epicCanvases(epic)) !== drawn.key) this.render();
  }

  /** Read the epic card `id` sits under, when it has one, as its own card is read: on opening it
   *  and at each poll. A newer read of the epic wins, and any read of it that lands redraws the
   *  card when its canvases changed. A failed read leaves the last copy, and the next poll tries
   *  again. */
  private async readEpicOf(id: string) {
    const parent = this.beads?.find((b) => b.id === id)?.parent;
    const epic = parent ? this.beads?.find((b) => b.id === parent) : undefined;
    if (!epic || !isEpic(epic) || this.snapshot || this.room || this.server) return;
    // One read of the epic at a time, whoever started it: a slower read superseded at each poll
    // would never land.
    if (this.readingEpics.has(epic.id) || this.readingDetails.has(epic.id) || this.reloading.has(epic.id)) return;
    const latest = this.startRead(this.detailReads, epic.id);
    this.readingEpics.add(epic.id);
    let d: BeadDetail;
    try {
      d = await this.call<BeadDetail>("bead_show", { id: this.project.id, bead: epic.id });
    } catch {
      return;
    } finally {
      this.readingEpics.delete(epic.id);
    }
    if (!latest() || this.stopped) return;
    keepDetail(this.project, epic.id, d);
    this.epicRead(epic.id);
  }

  private async loadPreview(bead: string, canvas: string) {
    const key = `${bead}/${canvas}`;
    if (this.previewing.has(key)) return;
    this.previewing.add(key);
    const gen = this.previewGen.get(key);
    let url = "";
    try {
      const [adapter, scene] = await Promise.all([
        (this.adapter ??= import("./canvas/adapter")
          .then((m) => m.loadAdapter())
          .catch((e) => {
            this.adapter = null;
            throw e;
          })),
        this.call<string | null>("canvas_load", { id: this.project.id, bead, canvas }),
      ]);
      if (scene) url = URL.createObjectURL(await adapter.preview(scene, PREVIEW_PX));
    } catch {
      /* "No picture": the canvas itself still opens and says what's wrong */
    }
    // The board went away, or the canvas was saved since: this picture is out of date.
    if (this.stopped || gen !== this.previewGen.get(key)) return URL.revokeObjectURL(url);
    this.previewing.delete(key);
    this.previews.set(key, url);
    this.render();
  }

  private taskHeader(id: string, data: BeadDetail | UiError | null, canvasOpen = false): HTMLElement {
    const bead = data && !("kind" in data) ? data.bead : canvasOpen ? this.beads?.find((b) => b.id === id) : undefined;
    const title = bead?.title.replace(/[\r\n]+/g, " ") ?? "";
    const heading = bead && !this.fixed && !canvasOpen ? this.titleField(bead, title)
      : title ? h("h2", { class: "task-title", title: bead?.title ?? title }, title)
      : h("span", { class: "task-title" });
    const canvas = canvasOpen || (!this.room && bead && hasCanvas(bead.issue_type))
      ? h("button", { type: "button", class: "task-canvas-toggle", "aria-label": "Sketch", "aria-pressed": String(canvasOpen), title: "Sketch" }, icon(CanvasIcon, 14), h("span", { class: "task-canvas-label" }, "Sketch")) : null;
    canvas?.addEventListener("click", async () => {
      if (!canvasOpen) return void this.openCanvas(id);
      await this.returnFromCanvas();
    });
    const refer = !canvasOpen && this.links.refer;
    const talk = refer ? h("button", { type: "button", class: "refer", "aria-label": "Write about this in the chat", title: "Write about this in the chat" }, icon(MessageSquare, 15)) : null;
    if (refer) talk?.addEventListener("click", () => refer(id));
    const secretLink = !canvasOpen && !this.room && bead?.id === id ? this.links.secretLink?.(() => ({
      kind: isEpic(bead) ? "epic" : "task",
      id: bead.id,
      title: bead.title,
      text: bead.description ?? "",
    })) : null;
    // A redraw while the link is read replaces the button; another card's must not pass for it.
    if (secretLink) focusKeyed(secretLink, `task-secret-link:${this.project.id}:${id}`);
    const close = h("button", { type: "button", class: "close", "aria-label": "Close", title: "Close" }, icon(X, 15));
    close.addEventListener("click", () => void (canvasOpen ? this.returnFromCanvas() : this.close()));
    const chip = this.idChip(id, data, heading, canvasOpen);
    focusKeyed(chip.querySelector<HTMLElement>(".pill-open")!, "task-id");
    return h("div", { class: "drawer-head" }, chip, heading, h("span", { class: "drawer-actions" }, canvas, secretLink, talk, close));
  }

  /** Press on a card: past a few pixels it is lifted and dropped on a column. ⌥ leaves it to drag-to-ask,
   *  unless the person turned that off. */
  private press(down: PointerEvent, b: Bead, card: HTMLElement) {
    if (down.button !== 0 || (down.altKey && dragCaptureOn()) || down.metaKey || down.ctrlKey || this.fixed || (this.room && isEpic(b))) return;
    const start = { x: down.clientX, y: down.clientY };
    let ghost: HTMLElement | null = null;
    const laneAt = (e: PointerEvent) => (e.target instanceof Element ? e.target.closest<HTMLElement>(".board-view .lane") : null);
    const mark = (lane: HTMLElement | null) => this.el.querySelectorAll(".lane").forEach((l) => l.classList.toggle("drop", l === lane));
    const moveTo = (e: PointerEvent) => {
      if (!ghost) {
        if (!isDrag(start, { x: e.clientX, y: e.clientY }, 4)) return;
        ghost = card.cloneNode(true) as HTMLElement;
        ghost.className = `card card-ghost${isEpic(b) ? " epic-ghost" : ""}`;
        ghost.style.width = `${card.offsetWidth}px`;
        document.body.append(ghost);
        card.classList.add("lifted");
        document.documentElement.classList.add("yk-card-drag");
      }
      ghost.style.transform = `translate(${e.clientX + 4}px, ${e.clientY + 4}px)`;
      mark(laneAt(e));
    };
    const up = (e: PointerEvent) => {
      window.removeEventListener("pointermove", moveTo, true);
      window.removeEventListener("pointerup", up, true);
      if (!ghost) return;
      ghost.remove();
      card.classList.remove("lifted");
      document.documentElement.classList.remove("yk-card-drag");
      mark(null);
      // The click this drag ends in would open the card.
      const stop = (c: Event) => c.stopPropagation();
      window.addEventListener("click", stop, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", stop, true), 0);
      const to = laneAt(e)?.dataset.column as Column | undefined;
      if (!to) return;
      if (isEpic(b)) void this.dropEpic(b, to);
      else if (to === "blocked") {
        this.blocking = b;
        this.render();
      } else void this.move(b, to);
    };
    window.addEventListener("pointermove", moveTo, true);
    window.addEventListener("pointerup", up, true);
  }

  render() {
    // A stopped board is gone: a read or canvas close that answers late must not draw it.
    if (this.stopped) return;
    if (this.pressed || (this.composing && this.composing === document.activeElement)) return void (this.pressedRedraw = true);
    this.pressedRedraw = false;
    keepingScroll(this.el, () => this.renderContent());
    this.followChat();
    // Again once the window's own redraw, which may be around this one, has put scrolling back.
    queueMicrotask(this.followChat);
  }

  /** Keep the open card at its newest message while the person reads there. A card just opened goes
   *  there once it has a message, unless it needs the person: that one opens at what it asks. */
  private followChat = () => {
    const list = this.chatList;
    if (!list) return;
    if (this.chatAtEnd === null && list.querySelector(".discussion-line") && !list.querySelector(".task-meta > .unblock")) this.chatAtEnd = true;
    // What the person just opened in the details, as with Show more, stays where they pressed it.
    const meta = list.querySelector<HTMLElement>(".task-meta");
    if (this.pressedDetails !== null && meta && meta.offsetHeight > this.pressedDetails) this.chatAtEnd = false;
    if (this.chatAtEnd) list.scrollTop = list.scrollHeight;
    this.markPlace();
  };
  /** How tall the details were when something in them was just pressed, until that press is drawn. */
  private pressedDetails: number | null = null;
  /** The open card was at its newest message when last scrolled; null until it first shows one or
   *  the person moves it. */
  private chatAtEnd: boolean | null = null;
  /** The open card's scroller: its details, then its chat. */
  private chatList: HTMLElement | null = null;
  /** The scroller gets shorter as the message box grows with what is typed, and what is in it longer
   *  as pictures load. */
  private chatSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(this.followChat);

  private watchChat(list: HTMLElement | null) {
    if (list === this.chatList) return;
    this.chatSize?.disconnect();
    this.chatList = list;
    if (!list) return;
    let last = list.scrollTop;
    list.addEventListener("scroll", () => {
      const top = list.scrollTop;
      const moved = top !== last, up = top < last;
      last = top;
      if (list !== this.chatList || !list.clientHeight) return;
      // Only a move up leaves the end: this can be told of a follow after the message box has grown.
      if (shouldFollow(top, list.clientHeight, list.scrollHeight)) this.chatAtEnd = true;
      else if (up || (moved && this.chatAtEnd === null)) this.chatAtEnd = false;
      this.markPlace();
    }, { passive: true });
    list.addEventListener(HELD, () => { if (list === this.chatList) this.chatAtEnd = false; });
    const meta = list.querySelector<HTMLElement>(".task-meta");
    // Focus on something out of view scrolls up to it, and a redraw can come before that scroll's
    // event. Chromium has already scrolled by now; WebKit hasn't. Focus a redraw gives back scrolls nothing.
    meta?.addEventListener("focusin", (ev) => {
      const scrolled = list.scrollTop < last && !shouldFollow(list.scrollTop, list.clientHeight, list.scrollHeight);
      if (!redrawing() && (scrolled || (ev.target as Element).getBoundingClientRect().top < list.getBoundingClientRect().top)) this.chatAtEnd = false;
    });
    meta?.addEventListener("click", () => {
      const tall = this.pressedDetails = meta.offsetHeight;
      // The second frame comes after the first has told chatSize of any new height.
      requestAnimationFrame(() => requestAnimationFrame(() => { if (this.pressedDetails === tall) this.pressedDetails = null; }));
    }, { capture: true });
    for (const el of [list, ...list.children]) this.chatSize?.observe(el);
  }

  /** The switch between the open card's details and its chat, which are one scroll. */
  private placeSwitch(): HTMLElement {
    const to = (name: string, label: string, go: () => void) => {
      const button = h("button", { type: "button", "data-place": name, title: label }, name);
      button.addEventListener("click", go);
      focusKeyed(button, `task-place-${name}`);
      return button;
    };
    const row = h("div", { class: "task-places", role: "group", "aria-label": "Go to" },
      to("Details", "Go to the details", () => {
        this.chatAtEnd = false;
        if (this.chatList) this.chatList.scrollTop = 0;
        this.markPlace();
      }),
      to("Chat", "Go to the newest message", () => this.goToNewest()));
    // As it was, so a redraw doesn't change the scroller's height.
    row.hidden = this.chatList?.parentElement?.querySelector<HTMLElement>(".task-places")?.hidden ?? true;
    return row;
  }
  private goToNewest() {
    this.chatAtEnd = true;
    this.followChat();
  }
  /** Say which part is in view, and show the switch only when both don't fit. */
  private markPlace() {
    const list = this.chatList;
    const row = list?.parentElement?.querySelector<HTMLElement>(".task-places");
    const talk = list?.querySelector<HTMLElement>(".task-chat");
    if (!list?.clientHeight || !row || !talk) return;
    const hidden = list.scrollHeight <= list.clientHeight + 1;
    if (row.hidden !== hidden) row.hidden = hidden;
    const inChat = this.chatAtEnd || talk.getBoundingClientRect().top < list.getBoundingClientRect().top + list.clientHeight / 2;
    for (const button of row.children) {
      if ((button.getAttribute("data-place") === "Chat") === inChat) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }

  /** Keep the open card as drawn while one of its controls is pressed. The press ends at release:
   *  a redraw the control's own click asks for is drawn at once, and one held back is drawn just
   *  after the click, so the click reaches the control that was pressed. */
  private holdRedraws(ev: PointerEvent) {
    const target = ev.target instanceof Element ? ev.target : null;
    if (ev.button !== 0 || this.pressed || !target?.closest(".drawer") || !target.closest("button, a[href], summary, label, [role='button']")) return;
    this.pressed = true;
    const release = () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", release);
      this.pressed = false;
      window.setTimeout(() => this.pressedRedraw && this.render(), 0);
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", release);
  }

  private renderContent() {
    if (!this.detail) stopTaskPanelResize(this.el);
    this.drawnMove = null;
    this.drawnSession = null;
    this.onCards = this.workers();
    this.onCardsKey = workersKey(this.onCards);
    this.drawnDeferred = deferredKey(this.beads ?? []);
    this.drawnLeases = this.leasesKey();
    this.drawnLeftOut = !!this.links.tasksLeftOut?.();
    this.drawnStartReason = this.startReason();
    const active = document.activeElement;
    const focusedResize = active === this.resize;
    const focusedClose = active instanceof HTMLElement && this.el.contains(active) && active.matches(".drawer button.close");
    // A field being typed in is drawn anew: put the caret back where it was.
    const field = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null;
    const keep = field && this.el.contains(field) ? {
      name: field.name, value: field.value,
      start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection,
      suggestions: field.getAttribute("aria-expanded") === "true" ? { activeId: field.getAttribute("aria-activedescendant") } : null,
    } : null;
    // A keyed control, such as a pill's x, hands focus to what stands in for it once redrawn.
    const keyed = !keep && active instanceof HTMLElement && active.dataset.focusKey && this.el.contains(active) ? active : null;
    this.stopPillOverflow();
    this.blockedDetail = null;
    // Before the next card is drawn, so focus isn't given to that card's button.
    if (this.blockedOpen && this.blockedOpen.id !== this.detail?.id) this.blockedOpen.dialog.close();
    this.mount(this.body());
    this.redrawBlocked();
    this.drawFilters();
    this.stopPillOverflow = watchEpicPillOverflow(this.content);
    const again = keep && this.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${keep.name}"]`);
    // Another card's title isn't the field being typed in, whose words are saved as it goes: WebKit doesn't blur it.
    const gone = keep && again?.dataset.focusKey !== field?.dataset.focusKey;
    if (gone) field?.dispatchEvent(new Event("blur"));
    if (again && keep && !gone) {
      // A title nobody changed takes the one drawn now: someone else may have renamed the task.
      if (keep.name !== "title" || keep.value !== field?.defaultValue) again.value = keep.value;
      again.focus({ preventScroll: true });
      if (keep.start !== null) again.setSelectionRange(keep.start, keep.end, keep.direction ?? undefined);
      if (keep.suggestions) restorePeopleSuggestions(again, keep.suggestions.activeId);
    } else if (keyed) focusAgain(keyed);
    const drawer = this.el.querySelector<HTMLElement>(".drawer");
    if (drawer && !drawer.hidden) {
      const close = drawer.querySelector<HTMLElement>("button.close");
      if (this.focusDrawer || (focusedClose && !again)) close?.focus({ preventScroll: true });
      else if (focusedResize && !again) this.resize.focus({ preventScroll: true });
      this.focusDrawer = false;
    }
  }

  /** Put the drawn nodes on the page. The open card's panel, its scroller and its message box
   *  stay mounted while it is the same card: taking them off the page would end a scroll under way,
   *  a word being composed and a held talk button. */
  private mount(nodes: Node[]) {
    const shown = this.content.querySelector<HTMLElement>(":scope > .drawer");
    const next = nodes.find((n): n is HTMLElement => n instanceof HTMLElement && n.matches(".drawer"));
    if (!shown || shown.dataset.card !== next?.dataset.card) this.chatAtEnd = this.pressedDetails = null;
    if (shown && next && shown.dataset.card === next.dataset.card && shown.dataset.parts === next.dataset.parts) {
      for (const part of [".task-top", ".task-meta", ".task-chat"]) {
        shown.querySelector(part)?.replaceChildren(...next.querySelector(part)!.childNodes);
      }
      shown.hidden = next.hidden;
      shown.prepend(this.resize);
      const at = nodes.indexOf(next);
      for (const child of [...this.content.childNodes]) if (child !== shown) child.remove();
      shown.before(...nodes.slice(0, at));
      shown.after(...nodes.slice(at + 1));
    } else this.content.replaceChildren(...nodes);
    const drawer = this.content.querySelector<HTMLElement>(":scope > .drawer");
    this.placeComposer(drawer);
    this.watchChat(drawer?.querySelector<HTMLElement>(".task-scroll") ?? null);
    this.layOut(drawer);
    this.fitDescription(drawer);
  }
  /** A wide panel sets the task's properties beside what it says, with its status and epic first
   *  among them; a narrower one keeps those right under the title. */
  private layOut(drawer: HTMLElement | null) {
    this.panelSize?.disconnect();
    const top = drawer?.querySelector<HTMLElement>(".task-top");
    const state = top?.querySelector<HTMLElement>(":scope > .task-state");
    const side = drawer?.querySelector<HTMLElement>(".task-side");
    if (!drawer || !top || !state || !side) return drawer?.removeAttribute("data-wide");
    const place = () => {
      const wide = drawer.clientWidth >= WIDE_PANEL_PX && window.innerHeight >= WIDE_WINDOW_HEIGHT_PX;
      drawer.toggleAttribute("data-wide", wide);
      if (state.parentElement === (wide ? side : top)) return;
      const active = document.activeElement, atEnd = this.chatAtEnd;
      if (wide) side.prepend(state);
      else top.querySelector(".drawer-head")!.after(state);
      // A move takes focus off what is inside it. Giving it back isn't the person going there.
      if (active instanceof HTMLElement && state.contains(active)) active.focus({ preventScroll: true });
      this.chatAtEnd = atEnd;
    };
    place();
    this.panelSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    this.panelSize?.observe(drawer);
  }
  private panelSize: ResizeObserver | null = null;
  /** Show the description's "Show more" only when there is more than fits. */
  private fitDescription(drawer: HTMLElement | null) {
    const desc = drawer?.querySelector<HTMLElement>(".desc");
    const more = drawer?.querySelector<HTMLElement>(".desc-more");
    this.descSize?.disconnect();
    if (!desc || !more) return;
    const fit = () => { if (desc.clientHeight) more.hidden = !this.descOpen && desc.scrollHeight <= desc.clientHeight + 1; };
    fit();
    // Again as the panel is resized or shown: its lines wrap differently.
    this.descSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    this.descSize?.observe(desc);
  }
  private descSize: ResizeObserver | null = null;
  /** The open card's whole description is shown. */
  private descOpen = false;

  /** What the open card's Blocked button shows, as last drawn: null when it has no such button. */
  private blockedDetail: BlockedDetail | null = null;
  private blockedOpen: { id: string; dialog: BlockedDialog } | null = null;

  /** The open card's Blocked button: a dialog says what blocks it and what comes next. */
  private blockedButton(id: string, why: string): HTMLElement {
    const open = h("button", { type: "button", class: "blocked-button", "aria-haspopup": "dialog", title: why, "data-focus-key": "blocked" }, "Blocked");
    open.addEventListener("click", () => {
      if (!this.blockedDetail || this.blockedOpen) return;
      const dialog = blockedDialog({ title: `What blocks ${this.label(id)}`, detail: this.blockedDetail, from: open, closed: () => { this.blockedOpen = null; } });
      this.blockedOpen = { id, dialog };
    });
    return open;
  }

  /** Keep an open dialog in step with its card, and close it once nothing blocks the card. */
  private redrawBlocked() {
    if (!this.blockedOpen) return;
    if (this.blockedDetail) return this.blockedOpen.dialog.show(this.blockedDetail);
    this.blockedOpen.dialog.close();
    // The button that opened it is gone too.
    if (!this.el.contains(document.activeElement)) this.focusDrawer = true;
  }

  /** The row under the title, or first beside the description in a wide panel: its status, or the Blocked button that says it and why, and the epic
   *  it is part of. */
  private stateRow(b: Bead, byId: Map<string, Bead>, status: Column, blocked: HTMLElement | null): HTMLElement {
    const parent = b.parent ? byId.get(b.parent) : undefined;
    // An epic the list doesn't hold still opens, by its id.
    const epic = parent ? this.identityPill(parent, byId) : b.parent ? taskIdPill({ id: b.parent }, () => void this.open(b.parent!), { stopPropagation: true }) : null;
    if (parent && epic) epic.title = `${parent.title}\n${epic.title}`;
    if (epic) focusKeyed(epic.querySelector<HTMLElement>(".pill-open")!, "card-epic");
    // What a drag on the Board does, without a mouse.
    const state = !this.fixed && !isEpic(b)
      ? h("div", { class: "task-status", "data-status": status }, h("span", { "aria-hidden": "true" }, "Status"), focusKeyed(statusPicker(status, (to) => void this.move(b, to)), "task-status"))
      : status === "blocked" && blocked ? null : h("span", { class: "task-status-word", "data-status": status, title: `bd status: ${b.status}` }, columnTitle(status));
    return h("div", { class: "task-state", role: "group", "aria-label": "Status and epic" }, state, blocked,
      epic ? h("span", { class: "task-from" }, "From", epic) : null);
  }

  /** A claimable task's place in the line agents claim from, on a guest's card. */
  private place(b: Bead): HTMLElement | null {
    const n = this.order.get(b.id);
    if (!n) return null;
    return h("p", { class: "work-order", title: "Where this task is in the order agents claim from." }, placeInLine(n));
  }

  /** Put a ? in `part`'s heading that asks the Concierge about the whole of it. */
  private helped(part: HTMLElement, what: string): HTMLElement {
    return withHelpAsk(part, part.querySelector("h3")!, what);
  }

  /** How many Backlog tasks an agent's claim command may take now: fewer than Backlog when some
   *  are held, waiting on the person, kept for the host's approval or lessons. */
  private claimable(backlog: Bead[], byId: Map<string, Bead>): HTMLElement {
    const n = backlog.filter((b) => claimableNow(b, byId) && !this.stopOn(b)).length;
    const count = h("p", { class: "lane-claimable", title: callOwner("Tasks an agent may claim now: open, not held, waiting on no open task, with no open child task, not a support ticket, and not kept for you, the owner's approval, an access agents lack, or a lesson.") }, `${n} claimable now`);
    if (!this.order.size) return count;
    const note = h("p", { class: "lane-order-note" }, `${callOwner("Your tasks share one line with the owner's.")} An agent asking for its next task gets the highest priority first, then what people asked for, then by epic order, then the oldest.`);
    return h("div", {}, count, note);
  }

  private body(): Node[] {
    if (!this.presentation && !this.project.folder && !this.room) return [this.state("This project has no folder yet.", "Yoke learns it from the swarm once it can reach it.")];
    if (this.error && !this.presentation && (!this.beads || isNoBeads(this.error.message))) return [this.errorState(this.error)];
    if (!this.beads && !this.presentation) return [this.state("Loading tasks…")];
    const known = this.beads ?? [];
    const model = buildBoard(known, this.labelFilter);
    const now = Date.now();
    const working = model.columns.in_progress;
    // Until the comment times arrive, an age is a guess: the filter waits for them. An epic is
    // there for its tasks, not its own age, so the filter leaves it.
    if (!this.readingAges()) model.columns.in_progress = working.filter((b) => isEpic(b) || keptByStale(this.moved(b), now, this.staleFilter));
    this.staleHidden = working.length - model.columns.in_progress.length;
    this.drawnStale = this.staleKey(known, now);
    // #N is a place in the stored rank among open epics: an epic shown first for its P0 keeps its own number.
    this.ranks = epicRankOrder(known);
    const nodes: Node[] = [];
    if (this.flash) nodes.push(h("p", { class: "board-flash", role: "status" }, this.flash));
    if (this.stale && !this.presentation) nodes.push(h("p", { class: "board-updating", role: "status" }, "Updating…"));
    if (this.error && !this.presentation) nodes.push(this.refreshNote(this.error));
    if (this.labelFilter !== null && !this.presentation) nodes.push(this.labelFilterBar(this.labelFilter));
    const byId = new Map(known.map((b) => [b.id, b]));
    // A guest's work waits in the same line as the host's: their cards say where.
    // A snapshot that left tasks out can't number the line truly, so it doesn't number it.
    this.order = this.snapshot && !(this.links.omittedBeads?.() ?? 0) ? workOrder(known) : new Map();
    if (this.order.size) model.columns.backlog = inLineOrder(model.columns.backlog, this.order);
    if (!this.presentation) nodes.push(
      h(
        "div",
        { class: "board-main" },
        h(
          "div",
          { class: "lanes" },
          ...COLUMNS.map(({ key, title }) => {
            const ofKind = model.columns[key].filter((b) => keptByKind(b, this.kinds));
            const all = ofKind.filter((b) => keptByFacets(b, this.facets, known));
            const facetHidden = hiddenByFacetsText(ofKind.length - all.length);
            // Counted before the stale filter: with tasks hidden, the ones it held back are hidden too.
            const kindHidden = hiddenByKindText((key === "in_progress" ? working : model.columns[key]).filter((b) => !keptByKind(b, this.kinds)));
            const { shown, hidden, count } = laneSummary(all, key === "done" ? DONE_SHOWN : Infinity);
            return this.helped(h(
              "section",
              { class: `lane lane-${key}`, "aria-label": title, "data-column": key },
              h("h3", {}, title, h("span", {}, count)),
              // What agents may claim doesn't change with what the lanes show.
              key === "backlog" ? this.claimable(model.columns.backlog, byId) : null,
              h(
                "div",
                { class: "lane-cards" },
                ...shown.map((b) => this.card(b, byId)),
                hidden > 0 ? h("p", { class: "more" }, `${hidden} more done`) : null,
                key === "in_progress" && this.staleHidden && this.kinds.tasks ? h("p", { class: "more" }, `${this.staleHidden} hidden by the filter`) : null,
                kindHidden ? h("p", { class: "more" }, kindHidden) : null,
                facetHidden ? h("p", { class: "more" }, facetHidden) : null,
                all.length === 0 && !kindHidden && !facetHidden && !(key === "in_progress" && this.staleHidden) ? h("p", { class: "lane-empty" }, "Nothing here") : null,
              ),
            ), `the ${title} lane`);
          }),
        ),
      ),
    );
    if (!this.presentation && known.length === 0) {
      nodes.push(h("p", { class: "board-hint" }, this.server || this.links.noAgents?.() ? "No tasks yet." : "No tasks. Ask the Concierge."));
    }
    if (this.presentation && this.error) nodes.push(this.errorState(this.error));
    if (this.menu) nodes.push(this.priorityMenu(this.menu));
    if (this.rankMenu) nodes.push(this.rankChoices(this.rankMenu, model.epics));
    if (this.detail) nodes.push(h("div", { class: "task-panel-shade", "aria-hidden": "true" }), this.drawer(this.detail.id, this.snapshot ? this.shared(this.detail.id) : this.detail.data));
    if (this.blocking) nodes.push(this.reasonPrompt(this.blocking));
    if (this.stopping) nodes.push(this.stopPrompt(this.stopping));
    if (this.note) {
      const n = this.note;
      const undo = n.undo ? h("button", { type: "button" }, icon(Undo2, 14), "Undo") : null;
      undo?.addEventListener("click", () => {
        this.note = null;
        n.undo!();
      });
      nodes.push(h("div", { class: "board-toast", role: "status" }, n.text, undo));
    }
    return nodes;
  }

  filterLabel(label: string | null) {
    this.returningTo = null;
    if (label === this.labelFilter) return;
    this.labelFilter = label;
    this.render();
    boardMoved();
  }

  /** Says which label the lanes are narrowed to, with the button that shows every task again. */
  private labelFilterBar(label: string): HTMLElement {
    const clear = h("button", { type: "button", class: "clear", title: "Show every task" }, icon(X, 13), "Clear");
    clear.addEventListener("click", () => this.filterLabel(null));
    return h("div", { class: "board-filter" }, "Showing tasks labelled", h("span", { class: "label-chip" }, label), clear);
  }

  /** When the task last moved, its newest comment counted. On a guest's board that is as the host
   *  sent it with the tasks; a host's Yoke from before it sent them gives none, so there is no age. */
  private moved(b: Bead): number | null {
    if (this.room) return this.sentComments.has(b.id) ? lastMoved(b, this.sentComments.get(b.id)) : null;
    return this.ageUnread(b) ? null : lastMoved(b, this.lastComments.get(b.id));
  }

  /** Take the comment times the host sent with the tasks. One it couldn't read keeps the time it had. */
  private keepSentComments(beads: Bead[]) {
    const had = this.sentComments;
    this.sentComments = new Map();
    for (const { id, last_comment } of beads) {
      const at = last_comment === false ? had.get(id) : last_comment;
      if (at !== undefined) this.sentComments.set(id, at);
    }
  }

  /** Whether the host sends comment times with the tasks: without them a guest's board can tell no age. */
  private roomTimes(): boolean {
    return (this.beads ?? []).some((b) => b.last_comment !== undefined);
  }

  /** In-progress cards and which of them the stale filter keeps now. */
  private staleKey(known: Bead[], now: number): string {
    if (this.staleFilter.key === "any" || this.readingAges()) return "";
    return known.filter((b) => b.status === "in_progress" && !isEpic(b)).map((b) => `${b.id}:${keptByStale(this.moved(b), now, this.staleFilter) ? 1 : 0}`).join(",");
  }

  /** Each "Last update" counts on in place; a task crossing the filter's line redraws the lanes. */
  private tickAges() {
    if (this.stopped) return;
    const now = Date.now();
    if (this.staleKey(this.beads ?? [], now) !== this.drawnStale) return this.render();
    for (const el of this.el.querySelectorAll<HTMLElement>(".card-ship")) this.shipReads.get(el)?.();
    for (const el of this.el.querySelectorAll<HTMLElement>(".card-age[data-moved]")) {
      const text = lastUpdateText(now - Number(el.dataset.moved));
      if (el.textContent !== text) el.textContent = text;
    }
    if (this.blockedOpen) rereadPrPills(this.blockedOpen.dialog.el);
    for (const el of this.el.querySelectorAll<HTMLElement>(".task-blocked-for")) {
      const text = blockedFor(this.project.id, el.dataset.task!, now);
      if (text && el.textContent !== text) el.textContent = text;
    }
  }

  /** No comment times have been read yet for this board, so no age can be told. */
  private readingAges(): boolean {
    return !this.room && this.lastCommentsVersion === undefined;
  }

  /** An in-progress task whose comments were never read: `updated_at` alone could be too old. */
  private ageUnread(b: Bead): boolean {
    return b.status === "in_progress" && !isEpic(b) && !this.agesRead.has(b.id);
  }

  /** The last read got no task's comments, and some card has no age for want of them. */
  private agesFailed(): boolean {
    return this.commentsFailed && (this.beads ?? []).some((b) => this.ageUnread(b));
  }

  /** The list changed since its comment times were read; a list without a version always has. */
  private commentsStale(): boolean {
    const version = this.listed?.version ?? null;
    return version === null || version !== this.lastCommentsVersion;
  }

  /** The list changed since its blocked tasks' comments were read; one without a version always has. */
  private blockedStale(): boolean {
    const version = this.listed?.version ?? null;
    return version === null || version !== this.blockedVersion;
  }

  /** The blocked tasks' comments, once per list version and one read at a time; bd reads a task's
   *  again only when its comment count moved. A failed read waits for the next poll. */
  private async readBlockedComments() {
    if (this.readingBlocked) {
      this.blockedOwed = true;
      return;
    }
    const version = this.listed?.version ?? null;
    const byId = new Map((this.beads ?? []).map((b) => [b.id, b]));
    const ids = (this.beads ?? []).filter((b) => b.issue_type !== "epic" && columnOf(b, byId) === "blocked").map((b) => b.id);
    this.readingBlocked = true;
    const gen = this.generation;
    const got = ids.length
      ? await this.call<Record<string, BeadDetail["comments"] | null> | null>("bead_blocked_comments", { id: this.project.id, beads: ids }).catch(() => null)
      : {};
    this.readingBlocked = false;
    const owed = this.blockedOwed;
    this.blockedOwed = false;
    if (this.stopped || gen !== this.generation) return;
    if (got) {
      // A task whose read failed answers null; the next poll asks again.
      if (!Object.values(got).includes(null)) this.blockedVersion = version;
      const open = this.detail?.id;
      const before = open ? this.blockedComments.get(open) : undefined;
      // A task whose read failed answers null and is skipped: what was read of it before stands
      // until it leaves the blocked tasks.
      const asked = new Set(ids);
      for (const id of [...this.blockedComments.keys()]) if (!asked.has(id)) this.blockedComments.delete(id);
      for (const [id, comments] of Object.entries(got)) if (Array.isArray(comments)) this.blockedComments.set(id, comments);
      if (open && JSON.stringify(before) !== JSON.stringify(this.blockedComments.get(open))) this.render();
    }
    if (owed && got && this.blockedStale()) void this.readBlockedComments();
  }

  /** A panel opened with no copy of the task: its comments alone, so its Unblock note shows before
   *  bd's read of the whole task answers. A failure leaves that read to tell. */
  private async readPanelComments(id: string) {
    const gen = this.generation;
    const comments = await this.call<BeadDetail["comments"]>("bead_comments", { id: this.project.id, bead: id }).catch(() => null);
    if (this.stopped || gen !== this.generation || !Array.isArray(comments) || this.detail?.id !== id) return;
    // The whole read answered first: it is newer.
    if (this.detail.data && !("kind" in this.detail.data)) return;
    this.panelComments.set(id, comments);
    this.render();
  }

  /** Comments known for a task whose whole read hasn't answered: the longer of the two early reads. */
  private earlyComments(id: string): BeadDetail["comments"] | undefined {
    const panel = this.panelComments.get(id);
    const blocked = this.blockedComments.get(id);
    if (!panel) return blocked;
    if (!blocked) return panel;
    return panel.length > blocked.length ? panel : blocked;
  }

  /** Newest comment times for the in-progress tasks: a comment is movement too. Read once per
   *  list version (a new comment changes bd's list through its count), one read at a time. A task
   *  whose read failed answers null: it keeps the time it had, and the next poll asks again. */
  private async readLastComments() {
    if (this.readingComments) {
      this.commentsOwed = true;
      return;
    }
    const version = this.listed?.version ?? null;
    const ids = (this.beads ?? []).filter((b) => b.status === "in_progress" && b.issue_type !== "epic").map((b) => b.id);
    this.readingComments = true;
    const gen = this.generation;
    const got = ids.length ? await this.call<Record<string, string | null> | null>("bead_activity", { id: this.project.id, beads: ids }).catch(() => null) : {};
    this.readingComments = false;
    // A poll that asked meanwhile is answered now; a failed read waits for the next poll.
    const owed = this.commentsOwed;
    this.commentsOwed = false;
    if (this.stopped || gen !== this.generation) return;
    const unread = got ? ids.filter((id) => got[id] === null) : [];
    const said = this.agesFailed();
    // A task with no comments, or none with a time, isn't in the answer, so it doesn't count.
    this.commentsFailed = !got || (unread.length > 0 && Object.values(got).every((at) => at === null));
    if (!got) {
      if (said !== this.agesFailed()) this.render();
    } else {
      const first = this.readingAges();
      this.lastCommentsVersion = unread.length ? null : version;
      const next = new Map(Object.entries(got).filter((e): e is [string, string] => typeof e[1] === "string"));
      for (const id of unread) {
        const had = this.lastComments.get(id);
        if (had) next.set(id, had);
      }
      const read = new Set(ids.filter((id) => got[id] !== null || this.agesRead.has(id)));
      const same = next.size === this.lastComments.size && [...next].every(([k, v]) => this.lastComments.get(k) === v) && [...read].every((id) => this.agesRead.has(id));
      this.lastComments = next;
      this.agesRead = read;
      if (!same || first || said !== this.agesFailed()) this.render();
    }
    if (owed && got && !unread.length && this.commentsStale()) void this.readLastComments();
  }

  /** How far a done task has shipped, from the pull requests its close reason names: nothing for
   *  plain Done. Hidden until GitHub answers, and asked again as the ages tick, since a stage moves
   *  on (Merged to In production) without the task list changing. */
  private shipping(b: Bead): HTMLElement | null {
    if (!shippedIn(b.close_reason).length) return null;
    const el = h("p", { class: "card-ship" });
    const show = (s: Shipping | null) => {
      // Unchanged on a tick: left alone, so its tooltip and any selection stay.
      if (s ? !el.hidden && el.dataset.stage === s.key && el.title === s.title : el.hidden) return;
      el.hidden = !s;
      if (!s) return void el.replaceChildren();
      el.dataset.stage = s.key;
      el.title = s.title;
      el.replaceChildren(icon(s.key === "pr_open" ? GitPullRequest : s.key === "merged" ? GitMerge : Rocket, 12), s.words);
    };
    const read = () => {
      const { now, next } = taskShipping(this.call, this.project.id, b.close_reason);
      show(now);
      void next?.then((s) => { if (s) show(s); });
    };
    this.shipReads.set(el, read);
    read();
    return el;
  }

  /** The bottom line of an in-progress card: how long since the task last moved. */
  private age(b: Bead): HTMLElement | null {
    const moved = this.readingAges() ? null : this.moved(b);
    if (moved === null) return null;
    const el = h("p", { class: "card-age", "data-moved": String(moved) }, lastUpdateText(Date.now() - moved));
    el.title = new Date(moved).toLocaleString();
    return el;
  }

  /** Where a change to one filter saves itself; a failed save still holds for this board. */
  private save(key: string, value: unknown) {
    try {
      localStorage.setItem(key + this.project.id, JSON.stringify(value));
    } catch {
      // Not saved: it still holds for this board.
    }
  }

  /** The board's filters, beside the Board tab: Show, Size, Priority, Risk and Not updated in,
   *  each a button whose menu picks it. None is open until pressed. */
  private drawFilters() {
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && this.filtersEl.contains(active);
    const focusKey = inside ? active.dataset.filterKey : undefined;
    // A poll redraws the filters too: what is half typed in the custom amount stays, with the focus.
    const typing = inside && active instanceof HTMLInputElement && active.name ? { name: active.name, value: active.value } : null;
    const caret = typing && active instanceof HTMLInputElement && active.type === "text" ? [active.selectionStart, active.selectionEnd] as const : null;
    this.filtersEl.replaceChildren(...(this.presentation ? [] : [...this.filterButtons(), ...(this.addable ? [this.addButtons()] : [])]));
    // The app's own redraw then moves this row, which blurs the control just focused: its key lets keepingFocus find it.
    for (const el of this.filtersEl.querySelectorAll<HTMLElement>("[data-filter-key]")) focusKeyed(el, `board-${el.dataset.filterKey}`);
    if (typing) {
      const again = this.filtersEl.querySelector<HTMLInputElement>(`input[name="${typing.name}"]`);
      if (again) {
        again.value = typing.value;
        again.focus({ preventScroll: true });
        if (caret) again.setSelectionRange(...caret);
      }
    } else if (focusKey) this.filtersEl.querySelector<HTMLElement>(`[data-filter-key="${focusKey}"]`)?.focus({ preventScroll: true });
  }

  private openFilter(name: string | null, focus?: string) {
    this.filterOpen = name;
    this.drawFilters();
    if (focus) this.filtersEl.querySelector<HTMLElement>(`[data-filter-key="${focus}"]`)?.focus({ preventScroll: true });
  }

  /** One filter: its button, the × that takes a chosen value off, and its menu while open. */
  private filterMenu(name: string, label: string, shown: Node | string | null, items: HTMLElement[], clear?: () => void): HTMLElement {
    const open = this.filterOpen === name;
    const b = h("button", {
      type: "button", class: "filter-btn", name: `filter-${name}`, "data-filter-key": `filter-${name}`,
      "aria-expanded": String(open), ...(shown !== null ? { "data-chosen": "" } : {}),
    }, label, shown !== null ? h("span", { class: "filter-sep", "aria-hidden": "true" }, ":") : null, shown, icon(ChevronDown, 12));
    b.addEventListener("click", () => this.openFilter(open ? null : name, open ? undefined : items[0]?.dataset.filterKey));
    const x = clear ? h("button", { type: "button", class: "facet-clear", "data-filter-key": `clear-${name}`, "aria-label": `Remove the ${label.toLowerCase()} filter`, title: `Remove the ${label.toLowerCase()} filter` }, icon(X, 12)) : null;
    x?.addEventListener("click", () => {
      this.filterOpen = null;
      clear!();
      this.filtersEl.querySelector<HTMLElement>(`[name="filter-${name}"]`)?.focus({ preventScroll: true });
    });
    const menu = open ? h("div", { class: "board-filter-menu", role: "group", "aria-label": label }, ...items) : null;
    return h("span", { class: "filter-menu-wrap", "data-filter": name }, b, x, menu);
  }

  /** A menu entry: a choice (radio) closes the menu once picked; a box (checkbox) keeps it open. */
  private filterItem(menu: string, value: string, text: Node | string, checked: boolean, pick: () => void, kind: "radio" | "checkbox" = "radio", disabled = false): HTMLElement {
    const i = h("button", {
      type: "button", class: "filter-item", "aria-pressed": String(checked), "data-value": value, "data-filter-key": `${menu}:${value}`, ...(disabled ? { disabled: "" } : {}),
    }, h("span", { class: "filter-check", "aria-hidden": "true" }, checked ? icon(Check, 13) : null), text);
    i.addEventListener("click", () => {
      if (kind === "radio") this.filterOpen = null;
      pick();
      this.filtersEl.querySelector<HTMLElement>(kind === "radio" ? `[name="filter-${menu}"]` : `[data-filter-key="${menu}:${value}"]`)?.focus({ preventScroll: true });
    });
    return i;
  }

  private filterButtons(): HTMLElement[] {
    const kinds = this.kinds;
    const setKind = (kind: BoardKind) => {
      this.kinds = toggleBoardKind(this.kinds, kind);
      this.save(KINDS_KEY, this.kinds);
      this.render();
    };
    // The one left ticked can't be unticked, so a lane always has something to show.
    const kindItem = (kind: BoardKind, text: string) => this.filterItem("show", kind, text, kinds[kind], () => setKind(kind), "checkbox", kinds[kind] && !(kind === "epics" ? kinds.tasks : kinds.epics));
    const show = this.filterMenu("show", "Show", kinds.epics && kinds.tasks ? null : kinds.epics ? "Epics" : "Tasks", [kindItem("epics", "Epics"), kindItem("tasks", "Tasks")]);

    const f = this.facets;
    const setFacets = (next: BoardFacets) => {
      this.facets = next;
      this.save(FACETS_KEY, next);
      this.render();
    };
    const facet = <K extends keyof BoardFacets>(name: K, label: string, options: [BoardFacets[K], Node | string][], shown: Node | string | null) =>
      this.filterMenu(name, label, shown, [
        this.filterItem(name, "", "Any", f[name] === null, () => setFacets({ ...f, [name]: null })),
        ...options.map(([value, text]) => this.filterItem(name, String(value), text, f[name] === value, () => setFacets({ ...f, [name]: value }))),
      ], f[name] === null ? undefined : () => setFacets({ ...f, [name]: null }));
    const risk = f.risk ? RISK_LEVELS.find((l) => l.code === f.risk) : null;
    const nodes: HTMLElement[] = [
      show,
      facet("size", "Size", SIZE_CODES.map((c) => [c, c]), f.size),
      facet("priority", "Priority", PRIORITY_VALUES.map((p) => [p, priorityLabel(p) ?? `P${p}`]), f.priority !== null ? `P${f.priority}` : null),
      facet("risk", "Risk", RISK_LEVELS.map((l) => [l.code, l.name]), risk ? this.riskChip(risk) : null),
    ];
    if (!this.room || this.roomTimes()) nodes.push(this.staleMenu());
    if (anyFacet(f)) {
      const clear = h("button", { type: "button", class: "clear", "data-filter-key": "clear-all", title: "Show every size, priority and risk" }, icon(X, 13), "Clear");
      clear.addEventListener("click", () => {
        setFacets({ ...NO_FACETS });
        this.filtersEl.querySelector<HTMLElement>('[name="filter-size"]')?.focus({ preventScroll: true });
      });
      nodes.push(clear);
    }
    if (this.readingAges() || this.agesFailed()) nodes.push(h("span", { class: "board-stale-reading", role: "status" }, this.commentsFailed ? "Couldn't read last updates. Trying again…" : "Reading last updates…"));
    return nodes;
  }

  /** + Epic and + Task, at the end of the filter row, each with its form while open. */
  private addButtons(): HTMLElement {
    return h("span", { class: "board-add" }, ...(["epic", "task"] as const).map((kind) => {
      const name = `new-${kind}`;
      const open = this.filterOpen === name;
      const b = h("button", { type: "button", class: "add-item", "data-filter-key": `filter-${name}`, "aria-expanded": String(open), "aria-label": `New ${kind}` }, icon(Plus, 13), kind === "epic" ? "Epic" : "Task");
      b.addEventListener("click", () => this.openFilter(open ? null : name, open ? undefined : `${name}-title`));
      const form = open ? newItemForm(kind, this.adding[kind], {
        add: () => void this.create(kind),
        cancel: () => {
          this.adding[kind] = newItem();
          this.openFilter(null, `filter-${name}`);
        },
      }) : null;
      return h("span", { class: "add-item-wrap" }, b, form);
    }));
  }

  /** "Not updated in": narrows In progress to tasks that haven't moved for the chosen time. */
  private staleMenu(): HTMLElement {
    const f = this.staleFilter;
    const set = (next: StaleFilter) => {
      this.staleFilter = next;
      this.save(STALE_KEY, next);
      this.render();
    };
    const items = STALE_CHOICES.map((c) => this.filterItem("stale", c.key, c.label, f.key === c.key, () => {
      if (c.key === "custom") this.filterOpen = "stale";
      set(c.key === "custom" ? { key: c.key, amount: f.amount ?? 2, unit: f.unit ?? "hours" } : { key: c.key });
    }));
    if (f.key === "custom") {
      const amount = h("input", { type: "number", name: "stale-amount", "data-filter-key": "stale-amount", min: "1", step: "1", value: String(f.amount ?? 1), "aria-label": "How many" });
      const unit = h("select", { name: "stale-unit", "data-filter-key": "stale-unit", "aria-label": "Unit" }, ...STALE_UNITS.map((u) => h("option", { value: u.key }, u.key)));
      unit.value = f.unit ?? "hours";
      const apply = () => {
        const n = Number(amount.value);
        // Not a whole number from 1 up isn't a time: the last one stands, and the fields say it again.
        if (!(Number.isInteger(n) && n >= 1)) {
          amount.value = String(f.amount ?? 1);
          unit.value = f.unit ?? "hours";
          return;
        }
        set({ key: "custom", amount: n, unit: unit.value as StaleUnit });
      };
      amount.addEventListener("change", apply);
      unit.addEventListener("change", apply);
      items.push(h("span", { class: "filter-custom", role: "none" }, amount, unit));
    }
    const chosen = f.key === "any" ? null : f.key === "custom" ? `${f.amount ?? 1} ${f.unit ?? "hours"}` : STALE_CHOICES.find((c) => c.key === f.key)?.label ?? null;
    return this.filterMenu("stale", "Not updated in", chosen, items, f.key === "any" ? undefined : () => set({ key: "any" }));
  }

  /** Why a card dropped on Blocked is blocked; the reason is optional. */
  private reasonPrompt(b: Bead): HTMLElement {
    const reason = h("input", { name: "reason", placeholder: "Why is it blocked? (optional)", "aria-label": "Reason" });
    const go = (block: boolean) => {
      this.blocking = null;
      if (block) void this.move(b, "blocked", reason.value);
      else this.render();
    };
    const form = h("form", { class: "board-prompt" }, h("p", {}, `Move ${b.id} to Blocked`), reason, h("button", { type: "submit" }, "Block"));
    const cancel = h("button", { type: "button" }, "Cancel");
    cancel.addEventListener("click", () => go(false));
    form.append(cancel);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      go(true);
    });
    form.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      go(false);
    });
    queueMicrotask(() => reason.isConnected && document.activeElement !== reason && reason.focus());
    return form;
  }

  /** "#N" in the epic's corner; on the host's board it opens the menu that changes it. */
  private rankBadge(epic: Bead, n: number): HTMLElement {
    const badge = h("span", { class: "rank" }, `#${n}`);
    if (this.room) return badge;
    badge.setAttribute("role", "button");
    badge.setAttribute("tabindex", "0");
    badge.setAttribute("aria-haspopup", "menu");
    focusKeyed(badge, `rank:${epic.id}`);
    badge.setAttribute("aria-label", `Rank ${n}, change it`);
    badge.title = "Change rank";
    const open = (ev: Event) => {
      ev.stopPropagation();
      ev.preventDefault();
      const r = badge.getBoundingClientRect();
      const box = this.el.getBoundingClientRect();
      this.menu = null;
      // Opens below the badge, or above it when the board has no room left below.
      const tall = Math.min(RANK_MENU_MAX, this.epicOrder().length * RANK_ROW + 8);
      const top = r.bottom - box.top + tall + 16 > box.height ? Math.max(0, r.top - box.top - tall - 4) : r.bottom - box.top + 4;
      this.rankMenu = this.rankMenu?.id === epic.id ? null : { id: epic.id, top, left: r.right - box.left - 150 };
      this.render();
      this.el.querySelector<HTMLElement>(".rank-menu [aria-checked=true]")?.focus();
    };
    badge.addEventListener("click", open);
    badge.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    badge.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") open(ev);
    });
    return badge;
  }

  /** #1…#N, each with the epic that holds it now; picking one moves the epic there. */
  private rankChoices(at: { id: string; top: number; left: number }, epics: EpicSummary[]): HTMLElement {
    const byId = new Map(epics.map((e) => [e.epic.id, e]));
    const order = this.epicOrder().flatMap((id) => byId.get(id) ?? []);
    return h(
      "div",
      { class: "rank-menu", role: "menu", "aria-label": "Rank", style: `top: ${at.top}px; left: ${Math.max(0, at.left)}px` },
      ...order.map((e, i) => {
        const item = h(
          "button",
          { type: "button", role: "menuitemradio", "aria-checked": String(e.epic.id === at.id) },
          h("b", {}, `#${i + 1}`),
          h("span", {}, e.epic.id === at.id ? "" : e.epic.title),
        );
        focusKeyed(item, `rank-menu:${i}`, `rank:${at.id}`);
        item.addEventListener("click", () => {
          this.rankMenu = null;
          void this.rerank(at.id, i);
        });
        return item;
      }),
    );
  }

  /** Open epics in rank order (the lanes show those holding a P0 above the rest). */
  private epicOrder(): string[] {
    return epicRankOrder(this.beads ?? []);
  }

  /** Move epic `id` to place `to` (0 is the top) and store every rank that changes. */
  async rerank(id: string, to: number) {
    const order = this.epicOrder();
    const next = moveTo(order, id, to);
    const before = new Map((this.beads ?? []).filter((b) => order.includes(b.id)).map((b) => [b.id, b.rank ?? null]));
    const writes = rankWrites(next, before);
    if (!writes.length) return this.render();
    const title = this.beads?.find((b) => b.id === id)?.title || id;
    if (!(await this.writeRanks(writes))) return;
    used("task_moved");
    this.toast(`Moved “${title}” to #${next.indexOf(id) + 1}.`, () => void this.undoRerank(writes, before));
  }

  /** Undo of a reorder: each epic still at the rank the move gave it goes back to the one it had. */
  private async undoRerank(writes: RankWrite[], before: Map<string, number | null>) {
    this.render();
    // A later move changes ranks too: read once it is stored, and again if one was made meanwhile.
    let seen: Promise<unknown>, byId: Map<string, Bead> | null;
    do {
      await (seen = this.rankQueue);
      byId = await this.fresh();
    } while (seen !== this.rankQueue);
    if (!byId) return this.toast("Couldn't read the board, so the epics' order was left as it is.");
    const back = writes.filter((w) => byId.get(w.id)?.rank === w.rank);
    if (back.length) {
      if (!(await this.writeRanks(undoRankWrites(back, before)))) return;
      used("task_moved");
    }
    const left = writes.length - back.length;
    if (!left) return;
    const put = back.length ? `Put back the rank of ${back.length} ${back.length === 1 ? "epic" : "epics"}.` : "Put back no ranks.";
    this.toast(`${put} ${left} changed since the move and ${left === 1 ? "was" : "were"} left as ${left === 1 ? "it is" : "they are"}.`);
  }

  /** Show `writes` at once, then store them one by one after any earlier batch, so two quick
   *  moves land in order. A batch that fails partway puts back what it wrote (the failed write
   *  too: it may have landed), and batches queued behind it are dropped, since they assumed it
   *  landed. One nobody can tell was stored ends its batch the same way, with nothing put back:
   *  that would undo a change that may have been made. Once none is left, the board reads what
   *  bd has. */
  private writeRanks(writes: RankWrite[]): Promise<boolean> {
    const before = new Map((this.beads ?? []).map((b) => [b.id, b.rank ?? null]));
    for (const w of writes) this.pendingRanks.set(w.id, w.rank);
    this.beads = this.beads?.map((b) => this.withPending(b));
    this.render();
    this.rankBatches += 1;
    const unsaid = writes.length > 1 ? ", so the new order may be only partly saved" : "";
    const run = async () => {
      if (this.rankFailed) return false;
      const tried: RankWrite[] = [];
      try {
        for (const w of writes) {
          tried.push(w);
          const { by, unsure } = await this.attempt(w.id, { kind: "rank", rank: w.rank }, unsaid);
          if (by !== null) continue;
          this.rankFailed = true;
          if (unsure) return false;
          for (const u of undoRankWrites(tried, before).reverse()) await this.write(u.id, { kind: "rank", rank: u.rank });
          return false;
        }
        return true;
      } catch {
        this.rankFailed = true;
        return false;
      }
    };
    const result = this.rankQueue.then(run);
    this.rankQueue = result.finally(() => {
      this.rankBatches -= 1;
      if (this.rankBatches > 0) return;
      this.rankFailed = false;
      this.pendingRanks.clear();
      this.reread();
    });
    return result;
  }

  /** The tasks by id, made once per list (`beads` is replaced, never changed in place): every run
   *  of text drawn looks them up, and `beadReferences` keeps its aliases per set of ids. */
  private known(): { byId: Map<string, Bead>; ids: ReadonlySet<string> } {
    const beads = this.beads ?? NO_BEADS;
    let known = knownIn.get(beads);
    if (!known) {
      const byId = new Map(beads.map((b) => [b.id, b]));
      knownIn.set(beads, (known = { byId, ids: new Set(byId.keys()) }));
    }
    return known;
  }

  /** Reference controls stop at their own action, even inside a clickable card. `prs`: the text around
   *  this run speaks of pull requests. `agent`: an agent wrote it, as `markdown` in markdownView.ts takes it. */
  private references(text: string, prs = false, agent = false): (HTMLElement | Text | string)[] {
    const { byId, ids } = this.known();
    const decorate = (plain: string) => memoryReferences(plain, this.links.memory, (part) => taskTextRuns(part, ids).map((run) => {
      if (run.kind === "text") return run.text;
      if (run.kind === "code") return codeChip(run.text);
      if (run.kind === "pr") {
        const ref = prReferences(run.url).find(r => r.kind === "pr");
        return ref?.kind === "pr" ? prPill({ ...ref, text: run.text }, this.project.id, this.call) : run.text;
      }
      const pill = this.identityPill(byId.get(run.text)!, byId);
      pill.classList.add("task-reference");
      return pill;
    }), this.project.id);
    return codeRuns(text, (plain) => agent ? prText(plain, this.project.id, decorate, this.call, prs, true) : prText(plain, this.project.id, decorate, this.call, prs));
  }

  /** One task's card. `refresh()` draws the lanes again only when its `changed` check sees a
   *  difference, so a line here that reads anything but the task list (GitHub, the clock) goes
   *  stale on a quiet project: re-read it in `tickAges`, as `.card-age` and `.card-ship` do, or
   *  add its key to `changed`, as `deferredKey` does. */
  private card(b: Bead, byId: Map<string, Bead>): HTMLElement {
    if (isEpic(b)) return this.laneEpicCard(b, byId);
    const column = columnOf(b, byId);
    const blocked = column === "blocked";
    const epic = b.parent ? byId.get(b.parent) : undefined;
    const el = h(
      "article",
      {
        class: "card",
        "data-bead": b.id,
        "data-bead-id": b.id,
        "data-status": column,
        // A guest can't move cards: a press on one is drag-to-ask.
        ...(this.fixed ? {} : { "data-drag": "" }),
        [CONTEXT_ATTR]: JSON.stringify(beadContext(b, COLUMNS.find((c) => c.key === column)?.title ?? column, epic?.title ?? b.parent ?? null)),
      },
      h(
        "div",
        { class: "s" },
        this.identityPill(b, byId, { priorityControl: this.pill(b) }),
        this.riskPill(b),
        ...this.assignee(b),
      ),
      blocked ? this.why(b, byId) : null,
      h("button", { type: "button", class: "t" }, b.title || b.id),
      this.leaseMark(b),
      column === "in_progress" ? this.age(b) : null,
      column === "done" && !this.room ? this.shipping(b) : null,
      // A task marked blocked by label is still in the claim command's line, but its card says Blocked.
      column === "backlog" ? this.place(b) : null,
    );
    el.addEventListener("click", () => this.open(b.id));
    el.addEventListener("pointerdown", (e) => this.press(e, b, el));
    return el;
  }

  /** An epic in the lane its tasks put it in: a stack of cards with its #N and its tasks' mini
   *  board. It drags only between Backlog and In progress (epicDrop); the #N opens the rank menu. */
  private laneEpicCard(b: Bead, byId: Map<string, Bead>): HTMLElement {
    const s = summarizeEpic(b, this.beads ?? [], byId);
    const column = statusColumn(b, this.beads ?? [], byId);
    const rank = this.ranks.indexOf(b.id);
    const el = h(
      "article",
      {
        class: "card epic-card",
        "data-bead": b.id,
        "data-bead-id": b.id,
        "data-epic": b.id,
        "data-status": column,
        ...(this.room ? {} : { "data-drag": "" }),
        [CONTEXT_ATTR]: JSON.stringify(epicContext(b, this.drawnLeftOut ? null : s)),
      },
      rank >= 0 ? this.rankBadge(b, rank + 1) : null,
      h("p", { class: "epic-kind" }, "EPIC"),
      h("div", { class: "s" }, this.identityPill(b, byId, { priorityControl: this.pill(b) }), this.riskPill(b)),
      // Its line counts held tasks; a hold on the epic itself is said as a task card says it.
      columnOf(b, byId) === "blocked" ? this.why(b, byId) : null,
      h("button", { type: "button", class: "t" }, b.title || b.id),
      this.leaseMark(b),
      epicBoard(s.strip, (id) => void this.open(id)),
      h("div", { class: "epic-foot" },
        this.drawnLeftOut ? h("p", { class: "line" }, NOT_ALL_SHOWN) : h("p", { class: "line" }, s.line, h("span", { class: "n" }, ` · ${s.done}/${s.total}`)),
        h("span", { class: "epic-status", style: `--dot: ${beadMark(b, this.beads ?? [], byId).color}` }, h("i", { "aria-hidden": "true" }), columnTitle(column))),
    );
    el.addEventListener("click", () => this.open(b.id));
    el.addEventListener("pointerdown", (e) => this.press(e, b, el));
    return el;
  }

  /** An epic card dropped on a lane: forward asks for its work to start, back asks before stopping it. */
  private async dropEpic(epic: Bead, to: Column) {
    const all = this.beads ?? [];
    const drop = epicDrop(epic, to, all, new Map(all.map((x) => [x.id, x])));
    if (drop.kind === "none") return;
    if (drop.kind === "refuse") {
      this.toast(`Can't move ${this.label(epic)} to ${columnTitle(to)}: ${drop.why}.`);
      return;
    }
    if (drop.kind === "stop") {
      this.stopping = { epic, tasks: drop.tasks, after: drop.after };
      this.render();
      return;
    }
    if (drop.kind === "withdraw") return void (await this.withdrawStart(epic.id));
    // Its own status records the start; the lane still follows its tasks (epicColumn).
    const actor = await this.write(epic.id, { kind: "status", status: DROP_STATUS.in_progress }, UNTOLD);
    if (actor === null) return;
    used("task_moved");
    await this.write(epic.id, { kind: "comment", text: moveComment("in_progress", actor) });
    const told = await this.tell(epicStartTicket(epic, drop.tasks));
    const undo = () => void this.withdrawStart(epic.id);
    this.toast(told ? `Asked the Concierge to start ${this.label(epic)}. It shows In progress once one of its tasks starts.` : `Marked ${this.label(epic)} started, but ${this.links.noAgents?.() ? "this project has no agents of its own to work on it" : "couldn't tell the Concierge"}.`, undo);
    await this.reread();
  }

  /** Puts a started epic back in Backlog, only while none of its tasks has started: read again first. */
  private async withdrawStart(id: string) {
    const byId = await this.fresh();
    if (!byId) return this.toast(`Couldn't read the board, so ${this.label(id)} was left as it is.`);
    const epic = byId.get(id);
    if (!epic || epicDrop(epic, "backlog", [...byId.values()], byId).kind !== "withdraw") {
      return this.toast(`${this.label(id)} was left as it is: its work has started, or it changed meanwhile.`);
    }
    const actor = await this.write(epic.id, { kind: "status", status: DROP_STATUS.backlog }, UNTOLD);
    if (actor === null) return;
    used("task_moved");
    await this.write(epic.id, { kind: "comment", text: moveComment("backlog", actor, "not started yet") });
    const told = await this.tell(epicWithdrawTicket(epic));
    this.toast(`Moved ${this.label(epic)} back to Backlog.${this.untold(told)}`);
    await this.reread();
  }

  /** The tasks as bd has them now, read past the poll's cache (this window's unsaved edits left out);
   *  null when the board is stopped or the read failed. The board is redrawn from bd as well. */
  private async fresh(): Promise<Map<string, Bead> | null> {
    if (this.stopped) return null;
    try {
      const { beads } = readBeadsAnswer(await this.call<BeadsAnswer>("beads_list", { id: this.project.id, known: "" }), null);
      void this.reread();
      return new Map(beads!.map((b) => [b.id, b]));
    } catch {
      return null;
    }
  }

  /** Each task still under way goes back to Backlog, the epic says so, and the Concierge tells their agents.
   *  The board is read again first: a task that finished or changed hands while the question was open
   *  isn't stopped, and a changed list is asked about again. */
  private async stopEpic(asked: Bead, listed: Bead[]) {
    const byId = await this.fresh();
    if (!byId) return this.toast(`Couldn't read the board, so nothing on ${this.label(asked)} was stopped. Try again.`);
    const epic = byId.get(asked.id);
    const now = epic ? epicDrop(epic, "backlog", [...byId.values()], byId) : null;
    if (!epic || now?.kind !== "stop") {
      this.toast(`Nothing to stop on ${this.label(asked)} now: ${now?.kind === "refuse" ? now.why : "it changed while you were asked"}.`);
      return;
    }
    if (!sameTasks(listed, now.tasks) || now.tasks.some((t) => t.assignee !== listed.find((l) => l.id === t.id)?.assignee)) {
      this.stopping = { epic, tasks: now.tasks, after: now.after };
      this.toast("The tasks under way changed. Check the list again.");
      return;
    }
    const stopped: Bead[] = [];
    let actor: string | null = null;
    let unsure = 0;
    for (const t of now.tasks) {
      const { by, unsure: maybe } = await this.attempt(t.id, { kind: "status", status: DROP_STATUS.backlog }, UNTOLD);
      if (maybe) unsure++;
      if (by === null) continue;
      actor = by;
      stopped.push(t);
      await this.write(t.id, { kind: "comment", text: moveComment("backlog", by, `work on ${this.label(epic)} stopped`) });
    }
    const doubt = unsure ? ` Yoke can't tell whether ${unsure} moved${UNTOLD}.` : "";
    const missed = now.tasks.length - stopped.length - unsure;
    const missing = missed ? ` ${missed} couldn't be moved.` : "";
    if (!stopped.length) {
      if (unsure) this.toast(`Stopped nothing on ${this.label(epic)} for certain.${missing}${doubt}`);
      return void (await this.reread());
    }
    used("task_moved");
    const wasStarted = epic.status === "in_progress";
    if (wasStarted) await this.write(epic.id, { kind: "status", status: DROP_STATUS.backlog });
    await this.write(epic.id, { kind: "comment", text: moveComment("backlog", actor!, `stopped ${stopped.map((t) => this.label(t)).join(", ")}`) });
    const told = await this.tell(epicStopTicket(epic, stopped));
    const undo = () => void this.restartEpic(epic, stopped, wasStarted);
    this.toast(`Stopped ${stopped.length} ${stopped.length === 1 ? "task" : "tasks"} on ${this.label(epic)}.${missing}${doubt}${this.untold(told)}`, undo);
    await this.reread();
  }

  /** Undo of a stop: each stopped task still in Backlog with the same holder goes back to In progress. */
  private async restartEpic(epic: Bead, stopped: Bead[], wasStarted: boolean) {
    const byId = await this.fresh();
    if (!byId) return this.toast(`Couldn't read the board, so nothing on ${this.label(epic)} was restarted.`);
    const back: Bead[] = [];
    let unsure = 0;
    for (const t of stopped) {
      const cur = byId.get(t.id);
      if (!cur || cur.status !== "open" || cur.assignee !== t.assignee) continue;
      const { by, unsure: maybe } = await this.attempt(t.id, { kind: "status", status: DROP_STATUS.in_progress }, UNTOLD);
      if (maybe) unsure++;
      if (by === null) continue;
      back.push(t);
      await this.write(t.id, { kind: "comment", text: moveComment("in_progress", by, "the stop was undone") });
    }
    if (back.length && wasStarted && byId.get(epic.id)?.status === "open") await this.write(epic.id, { kind: "status", status: DROP_STATUS.in_progress });
    if (back.length) used("task_moved");
    const told = back.length ? await this.tell(`Undid the stop on ${epic.id}: ${back.map((t) => t.id).join(", ")} ${back.length === 1 ? "is" : "are"} In progress again. Have their agents resume.`) : true;
    const left = stopped.length - back.length - unsure;
    const doubt = unsure ? ` Yoke can't tell whether ${unsure} moved${UNTOLD}.` : "";
    this.toast(`${back.length ? `Restarted ${back.length} ${back.length === 1 ? "task" : "tasks"} on ${this.label(epic)}.` : `Restarted nothing on ${this.label(epic)}${unsure ? " for certain" : ""}.`}${left ? ` ${left} changed since the stop and ${left === 1 ? "was" : "were"} left as ${left === 1 ? "it is" : "they are"}.` : ""}${doubt}${this.untold(told)}`);
    await this.reread();
  }

  /** Asks before an epic's work stops, naming each task it stops. */
  private stopPrompt(s: { epic: Bead; tasks: Bead[]; after: Column }): HTMLElement {
    const go = (stop: boolean) => {
      this.stopping = null;
      if (stop) void this.stopEpic(s.epic, s.tasks);
      else this.render();
    };
    const yes = h("button", { type: "submit" }, "Stop work");
    const no = h("button", { type: "button" }, "Cancel");
    const form = h("form", { class: "board-prompt", role: "alertdialog", "aria-label": `Stop work on ${this.label(s.epic)}` }, h("p", {}, epicStopQuestion(s.epic, s.tasks, s.after, this.links.noAgents?.())), yes, no);
    no.addEventListener("click", () => go(false));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      go(true);
    });
    form.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      go(false);
    });
    queueMicrotask(() => no.isConnected && no.focus());
    return form;
  }

  /** Why a card is held: red when its person must act, ink with an amber mark for a wait. */
  private why(b: Bead, byId: Map<string, Bead>): HTMLElement {
    return h("p", { class: needsYou(b) ? "why needs-you" : "why" }, ...this.references(blockedWhy(b, byId)));
  }

  private riskPill(b: Bead): HTMLElement | null {
    const risk = riskOf(b, this.beads ?? []);
    return risk ? this.riskChip(risk, isEpic(b)) : null;
  }

  /** A risk level as the same pill on a card, in the task panel and in the Filter row: its name. */
  private riskChip(risk: RiskLevel, epic = false): HTMLElement {
    this.askRiskMeanings();
    // The name alone on screen; a screen reader hears that it's a risk. A plain span's
    // aria-label is dropped, so the pill takes the role an aria-label is read on.
    const pill = h("span", { class: "risk-pill", "data-risk": risk.code, role: "img", "aria-label": `${risk.name} risk`, ...(epic ? { "data-risk-epic": "" } : {}) }, risk.name);
    pill.title = this.riskTitle(pill);
    return pill;
  }

  private riskTitle(pill: HTMLElement): string {
    const meaning = this.riskMeanings?.[pill.dataset.risk as RiskLevel["code"]];
    return `${pill.textContent} risk${meaning ? `: ${meaning}` : ""}${pill.hasAttribute("data-risk-epic") ? "\nThe highest among its rated open tasks." : ""}`;
  }

  /** The host's own risk definitions, for the chips' tooltips. A guest's board has none to read. */
  private askRiskMeanings() {
    if (this.room || this.riskMeaningsAsked) return;
    this.riskMeaningsAsked = true;
    void this.call<{ risk_levels?: RiskSettings; risk_levels_error?: string | null }>("get_settings").then((d) => {
      const levels = d?.risk_levels;
      // Factory defaults stand in for saved definitions that couldn't be read: not the host's.
      if (!levels || d.risk_levels_error) {
        this.riskMeaningsAsked = false;
        return;
      }
      const meanings: Partial<Record<RiskLevel["code"], string>> = {};
      for (const { code } of RISK_LEVELS) {
        const text = levels[code.replace("-", "_") as keyof RiskSettings];
        if (typeof text === "string" && text.trim()) meanings[code] = text.trim();
      }
      this.riskMeanings = meanings;
      // Only tooltips change: set them in place rather than redraw under someone's typing.
      for (const pill of this.el.querySelectorAll<HTMLElement>(".risk-pill[data-risk]")) pill.title = this.riskTitle(pill);
    }, () => {
      // The chip still says its level; the next one drawn asks again.
      this.riskMeaningsAsked = false;
    });
  }

  /** The priority chiclet; on the host's board it opens the menu that changes it. An open task
   *  has two more, `at` its head and among its properties, and shows one of them at a time. */
  private pill(b: Bead, at: "card" | "head" | "property" = "card"): HTMLElement {
    const pill = chiclet(b.priority);
    const name = priorityLabel(b.priority);
    const title = name ?? "No priority";
    const label = name ? `Priority ${name}` : "Priority: none";
    if (this.fixed) {
      pill.title = title;
      pill.setAttribute("aria-label", label);
      pill.setAttribute("role", "img");
      return pill;
    }
    pill.title = `${title} · Change priority`;
    pill.setAttribute("aria-label", `${label}, change`);
    pill.setAttribute("role", "button");
    pill.setAttribute("tabindex", "0");
    pill.setAttribute("aria-haspopup", "menu");
    // One that is hidden can't take focus, so the other gets it.
    const keys = (at === "card" ? ["card"] : at === "head" ? ["head", "property"] : ["property", "head"]).map((k) => `prio:${b.id}:${k}`);
    focusKeyed(pill, keys[0]!, ...keys.slice(1));
    const open = (ev: Event) => {
      ev.stopPropagation();
      ev.preventDefault();
      const r = pill.getBoundingClientRect();
      const box = this.el.getBoundingClientRect();
      this.rankMenu = null;
      this.menu = this.menu?.id === b.id ? null : { id: b.id, from: keys, top: r.bottom - box.top + 4, left: r.left - box.left };
      this.render();
      this.el.querySelector<HTMLElement>(".prio-menu [aria-checked=true], .prio-menu button")?.focus();
    };
    pill.addEventListener("click", open);
    pill.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") open(ev);
    });
    return pill;
  }

  /**
   * Who has the card: the agents on it and whose they are, and bd's assignee
   * unless it only names one of those owners (every cook claims as the shared git user).
   */
  private assignee(b: Bead): HTMLElement[] {
    const on = this.onCards.get(b.id) ?? [];
    const line = on.length ? workerLine(on) : "";
    const same = (a: string | null | undefined) => a?.trim().toLowerCase() ?? "";
    const owned = !!b.assignee && on.some((w) => same(w.owner?.name) === same(b.assignee));
    return [
      line ? h("span", { class: "worker", title: line }, line) : null,
      b.assignee && !owned ? h("span", { class: "assignee" }, spelled(b.assignee)) : null,
    ].filter((x): x is HTMLElement => x !== null);
  }

  private priorityMenu(at: { id: string; from: string[]; top: number; left: number }): HTMLElement {
    const current = this.beads?.find((b) => b.id === at.id)?.priority ?? null;
    return h(
      "div",
      { class: "prio-menu", role: "menu", "aria-label": "Priority", style: `top: ${at.top}px; left: ${at.left}px` },
      ...PRIORITIES.map(({ p, name }) => {
        const item = h("button", { type: "button", role: "menuitemradio", "aria-checked": String(p === current) }, chiclet(p), ` ${name}`);
        focusKeyed(item, `prio-menu:${p}`, ...at.from);
        item.addEventListener("click", () => this.setPriority(at.id, p));
        return item;
      }),
    );
  }

  private closeMenu() {
    this.menu = null;
    this.rankMenu = null;
    this.render();
  }

  /** Shown at once and kept over polls until bd answers; put back, with a note, if bd refuses
   *  and no later change replaced it. One that may have been made stays. Then a fresh poll shows
   *  what bd has. */
  private async setPriority(id: string, priority: number) {
    this.menu = null;
    const before = this.beads?.find((b) => b.id === id)?.priority ?? null;
    const set = (p: number | null) => (this.beads = this.beads?.map((b) => (b.id === id ? { ...b, priority: p } : b)));
    if (before === priority) return this.render();
    set(priority);
    this.pending.set(id, priority);
    this.flash = null;
    this.render();
    let failed: unknown = null;
    try {
      await this.call("bead_set_priority", { id: this.project.id, bead: id, priority });
    } catch (e) {
      failed = e;
    }
    // A later change owns the pill now; its own answer settles it.
    if (this.pending.get(id) !== priority) return;
    this.pending.delete(id);
    if (isUnconfirmed(failed)) {
      this.flash = `Yoke can't tell whether ${this.label(id)}'s priority was changed.`;
      this.render();
    } else if (failed) {
      set(before);
      this.flash = `Couldn't change ${this.label(id)}'s priority: ${plainWords(this.call, failed)}`;
      this.render();
    }
    this.reread();
  }

  private startAvailability(b: Bead, folded = false): HTMLElement | null {
    if (this.room || b.assignee || b.issue_type === "epic" || b.status === "closed" || this.onCards.get(b.id)?.length) return null;
    // Start now's tooltip says the first while the rows show.
    const why = [folded && !this.server ? NOBODY_RESPONSIBLE : null, this.startReason()].filter(Boolean).join(" ");
    return why ? h("p", { class: "muted start-availability", role: "status" }, why) : null;
  }

  /** Tasks whose Start now is moving them to In progress, so a second press waits for the first. */
  private readonly starting = new Set<string>();

  /** Who has the task, and for an unassigned one a way to start it. */
  private assigneeRow(b: Bead, worker?: Worker): Node | string {
    if (this.server) {
      return this.server.write && !isEpic(b) ? holderPicker(b.assignee?.trim() ?? "", this.server.people, (to) => void this.hold(b, to)) : spelled(b.assignee ?? "") || nobody();
    }
    // The host picks who has a task or epic; a guest sees who does.
    if (!this.room && b.status !== "closed") {
      const pick = this.assigneePicker(b, worker);
      if (b.issue_type === "epic" || this.onCards.get(b.id)?.length || (b.assignee?.trim() && b.status !== "open")) return pick;
      const start = this.startRow(b);
      return h("div", { class: "assignee-row" }, pick, start);
    }
    if (b.assignee && (worker || this.roster().some((name) => name.toLowerCase() === b.assignee?.trim().toLowerCase()))) {
      return worker ? taskAgent(worker, spelled(b.assignee)) : h("span", { class: "task-agent" }, spelled(b.assignee));
    }
    if (this.onCards.get(b.id)?.length) return spelled(b.assignee ?? "") || "Not recorded on the task";
    if (b.assignee || b.issue_type === "epic" || b.status === "closed") return spelled(b.assignee ?? "") || nobody();
    return this.startRow(b);
  }

  /** Start now moves a task to In progress. A task can't go In progress until someone is
   *  Responsible for it, so until then the button is greyed and its tooltip says why. An invited
   *  person, who can't change that, reads why beside it. */
  private startRow(b: Bead): Node {
    const why = this.room ? callOwner("Only the project owner can start this task.") : b.assignee?.trim() ? "" : NOBODY_RESPONSIBLE;
    const start = h("button", { type: "button", class: "start-task btn primary" }, "Start now");
    start.disabled = !!why || this.starting.has(b.id);
    if (why) start.title = why;
    start.addEventListener("click", async () => {
      if (this.starting.has(b.id)) return;
      const byId = new Map((this.beads ?? []).map((x) => [x.id, x]));
      if (columnOf(b, byId) === "blocked") {
        this.toast(`Can't start ${this.label(b)}: ${blockedWhy(b, byId)}.`);
        this.render();
        return;
      }
      this.starting.add(b.id);
      this.render();
      try {
        await this.move(b, "in_progress");
      } finally {
        this.starting.delete(b.id);
        this.render();
      }
    });
    return h("span", { class: "start-now" }, start, this.room ? h("span", { class: "muted start-why" }, ` ${why}`) : null);
  }

  private drawer(id: string, data: BeadDetail | UiError | null): HTMLElement {
    let body: Node[];
    let talk: HTMLElement | null = null;
    let state: HTMLElement | null = null;
    let lease: HTMLElement | null = null;
    // A task with no read yet, or whose read bd was too slow for, is drawn from the Board's list.
    // Its comments aren't known, so neither is what depends on them; each poll reads it again.
    const failed = data && "kind" in data ? data : null;
    const listed = !this.room && (data === null || (failed && isUnreachable(failed))) ? this.beads?.find((x) => x.id === id) : undefined;
    let fromList: HTMLElement | null = null;
    if (listed) {
      fromList = failed
        ? h("p", { class: "muted task-from-list", role: "status", title: failed.message }, `Couldn't read this task's comments (${refreshReason(failed, this.project.kitchen.host)}). Trying again.`)
        : h("p", { class: "muted task-from-list", role: "status" }, "Reading this task's comments…");
      data = { bead: listed, comments: [] };
    }
    if (data === null) body = [h("p", { class: "muted" }, "Loading…")];
    else if ("kind" in data) body = [h("p", { class: "error" }, data.message)];
    else {
      const b = data.bead;
      const byId = new Map((this.beads ?? []).map((x) => [x.id, x]));
      const known = byId.get(b.id) ?? b;
      const assignee = { ...known, assignee: b.assignee || known.assignee };
      const status = statusColumn(known, this.beads ?? [], byId);
      const workers = this.onCards.get(b.id) ?? [];
      const responsible = workers.find((w) => w.agent.toLowerCase() === assignee.assignee?.trim().toLowerCase());
      lease = this.leaseSection(known);
      const labels = plainLabels(known);
      const risk = this.riskPill({ ...known, labels: b.labels });
      // Agents on the task beside the one Responsible for it: nothing else on the card names them.
      const others = workers.filter((w) => w !== responsible);
      const size = sizeOf(b);
      // Each named by its data-name where the panel lists them; elsewhere they are a row of chips.
      const named = (name: string, chip: HTMLElement, ...classes: string[]) => h("span", { class: ["task-prop", ...classes].join(" "), "data-name": name }, chip);
      // Left out while the header carries them.
      const inHeader = [named("Priority", this.pill(known, "property"), "in-header"), size ? named("Size", h("span", { class: "size pill-size", title: `Size ${size.code}: ${size.meaning}` }, size.code), "in-header") : null].filter((n) => n !== null);
      const chips = [...(risk ? [named("Risk", risk)] : []), ...others.map((w) => taskAgent(w)), ...labels.map((l) => this.labelChip(l))];
      // The box uses comments read on their own when they hold more than the copy drawn: none
      // when drawn from the list, or a saved copy older than the Board's latest comment read.
      const early = this.earlyComments(b.id);
      const newer = early && (fromList || early.length > data.comments.length) ? early : undefined;
      const unblock = this.unblockSection(known, byId, newer ?? data.comments, !!fromList && !newer);
      const waitsForPerson = needsYou(known);
      // What only the person can clear stays on the card; any other block is a button away.
      const needsFirst = !!this.presentation?.needsFirst;
      const inline = waitsForPerson || needsFirst;
      this.blockedDetail = inline || !unblock ? null : { el: unblock, drawn: unblock.outerHTML };
      state = this.stateRow(known, byId, status, this.blockedDetail && this.blockedButton(b.id, blockedWhy(known, byId)));
      const session = isEpic(known) ? null : this.links.session?.(assignee) ?? null;
      this.drawnSession = session && { of: assignee, html: session.outerHTML };
      talk = this.discussionSection(assignee, byId, this.server ? this.withPosted(b.id, data.comments) : this.room ? [] : fromList ? null : splitComments(this.withPosted(b.id, data.comments)).comments);
      body = [
        needsFirst ? unblock : null,
        b.description ? this.description(b.description) : null,
        inline && !needsFirst ? unblock : null,
        h("div", { class: "task-side" },
          h("div", { class: `task-labels labels${chips.length ? "" : " in-header"}`, role: "group", "aria-label": "Priority, size, risk, agents and labels" }, ...inHeader, ...chips),
          this.peopleRows(assignee, byId, responsible), session),
        this.mediaSection(data),
        this.filesSection(known),
        // Each child as its task ID pill, under its status column.
        isEpic(known) ? epicBoard(summarizeEpic(known, this.beads ?? [], byId).strip, (task) => void this.open(task), (id, open) => {
          const child = byId.get(id)!;
          const pill = this.identityPill(child, byId, { open });
          pill.title = `${child.title}\n${pill.title}`;
          return pill;
        }, !this.drawnLeftOut) : null,
        isEpic(known) && this.drawnLeftOut ? h("p", { class: "muted" }, `${NOT_ALL_SHOWN}.`) : null,
        isEpic(known) && !this.room && !this.server ? this.links.epicDeploy?.(known.id) ?? null : null,
        this.server ? null : this.room ? (hasCanvas(b.issue_type) ? this.hostCanvasesSection(b.id) : null) : fromList ? null : this.canvasesSection(b.id, data.comments),
        // The host's own card only: a guest's snapshot and the project server carry no epic comments.
        this.server || this.room ? null : this.inheritedSection(known.parent ? byId.get(known.parent) : undefined, byId),
        // The host's snapshot carries no comments: say so rather than count none.
        this.server ? null : this.room ? h("p", { class: "muted" }, callOwner("Comments stay on the project owner's Mac.")) : fromList ?? this.auditSection(b, splitComments(this.withPosted(b.id, data.comments)).notes),
      ].filter((n): n is HTMLElement => n !== null);
    }
    const head = this.taskHeader(id, data);
    const held = !this.snapshot && !fromList && data && !("kind" in data);
    const note = held && this.detailError ? this.taskRefreshNote(id, this.detailError)
      : held && this.readingDetails.has(id) ? h("p", { class: "task-updating", role: "status" }, "Updating…")
      : null;
    const blocked = blockedFor(this.project.id, id);
    const howLong = blocked ? h("p", { class: "task-blocked-for", "data-task": id }, blocked) : null;
    // One scroll holds the details and then the chat, with the title above it and the message box
    // below, so the chat has the panel's whole height.
    const writes = talk && this.links.discuss && this.links.mayDiscuss?.() !== false;
    const epic = !!talk?.classList.contains("epic-discussion");
    const panel = h("aside", { class: "drawer", "aria-label": "Task details", "data-card": id, "data-parts": [talk && "chat", writes && "box", this.canvas && "canvas"].filter(Boolean).join(" ") }, this.resize,
      h("div", { class: "task-panel-content", "data-scroll-scope": `task:${this.project.id}:${id}` },
        h("div", { class: "task-top" }, head, state, lease, howLong, talk ? this.placeSwitch() : null),
        h("div", { class: "task-scroll" },
          h("div", { class: "task-meta" }, note, ...body),
          talk ? h("div", { class: "task-chat" }, talk) : null),
        writes ? h("div", { class: "task-compose", "data-epic": String(epic) }) : null));
    for (const text of panel.querySelectorAll<HTMLElement>(".desc, .card-comment .text")) decorateMessageReferences(text, (id) => this.links.show(id));
    if (this.canvas) panel.hidden = true;
    else closesOnEscape(panel, () => void this.close());
    return panel;
  }

  private leasesKey(): string {
    const leases = this.server?.leases ?? {};
    const status = new Map((this.beads ?? []).map((b) => [b.id, b.status]));
    return JSON.stringify(Object.entries(leases).map(([id, l]) => [id, leaseLines(l, status.get(id) ?? "open", Date.now()), l.state, l.stop, l.allow]));
  }

  /** The Stop that keeps every agent off an unfinished task: asked for, or done and not allowed again. */
  private stopOn(b: Bead): TaskLease | null {
    const l = this.server?.leases?.[b.id];
    return l && b.status !== "closed" && (l.state === "stopping" || l.state === "stopped") ? l : null;
  }

  private leaseMark(b: Bead): HTMLElement | null {
    const l = this.server?.leases?.[b.id];
    const mark = l && leaseMark(l, b.status, Date.now());
    return mark ? h("p", { class: "card-lease", "data-state": l.state }, mark) : null;
  }

  /** Who took the open task on which Mac, how a Stop of it stands, and Stop or Allow again for whoever may. */
  private leaseSection(b: Bead): HTMLElement | null {
    const l = this.server?.leases?.[b.id];
    const lines = l ? leaseLines(l, b.status, Date.now()) : [];
    if (!l || !lines.length) return null;
    const act = l.stop ? "stop" : l.allow ? "allow" : null;
    const press = act && h("button", { type: "button", class: "btn", "aria-label": `${act === "stop" ? "Stop" : "Allow again"}: ${b.title || this.label(b)}` }, act === "stop" ? "Stop" : "Allow again");
    press?.addEventListener("click", () => void this.stopOrAllow(b, act!));
    const said = h("div", { class: "task-lease-lines" }, ...lines.map((line) => h("p", {}, line)));
    // The keyboard goes to what a press led to and stays there, never on to the opposite button: a held
    // Enter on Stop would allow it again as soon as its Mac answered. Once the words go too, to the task's id.
    said.tabIndex = -1;
    focusKeyed(said, "task-lease", "task-id");
    if (press) focusKeyed(press, `task-lease-${act}`, "task-lease", "task-id");
    return h("div", { class: "task-lease", "data-state": l.state }, said, press);
  }

  private async stopOrAllow(b: Bead, act: "stop" | "allow") {
    if (this.leasing.has(b.id)) return;
    this.leasing.add(b.id);
    try {
      const outcome = await this.call<string | null>(act === "stop" ? "server_stop_task" : "server_allow_task", { id: this.project.id, bead: b.id });
      // The others show on the task.
      if (act === "stop" && outcome === "already_finished" && !this.server?.leases?.[b.id]) this.toast(`${this.label(b)} had already finished.`);
      if (outcome === "not_found") this.toast(`No agent has taken ${this.label(b)}.`);
    } catch (e) {
      this.toast(`Couldn't ${act === "stop" ? "stop" : "allow"} ${this.label(b)}${act === "allow" ? " again" : ""}: ${plainWords(this.call, e)}`);
    } finally {
      this.leasing.delete(b.id);
      this.reread();
    }
  }

  /** Adds what is typed in `kind`'s form, then opens it, so it is in view whatever
   *  the filters hide. */
  private async create(kind: NewKind) {
    const form = this.adding[kind];
    form.adding = true;
    form.error = "";
    this.drawFilters();
    const shown = this.detail?.id;
    let id: string;
    try {
      id = await this.call<string>("bead_create", { id: this.project.id, title: form.draft.trim(), kind });
    } catch (e) {
      form.adding = false;
      form.error = (e as UiError).kind === "unconfirmed"
        ? `The ${kind} may have been added. Check the Board before adding it again.`
        : `Couldn't add the ${kind}: ${plainWords(this.call, e)}`;
      void this.reread();
      if (this.filterOpen === `new-${kind}`) this.drawFilters();
      else this.toast(form.error);
      return;
    }
    this.adding[kind] = newItem();
    if (this.stopped) return;
    const waiting = this.filterOpen === `new-${kind}`;
    if (waiting) this.filterOpen = null;
    void this.reread();
    const label = beadLabel(id, kind === "epic");
    this.toast(`Added ${label}.`, () => void this.unadd(id, label));
    // Someone who went on to something else keeps it.
    if (waiting && this.detail?.id === shown) await this.open(id);
  }

  /** Undo of an add: closes it, which keeps its history. */
  private async unadd(id: string, label: string) {
    if ((await this.write(id, { kind: "status", status: "closed" })) !== null) this.toast(`Closed ${label}.`);
    void this.reread();
    if (this.detail?.id === id) await this.reload(id);
  }

  private async hold(b: Bead, to: string) {
    if ((await this.write(b.id, { kind: "assignee", assignee: to })) !== null) {
      used("task_changed");
      this.toast(to ? `${spelled(to)} has ${this.label(b)}.` : `Nobody has ${this.label(b)} now.`);
    }
    this.reread();
    if (this.detail?.id === b.id) await this.reload(b.id);
  }

  /** The audit log of `b`: how it was made, then its log notes, Accountable changes and the
   *  changes bd recorded to its status, priority and assignee, closed until opened. */
  private auditSection(b: Bead, notes: readonly BeadDetail["comments"][number][]): HTMLElement {
    const changes = this.accountableChanges.get(b.id);
    // Two people who share a name are told apart as the pickers do: by role, or as having left.
    const p = this.people;
    const roles = new Map((p?.members ?? []).map((m) => [m.id, m.admitted ? m.role ?? "collaborator" : "not let in"]));
    const role = (id: string) => {
      if (id === p?.hostId) return "project owner";
      const r = roles.get(id);
      return !p ? undefined : !r ? "left" : r === "not let in" ? r : roleName(r);
    };
    const fields = this.fieldChanges.get(b.id);
    const entries = auditLog(notes, Array.isArray(changes) ? changes : [], role, createdEntry(b), Array.isArray(fields) ? fields : []);
    const log = h("details", { class: "task-audit", "data-task-section": "audit log" },
      h("summary", {}, Array.isArray(changes) ? `Audit log (${entries.length})` : "Audit log"),
      changes === undefined ? h("p", { class: "muted" }, "Loading…") : null,
      changes === "failed" ? h("p", { class: "muted" }, "Couldn't load changes to who's Accountable.") : null,
      fields === "failed" ? h("p", { class: "muted" }, "Couldn't load changes to its status, priority, assignee and labels.") : null,
      entries.length
        ? h("ul", { class: "audit-list" }, ...entries.map((e) => h("li", {},
            h("div", { class: "who" }, h("b", {}, e.who || "someone"), e.at ? ` ${when(new Date(e.at).toISOString())}` : ""),
            h("div", { class: "text" }, ...(e.change ? [e.text] : this.mediaProse(e.text))))))
        : Array.isArray(changes) ? h("p", { class: "muted" }, "Nothing logged yet.") : null);
    decorateMessageReferences(log, (m) => this.links.show(m));
    log.open = this.auditOpen;
    log.addEventListener("toggle", () => { if (log.isConnected) this.auditOpen = log.open; });
    return log;
  }

  /** What the card asks for, right under its title: its first lines, and the rest on request. */
  private description(text: string): HTMLElement {
    const desc = h("div", { class: `desc${this.descOpen ? "" : " clamped"}` }, ...this.mediaProse(text));
    const more = h("button", { type: "button", class: "desc-more", "aria-expanded": String(this.descOpen), "data-focus-key": "desc-more" }, this.descOpen ? "Show less" : "Show more");
    more.addEventListener("click", () => {
      this.descOpen = !this.descOpen;
      this.render();
    });
    return h("section", { class: "task-section", "data-task-section": "description", "aria-label": "Description" }, desc, more);
  }

  private identityPill(b: Bead, byId: Map<string, Bead>, options: TaskPillOptions & { open?: () => void } = {}): HTMLElement {
    const size = sizeOf(b);
    const { open, ...pillOptions } = options;
    let mark = beadMark(b, this.beads ?? [], byId);
    if (mark.epic && this.drawnLeftOut) mark = { ...mark, words: `Epic, ${NOT_ALL_SHOWN.toLowerCase()}` };
    // Its status stays In progress until someone allows it again, but nothing is to run on it: no green.
    const stop = this.stopOn(b);
    if (stop) mark = { ...mark, color: STATUS_COLOR.blocked, words: leaseMark(stop, b.status, Date.now())! };
    const pill = taskIdPill({ id: b.id, column: columnOf(b, byId), mark, priority: b.priority, size: size?.code }, open ?? (() => void this.open(b.id)), { stopPropagation: true, ...pillOptions });
    if (size) pill.querySelector<HTMLElement>(".pill-size")!.title = `Size ${size.code}: ${size.meaning}`;
    return pill;
  }

  /** The header uses the same identity and metadata as a Board card. */
  private idChip(id: string, data: BeadDetail | UiError | null, heading: HTMLElement, canvasOpen: boolean): HTMLElement {
    const hasTitle = heading.matches("input, h2");
    const focus = () => {
      const target = hasTitle ? heading : this.el.querySelector<HTMLElement>(canvasOpen ? ".canvas-panel .canvas-status" : ".drawer .error, .drawer .task-meta > p.muted");
      if (target && !target.matches("input")) target.tabIndex = -1;
      target?.focus({ preventScroll: true });
    };
    const byId = new Map((this.beads ?? []).map(b => [b.id, b]));
    const known = byId.get(id) ?? (data && !("kind" in data) ? data.bead : undefined);
    const action = hasTitle ? "Focus task title" : "Focus task status";
    return known
      ? this.identityPill(known, byId, { open: focus, action, ...(canvasOpen ? {} : { priorityControl: this.pill(known, "head") }) })
      : taskIdPill({ id }, focus, { action });
  }

  /** Its instructions may contain code blocks, so the text sits in divs. */
  private unblockSection(b: Bead, byId: Map<string, Bead>, comments: BeadDetail["comments"], unread = false): HTMLElement | null {
    const held = b.labels.includes(ONE_READING) && !b.labels.includes(NEEDS_YOU);
    // A task held for one reading: whether the chat has the Concierge's card for it to answer.
    // Before the thread has loaded, it says neither.
    const thread = chat.threads.get(this.project.id);
    const reading = held && thread ? { card: readingsIn(thread, { ids: new Set(byId.keys()), epic: (id) => { const x = byId.get(id); return x ? isEpic(x) : undefined; } }, this.project.id).has(b.id) } : undefined;
    const plan = unblockPlan(b, byId, comments, !this.room, reading, this.links.noAgents?.());
    if (!plan) return null;
    // In a joined project no comments are read, so these are Yoke's own words.
    if (this.room) plan.how = callOwner(plan.how);
    // Blockers come from the list; instructions and approval come from comments not read yet.
    if (unread && !held) plan.how = plan.blockers.length ? `${plan.how} Any other instructions are in comments Yoke hasn't read yet.` : "Any instructions are in comments Yoke hasn't read yet.";
    const actions: HTMLElement[] = [];
    const waits = needsYou(b);
    for (const id of waits ? plan.blockers : []) {
      // A long label is cut short on one line; the tooltip carries all of it.
      const label = `Open ${beadLabel(id, isEpic(byId.get(id)!))}`;
      const open = h("button", { type: "button", title: label }, label);
      open.addEventListener("click", () => void this.open(id));
      actions.push(open);
    }
    const canApprove = plan.approve && !this.room;
    // A merge is approved in one place, on the card that first checks its pull request.
    if (canApprove && mergePrs(taskCard(plan)!)) {
      const review = h("button", { type: "button", class: "approve", title: "Checks the pull request on GitHub before you approve" }, "Review");
      review.addEventListener("click", () => {
        this.blockedOpen?.dialog.close();
        this.links.review?.(b.id);
      });
      actions.push(review);
    } else if (canApprove) {
      const approve = h("button", { type: "button", class: "approve", title: `Posts "${APPROVED}" here${this.links.noAgents?.() ? "" : "; the Concierge is told too"}` }, "Approve");
      approve.disabled = this.posting;
      approve.addEventListener("click", () => {
        this.blockedOpen?.dialog.close();
        void this.comment(b, APPROVED);
      });
      actions.push(approve);
    }
    // The move Share offers, here where the task asks for it, so the person needn't find the menu.
    const offersMove = plan.appAction === "move-live" && !this.room;
    if (offersMove) this.drawnMove = liveServerMoveKey(this.project);
    const move = offersMove ? liveServerMove(this.project) : null;
    if (move) actions.push(h("span", { class: "unblock-move" }, move));
    const buttons = actions.length ? h("div", { class: "unblock-actions" }, ...actions) : null;
    const explanation = plan.needsExplanation && !this.links.noAgents?.() ? h("p", { class: "muted" }, "Ask the Concierge to explain these technical terms.") : null;
    const knownBlocker = plan.blockers.length || b.labels.includes("stalled") ? plan.why : null;
    if (waits) {
      const missing = unread || this.room ? "—" : null;
      const blocker = plan.blocker ?? knownBlocker ?? missing ?? "No blocker details yet.";
      const proposal = plan.proposal ?? missing ?? "No separate fix was recorded.";
      const help = termHelp(`needs-you ${b.id}`, NEEDS_YOU_TITLE, NEEDS_YOU_HELP);
      help.text.classList.add(KEEP_SHOWN);
      // Out of the heading, whose words are the section's toggle, and shown while it is closed.
      help.button.classList.add(KEEP_SHOWN);
      return needsDisclosure("task", NEEDS_YOU_TITLE, { class: "unblock needs-you", "aria-label": "What it needs from you" },
        h("h3", {}, NEEDS_YOU_TITLE),
        help.button,
        help.text,
        h("div", { class: "needs-you-part" }, h("strong", {}, "The blocker"), h("div", { class: "why" }, ...this.references(blocker))),
        h("div", { class: "needs-you-part" }, h("strong", {}, "Proposed fix"), h("div", { class: "proposal" }, ...this.references(proposal))),
        h("div", { class: "needs-you-part needs-you-action" }, h("strong", {}, "What you can do"),
          h("div", { class: "how" }, ...this.references(plan.how)), explanation, buttons),
      );
    }
    return h(
      "section",
      { class: "unblock" },
      // A structured note's blocker and fix show as they do under Needs you, beside the tasks it
      // waits on or, with neither, the label that holds it.
      plan.blocker ? h("div", { class: "why" }, ...this.references(plan.blocker)) : null,
      !plan.blockers.length && (knownBlocker || !plan.blocker) && plan.why !== "Blocked" ? h("div", { class: "why" }, ...this.references(plan.why)) : null,
      // Each task it waits on, by pill and title; the pill opens that task.
      plan.blockers.length ? h("div", { class: "why" }, "Waiting on:") : null,
      plan.blockers.length ? h("ul", { class: "blockers", "aria-label": "Waiting on" }, ...plan.blockers.map((id) => h("li", {}, this.identityPill(byId.get(id)!, byId), h("span", {}, byId.get(id)!.title)))) : null,
      plan.proposal ? h("div", { class: "proposal" }, h("b", {}, "Proposed fix: "), ...this.references(plan.proposal)) : null,
      explanation,
      h("div", { class: "how" }, h("b", {}, "Next: "), ...this.references(plan.how)),
      buttons,
    );
  }

  /** Consulted and Informed, each a list of people and agents the host edits. Under Informed, who
   *  of those who should be is told when it's blocked or done, and how. A guest's board doesn't hold
   *  the lists, so it shows neither row. */
  private arciRows(b: Bead, byId: ReadonlyMap<string, Bead>): { consulted: HTMLElement; informed: (HTMLElement | null)[] } | null {
    const p = this.people;
    if (this.room || !p) return null;
    const people = accountablePeople(p.host, p.members);
    const hostId = p.hostId;
    const host = arciPerson(p.host, hostId);
    const guests = p.members.filter((m) => m.admitted).map((m) => arciPerson(m.name, m.id));
    const everyone: ArciEntry[] = [];
    for (const entry of [host, ...guests, ...this.roster().map((n) => n.trim())]) {
      if (!arciName(entry)) continue;
      // A person is listed once per ID; a roster name already a person's isn't listed again.
      const exists = everyone.some((p) => typeof entry === "string"
        ? arciName(p).toLowerCase() === entry.toLowerCase()
        : typeof p !== "string" && p.id === entry.id);
      if (!exists) everyone.push(entry);
    }
    // People who share a name are told apart by their role, so each option names who it saves;
    // someone saved on a list who is no longer in the project counts too, as having left.
    const roles = new Map(p.members.map((m) => [m.id, m.admitted ? m.role ?? "collaborator" : "not let in"]));
    const saved = [...(this.lists[b.id]?.consulted ?? []), ...(this.lists[b.id]?.informed ?? [])];
    const gone: ArciEntry[] = [];
    for (const e of saved) if (typeof e !== "string" && !resolveArci(e, everyone) && !gone.some((g) => arciKey(g) === arciKey(e))) gone.push(e);
    const label = arciLabeller([...everyone, ...gone], (entry) => {
      if (entry === host) return "project owner";
      if (typeof entry === "string") return undefined;
      const role = roles.get(entry.id);
      return !role ? "left" : role === "not let in" ? role : roleName(role);
    });
    const identity = { members: p.members, priorNames: p.memberNames, hostId };
    const accountable = accountableFor(b, byId, this.accountable, people, p.host, this.links.messageAuthor, identity);
    const row = (which: "consulted" | "informed", title: string) => {
      const names = this.lists[b.id]?.[which] ?? [];
      const busy = this.listing.has(b.id);
      const selected = names.map((entry) => resolveArci(entry, everyone, p.memberNames, host));
      const left = everyone.filter((entry) => !selected.includes(entry));
      const labels = names.map((entry, i) => label(selected[i] ?? entry));
      const key = `${which}-pick:${b.id}`;
      // An open box needs someone left to add: a list changed elsewhere since the pick can empty it,
      // and then it stays closed rather than reopening when someone is addable again.
      if (this.peopleOpen === key && !left.length) this.peopleOpen = null;
      const open = this.peopleOpen === key;
      const shut = () => {
        this.peopleOpen = null;
        this.render();
      };
      return taskPeoplePicker({
        key, label: title, inputClass: `${which}-pick`, names: labels, busy,
        faces: names.map((entry, i) => this.faceOf(selected[i] ?? entry, labels[i])),
        choices: left.map((entry) => ({ name: label(entry), face: this.faceOf(entry, label(entry)), pick: () => {
          // Like a recipients box, it stays open for the next name while anyone is left to add.
          this.peopleOpen = left.length > 1 ? key : null;
          void this.setList(b, which, [...names, entry]);
          this.render();
        } })),
        remove: (_, index) => void this.setList(b, which, names.filter((_, i) => i !== index)),
        open,
        suggest: this.peopleSuggest === key,
        add: left.length ? () => {
          this.peopleOpen = key;
          this.peopleSuggest = key;
          try {
            this.render();
          } finally {
            this.peopleSuggest = null;
          }
        } : undefined,
        close: open ? shut : undefined,
      });
    };
    const informed = this.lists[b.id]?.informed ?? [];
    const said = isEpic(b) ? "Yoke doesn't tell anyone when an epic is blocked or done, for now." : informedNote(host, guests, arciPerson(accountable.name, accountable.id), informed, p.memberNames, this.informedAgents());
    return {
      consulted: row("consulted", "Consulted"),
      informed: [row("informed", "Informed"), said ? h("span", { class: "muted arci-note" }, said) : null],
    };
  }

  /** Save `b`'s Consulted or Informed list, shown at once; Undo puts the one before back. */
  private async setList(b: Bead, which: "consulted" | "informed", names: ArciEntry[]) {
    if (this.listing.has(b.id)) return;
    const before = this.lists[b.id]?.[which] ?? [];
    const put = (list: ArciEntry[]) => {
      const next = { ...this.lists, [b.id]: { ...this.lists[b.id], [which]: list } };
      this.lists = next;
    };
    this.listing.add(b.id);
    this.listGen++;
    put(names);
    this.render();
    let ok = true;
    try {
      await this.call<string>("arci_list_set", { id: this.project.id, bead: b.id, list: which, names });
    } catch (e) {
      ok = false;
      this.toast(`Couldn't change who is ${which === "consulted" ? "Consulted" : "Informed"} on ${beadLabel(b.id, isEpic(b))}: ${plainWords(this.call, e, { from: "Yoke", failed: "something went wrong." })}`);
    }
    this.listing.delete(b.id);
    this.listGen++;
    if (!ok) put(before);
    this.render();
    const added = names.find((n) => !before.some((b) => arciKey(b) === arciKey(n)));
    const said = added ? `${spelled(arciName(added))} is ${which === "consulted" ? "Consulted" : "Informed"} now.` : `Removed from ${which === "consulted" ? "Consulted" : "Informed"}.`;
    if (ok) this.toast(said, () => void this.setList(b, which, before));
  }

  /** A label in the panel: clicking it closes the panel onto the board filtered to that label. */
  private labelChip(label: string): HTMLElement {
    const chip = h("button", { type: "button", class: "label-chip", title: `Show every task labelled ${label}` }, label);
    chip.addEventListener("click", async () => {
      const show = this.presentation?.showLabel;
      if (await this.close(show ? null : label)) show?.(label);
    });
    return chip;
  }

  /** Pictures live together in Media; their captions never expose encoded bytes in the prose.
   *  `markdown`: the text is a chat message, drawn as the chat draws it; `agent`: an agent's. */
  private mediaProse(text: string, markdown = false, agent = false): HTMLElement[] {
    const hasImage = text.split("\n").some(line => readImageLine(line) !== null);
    if (!hasImage && !markdown) return [h("span", {}, ...this.references(text))];
    const blocks = parseMarkdown(text);
    // A paragraph or item that says "PR" anywhere makes the bare numbers in it pull requests.
    const line = (xs: Inline[]) => inline(xs, saysPr(inlineText(xs)));
    const inline = (xs: Inline[], prs: boolean): (Node | string)[] => xs.flatMap((x): (Node | string)[] => {
      const plain = (text: string) => this.references(text, prs, agent);
      if (x.kind === "text") return this.links.withMentions?.(x.text, plain) ?? plain(x.text);
      if (x.kind === "code") return [taskAlone(x.text, (t) => this.references(t)) ?? codeChip(x.text)];
      if (x.kind === "link") {
        const link = h("a", { role: "link", tabindex: "0", title: x.href }, inlineText(x.children));
        const open = () => void this.call("open_url", { url: x.href }).catch((err) => this.toast(`Couldn't open the link: ${plainWords(this.call, err, { from: "your browser", failed: "your browser didn't open it." })}`));
        link.addEventListener("click", open);
        link.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
        return [link];
      }
      if (x.kind === "doc") return [docLink(x.path, [inlineText(x.children)], { call: this.call, project: this.project.id, guest: !!this.room })];
      return [h(x.kind, {}, ...inline(x.children, prs))];
    });
    const draw = (b: Block): HTMLElement[] => {
      if (b.kind === "image") return [];
      if (b.kind === "quote") return [h("blockquote", { class: "md-quote" }, ...b.blocks.flatMap(draw))];
      if (b.kind === "p") return [h("p", {}, ...line(b.inline))];
      if (b.kind === "heading") return [headingEl(b.level, line(b.inline))];
      if (b.kind === "code" && b.lang === "preview") return [];
      if (b.kind === "code") return [codeBlock(b.text)];
      if (b.kind === "table") return [markdownTable(b, line)];
      const items = b.items.map((item) => h("li", {}, ...line(item)));
      return [b.kind === "ul" ? h("ul", {}, ...items) : h("ol", { start: String(b.start) }, ...items)];
    };
    return blocks.flatMap(draw);
  }

  private mediaFor(data: BeadDetail): TaskMedia[] {
    const sources = [data.bead.description ?? "", ...data.comments.map((c) => c.text)];
    const images = this.links.media?.(data.bead.id, sources)
      ?? taskMedia([], data.bead.id, [...sources, ...this.links.mentions(data.bead.id).map((m) => m.text)]);
    const publications = this.links.pageAccess?.().publications ?? [];
    // Copies of one page can differ until each has its published address.
    return distinctMedia(images.map(image => image.kind === "page" ? publishedPage(image, publications) : image));
  }

  private mediaSection(data: BeadDetail): HTMLElement | null {
    const images = this.mediaFor(data);
    this.drawnMedia = images.map((image) => ({ ...image }));
    return taskMediaGrid(images, this.project.id, { ...this.links.pageAccess?.(), scope: `${this.project.id}:${data.bead.id}:task-media`, guest: this.room, running: () => connectionsRunning(), open: url => this.call("open_url", { url }), frame: url => this.call<string>("page_preview_open", { id: this.project.id, url }), show: key => this.links.show(key) });
  }

  private filesSection(b: Bead): HTMLElement | null {
    this.drawnFiles = this.filesKey(b.id);
    return this.links.cardFiles?.(b.id, isEpic(b)) ?? null;
  }

  /** What the files on card `id` show, its own and those it takes from its epic. */
  private filesKey(id: string): string {
    const parent = this.beads?.find((b) => b.id === id)?.parent;
    return [id, ...(parent ? [parent] : [])].map((card) => this.links.cardFilesKey?.(card) ?? "").join("\n");
  }

  /** The chat may have changed: redraw the open panel if the messages naming its card did. */
  chatChanged() {
    // The same refusal reads differently once this person is let in, either end connects or drops, or the agents come.
    if (this.error?.kind === "not_ready" && this.drawnAwaited !== tasksAwaited(this.project)) {
      this.drawnAwaited = tasksAwaited(this.project);
      return this.render();
    }
    if (this.startReason() !== this.drawnStartReason) {
      this.drawnStartReason = this.startReason();
      if (this.detail) this.render();
      return;
    }
    if (this.leasesKey() !== this.drawnLeases) {
      this.render();
      // Whose task it is and where it stands moved with it.
      void this.reread();
      if (this.detail) void this.reload(this.detail.id);
      return;
    }
    // The move a task offers redraws as Share's does: asked, moving, then moved.
    if (this.drawnMove !== null && this.drawnMove !== liveServerMoveKey(this.project)) {
      // A keyboard press of the move keeps focus on what replaces it (Move sharing, after the first press).
      const onMove = !!document.activeElement?.closest(".drawer .unblock-move");
      this.render();
      if (onMove) this.el.querySelector<HTMLElement>(".drawer .unblock-move button")?.focus();
      return;
    }
    if (this.drawnSession && this.links.session?.(this.drawnSession.of).outerHTML !== this.drawnSession.html) return this.render();
    const id = this.detail?.id;
    // Only a panel that drew the section (not one still loading or failed) can be stale.
    if (!id || !this.el.querySelector(".drawer .card-discussion")) return;
    const data = this.snapshot ? this.shared(id) : this.detail?.data;
    const media = data && !("kind" in data) ? this.mediaFor(data) : [];
    const sameMedia = media.length === this.drawnMedia.length && media.every((image, i) => Object.keys(image).length === Object.keys(this.drawnMedia[i]).length && Object.entries(image).every(([key, value]) => key === "source" ? JSON.stringify(value) === JSON.stringify(this.drawnMedia[i].source) : value === this.drawnMedia[i][key as keyof TaskMedia]));
    const sameFiles = this.filesKey(id) === this.drawnFiles;
    if (sameMedia && sameFiles && this.discussionKey(this.links.discussion?.(id) ?? []) === this.drawnDiscussion) return;
    const focused = document.activeElement as HTMLElement | null;
    const onPill = focused?.closest(".discussion-list") ? focused.dataset.msg : undefined;
    this.render();
    const target = onPill ? this.el.querySelector<HTMLElement>(`.drawer .discussion-list .msg-pill[data-msg="${CSS.escape(onPill)}"]`) : null;
    target?.focus();
    // The outer app render can reparent the board after this redraw, blurring its new control.
    if (target) queueMicrotask(() => {
      if (target.isConnected && document.activeElement === document.body) target.focus({ preventScroll: true });
    });
  }

  /** The title, edited in place: Enter or leaving the field saves it, Esc puts it back. */
  private titleField(b: Bead, title: string): HTMLElement {
    const t = focusKeyed(h("input", { type: "text", name: "title", class: "task-title title-edit", "aria-label": "Title", title: b.title }), `title:${b.id}`);
    t.defaultValue = title;
    t.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        t.blur();
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        t.value = title;
        t.blur();
      }
    });
    for (const type of ["compositionstart", "compositionupdate"]) t.addEventListener(type, () => {
      this.composing = t;
      holdWhileSelecting();
    });
    t.addEventListener("compositionend", () => {
      this.composing = null;
      selectingDone();
      window.setTimeout(() => this.pressedRedraw && this.render(), 0);
    });
    onLeave(t, () => t.value !== title && void this.rename(b, t.value));
    return t;
  }

  /**
   * A task's or epic's discussion: the project chat's messages about it with their replies, each
   * with the tasks filed from it, and its `comments` among them by time. `comments` is null while they aren't known yet: then nothing is counted.
   */
  private discussionSection(b: Bead, byId: Map<string, Bead>, comments: readonly BeadDetail["comments"][number][] | null): HTMLElement {
    const id = b.id;
    const chatLines = this.links.discussion?.(id) ?? [];
    // A redraw compares the chat's part alone: comments change only with a read, which redraws.
    this.drawnDiscussion = this.discussionKey(chatLines);
    const lines = withComments(chatLines, comments ?? []);
    const kind = isEpic(b) ? "epic" : "task";
    const filed = citedMessages(this.beads ?? []);
    const list = h("ol", { class: "discussion-list" }, ...lines.map((l) => {
      // A task cites the message its ask came in, so its pill sits under that message.
      const tasks = l.reply || l.comment ? [] : (filed.get(l.turn) ?? []).filter((t) => t !== id).flatMap((t) => byId.get(t) ?? []);
      // A comment is on the card itself, and a message on its way isn't in the chat yet: neither has one to open.
      const jump = l.comment ? null : l.sending ? h("span", { role: "status" }, "Sending…") : messagePill(l.key, (key) => this.links.show(key));
      if (jump) jump.dataset.msg = l.key;
      if (jump && l.agent) {
        jump.title = "Show in the agent-to-agent chat log";
        jump.setAttribute("aria-label", `${jump.textContent}. ${jump.title}`);
      }
      const status = l.sends ? this.links.messageStatus?.(l.sends) : null;
      const events = chat.threads.get(this.project.id);
      const only = l.sending ? sendingHostOnly(events, chat.sending.get(this.project.id)?.find((m) => m.id === l.turn)) : hostOnlyMark(events, l.turn);
      return h("li", { class: `discussion-line${l.mine ? " mine" : ""}${l.reply ? " reply" : ""}${l.comment ? " card-comment" : ""}`, "data-msg": l.key, ...only },
        h("div", { class: "who" }, h("b", {}, l.who), Number.isFinite(l.at) ? ` ${when(new Date(l.at).toISOString())}` : "", jump, status?.words ? h("span", { class: "discussion-status" }, status.words) : null),
        h("div", { class: "text" }, ...this.mediaProse(l.text, !l.comment, l.reply || l.agent)),
        ...(status?.lines ?? []),
        tasks.length ? h("div", { class: "discussion-tasks" }, h("span", { class: "muted" }, "Filed from this:"), ...tasks.map((t) => this.identityPill(t, byId))) : null);
    }));
    const empty = lines.length || !comments ? null : h("p", { class: "muted" }, `No messages about this ${kind} yet.`);
    return h("section", { class: `task-section card-discussion${isEpic(b) ? " epic-discussion" : ""}`, "data-task-section": "discussion", "aria-label": `Chat about this ${kind}` },
      empty, lines.length ? list : null);
  }

  /** What a redraw of the discussion compares: its lines, and who has each message. Clocks count on by themselves. */
  private discussionKey(lines: DiscussionLine[]): string {
    const status = lines.flatMap((l) => (l.sends ? this.links.messageStatus?.(l.sends) ?? [] : []));
    return JSON.stringify([discussionSignature(lines), status.map((s) => [s.words, ...s.lines.map((line) => {
      line.querySelectorAll("[data-since]").forEach((clock) => clock.replaceChildren());
      return line.outerHTML;
    })])]);
  }

  /** The open card's message box, made when the card first shows one and kept until it closes. */
  private composer: CardComposer | null = null;
  private composerHidden = false;
  /** False once the project's drafts were forgotten: the open box's words are then kept nowhere. */
  private draftsStand = () => true;

  /** Put the card's message box at its foot, or take it away where this person may not write. */
  private placeComposer(drawer: HTMLElement | null) {
    const slot = drawer?.querySelector<HTMLElement>(".task-compose") ?? null;
    const id = slot ? this.detail!.id : null;
    if (this.composer && this.composer.card !== id) this.leaveComposer();
    if (!slot || !id) return;
    const fresh = !this.composer;
    const composer = this.composer ??= this.makeComposer(id, slot.dataset.epic === "true");
    if (composer.el.parentElement !== slot) slot.append(composer.el);
    if (fresh) queueMicrotask(() => this.composer === composer && composer.shown());
    // Behind a canvas the box can't be seen, so it stops hearing until the canvas closes.
    if (drawer!.hidden !== this.composerHidden) {
      this.composerHidden = drawer!.hidden;
      voiceMoved();
    }
    const why = cardFailure(this.project.id, id);
    slot.querySelector(".discussion-error")?.remove();
    if (why) slot.prepend(h("p", { class: "discussion-error", role: "alert" }, why));
  }

  private makeComposer(id: string, epic: boolean): CardComposer {
    const stand = this.draftsStand = cardDraftsStand(this.project.id);
    const made: CardComposer = cardComposer({
      project: this.project.id, card: id, epic, draft: cardDraft(this.project.id, id), mentions: this.links.cardMentions,
      keep: (words) => {
        if (stand()) keepCardDraft(this.project.id, id, words);
      },
      send: async (words) => {
        // What was just written, and the answer to it, are at the end.
        this.chatAtEnd = true;
        clearCardFailure(this.project.id, id);
        const bead = this.beads?.find((b) => b.id === id);
        const data = this.detail?.id === id ? this.detail.data : null;
        const holder = (data && !("kind" in data) ? data.bead.assignee : null) || bead?.assignee || null;
        const settled = stand() ? cardPostGoing(this.project.id, id, words) : () => {};
        // What was just sent shows, wherever the card was scrolled.
        if (this.composer === made) this.goToNewest();
        let failure: string | null;
        try {
          failure = await this.links.discuss!(id, words, epic, holder);
        } catch {
          failure = "Not sent.";
        } finally {
          settled();
        }
        if (!failure) return;
        if (this.composer === made) throw { kind: "send", message: failure };
        if (!stand()) return;
        // The card closed or opened again while it went, maybe on the Board the person came back to.
        setCardFailure(this.project.id, id, failure);
        giveBack(this.project.id, id, words);
        if (current?.project.id === this.project.id) current.render();
      },
    });
    // The reason was about the words as they were; editing them takes it away.
    made.el.querySelector(".vc-text")!.addEventListener("input", () => {
      if (clearCardFailure(this.project.id, id)) made.el.parentElement?.querySelector(".discussion-error")?.remove();
    });
    return made;
  }

  /** The card or the Board closed: what was written here waits for it to open again. Its draft has
   *  the words already, but for any still being transcribed. */
  private leaveComposer() {
    const old = this.composer;
    const stand = this.draftsStand;
    this.composer = null;
    if (!old) return;
    old.el.remove();
    void old.release().then((said) => stand() && giveBack(this.project.id, old.card, said, true));
  }

  /** Words for `card` go in its open box; false when it has none. */
  takeBack(card: string, words: string, last: boolean): boolean {
    if (this.composer?.card !== card) return false;
    this.composer.handBack(words, last);
    return true;
  }

  private state(title: string, sub?: string, action?: HTMLElement): HTMLElement {
    return h("div", { class: "board-state" }, h("strong", {}, title), sub ? h("p", {}, sub) : null, action ?? null);
  }

  /** A refresh that failed over a list still on screen: one line, the reason on hover. */
  private refreshNote(e: UiError): HTMLElement {
    const retry = h("button", { type: "button" }, "Try again");
    retry.addEventListener("click", () => this.refresh());
    return h("p", { class: "board-refresh-note", role: "status", title: e.message }, `Couldn't refresh the tasks (${refreshReason(e, this.project.kitchen.host)}). Showing the last list. `, retry);
  }

  private taskRefreshNote(id: string, e: UiError): HTMLElement {
    const reading = this.readingDetails.has(id);
    const retry = h("button", { type: "button" }, reading ? "Trying…" : "Try again");
    retry.disabled = reading;
    retry.addEventListener("click", () => {
      const read = this.readDetail(id);
      this.render();
      void read;
    });
    return h("p", { class: "task-refresh-note", role: "status", title: e.message }, `Couldn't refresh this task (${refreshReason(e, this.project.kitchen.host)}). Showing the last copy. `, retry);
  }

  private errorState(e: UiError): HTMLElement {
    // A Mac Yoke hasn't set up has no bd either: it is installed first.
    const noTool = e.kind === "missing_tool" && /\bbd\b/.test(e.message) && this.project.kitchen.host === "local";
    if (noTool || isNoBeads(e.message)) {
      const init = h("button", { type: "button" }, this.initing ? "Setting up…" : noTool ? "Set up tasks" : "Run bd init");
      init.disabled = this.initing;
      init.addEventListener("click", async () => {
        if (this.initing) return;
        this.initing = true;
        this.generation += 1;
        this.render();
        let ok = true;
        try {
          if (noTool) await this.call("setup_install", { step: "bd" });
          await this.call("bd_init", { id: this.project.id });
        } catch (err) {
          ok = false;
          this.error = asUiError(err);
        } finally {
          this.initing = false;
        }
        if (ok) {
          this.error = null;
          this.beads = undefined;
          this.listed = null;
          forgetList(this.project);
          this.generation += 1;
          // The stale poll's result is dropped; let a fresh one start now.
          this.inflight = null;
        }
        this.render();
        if (ok) this.refresh();
      });
      if (noTool) return this.state("Tasks aren't set up on this Mac yet.", "Yoke adds a small tool that keeps this project's tasks. It needs no account and no agents.", init);
      return this.state("No beads in this folder yet.", `${this.project.folder} has no .beads database. Set it up to track tasks here.`, init);
    }
    const retry = h("button", { type: "button" }, "Try again");
    retry.addEventListener("click", () => this.refresh());
    // Just let in to someone's project: its tasks are still on their way.
    this.drawnAwaited = tasksAwaited(this.project);
    if (e.kind === "not_ready" && this.drawnAwaited) return this.state(this.drawnAwaited, e.message);
    if (isUnreachable(e)) return this.state(`Can't reach ${this.project.kitchen.host}.`, e.message, retry);
    return this.state("Can't read this project's tasks.", e.message, retry);
  }
}

/** Why a read failed, in a few plain words. */
function refreshReason(e: UiError, host: string): string {
  if (e.kind === "timeout") return "bd took too long";
  if (e.kind === "unreachable") return `can't reach ${host}`;
  return "bd failed";
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

let current: Board | null = null;
/** The card the next board to list its beads opens on: from an invite link's `b=`, or ⌘← going back to it. */
let landing: string | null = null;
/** Whether `landing` came from an invite, whose canvas opens with the card. */
let landingInvite = false;
/** The canvas an invite link named (`c=`): opened if the host lists it, else the card's first. */
let landingCanvasId: string | null = null;
/** Words written for a card whose box has since gone: into its box on the shown board, or its draft
 *  until it opens. `last` puts them after what the draft has, as words said after those. */
function giveBack(project: string, card: string, words: string, last = false) {
  if (!words.trim()) return;
  if (current?.project.id === project && current.takeBack(card, words, last)) return;
  const draft = cardDraft(project, card);
  keepCardDraft(project, card, (last ? [draft, words] : [words, draft]).filter(Boolean).join(" "));
}

/** The card and label each project's Board had when it left the screen, which it comes back to. */
const leftOpen = new Map<string, { card: string | null; label: string | null }>();

let landingMissed = () => {};
let landings = 0;

/** `missed`: told when the board has no such card. Gives back what calls it off, unless another
 *  card was asked for since. */
export function landOn(bead: string, invite = true, canvas: string | null = null, missed = () => {}): () => void {
  landing = bead;
  landingInvite = invite;
  landingCanvasId = canvas;
  landingMissed = missed;
  const mine = ++landings;
  return () => {
    if (mine === landings) landing = null;
  };
}

let boardMoved: () => void = () => {};
/** Tell `fn` when the shown board opens or closes a card, or changes its label (Back records each as a place). */
export function onBoardTask(fn: () => void) {
  boardMoved = fn;
}

/** The card open on the shown board, for `project`. */
export function boardTask(project: string): string | null {
  return current?.project.id === project ? current.leaving.card : null;
}

/** The label the shown board is narrowed to, for `project`. */
export function boardLabel(project: string): string | null {
  return current?.project.id === project ? current.labelFilter : null;
}

/** Close the shown board's card, as its X does. */
export function closeBoardTask() {
  void current?.closeTask();
}

/** The board for `project`, polling while shown. Call `stopBoard` when it isn't. */
export function boardView(
  project: Project,
  call: Call,
  room = false,
  tell?: Tell,
  onBeads?: (beads: Bead[], read: number) => void,
  links?: ChatLinks,
  workers?: () => ReadonlyMap<string, Worker[]>,
  startReason?: () => string | null,
  presentation?: DetailPresentation,
  roster?: () => string[],
  informedAgents?: () => string[] | null,
): HTMLElement {
  const label = nextLabel;
  if (current && (current.project.id !== project.id || current.project.folder !== project.folder || !!current.presentation !== !!presentation)) leaveBoard();
  if (!current) {
    current = new Board(project, call, room, tell, onBeads, links, workers, startReason, presentation, roster, informedAgents);
    const left = presentation ? undefined : leftOpen.get(project.id);
    if (left) leftOpen.delete(project.id);
    if (!presentation) current.labelFilter = label;
    nextLabel = null;
    // Sent here to one card or label, it shows that one.
    if (left) current.comeBack(landing === null && label === null ? left.card : null, label ?? left.label);
    current.start();
  } else current.chatChanged();
  return current.el;
}

/** The person went elsewhere: the board stops, and comes back as they left it. */
export function leaveBoard() {
  if (current && !current.presentation) leftOpen.set(current.project.id, current.leaving);
  stopBoard();
}

/** The next Board drawn for `project` shows what it is told to, not what it had when it was left. */
export function forgetLeftBoard(project: string) {
  leftOpen.delete(project);
}

/** The next Board drawn for `project` opens the card it is told to, not the one open when it was left. */
export function forgetLeftCard(project: string) {
  const left = leftOpen.get(project);
  if (left) left.card = null;
}

export function stopBoard() {
  nextLabel = null;
  current?.stop();
  current = null;
}

/** Open a bead's card on the shown board (the chat's bead chips use this). */
export function openBead(id: string) {
  current?.open(id);
}

/** The bead a shared link names: its id, and a task or an epic as the link says. */
function isShared(b: Bead, target: { id: string; kind: "task" | "epic" }): boolean {
  return b.id === target.id && (target.kind === "epic") === (b.issue_type === "epic");
}

export function openSharedBead(project: string, id: string, kind: "task" | "epic", onMissing: () => void) {
  if (current?.project.id === project) current.openShared(id, kind, onMissing);
  else onMissing();
}

window.addEventListener("focus", () => current?.refresh());

function workersKey(m: ReadonlyMap<string, Worker[]>): string {
  return JSON.stringify([...m]);
}

function taskAgent(worker: Worker, name = worker.agent): HTMLElement {
  const details = workerLine([{ ...worker, agent: name }]);
  return h("span", { class: "task-agent", role: "group", "aria-label": details, title: details },
    h("span", { "aria-hidden": "true" }, name));
}


/** The shown board's filter buttons for `project`, for the bar beside the Board tab. */
export function boardFilters(project: string): HTMLElement | null {
  return current && current.project.id === project && !current.presentation ? current.filtersEl : null;
}

/** The label a board made in the next draw starts with. */
let nextLabel: string | null = null;

/** Narrow the shown Board to a label, or the one the caller draws next; null shows every task. */
export function filterBoardLabel(label: string | null) {
  if (current && !current.presentation) current.filterLabel(label);
  else nextLabel = label;
}

/** The project's Show: Epics, Tasks choice as last saved on this Mac. */
function savedKinds(project: string): BoardKinds {
  try {
    return readBoardKinds(JSON.parse(localStorage.getItem(KINDS_KEY + project) ?? "null"));
  } catch {
    return readBoardKinds(null);
  }
}

/** The project's Filter row (size, priority, risk) as last saved on this Mac. */
function savedFacets(project: string): BoardFacets {
  try {
    return readBoardFacets(JSON.parse(localStorage.getItem(FACETS_KEY + project) ?? "null"));
  } catch {
    return readBoardFacets(null);
  }
}

/** The project's "Not updated in" choice as last saved on this Mac. */
function savedStaleFilter(project: string): StaleFilter {
  try {
    return readStaleFilter(JSON.parse(localStorage.getItem(STALE_KEY + project) ?? "null"));
  } catch {
    return readStaleFilter(null);
  }
}
