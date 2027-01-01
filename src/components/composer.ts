// The chat composer: the voice composer (listening bar, Send / Push to talk /
// Speak, Auto-send) plus @-mention autocomplete. There is one for the whole
// window, since it owns the microphone; each project keeps its own draft.

import { composing, sendsNow } from "../sendKey";
import { beadLabel } from "../boardLogic";
import { call, render, setMode, setView, state } from "../app";
import { botSuggestions, routeBot } from "../bots";
import { andList } from "../addAgent";
import { chat, composerAgent, draftRecipients, notedBeads, projectCooks, sendMessage, steerMessage } from "../chat";
import { controlContext, withContext } from "../context";
import { button, h, mount } from "../dom";
import { afterPrefix, codeRanges, formatSpans, quoteRanges, type FormatSpan } from "../markdown";
import { pastedAt, pastedWords } from "../richPasteLogic";
import { offFence } from "../voice/formatLogic";
import { conciergeName } from "../agentLogic";
import { isRemoteAgent, peopleOnly, type Project } from "../logic";
import { listedOwnerAgents } from "./ownerAgents";
import { completions, cookMentionables, leadingMention, mentionables, mentionAt, mentionKey, recipientMentions, splitMentions } from "../thread";
import { SEND_FAILED, toVoiceError } from "../voice/backend";
import { createVoiceComposer, type VoiceComposer } from "../voice/composer";
import type { Look, Run, TextBox } from "../voice/textBox";
import { handover } from "../drag/handover";
import { inlineSketch, hasSketchDrafts } from "./inlineSketch";
import { DRAFT_REPLACED } from "../voice/draftReplaced";
import { attachIcons, attachPngFiles, attachmentChips, attachmentNote, dropAttachments, isUnplaced, messageFor, sentWith, sketchPlace, swapAttachments } from "./attachments";
import { syncTerminalIcon, terminalIcon } from "./terminalDrawer";
import { plusMenu } from "./projectLinks";
import { beadChip } from "./beadChip";
import { icon, iconButton, MemoryIcon, type Icon } from "./icons";
import { X } from "lucide";
import { isBareHelp, leadsWithHelp } from "../help";
import { addressedCook } from "../thread";
import { chooseReply, clearReply, dropReplies, hasReplies, replyFor, swapReplies } from "../replyDrafts";
import { dropThread, heldAt, openThread, parked, placeOf, places } from "../threadOpen";
import { encodeReply, type ReplyReference } from "../replyLogic";
import { threadTurns } from "../chat";
import type { DraftAttachment } from "../attachLogic";
import { eventCame, noting } from "../messageReads";
import { sourceAnchor, sourceAt, sourceImage, sourceWords } from "../replySources";
import { replyQuote } from "./replyQuote";
import { isOwnerAgentMention, whoseAgent } from "../ownerAgentsLogic";
import { answersAgent, answersFindings } from "../chat";
import { chatToEnd, focusKept, knownMentions, mentionWorld, openThreadOf, showInChat, threadReply } from "./chatView";
import { threadToEnd } from "./threadPanel";
import { mentionedAgent } from "../agentMentionLogic";
import { kindOf } from "../agentLogic";
import { used } from "../called";
import { kindIcon } from "./kindIcon";
import { isPersonMention } from "../peopleMentionLogic";
import { isGroupMention, offeredGroups } from "../groupMentionLogic";
import { isLongPaste, withPastes } from "../pasteLogic";
import { libraryRef, withLibraryRef } from "../libraryRefLogic";
import { kindWord, type LibraryItem } from "../libraryLogic";
import { sendsWith } from "../sketchSend";
import { boxEmptied, channelHere, channelName, channelsOf, channelsWritten, choose, currentChannel, isWritten, limitedChannel, onLeaving, onOpened, swapWritten, waitingWords, whereLine, wroteIn } from "./channelsPanel";
import { channelTag, readChannels, type Channel } from "../channelsLogic";
import { memoryId } from "../memoryIdLogic";
import type { SavedMemory } from "../memoryLogic";
import { pointBoxTo } from "./activeOption";
import { emojiMenu } from "./emojiMenu";
import { matchesWords, menuGroups, menuRows, shortDate, stepRow, type MentionItem, type MentionKind, type MenuRow } from "../mentionMenuLogic";
import { Bot, Folder, Hash, Layers, Library, SquareCheck, User } from "lucide";
import { pastedPill } from "./pastedPill";
import { callOwner, isGuestIn, joinedIn, onServer, ownProjects, shutOutWhy } from "../role";
import { voicePrefs } from "../voicePrefs";
import { browserGuest } from "../platform";
import { newMessageId } from "../messageIdLogic";
import { signedInPerson } from "../signin";
import { spelled } from "../spelledName";
import { supportChoices, supportMentionAction, supportTeamNow, type SupportMember } from "../supportTeam";

type Choice = MentionItem;

const KIND_ICONS: Record<MentionKind, Icon> = {
  people: User,
  agents: Bot,
  chats: Hash,
  epics: Layers,
  tasks: SquareCheck,
  library: Library,
  memories: MemoryIcon,
  projects: Folder,
};

/** What the @ menu reads with a command, per project: kept between keystrokes and read again when
 *  older than `MENU_DATA_MS`. */
interface MenuData {
  at: number;
  chats: Channel[];
  library: LibraryItem[];
  memories: SavedMemory[];
  /** Yoke's customer success group, offered in every project of the host's. */
  support: SupportMember[];
}
const MENU_DATA_MS = 10_000;
const menuData = new Map<string, MenuData>();
const menuReads = new Set<string>();

/** `p`'s chats, Library and memories as last read, starting a new read when they are stale. A
 *  read that fails leaves that kind empty, so its group stays hidden. */
function menuDataFor(p: Project, then: () => void): MenuData {
  const had = menuData.get(p.id);
  if ((!had || Date.now() - had.at > MENU_DATA_MS) && !menuReads.has(p.id)) {
    menuReads.add(p.id);
    const quiet = <T,>(cmd: string, fallback: T) => call<T>(cmd, { id: p.id }).catch(() => fallback);
    void Promise.all([
      // channels_list is the host's.
      isGuestIn(p.id) ? Promise.resolve<unknown>(null) : quiet<unknown>("channels_list", null),
      quiet<LibraryItem[]>("library_list", []),
      isGuestIn(p.id) ? Promise.resolve([] as SavedMemory[]) : quiet<SavedMemory[]>("memories_list", []),
    ]).then(([channels, library, memories]) => {
      menuData.set(p.id, {
        at: Date.now(),
        chats: readChannels(channels)?.channels ?? [],
        library: Array.isArray(library) ? library : [],
        memories: Array.isArray(memories) ? memories : [],
        support: [],
      });
    }).finally(() => {
      menuReads.delete(p.id);
      then();
    });
  }
  const data = had ?? { at: 0, chats: [], library: [], memories: [], support: [] };
  // The group is the signed-in person's to reach, whatever project they are in; read only while a
  // pick would open something.
  const support = !browserGuest && supportMentionAction() ? supportTeamNow(signedInPerson()?.user_id ?? null, then) : [];
  // An invited person's channels need no reading: the ones shared with them now.
  return isGuestIn(p.id) ? { ...data, support, chats: channelsOf(p.id).channels } : { ...data, support };
}

/** A memory's row name: its first words, on one line. */
function memoryName(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
}

/** Everything the @ menu offers for `query`, by kind. Guests can pick a cook at the start of their
 *  message. The host can add recipients anywhere. */
function choicesFor(query: string, leading: boolean, data: MenuData): Partial<Record<MentionKind, Choice[]>> {
  const q = query.toLowerCase();
  const pid = current?.id ?? "";
  const titles = new Map(notedBeads(pid).map((b) => [b.id, b.title]));
  const beads: Choice[] = [...(chat.beadIds.get(pid) ?? [])]
    .map((id) => {
      const epic = chat.beadMarks.get(pid)?.get(id)?.epic;
      const kind = epic === undefined ? "Bead" : epic ? "Epic" : "Task";
      const title = titles.get(id);
      return { kind: epic ? "epics" as const : "tasks" as const, insert: "", bead: id, name: `@${beadLabel(id, epic)}`, detail: title ? `${kind} · ${title}` : kind };
    })
    .filter((c) => c.bead.toLowerCase().startsWith(q) || c.bead.slice(c.bead.lastIndexOf("-") + 1).toLowerCase().startsWith(q) || c.name.slice(1).toLowerCase().startsWith(q) || (!!q && matchesWords(q, titles.get(c.bead) ?? "")));
  // The full id tells apart only tasks whose display ids collide; otherwise it's noise.
  for (const c of beads) if (beads.some((o) => o !== c && o.name === c.name)) c.detail += ` · ${c.bead}`;
  const epics = beads.filter((c) => c.kind === "epics");
  const tasks = beads.filter((c) => c.kind === "tasks");
  const now = Date.now();
  const chats: Choice[] = data.chats
    .filter((c) => matchesWords(query, c.name))
    .map((c) => {
      // One word, so the name reads as one reference where it has spaces.
      const tag = channelTag(c.name);
      return { kind: "chats" as const, insert: `${tag} `, name: tag, detail: c.at ? `Chat · ${shortDate(c.at, now)}` : "Chat" };
    });
  const library: Choice[] = [...data.library]
    .sort((a, b) => b.added_at - a.added_at)
    .filter((i) => matchesWords(query, i.title, libraryRef(i.id)))
    .map((i) => ({ kind: "library", insert: `${libraryRef(i.id)} `, name: i.title, detail: `${kindWord(i)} · ${shortDate(i.added_at, now)}` }));
  const memories: Choice[] = data.memories.flatMap((m) => {
    const id = memoryId({ project: pid, source: "saved", storageId: m.key });
    if (!matchesWords(query, m.text, id)) return [];
    return [{ kind: "memories" as const, insert: `${id} `, name: memoryName(m.text), detail: m.said ? shortDate(m.said.at, now) : "" }];
  });
  const guest = isGuestIn(current?.id);
  const knownCooks = !current ? [] : guest
    ? (leading ? cookMentionables(current.id, projectCooks(current)) : [])
    : recipientMentions(current, ownProjects(), projectCooks).filter((m) => m.cook);
  const cooks: Choice[] = completions(query, knownCooks).map((c) => {
    const here = c.project === current?.id;
    const place = state.projects.find((p) => p.id === c.project)?.name ?? "Other project";
    const detail = c.label === c.handle ? (here ? "Agent here" : place) : `${c.label}, ${here ? "agent here" : place}`;
    return { kind: "agents", insert: `@${c.handle} `, name: `@${c.handle}`, detail };
  });
  // A message to an Owner's own agent goes to it alone: an invited person's starts with its name.
  const owned: Choice[] = !current || limitedChannel(current.id) || (guest && !leading) ? [] : knownMentions(current).filter(isOwnerAgentMention)
    .filter((m) => mentionKey(m.handle).startsWith(mentionKey(query)))
    .map((m) => ({ kind: "agents", insert: `@${m.handle} `, name: `@${m.handle}`, detail: guest && m.owned.member === joinedIn(current?.id)?.member ? "Your agent" : whoseAgent(m.owned) }));
  // Anyone can mention the project's other people, anywhere in a message; it doesn't send to them.
  // A guest's message goes to one agent, so a guest is offered only the group of people.
  // Yoke's customer success group: a pick opens a conversation with them beside the chat and writes
  // nothing into the draft.
  const support: Choice[] = supportChoices(data.support, query).map((m) => ({ kind: "people", insert: null, name: spelled(m.name), detail: "Yoke support", data: m }));
  const people = current ? [...personChoices(current, query), ...groupChoices(current, query, !guest), ...support] : [];
  // Guests reach the room's own agents and tasks.
  if (guest) return { people, agents: [...cooks, ...owned], chats, epics, tasks, library };
  // Only this project's Concierge, by the one name it shows everywhere, and the remote agents.
  const remote = ownProjects().filter((x) => x.id !== current?.id && isRemoteAgent(x));
  const here = [current, ...remote].flatMap((x) => (x ? mentionables([x]).slice(0, 1) : []));
  const kitchens: Choice[] = completions(query, here).map((c) => ({ kind: "agents", insert: `@${c.handle} `, name: `@${c.handle}`, detail: state.projects.find((x) => x.id === c.project)?.name ?? "" }));
  const bots: Choice[] = botSuggestions(query, chat.bots).map((s) =>
    s.kind === "alias" ? { kind: "agents", insert: s.insert, name: `@${s.alias}`, detail: "Plow chat" } : { kind: "agents", insert: null, name: "@grok", detail: s.label },
  );
  // The host's other projects on this Mac, each by its Concierge, which a mention sends to.
  const others = ownProjects().filter((x) => x.id !== current?.id && !isRemoteAgent(x));
  const projects: Choice[] = completions(query, others.flatMap((x) => mentionables([x]).slice(0, 1)))
    .map((c) => ({ kind: "projects", insert: `@${c.handle} `, name: state.projects.find((x) => x.id === c.project)?.name ?? `@${c.handle}`, detail: "" }));
  // Two projects of one name are told apart by the handle each inserts.
  for (const c of projects) if (projects.some((o) => o !== c && o.name === c.name)) c.detail = c.insert!.trim();
  return { people, agents: [...kitchens, ...cooks, ...owned, ...bots], chats, epics, tasks, library, memories, projects };
}

/** @all, @all-people and @all-agents, as far as they reach someone from this composer. */
function groupChoices(p: Project, query: string, agents: boolean): Choice[] {
  const known = knownMentions(p);
  const people = known.some((m) => isPersonMention(m) && !m.person.self);
  return completions(query, offeredGroups(known.filter(isGroupMention), { people, agents }))
    .map((m) => ({ kind: "people", insert: `@${m.handle} `, name: `@${m.handle}`, detail: spelled(m.label) }));
}

/** The project's people whose handle starts with `query`, each once, shown by full name and
 *  inserted as the handle the chat shows as theirs; the writer last, to leave themself a reminder. */
function personChoices(p: Project, query: string): Choice[] {
  const q = mentionKey(query);
  const seen = new Set<string>();
  const people = knownMentions(p).filter(isPersonMention);
  return [...people.filter((m) => !m.person.self), ...people.filter((m) => m.person.self)].flatMap((m) => {
    if (!mentionKey(m.handle).startsWith(q) || seen.has(m.label.toLowerCase())) return [];
    seen.add(m.label.toLowerCase());
    return [{ kind: "people" as const, insert: `@${m.handle} `, name: spelled(m.label), detail: m.person.self ? "You" : "" }];
  });
}

interface Built {
  wrap: HTMLElement;
  /** Says whose words are in the box while a project switch settles. */
  note: HTMLElement;
  /** Names who the draft will reach when that isn't the Concierge. */
  to: HTMLElement;
  /** Asks where the words go once the channel they were written for isn't the one on screen. */
  where: HTMLElement;
  vc: VoiceComposer;
  text: TextBox;
  terminal: HTMLButtonElement;
  attach: HTMLButtonElement[];
  /** Shows + while the project on screen may link others; null in the web app. */
  plus: ((p: Project) => void) | null;
  /** Holds the task the shown project's next message is about, as a pill, inside the box. */
  ref: HTMLElement;
  /** Holds what's attached to the shown project's next message, inside the message box. */
  strip: HTMLElement;
  /** Holds the long pastes in the next message, as pills, inside the box. */
  pasted: HTMLElement;
  /** Holds why attaching failed, or the Screen Recording card, above the box. */
  attachNote: HTMLElement;
  sketch: HTMLElement;
}

let built: Built | null = null;
/** The project the composer writes to; lags `shown` while a switch settles. */
let current: Project | null = null;
let shown: Project | null = null;
let switching = false;
/** The next send steers (⌥↩): typed into the agent mid-task instead of queued. */
let steerNext = false;
const drafts = new Map<string, string>();
/** The last failed send in each project: what it sent, when, and the id a retry of it sends under. */
const retries = new Map<string, { same: string; at: number; id: string }>();
/** How long a failed send's id waits for its retry: a send much later is a new message. */
const RETRY_MS = 10 * 60_000;
/** The task each project's next message is about: sent as "re: <id> " ahead of the words. */
const refs = new Map<string, string>();
/** Task mentions selected for each draft. */
const taskMentions = new Map<string, string[]>();
/** Long pastes in each project's next message, sent after the words. One object per paste, so
 *  two identical pastes stay two. */
const pastes = new Map<string, { text: string }[]>();
/** Sends holding their words while an earlier message from the same project goes: the box is empty
 *  by then, and only the send has them. */
let waitingSends = 0;
/** The box is letting its words go to another composer: neither it nor the drafts hold them yet. */
let lettingGo = false;
export function hasComposerDrafts(): boolean {
  // A Viewer's composer shows no draft, so none holds anything up.
  if (state.role === "guest" && !!state.joined?.length && state.joined.every((v) => v.access === "viewer")) return false;
  // A message sent before the box was lent out is still only in its send until it goes or comes back.
  return hasSketchDrafts() || hasReplies() || switching || lettingGo || waitingSends > 0 || going.size > 0 || [...pastes.values()].some((list) => list.length > 0) || !!built?.text.value.trim() || [...drafts].some(([id, text]) => (id !== current?.id || !built) && !!text.trim()) || [...taskMentions.values()].some(ids => ids.length > 0);
}

/** A message being sent: what it carries is still listed until it has gone. */
interface Going {
  pasted: { text: string }[];
  mentions: string[];
  about?: string;
  reply?: ReplyReference;
  sent: DraftAttachment[];
  /** It came back, and its words aren't in the box again yet. */
  returning: boolean;
  over: Promise<void>;
}
/** The thread the message box is asked to write in. */
let shownPlace = "";

/** Move what project `id`'s box holds to where it was written, and take up what `to` holds. The
 *  box's own words are in its draft by now. */
function swapPlace(id: string, to: string) {
  const from = placeOf(id);
  if (from === to) return;
  const swap = <T>(map: Map<string, T>) => {
    const was = map.get(id);
    const now = map.get(parked(id, to));
    map.delete(id);
    map.delete(parked(id, to));
    if (was !== undefined) map.set(parked(id, from), was);
    if (now !== undefined) map.set(id, now);
  };
  for (const map of [drafts, refs, taskMentions, pastes, retries] as Map<string, unknown>[]) swap(map);
  swapReplies(swap);
  swapAttachments(swap);
  swapWritten(swap);
  if (to) places.set(id, to);
  else places.delete(id);
}

/** Back to the channel's own words at once, for something that writes there. */
function toChannel(p: Project) {
  dropThread();
  shownPlace = "";
  if (!placeOf(p.id) || going.has(p.id)) return;
  const live = built && current?.id === p.id ? built : null;
  if (live) drafts.set(p.id, live.text.value);
  swapPlace(p.id, "");
  if (live) take(live, p, "");
}

/** The one on its way from each project. */
const going = new Map<string, Going>();

/** Files, pastes and task mentions not already going out can be sent without words. `placed` leaves
 *  out a sketch whose channel nobody knows. */
function canSendEmpty(id: string | undefined, placed = false): boolean {
  if (!id) return false;
  const g = going.get(id);
  return !!pastes.get(id)?.some((x) => !g?.pasted.includes(x))
    || !!taskMentions.get(id)?.some((x) => !g?.mentions.includes(x))
    || messageFor(id, "").sent.some((x) => !g?.sent.includes(x) && !(placed && isUnplaced(x)));
}

/** Whether project `id`'s next message carries something besides its words; what a message on its
 *  way carries isn't the next one's. `placed` is canSendEmpty's. */
function carries(id: string | undefined, placed = false): boolean {
  if (!id) return false;
  const g = going.get(id);
  const reply = replyFor(id);
  return canSendEmpty(id, placed)
    || (refs.has(id) && refs.get(id) !== g?.about)
    || (!!reply && reply !== g?.reply);
}
/** The project the box's words, spoken ones included, belong to until it has let them all go. */
let wordsOf: string | null = null;
/** Counts the times the box gave its words up, to a project switch or another composer. */
let handedOff = 0;
/** The box's draft is being put back, or a pill's words moved into it: nothing is being written. */
let restoring = false;
/** The draft as it was before the edit under way, to tell writing from taking words out. */
let before = "";
function puttingBack(f: () => void) {
  restoring = true;
  try {
    f();
  } finally {
    restoring = false;
  }
}
onLeaving((id) => {
  noteBox();
  if (built && current?.id === id) built.vc.controller.holdSend();
});

onOpened((id) => {
  // On a touch screen the caret would bring up the keyboard over the channel just opened.
  if (!built || window.matchMedia?.("(pointer: coarse)")?.matches) return;
  aim = { project: id, at: Infinity };
  aimBox(built);
});

/** Keep the note of where the box's content was written true to what it holds: none once it is
 *  empty, and the channel on screen for anything that came without saying. A sketch whose channel
 *  nobody knows, alone in the box, is noted nowhere: Send asks about it wherever the chat is. */
function noteBox() {
  const p = current;
  if (!built || !p || switching || restoring || going.get(p.id)?.returning) return;
  if (!built.text.value.trim() && !carries(p.id)) boxEmptied(p.id);
  else if (!isWritten(p.id) && (built.text.value.trim() || carries(p.id, true))) wroteIn(p.id);
}

/** What the box's place asks when the channel on screen, or the one written for, is gone. */
function whereFor(p: Project, words: boolean): HTMLElement | null {
  const was = waitingWords(p.id);
  // With no words to send, only a channel that is gone needs another.
  if (!words && was?.channel !== currentChannel(p.id)) return null;
  return was && whereLine(p.id, was, words, (channel) => {
    choose(p.id, channel);
    built?.text.focus();
  }, placeOf(p.id) ? currentChannel(p.id) : undefined);
}

/** The composer of someone who can't write in the project: greyed, saying `why`, with nothing to type
 *  into or send. */
function greyed(why: string, name = why, above: HTMLElement | null = null): HTMLElement {
  const box = h("textarea", { class: "composer-view-only", rows: "1", placeholder: why, "aria-label": `Message: ${name}` }) as HTMLTextAreaElement;
  box.disabled = true;
  return h("div", { class: "composer-wrap view-only" }, h("div", { class: "col" }, above, box));
}

/** `place`: the thread to write in. The one box moves to the open thread, so the channel says so. */
export function composer(p: Project, place = ""): HTMLElement {
  const joined = isGuestIn(p.id) ? joinedIn(p.id) : undefined;
  const ended = joined && shutOutWhy(joined);
  if (ended) return greyed(callOwner(ended, p.id));
  if (joined?.access === "viewer") return greyed("You can view only", "you can view only", whereFor(p, false));
  if (mic.parked) return h("div", { class: "composer-wrap" }, h("div", { class: "col" }, h("p", { class: "handoff note" }, "Writing in the selection’s chat…")));
  if (!place && openThread(p.id)) {
    const back = button(`Message ${channelName(p.id, currentChannel(p.id))} instead`, () => {
      aim = { project: p.id, at: Infinity };
      dropThread();
      render();
      if (built) aimBox(built);
    }, "link");
    return h("div", { class: "composer-wrap" }, h("div", { class: "col" }, h("p", { class: "handoff note" }, "Writing in the thread. ", back)));
  }
  built ??= build();
  const moved = shown?.id !== p.id || shownPlace !== place;
  shown = p;
  shownPlace = place;
  if (moved) movedOn();
  syncTerminalIcon(built.terminal, p);
  built.plus?.(p);
  showRef(built);
  built.vc.refresh();
  if (!current) take(built, p, landing(p.id, place));
  if (current?.id === p.id) {
    // Each draw: switching channels can change who the box writes to.
    label(built, (current = p));
    showAttached(built, p);
  }
  if ((current?.id !== p.id || placeOf(p.id) !== place) && !switching) void switchTo(built);
  return built.wrap;
}

/** What is attached to the message, why something couldn't be, and the open sketch. */
function showAttached(b: Built, p: Project) {
  b.strip.replaceChildren(...[attachmentChips(p)].filter((x) => x !== null));
  b.attachNote.replaceChildren(...[attachmentNote(p)].filter((x) => x !== null));
  // Anyone who may write can sketch; draw() refuses a Viewer.
  const sketch = placeOf(p.id) === sketchPlace(p.id) ? inlineSketch(p.id) : null;
  b.sketch.replaceChildren(...(sketch ? [sketch] : []));
  // An open sketch changes how the composer fits a short window (styles.css).
  b.wrap.classList.toggle("sketching", !!sketch);
}

/** Ends a wait for a message on its way: the person went somewhere else meanwhile. */
let movedOn = () => {};
/** Where project `id`'s box can go now to get to `place`: a message on its way may still come back to
 *  the words it was sent from, so until it is sent the box stays with those. */
const landing = (id: string, place: string) => (going.has(id) ? placeOf(id) : place);

function take(b: Built, p: Project, place: string) {
  current = p;
  wordsOf = p.id;
  swapPlace(p.id, place);
  // Before the draft goes in: words put in the box can start Auto-send's countdown.
  b.vc.controller.reloadAutoSend();
  puttingBack(() => setDraft(b, drafts.get(p.id) ?? ""));
  // The box has them now: what is kept from here on came back while it was letting go.
  drafts.delete(p.id);
  label(b, p);
  showRef(b);
  showAttached(b, p);
  showPastes(b);
}

/** The pills for the long pastes in the next message of the project the box writes to. */
function showPastes(b: Built) {
  const p = current;
  const list = (p && pastes.get(p.id)) ?? [];
  const without = (paste: { text: string }) => {
    if (!p) return;
    const left = (pastes.get(p.id) ?? []).filter((x) => x !== paste);
    if (left.length) pastes.set(p.id, left);
    else pastes.delete(p.id);
    showPastes(b);
    b.vc.refresh();
  };
  b.pasted.replaceChildren(
    ...(list.length ? [h("div", { class: "paste-strip" }, ...list.map((paste, i) => pastedPill(paste.text, i + 1, {
      asText: () => {
        // The box may have moved to another project while the dialog was open.
        const here = current?.id === p?.id;
        // Still written where it was pasted.
        puttingBack(() => {
          without(paste);
          if (here) insertAtCaret(b, paste.text);
        });
        if (here) showTo(b);
        else if (p && state.projects.some((x) => x.id === p.id)) drafts.set(p.id, [drafts.get(p.id) ?? "", paste.text].filter(Boolean).join("\n"));
      },
      remove: () => {
        without(paste);
        b.text.focus();
      },
    })))] : []),
  );
  // A paste goes after the words, so it can give a bare @name something to say.
  showTo(b);
}

/** Put `words` where the caret was last in the box (it keeps it while unfocused), caret after them. */
function insertAtCaret(b: Built, words: string) {
  const from = b.text.selectionStart ?? b.text.value.length;
  const to = b.text.selectionEnd ?? from;
  setDraft(b, b.text.value.slice(0, from) + words + b.text.value.slice(to));
  b.text.focus();
  b.text.setSelectionRange(from + words.length, from + words.length);
}

/** The quote above the box, with a copy of it as first built. */
let shownQuote: ReturnType<typeof noting<HTMLElement>> & { first: Node } | null = null;

/** The pill for the task the message is about, over the words of the project it writes to. */
function showRef(b: Built) {
  const p = current;
  const id = p && refs.get(p.id);
  if (!p) {
    b.ref.replaceChildren();
    return;
  }
  const remove = iconButton(X, `Don't write about ${id}`, () => {
    refs.delete(p.id);
    showRef(b);
    b.text.focus();
  }, "attach-x");
  const mentions = (taskMentions.get(p.id) ?? []).map((task) => h("span", { class: "ref-chip" }, beadChip(task, p.id), iconButton(X, `Remove mention of ${task}`, () => {
    taskMentions.set(p.id, (taskMentions.get(p.id) ?? []).filter((x) => x !== task));
    showRef(b);
    setDraft(b, b.text.value);
    b.text.focus();
  }, "attach-x")));
  const reply = replyFor(p.id);
  const events = chat.threads.get(p.id) ?? [];
  const anchor = () => reply && sourceAnchor(chat.threads.get(p.id) ?? [], reply);
  const quote = reply ? noting(false, () => focusKept(replyQuote(reply, anchor() ? () => { const at = anchor(); if (at) showInChat(p.id, at); } : null, () => {
    clearReply(p.id);
    showRef(b);
    b.text.focus();
  }, sourceImage(events, reply), p.id, sourceWords(events, reply)), `quote:${reply.source}:${reply.image ?? ""}`)) : null;
  // One built the same stays on the page: a button replaced while Space is down never gets its click. It is
  // compared as first built, since a pull request's pill fills in later; `eventCame` reads that again.
  if (!quote || !shownQuote || shownQuote.value !== b.ref.firstElementChild || !shownQuote.first.isEqualNode(quote.value) || !eventCame(shownQuote.made))
    shownQuote = quote && { ...quote, first: quote.value.cloneNode(true) };
  mount(b.ref, [
    shownQuote?.value,
    ...(id ? [h("div", { class: "ref-strip" }, h("span", { class: "ref-chip" }, h("span", { class: "ref-re" }, "re:"), beadChip(id, p.id), remove))] : []),
    ...(mentions.length ? [h("div", { class: "ref-strip task-mentions", style: "flex-wrap: wrap; gap: 8px" }, ...mentions)] : []),
  ]);
  focusKept(b.ref, "ref");
  // A chosen Reply can change who the message reaches.
  showTo(b);
  label(b, p);
}

/** How often a waiting draft's "Goes to" line is worked out again. */
const TO_REFRESH_MS = 15_000;

/** The message the words typed in `p`'s composer go out as, with what's attached to it now. */
function assemble(p: Project, text: string) {
  const g = going.get(p.id);
  const about = refs.get(p.id) === g?.about ? undefined : refs.get(p.id);
  const mentions = taskMentions.get(p.id)?.filter((x) => !g?.mentions.includes(x));
  const pasted = (pastes.get(p.id) ?? []).filter((x) => !g?.pasted.includes(x));
  // References are context, never leading @names that could route to an agent.
  const references = [...new Set([...(about ? [about] : []), ...(mentions ?? [])])];
  // Pastes go after the words, each fenced on lines of its own, so the agent reads all of it.
  // A leading agent's name still says who it's for, so the references go after it.
  const lead = references.length ? leadingMention(text) : null;
  const split = lead && projectCooks(p).some((c) => c.name.toLowerCase() === lead[1].toLowerCase()) ? lead[0].length : 0;
  const words = references.reduceRight((w, id) => withRef(id, w), split ? text.slice(split).trimStart() : text);
  const outgoing = messageFor(p.id, withPastes([text.slice(0, split).trim(), words].filter(Boolean).join(" "), pasted.map((x) => x.text)), g?.sent);
  return { about, mentions, pasted, references, outgoing };
}

/** Asks where the words go, when Send has to wait for that. Drawn again only when it changes, so a
 *  redraw doesn't take the focus off its buttons. */
function showWhere(b: Built) {
  const p = current;
  // While a message goes, the box can still hold the words of a thread that was left: they stay with it.
  const leavingThread = (id: string) => shown?.id === id && !!placeOf(id) && placeOf(id) !== shownPlace;
  const was = p && (leavingThread(p.id) ? null : waitingWords(p.id));
  const words = !!b.text.value.trim() || carries(p?.id);
  const key = was ? JSON.stringify([p.id, was, words, channelName(p.id, was.channel), channelsOf(p.id).channels.map((c) => [c.id, c.name])]) : "";
  if (b.where.dataset.key === key) return;
  b.where.dataset.key = key;
  b.where.replaceChildren(...[was ? whereFor(p, words) : null].filter((x) => x !== null));
  b.vc.refresh();
}

/** Brings what the box says of its draft up to date: where the words go, and who they reach. */
function showTo(b: Built) {
  noteBox();
  showWhere(b);
  nameRecipients(b);
}

/** Names who the draft will reach when that isn't the Concierge, worked out as the send will. */
function nameRecipients(b: Built) {
  const p = current;
  const reply = p ? answering(p) : null;
  const text = b.text.value;
  const names = p ? draftRecipients(p, assemble(p, text).outgoing.message, reply ? encodeReply(reply) : undefined, text, !!placeOf(p.id)) : [];
  const said = names.length ? `Goes to ${andList(names)}` : "";
  if (b.to.textContent !== said) b.to.textContent = said;
  b.to.hidden = !said;
}

/** What the next message answers: its chosen Reply, else the thread it is written in. */
const answering = (p: Project): ReplyReference | null => {
  const chosen = replyFor(p.id);
  return (chosen !== going.get(p.id)?.reply ? chosen : null)
    ?? (placeOf(p.id) ? threadReply(p, placeOf(p.id)) : null);
};

/** Who `text` would reach from the box, as its "Goes to" line works it out. */
function reaches(p: Project, text: string): string[] {
  const reply = answering(p);
  return draftRecipients(p, assemble(p, text).outgoing.message, reply ? encodeReply(reply) : undefined, text, !!placeOf(p.id));
}

/** Everyone a draft is to: who it reaches, and those its "Goes to" line leaves out, the people it
 *  names and Help or a Plow bot it starts with. A name alone counts too, which reaches no one until
 *  words follow it. */
function addressees(p: Project, text: string): string[] {
  const bot = routeBot(text, chat.bots);
  const first = bot ? bot.alias : leadsWithHelp(text) ? "help" : "";
  const to = reaches(p, text);
  const said = splitMentions(text, [...mentionWorld(p).known]).filter((r) => r.mention).map((r) => mentionKey(r.text));
  // Apart from its label: an agent spoken to can also be the one the words would go to anyway.
  const spoken = addressedCook(text, projectCooks(p));
  return [first, ...(to.length ? to : reaches(p, `${text}\nx`)), ...new Set(said), ...(spoken && to.includes(spoken.label) ? [`named ${spoken.name}`] : [])];
}

/** The message as sent: the task it's about, if any, ahead of the words. */
function withRef(id: string | undefined, text: string): string {
  return id ? afterPrefix(`re: ${id}`, text) : text;
}

/** What `answering` gives, from whoever gets the reply: a helper's answer has the helper's name on it,
 *  but a reply goes to whoever was asked first. */
function answeringWhom(p: Project): ReplyReference | null {
  const ref = answering(p);
  const asked = ref?.source.startsWith("reply|") && threadTurns(p.id).find((t) => t.id === ref.id)?.label;
  return ref && asked ? { ...ref, from: asked } : ref;
}

/** Who the box writes to: the Concierge, by its name as it is now, or the agent a channel has instead. */
function label(b: Built, p: Project) {
  // Here, what the message answers goes by who gets it.
  const answering = answeringWhom;
  const guest = isGuestIn(p.id);
  const alone = peopleOnly(p, state.status.get(p.id));
  const hint = alone && !listedOwnerAgents(p).length ? "" : ` — @ to ask ${guest ? "one agent" : "several agents"}`;
  // With no agent named, a message in a project on the server, or in one without agents, is to
  // its people: it has no Concierge.
  const to = composerAgent(p)?.label ?? (onServer(p.id) || alone ? p.name : conciergeName(p));
  const answered = placeOf(p.id) ? answering(p) : null;
  // Words that answer an agent and name none can go to the Concierge instead, or be refused: an
  // invited person's, or anyone's to a researcher's findings.
  const answers = answered?.source.startsWith("reply|") ? encodeReply(answered) : undefined;
  const name = (guest ? answersAgent : answersFindings)(p, answers) ? draftRecipients(p, "Hi", answers)[0] : answers && answered?.from;
  const whom = name ? ` to ${name}` : "";
  const channel = channelHere(p.id);
  b.text.placeholder = placeOf(p.id) ? `Reply${whom} in this thread…${alone ? "" : ` @ to ask ${guest ? "one agent" : "several agents"}`}` : `Message ${to}${channel ? ` in #${channel}` : ""}${hint}`;
  withContext(b.wrap.querySelector(".vc-box")!, controlContext(`Write to ${p.name}'s ${to}`, p));
}

/**
 * Move the composer to the shown project. Words still being transcribed for the old
 * one go into its draft (the box is disabled meanwhile, briefly), then the new
 * project's draft comes in. Repeats if the user switched again while it settled.
 */
async function switchTo(b: Built) {
  switching = true;
  b.vc.setDisabled(true);
  try {
    while (current && shown && (current.id !== shown.id || placeOf(current.id) !== shownPlace)) {
      const old = current;
      // The person can move on while the box lets go; the next time round takes them there.
      const [to, place] = [shown, landing(shown.id, shownPlace)];
      if (old.id === to.id && going.has(to.id)) {
        b.note.textContent = "Sending your last message…";
        b.note.hidden = false;
        await Promise.race([going.get(to.id)!.over, new Promise<void>((done) => (movedOn = done))]);
        continue;
      }
      handedOff += 1;
      b.note.textContent = `Finishing what you said${old.id === to.id ? "" : ` to ${old.name}`}…`;
      b.note.hidden = false;
      const words = await b.vc.controller.handOff();
      keepDraft(old.id, words);
      take(b, to, place);
    }
  } finally {
    switching = false;
    b.note.hidden = true;
    b.vc.setDisabled(false);
    aimBox(b);
  }
}

/**
 * The main composer lent to another (drag to chat): while parked it is torn
 * down, so two composers never listen or hear ⌘ at once. Letting go keeps its
 * words (waiting for any still being transcribed) in its project's draft;
 * taking back builds it afresh on the next render.
 */
const mic = handover({
  letGo: async () => {
    // A project switch in progress still writes to the built composer.
    while (switching) await new Promise((r) => setTimeout(r, 50));
    const b = built;
    built = null;
    const p = current;
    current = null;
    handedOff += 1;
    lettingGo = !!b;
    try {
      render();
    } finally {
      // A redraw that fails still lets the words go to the drafts, and stops holding up updates.
      if (b) {
        try {
          const words = await b.vc.controller.release();
          if (p) keepDraft(p.id, words);
        } finally {
          lettingGo = false;
          b.vc.destroy();
        }
      }
    }
  },
  takeBack: () => render(),
});
export const parkComposer = (by: object) => mic.park(by);
export const unparkComposer = (by: object, before: () => Promise<void>) => mic.unpark(by, before);

/** After the window is redrawn: the composer listens only while it is on the page. */
export function composerShown() {
  built?.vc.refreshFront();
}

/** Keep `words` as a project's draft, after any sent earlier that came back meanwhile. */
function keepDraft(id: string, words: string) {
  if (state.projects.some((x) => x.id === id)) drafts.set(id, [drafts.get(id) ?? "", words].filter(Boolean).join(" "));
}

/** Forget drafts of projects that are gone. */
export function dropComposers(keep: Set<string>) {
  const gone = (id: string) => !keep.has(id.split("\0")[0]);
  for (const id of places.keys()) if (gone(id)) places.delete(id);
  for (const id of drafts.keys()) if (gone(id)) drafts.delete(id);
  for (const id of refs.keys()) if (gone(id)) refs.delete(id);
  for (const id of taskMentions.keys()) if (gone(id)) taskMentions.delete(id);
  for (const id of pastes.keys()) if (gone(id)) pastes.delete(id);
  dropAttachments(keep);
  dropReplies(keep);
}

/**
 * Write about a task: `p`'s next message is about `id`, shown as a pill over the draft
 * (it replaces the task an earlier click picked), then the chat shows with the caret at
 * the start of the words.
 */
export function referTo(p: Project, id: string) {
  toChannel(p);
  const live = built && current?.id === p.id ? built : null;
  const before = live ? live.text.value : (drafts.get(p.id) ?? "");
  // "re: <one of the project's tasks> " typed at the start gives way to the pill.
  const earlier = /^re: (\S+) /.exec(before);
  const task = earlier && (earlier[1] === id || chat.beadIds.get(p.id)?.has(earlier[1]));
  const text = (task ? before.slice(earlier[0].length) : before).trimStart();
  refs.set(p.id, id);
  applyDraft(p, text);
}

/** Puts a reference to a Library item at the end of `p`'s draft and shows the chat, caret after it. */
export function addLibraryRef(p: Project, ref: string) {
  toChannel(p);
  const live = built && current?.id === p.id ? built : null;
  const text = withLibraryRef(live ? live.text.value : (drafts.get(p.id) ?? ""), ref);
  applyDraft(p, text, text.length);
}

/** Words chosen from a message, as a Markdown quote: one `>` line for each of their lines. */
export function quoteLines(text: string): string {
  return text.trim().split(/\r?\n/).map((line) => (line.trim() ? `> ${line.trimEnd()}` : ">")).join("\n");
}

/** Quote `selected`, from the message shown as `key`, at the end of what is drafted for it, then an
 *  empty line with the caret on it. */
export function replyQuoting(p: Project, selected: string, key = "") {
  draftFor(p, key, (draft) => `${draft.trimEnd()}${draft.trim() ? "\n\n" : ""}${quoteLines(selected)}\n\n`);
}

/** Rewrite what is drafted in the thread of the message shown as `key`, or in the channel for one with
 *  no thread, and go there. A draft about an agent's own words answers that agent. */
function draftFor(p: Project, key: string, edit: (draft: string) => string) {
  const id = key.split("#")[0];
  const root = id && openThreadOf(p, id) ? openThread(p.id)!.root : "";
  if (!root) toChannel(p);
  if (key) {
    const about = sourceAt(chat.threads.get(p.id) ?? [], key);
    const held = root ? heldAt(p.id, root) : p.id;
    if (about && !about.source.startsWith("message|")) chooseReply(held, about);
    // As a press of Reply does, this replaces what an earlier one left chosen there.
    else clearReply(held);
    if (placeOf(p.id) === root && built && current?.id === p.id) showRef(built);
  }
  if (root && placeOf(p.id) !== root) {
    // The box takes these words up as it moves there.
    drafts.set(parked(p.id, root), edit(drafts.get(parked(p.id, root)) ?? ""));
    aim = { project: p.id, at: Infinity };
    setView("chat");
    if (built) aimBox(built);
    return;
  }
  const live = built && current?.id === p.id ? built : null;
  const text = edit(live ? live.text.value : drafts.get(p.id) ?? "");
  applyDraft(p, text, text.length);
}

/** Put `text`, a message that didn't go, back in the box of `p`'s channel to edit. Changes nothing and
 *  says why when words are drafted there: joined to them, it could go to someone else. */
export function editAgain(p: Project, text: string): string | null {
  // Until a thread's reply has gone, the box stays with the thread's words.
  if (placeOf(p.id) && going.has(p.id)) return "Your reply in the thread is still sending. Press Edit again once it has gone.";
  const live = built && current?.id === p.id && !placeOf(p.id) ? built : null;
  if ((live ? live.text.value : (drafts.get(heldAt(p.id, "")) ?? "")).trim()) return "Send or clear what's in the channel's message box first, then press Edit.";
  draftFor(p, "", () => text);
  return null;
}

/** Put `text`, one of `examples`, in `p`'s box to change or send. It takes the place of another example
 *  left as it was, and goes under anything the person wrote. */
export function writeExample(p: Project, text: string, examples: string[]) {
  draftFor(p, "", (draft) => {
    const all = draft.trimEnd();
    const left = examples.find((e) => all === e || all.endsWith(`\n\n${e}`));
    const own = (left ? all.slice(0, -left.length) : all).trimEnd();
    return own ? `${own}\n\n${text}` : text;
  });
}

/** Stage an editable correction; the person still chooses when to send it. */
export function writeDecisionChange(p: Project, key: string, summary: string) {
  draftFor(p, key, (before) => `${before}${before ? "\n\n" : ""}Change the decision in msg-${key}: ${summary}\nMy choice: `);
}

function applyDraft(p: Project, text: string, at = 0) {
  const live = built && current?.id === p.id ? built : null;
  if (live) {
    setDraft(live, text);
    wroteIn(p.id);
    showRef(live);
  } else {
    drafts.set(p.id, text);
    wroteIn(p.id);
  }
  aim = { project: p.id, at };
  setView("chat");
  // The box may still be moving over from another project; that switch aims it when done.
  if (built) aimBox(built);
  else aim = null;
}

/** Open the thread `ref`'s message is in, to write there. One of a single picture is quoted, to say
 *  which, and so is a message picked in its open thread, and an agent's own words, which the message then
 *  answers whoever else it names. A message with no thread is quoted in the channel, whose words already
 *  drafted stay. */
export function replyTo(p: Project, ref: ReplyReference, channel = currentChannel(p.id)) {
  const from = openThread(p.id)?.root;
  if (openThreadOf(p, ref.id)) {
    const root = openThread(p.id)!.root;
    const held = heldAt(p.id, root);
    if (ref.image !== undefined || from === root || !ref.source.startsWith("message|")) chooseReply(held, ref);
    // The press replaces what an earlier one left chosen there.
    else clearReply(held);
    if (placeOf(p.id) === root && built && current?.id === p.id) showRef(built);
    aim = { project: p.id, at: Infinity };
    setView("chat");
    if (built) aimBox(built);
    return;
  }
  toChannel(p);
  chooseReply(p.id, ref);
  wroteIn(p.id, channel);
  const end = built && current?.id === p.id ? built.text.value.length : (drafts.get(p.id)?.length ?? 0);
  if (built && current?.id === p.id) showRef(built);
  aim = { project: p.id, at: end };
  setView("chat");
  if (built) aimBox(built);
  else aim = null;
}

/** Where the caret goes once the composer is writing to that project. Used once: by
 *  `referTo` itself, or by the switch under way, whichever project that lands on. */
let aim: { project: string; at: number } | null = null;
function aimBox(b: Built) {
  if (!aim || switching) return;
  const a = aim;
  aim = null;
  if (current?.id !== a.project || !b.text.isConnected) return;
  b.text.focus();
  const at = Math.min(a.at, b.text.value.length);
  b.text.setSelectionRange(at, at);
}

/** Through the composer's own input path, so it resizes and its controller hears it. */
/** How many characters of `now` an edit of `before` at one place left as they were. A letter whose
 *  case alone changed counts as left, so a tool that changes the case of everything keeps the words. */
function keptOf(before: string, now: string): number {
  const most = Math.min(before.length, now.length);
  const same = (a: string, b: string) => a === b || a.toLowerCase() === b.toLowerCase();
  let start = 0;
  while (start < most && same(before[start], now[start])) start += 1;
  let end = 0;
  while (end < most - start && same(before[before.length - 1 - end], now[now.length - 1 - end])) end += 1;
  return start + end;
}

function setDraft(b: Built, text: string) {
  before = b.text.value;
  b.text.value = text;
  b.text.dispatchEvent(new Event("input"));
}

// A sketch sent from its canvas goes as one written here would: same recipients, thread and Stop.
sendsWith((id, thread, words) => {
  const b = built;
  if (!b || current?.id !== id || placeOf(id) !== thread || switching || going.has(id) || b.text.value.trim() || pastes.get(id)?.length || taskMentions.get(id)?.length) return false;
  setDraft(b, words);
  b.vc.controller.sendNow();
  return true;
});

/** The draft's runs: its code (from {@link codeRanges}), outside it the mentions in `mentions`, its
 *  quotes and its formats. `agentKind` says what runs the agent a mention names ("" when not known), or
 *  undefined when it names no agent. */
export function draftMarks(draft: string, mentions: { text: string; mention: boolean }[], agentKind: (written: string) => string | undefined = () => undefined): Run[] {
  const ranges: { start: number; end: number; mark: "pill" | "code" | "tick"; agent?: string }[] = codeRanges(draft).map((r) => ({ start: r.start, end: r.end, mark: r.kind }));
  let at = 0;
  for (const m of mentions) {
    const start = at;
    at += m.text.length;
    if (m.mention && !ranges.some((r) => r.mark !== "pill" && r.start < at && start < r.end)) {
      const agent = agentKind(m.text);
      ranges.push({ start, end: at, mark: "pill", ...(agent === undefined ? {} : { agent }) });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const out: Run[] = [];
  let last = 0;
  for (const r of ranges) {
    if (r.start > last) out.push({ text: draft.slice(last, r.start) });
    out.push({ text: draft.slice(r.start, r.end), mark: r.mark, ...(r.agent === undefined ? {} : { agent: r.agent }) });
    last = r.end;
  }
  if (last < draft.length) out.push({ text: draft.slice(last) });
  return formatted(quoted(out, quoteRanges(draft)), formatSpans(draft));
}

/** `runs` cut where a format or its markers start or end, each piece with the looks it shows in. A
 *  pill stays whole and keeps its own. */
export function formatted(runs: Run[], spans: readonly FormatSpan[]): Run[] {
  const looks: { start: number; end: number; look: Look }[] = [];
  for (const s of spans) {
    if (s.kind === "strong" || s.kind === "em" || s.kind === "del" || s.kind === "heading") {
      looks.push({ start: s.start, end: s.end, look: s.kind });
      looks.push({ start: s.start, end: s.start + s.open, look: "mark" }, { start: s.end - s.close, end: s.end, look: "mark" });
    } else if (s.kind === "ul") looks.push({ start: s.start, end: s.start + 1, look: "bullet" });
  }
  if (!looks.length) return runs;
  const cuts = [...new Set(looks.flatMap((l) => [l.start, l.end]))].sort((a, b) => a - b);
  looks.sort((a, b) => a.start - b.start);
  const out: Run[] = [];
  let at = 0;
  let cut = 0;
  let next = 0;
  let open: typeof looks = [];
  for (const r of runs) {
    const end = at + r.text.length;
    const whole = !!r.mark && r.mark !== "code";
    for (let from = at; from < end; ) {
      while (cut < cuts.length && cuts[cut] <= from) cut++;
      const to = whole ? end : Math.min(cuts[cut] ?? end, end);
      while (next < looks.length && looks[next].start <= from) open.push(looks[next++]);
      open = open.filter((l) => l.end > from);
      const piece: Run = { ...r, text: r.text.slice(from - at, to - at) };
      const on = whole ? [] : [...new Set(open.map((l) => l.look))];
      if (on.length) piece.looks = on;
      out.push(piece);
      from = to;
    }
    at = end;
  }
  return out;
}

/** `runs` cut where a quote or its `>` marker starts or ends: those in a quote say so, and a marker
 *  nothing else marks is marked as one. */
export function quoted(runs: Run[], quotes: { start: number; end: number; kind: "quote" | "marker" }[]): Run[] {
  if (!quotes.length) return runs;
  const cuts = [...new Set(quotes.flatMap((q) => [q.start, q.end]))].sort((a, b) => a - b);
  const out: Run[] = [];
  let at = 0;
  for (const r of runs) {
    const end = at + r.text.length;
    let from = at;
    for (const cut of [...cuts.filter((c) => c > at && c < end), end]) {
      const inside = (kind: "quote" | "marker") => quotes.some((q) => q.kind === kind && q.start <= from && cut <= q.end);
      const piece: Run = { text: r.text.slice(from - at, cut - at) };
      const mark = r.mark ?? (inside("marker") ? "quote" : undefined);
      if (mark) piece.mark = mark;
      if (r.agent !== undefined) piece.agent = r.agent;
      if (inside("quote")) piece.quote = true;
      out.push(piece);
      from = cut;
    }
    at = end;
  }
  return out;
}

function build(): Built {
  // The project shown, not `current`: the drawer belongs to the chat on screen.
  const terminal = terminalIcon(() => shown);
  const attach = browserGuest ? [] : attachIcons(() => shown);
  const plus = attach.length ? plusMenu(attach[0]) : null;
  const emoji = emojiMenu(() => current?.id);
  // What's attached sits in the box above the words.
  const strip = h("div", { class: "attach-slot" });
  const ref = h("div", { class: "ref-slot" });
  const pasted = h("div", { class: "paste-slot" });
  /** Where each draft Undo can bring back was written. */
  const wroteAs = new Map<string, readonly string[]>();
  const vc = createVoiceComposer({
    tools: browserGuest ? [emoji.button] : [...attach, terminal, emoji.button],
    above: h("div", { class: "above-slot" }, ref, pasted, strip),
    // A drawing or screenshot alone is a message.
    canSendEmpty: () => canSendEmpty(current?.id),
    waits: () => !!current && !!waitingWords(current.id),
    onSend: () => void (current && (placeOf(current.id) ? threadToEnd : chatToEnd)(current.id)),
    onSendDropped: () => void (steerNext = false),
    place: () => (wordsOf ? currentChannel(wordsOf) : undefined),
    onWords: (channel) => {
      if (wordsOf) wroteIn(wordsOf, channel);
      // Once they are in the box, which no redraw follows.
      queueMicrotask(() => built && showWhere(built));
    },
    // Off the page (the Board, Settings), the chat it writes to can't be seen: no mic, no ⌘.
    onlyOnScreen: true,
    prefs: voicePrefs(() => current?.id),
    thread: () => current?.id,
    // A name the sent message will show as a mention shows as one while it's written.
    // So does code between backticks; a name inside code stays plain, as it will once sent.
    marks: (draft) => {
      const p = shown;
      if (!p) return draftMarks(draft, []);
      const world = mentionWorld(p);
      return draftMarks(draft, splitMentions(draft, [...world.known]), (written) => {
        const agent = mentionedAgent(p, written, world);
        return agent ? agent.kind ?? "" : undefined;
      });
    },
    agentIcon: (kind) => {
      const k = kindOf(kind);
      return k ? kindIcon(k) : null;
    },
    format: true,
    goesTo: (draft) => (current ? addressees(current, draft).join("\n") : ""),
    // Throwing hands the words back to the composer, which shows why.
    send: async (text) => {
      const steer = steerNext;
      steerNext = false;
      const p = current;
      if (!p || !state.projects.some((x) => x.id === p.id)) throw { kind: "send", message: "That project was removed from Yoke." };
      const at = handedOff;
      /** A redraw here can't change how the send ended: by then the message went out or was kept
       *  back with its reason, and a throw would hand back sent words or replace that reason. */
      const redraw = (draw = render) => {
        try {
          draw();
        } catch (e) {
          console.error("message box redraw after a send", e);
        }
      };
      /** Words thrown back go in the box without an input event: once they are in, they are what the
       *  next edit changes, and the box asks where they go. */
      const handedBack = (then = () => {}) =>
        setTimeout(() => {
          then();
          if (built && current?.id === p.id) before = built.text.value;
          render();
        });
      /** The box let these words go while they were being sent, so only here are they still kept. */
      const keep = (problem: string) => {
        if (!state.projects.some((x) => x.id === p.id)) return;
        const box = built;
        if (box && current?.id === p.id) {
          // A press of Send waiting in the box was for what it held; with these words back it would
          // send them again.
          box.vc.controller.holdSend();
          puttingBack(() => setDraft(box, [text, box.text.value].filter(Boolean).join(" ")));
        }
        else drafts.set(p.id, [text, drafts.get(p.id) ?? ""].filter(Boolean).join(" "));
        if (!chat.sendError.has(p.id)) chat.sendError.set(p.id, problem);
      };
      // The controller sends one at a time, but one sent before the box was lent out can still be on
      // its way, with what it carries.
      if (going.has(p.id)) {
        const from = currentChannel(p.id);
        const fromPlace = placeOf(p.id);
        wroteIn(p.id);
        waitingSends += 1;
        try {
          while (going.has(p.id)) await going.get(p.id)!.over;
        } finally {
          waitingSends -= 1;
        }
        if (current?.id !== p.id || currentChannel(p.id) !== from || placeOf(p.id) !== fromPlace || waitingWords(p.id)) {
          wroteIn(p.id, from);
          const message = "The chat moved while your last message was being sent. Check where this one goes, then press Send.";
          if (at === handedOff) {
            handedBack();
            throw { kind: "send", message };
          }
          keep(message);
          redraw();
          return;
        }
        // All it had was already on its way.
        if (!text && !carries(p.id)) return;
      }
      let ok = false;
      let failed: { error: unknown } | null = null;
      const channel = currentChannel(p.id);
      let mine: Going | null = null;
      let over = () => {};
      const settled = () => {
        if (mine && going.get(p.id) === mine) going.delete(p.id);
        over();
      };
      // Handed back, the words are still for the channel they were sent in, whatever is on screen by
      // then. Asked once they are in the box again.
      const back = () => {
        wroteIn(p.id, channel);
        if (mine) mine.returning = true;
        handedBack(settled);
      };
      // A task picked while this is on its way is the next message's.
      const { about, mentions, pasted, references, outgoing } = assemble(p, text);
      const chosen = replyFor(p.id);
      const place = placeOf(p.id);
      const reply = answering(p);
      mine = { pasted, mentions: mentions ?? [], about, reply: chosen, sent: outgoing.sent, returning: false, over: new Promise((done) => (over = done)) };
      going.set(p.id, mine);
      // What is written while it goes is the next message's, unless it was already there: an earlier
      // message this one waited for may have come back to the box.
      before = built?.text.value ?? "";
      if (!before.trim()) boxEmptied(p.id);
      const refuse = (message: string) => {
        back();
        return { kind: "send", message };
      };
      if (place && !reply) throw refuse("The message this thread is under is gone. Write in the channel instead.");
      if (place && steer) throw refuse("Steer works from the channel. Press Send to reply here.");
      if (place && isBareHelp(outgoing.message)) throw refuse("Help works from the channel. Close the thread to open it.");
      if (reply && isBareHelp(outgoing.message)) throw refuse("Remove the quote to open Help, or write a message about the quoted text.");
      // A steer is typed into the agent as one line, so it carries the words alone.
      if (steer && (references.length || pasted.length || reply || outgoing.sent.length)) throw refuse("Steer sends words only. Remove what's attached, or press Send to queue the message.");
      // What makes this the same send: the words with what's attached, the quote it answers
      // and the channel. In another channel it is a new message, even if the first went out after all.
      const same = JSON.stringify([outgoing.message, chosen ? encodeReply(chosen) : place, channel]);
      const retry = retries.get(p.id);
      // One that certainly didn't go was taken back out of the thread, and its id stays hidden there.
      const takenBack = retry && chat.threads.get(p.id)?.some((e) => e.type === "cancelled" && e.id === retry.id);
      const messageId = retry?.same === same && !takenBack && Date.now() - retry.at < RETRY_MS ? retry.id : newMessageId();
      try {
        const sketches = outgoing.sent.flatMap((f) => f.path !== undefined && f.sketch ? [f.sketch] : []);
        ok = steer ? await steerMessage(p, text) : await sendMessage(p, outgoing.message, reply ? encodeReply(reply) : undefined, true, text, sketches, true, messageId, !!place);
      } catch (error) {
        failed = { error };
      }
      // The same send pressed again soon after a failure is a retry of this press: it keeps its id,
      // so a send that went out after all isn't sent twice.
      if (ok) retries.delete(p.id);
      else retries.set(p.id, { same, at: Date.now(), id: messageId });
      if (ok) {
        used("message_sent");
        settled();
        sentWith(p.id, outgoing);
        if (chosen) clearReply(p.id, chosen);
        if (refs.get(p.id) === about) refs.delete(p.id);
        if (mentions) {
          const remaining = (taskMentions.get(p.id) ?? []).filter((id) => !mentions.includes(id));
          if (remaining.length) taskMentions.set(p.id, remaining);
          else taskMentions.delete(p.id);
        }
        if (pasted.length) {
          const left = (pastes.get(p.id) ?? []).filter((x) => !pasted.includes(x));
          if (left.length) pastes.set(p.id, left);
          else pastes.delete(p.id);
        }
        redraw(() => {
          if (current?.id === p.id && built) {
            showRef(built);
            showPastes(built);
          }
          render();
        });
        return;
      }
      if (current?.id !== p.id) {
        // Switched away meanwhile: the words go back to their own project's draft,
        // and its thread says why when it's opened again.
        if (failed) console.error("send failed", failed.error);
        keep(toVoiceError(failed?.error, SEND_FAILED).message);
        redraw();
        back();
        return;
      }
      if (failed && at === handedOff) {
        back();
        throw failed.error;
      }
      if (at !== handedOff) {
        // First, so a box that can't take the words back doesn't leave this send on its way for good,
        // and the redraw doesn't take them for the channel on screen.
        back();
        keep(toVoiceError(failed?.error, SEND_FAILED).message);
        redraw();
        return;
      }
      const problem = chat.sendError.get(p.id) ?? SEND_FAILED;
      const message = reply && problem.startsWith("A selection goes to a Concierge")
        ? place ? "Threads reach this project's Concierge and agents. Message a Plow bot from the channel." : "Quoted replies go to a Concierge or project agent. Remove the quote to message a Plow bot."
        : problem;
      // The composer's banner says it; don't say it twice.
      chat.sendError.delete(p.id);
      redraw();
      back();
      throw { kind: "send", message };
    },
  });
  chat.onRoomConversation = (id) => {
    if (current?.id === id) vc.noteRoomConversation();
  };
  const text = vc.el.querySelector<TextBox>(".vc-text")!;
  const box = vc.el.querySelector<HTMLElement>(".vc-box")!;
  const list = h("div", { class: "mentions", id: "mention-menu", role: "listbox", "aria-label": "Mention", hidden: "" });
  box.prepend(list);
  emoji.attach(text, box);
  let rows: MenuRow[] = [];
  let selected = 0;
  /** The groups opened past their first rows, for the mention at `openAt`. */
  let opened = new Set<MentionKind>();
  let openAt = -1;
  /** The project the open menu was drawn for. */
  let menuFor = "";

  /** A name is typed at a caret: with words selected, Return does what it does in the box instead of putting one over them. */
  const wordsPicked = () => text.selectionStart !== text.selectionEnd;
  // Listened for only while the list is open, so a box taken apart leaves nothing on the page.
  const reselected = () => {
    if (wordsPicked()) hide();
  };
  function hide() {
    document.removeEventListener("selectionchange", reselected);
    // The next @ reads again, showing what was kept until then.
    const kept = list.hidden ? undefined : menuData.get(menuFor);
    if (kept) kept.at = 0;
    rows = [];
    opened = new Set();
    openAt = -1;
    list.hidden = true;
    pointBoxTo(text, list, undefined);
  }
  /** What a row is, so a redraw keeps the highlight on it. */
  function rowKey(row: MenuRow | undefined): string | undefined {
    return !row ? undefined : "more" in row ? `more:${row.more}` : `${row.item.kind}:${row.item.bead ?? row.item.insert ?? row.item.name}`;
  }
  /** `keep` is the row to highlight: its place, or what it is. */
  function suggest(keep?: number | string) {
    selected = typeof keep === "number" ? keep : 0;
    const at = !wordsPicked() && mentionAt(text.value, text.selectionStart ?? text.value.length);
    if (!at || !current) {
      hide();
      return;
    }
    if (at.start !== openAt) {
      opened = new Set();
      openAt = at.start;
    }
    const p = current;
    menuFor = p.id;
    const data = menuDataFor(p, () => {
      // Draw again with what the read brought while the same mention is being typed, even if
      // nothing matched before it came. By id: reading the project list again replaces the object.
      if (built === b && current?.id === p.id && openAt === at.start) suggest(rowKey(rows[selected]));
    });
    const groups = menuGroups(choicesFor(at.query, !text.value.slice(0, at.start).trim(), data), opened);
    rows = menuRows(groups);
    if (typeof keep === "string") selected = Math.max(rows.findIndex((r) => rowKey(r) === keep), 0);
    selected = Math.min(selected, Math.max(rows.length - 1, 0));
    let n = 0;
    list.replaceChildren(
      ...groups.map((g) => {
        const title = h("div", { class: "mention-group-title", id: `mention-group-${g.kind}` }, g.title);
        const items = g.items.map((c) => {
          const index = n++;
          const li = h("li", { role: "option", class: "mention-row", "data-kind": c.kind },
            icon(KIND_ICONS[c.kind], 15), h("div", { class: "mention-text" }, h("b", {}, c.name), ...(c.detail ? [" ", h("span", {}, c.detail)] : [])));
          li.addEventListener("mousedown", (e) => {
            e.preventDefault();
            pick(index);
          });
          return li;
        });
        if (g.more) {
          const index = n++;
          const more = h("li", { role: "option", class: "mention-more" }, `${g.more} more`);
          more.addEventListener("mousedown", (e) => {
            e.preventDefault();
            pick(index);
          });
          items.push(more);
        }
        return h("div", { class: "mention-group", role: "group", "aria-labelledby": `mention-group-${g.kind}` }, title, h("ul", {}, ...items));
      }),
    );
    list.hidden = rows.length === 0;
    if (rows.length) document.addEventListener("selectionchange", reselected);
    markChoice();
  }
  function markChoice() {
    const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
    options.forEach((li, i) => {
      // Its place and what it is, so another row in that place is another one to a screen reader.
      li.id = `${list.id}-${i}-${encodeURIComponent(rowKey(rows[i]) ?? "")}`;
      li.setAttribute("aria-selected", String(i === selected));
    });
    pointBoxTo(text, list, options[selected]);
    options[selected]?.scrollIntoView?.({ block: "nearest" });
  }
  /** Take row `at`: a group's "N more" opens that group, keeping the place; any other row is
   *  written into the draft. */
  function pick(at: number) {
    const row = rows[at];
    if (!row) return;
    if ("more" in row) {
      opened.add(row.more);
      suggest(at);
      text.focus();
      return;
    }
    accept(row.item);
  }
  function accept(c: Choice) {
    hide();
    if (c.insert === null) {
      const open = supportMentionAction();
      if (c.kind === "people" && open && current && c.data) {
        // The @ and what was typed after it go: the conversation opens beside the chat instead.
        const caret = text.selectionStart ?? text.value.length;
        const at = mentionAt(text.value, caret);
        if (at) setDraft(b, text.value.slice(0, at.start) + text.value.slice(caret));
        open(current, c.data as SupportMember);
        return;
      }
      setMode({ kind: "settings" });
      return;
    }
    const caret = text.selectionStart ?? text.value.length;
    const at = mentionAt(text.value, caret);
    if (!at) return;
    if (c.bead && current) {
      wroteIn(current.id);
      taskMentions.set(current.id, [...new Set([...(taskMentions.get(current.id) ?? []), c.bead])]);
      showRef(b);
    }
    setDraft(b, text.value.slice(0, at.start) + c.insert + text.value.slice(caret));
    text.selectionStart = text.selectionEnd = at.start + c.insert.length;
    text.focus();
  }

  /** While a paste this puts in itself is going in: new words, though the box calls it a replacement. */
  let pasting = false;
  const putIn = (put: () => void) => {
    pasting = true;
    try {
      put();
    } finally {
      pasting = false;
    }
  };
  text.addEventListener("input", () => suggest());
  // Sent or replaced with the box still focused: the @ the menu was for is gone.
  text.addEventListener(DRAFT_REPLACED, () => mentionAt(text.value, text.selectionStart) || hide());
  text.addEventListener("input", (e) => {
    const now = text.value;
    const p = current;
    if (p && !restoring && now !== before) {
      const kind = (e as InputEvent).inputType ?? "";
      const back = kind.startsWith("history") ? wroteAs.get(now) : undefined;
      const kept = keptOf(before, now);
      // An emoji for its name, or a tool's rewrite: made from what was there, whatever letters stay.
      const rewritten = kind === "insertReplacementText" && !pasting && !!before.trim() && !!now.trim();
      wroteAs.set(before, channelsWritten(p.id));
      // Nothing of what was there is left.
      if ((back || !(kept || rewritten)) && !carries(p.id)) boxEmptied(p.id);
      if (back) back.forEach((channel) => wroteIn(p.id, channel));
      // Taking words out writes nothing.
      else if (now.trim() && (kept < now.length || !isWritten(p.id))) wroteIn(p.id);
      wroteAs.set(now, channelsWritten(p.id));
      // More than the box's own Undo keeps.
      for (const old of wroteAs.keys()) if (wroteAs.size > 500) wroteAs.delete(old);
    }
    before = now;
  });
  // Words the voice composer put in, or handed back, come with no input event: it says so itself,
  // so an edit after them that comes with no beforeinput still starts from them.
  for (const edit of ["beforeinput", "keydown", "cut", DRAFT_REPLACED]) text.addEventListener(edit, () => (before = text.value), true);
  text.addEventListener("input", () => showTo(b));
  // Only the names: this also comes as a send empties the box, before the send has the words, so
  // what is noted of where they were written stays as it is.
  text.addEventListener(DRAFT_REPLACED, () => nameRecipients(b));
  // An agent's question stops catching the next message after a while.
  const refresh = setInterval(() => {
    if (built !== b) clearInterval(refresh);
    else showTo(b);
  }, TO_REFRESH_MS);
  function attachImages(transfer: DataTransfer | null): boolean {
    const p = current;
    if (!p || p.id !== shown?.id || switching || text.disabled) return false;
    const images = Array.from(transfer?.files ?? []).filter((file) => file.type === "image/png" || /\.png$/i.test(file.name));
    if (!images.length) return false;
    void attachPngFiles(p, images);
    return true;
  }

  // A long paste becomes a pill over the words instead of filling the box.
  text.addEventListener("paste", (e) => {
    if (attachImages(e.clipboardData)) {
      e.preventDefault();
      return;
    }
    // Windows and old Mac line endings, as a textarea would store them.
    const plain = (e.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
    const from = text.selectionStart;
    const to = text.selectionEnd;
    // The chat draws no words on a code block's fences, so they get a line of their own.
    const rest = text.value.slice(0, from) + text.value.slice(to);
    const gone = text.value.slice(from, to);
    const off = offFence(rest, from, plain, gone);
    const words = off?.beside === null ? plain : pastedWords(plain, e.clipboardData?.getData("text/html") ?? "", off ? rest : text.value, off?.beside ?? from);
    if (!current) return;
    if (!isLongPaste(words)) {
      const put = off && offFence(rest, from, words, gone);
      if (put) {
        e.preventDefault();
        putIn(() => text.setRangeText(put.insert, put.start, put.end + to - from, "end"));
        text.setSelectionRange(put.from, put.to);
        return;
      }
      // The box puts plain words in itself.
      if (words === plain) return;
      e.preventDefault();
      putIn(() => text.setRangeText(pastedAt(words, text.value, from, to), from, to, "end"));
      return;
    }
    e.preventDefault();
    wroteIn(current.id);
    pastes.set(current.id, [...(pastes.get(current.id) ?? []), { text: words }]);
    showPastes(b);
    vc.refresh();
  });
  vc.el.addEventListener("dragover", (e) => {
    if (!e.dataTransfer?.types.includes("Files") || text.disabled) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  vc.el.addEventListener("drop", (e) => {
    if (attachImages(e.dataTransfer)) e.preventDefault();
  });
  text.addEventListener("blur", () => {
    steerNext = false;
    // The window lost focus, not the box.
    if (document.activeElement === text) hide();
    // Chrome also blurs the box when a draw moves it. keepingFocus has focused it again once that's done.
    else queueMicrotask(() => document.activeElement !== text && hide());
  });
  // The Send button queues, whatever ⌥↩ was pressed before it.
  vc.el.addEventListener("click", (e) => {
    if ((e.target as Element).closest(".vc-send")) steerNext = false;
  }, true);
  // Capture phase, so taking a suggestion runs before the composer's own Enter-to-send.
  vc.el.addEventListener(
    "keydown",
    (e) => {
      if (e.target !== text) return;
      if (composing(e)) {
        // The handlers above and in the box know such a key by `isComposing`; the one that ends a word,
        // which WebKit sends without it, would close the thread or take the pill away.
        if (!e.isComposing) e.stopPropagation();
        return;
      }
      if (emoji.key(e)) return;
      // A key can come ahead of the selection's own event. Escape closes the list below.
      if (rows.length && e.key !== "Escape" && wordsPicked()) hide();
      // ⌥↩ steers: the composer's own Enter sends, and its send reads this.
      const enter = e.key === "Enter" && !e.shiftKey;
      if (!browserGuest && enter) steerNext = e.altKey && !rows.length && !!text.value.trim();
      if (rows.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        e.stopPropagation();
        selected = stepRow(selected, e.key === "ArrowDown" ? 1 : -1, rows.length);
        markChoice();
      } else if (rows.length && (e.key === "Tab" || enter)) {
        e.preventDefault();
        e.stopPropagation();
        pick(selected);
      } else if (enter && steerNext && !sendsNow(e)) {
        // ⌥↩ still steers where only ⌘↩ sends.
        e.preventDefault();
        e.stopPropagation();
        vc.controller.sendNow();
      } else if (e.key === "Escape") {
        // Closing the menu is all Esc does while it is open.
        if (rows.length) {
          e.preventDefault();
          e.stopPropagation();
        }
        hide();
      } else if (e.key === "Backspace" && text.selectionStart === 0 && text.selectionEnd === 0 && current && refs.has(current.id)) {
        // Backspace at the very start takes the pill away, as if it were the first word.
        e.preventDefault();
        refs.delete(current.id);
        showRef(b);
      }
    },
    true,
  );

  const note = h("p", { class: "handoff note", hidden: "" });
  const to = h("p", { class: "composer-to", hidden: "" });
  const where = h("div", { class: "words-for-slot" });
  const attachNote = h("div", { class: "attach-note-slot" });
  const sketch = h("div", { class: "sketch-slot" });
  const b: Built = { wrap: h("div", { class: "composer-wrap" }, h("div", { class: "col" }, note, attachNote, sketch, where, to, vc.el)), note, to, where, vc, text, terminal, attach, plus, ref, strip, pasted, attachNote, sketch };
  return b;
}
