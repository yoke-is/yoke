// The chat composer: the voice composer (listening bar, Send / Push to talk /
// Speak, Auto-send) plus @-mention autocomplete. There is one for the whole
// window, since it owns the microphone; each project keeps its own draft.

import { composing, sendsNow } from "../sendKey";
import { render, setMode, setView, state } from "../app";
import { routeBot } from "../bots";
import { andList } from "../addAgent";
import { chat, composerAgent, draftRecipients, projectCooks, sendMessage, steerMessage } from "../chat";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { afterPrefix, codeRanges, formatSpans, quoteRanges, type FormatSpan } from "../markdown";
import { pastedAt, pastedWords } from "../richPasteLogic";
import { offFence } from "../voice/formatLogic";
import { conciergeName } from "../agentLogic";
import { peopleOnly, type Project } from "../logic";
import { listedOwnerAgents } from "./ownerAgents";
import { leadingMention, mentionAt, mentionKey, splitMentions } from "../thread";
import { SEND_FAILED, toVoiceError } from "../voice/backend";
import { createVoiceComposer, type VoiceComposer } from "../voice/composer";
import type { Look, Run, TextBox } from "../voice/textBox";
import { handover } from "../drag/handover";
import { inlineSketch, hasSketchDrafts } from "./inlineSketch";
import { DRAFT_REPLACED } from "../voice/draftReplaced";
import { attachDropped, attachIcons, attachPngFiles, isPng, attachmentChips, attachmentNote, dropAttachments, isUnplaced, lostIn, lostNote, messageFor, noteLost, sentWith, sketchPlace, swapAttachments, trackSending } from "./attachments";
import { syncTerminalIcon, terminalIcon } from "./terminalDrawer";
import { plusMenu } from "./projectLinks";
import { beadChip } from "./beadChip";
import { iconButton } from "./icons";
import { X } from "lucide";
import { isBareHelp, leadsWithHelp } from "../help";
import { addressedCook } from "../thread";
import { chooseReply, clearReply, dropReplies, replyFor, swapReplies } from "../replyDrafts";
import { dropBoxes, onDisk, saveBox, savedBox, type Kept } from "../boxDrafts";
import { channelSpot, dropThread, heldAt, heldIn, openThread, parked, placeOf, places, spotOf } from "../threadOpen";
import { encodeReply, type ReplyReference } from "../replyLogic";
import { threadTurns } from "../chat";
import type { DraftAttachment } from "../attachLogic";
import { sourceAnchor, sourceAt, sourceImage, sourceWords } from "../replySources";
import { replyQuote } from "./replyQuote";
import { answersAgent, answersFindings } from "../chat";
import { chatToEnd, mentionWorld, openThreadOf, showInChat, threadReply } from "./chatView";
import { threadToEnd } from "./threadPanel";
import { mentionedAgent } from "../agentMentionLogic";
import { kindOf } from "../agentLogic";
import { used } from "../called";
import { kindIcon } from "./kindIcon";
import { isLongPaste, withPastes } from "../pasteLogic";
import { withLibraryRef } from "../libraryRefLogic";
import { sendsWith } from "../sketchSend";
import { boxEmptied, channelGone, channelHere, channelName, channelsOf, channelsRead, channelsWritten, chooseFor, currentChannel, isWritten, onLeaving, onOpened, onPutBack, swapWritten, undecided, waitingWords, whereLine, wroteIn } from "./channelsPanel";
import { emojiMenu } from "./emojiMenu";
import { mentionMenu } from "./mentionMenu";
import { pastedPill } from "./pastedPill";
import { callOwner, isGuestIn, joinedIn, onServer, shutOutWhy } from "../role";
import { voicePrefs } from "../voicePrefs";
import { browserGuest } from "../platform";
import { newMessageId } from "../messageIdLogic";
import { supportMentionAction, type SupportMember } from "../supportTeam";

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
  if (hasSketchDrafts() || switching || lettingGo || waitingSends > 0 || going.size > 0 || built?.text.value.trim() || (current && holds(current.id))) return true;
  // What waits elsewhere is there after a restart, once saved, except what is attached.
  keepBoxes();
  const keys = new Set<string>();
  eachMap((map) => map.forEach((_, key) => keys.add(key)));
  return [...keys].some((key) => holds(key) && (!onDisk(key.split("\0")[0]) || messageFor(key, "").sent.length > 0));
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
  /** Ends the wait for it. */
  end: () => void;
}
/** The channel or thread the message box is asked to write in. */
let shownPlace = "";

/** Move what project `id`'s box holds to where it was written, and take up what `to` holds. The
 *  box's own words are in its draft by now. */
function swapPlace(id: string, to: string) {
  const from = spotOf(id);
  if (from === to) return;
  const swap = <T>(map: Map<string, T>) => {
    const was = map.get(id);
    const now = map.get(parked(id, to));
    map.delete(id);
    map.delete(parked(id, to));
    if (was !== undefined) map.set(parked(id, from), was);
    if (now !== undefined) map.set(id, now);
  };
  eachMap(swap);
  places.set(id, to);
}

/** Every map with something of the box's in each place. */
function eachMap(f: <T>(map: Map<string, T>) => void) {
  for (const map of [drafts, refs, taskMentions, pastes, retries] as Map<string, unknown>[]) f(map);
  swapReplies(f);
  swapAttachments(f);
  swapWritten(f);
}

/** Whether what is kept under `key` is more than an emptied box. */
const holds = (key: string) => !!drafts.get(key)?.trim() || refs.has(key) || !!taskMentions.get(key)?.length || !!pastes.get(key)?.length || !!replyFor(key) || messageFor(key, "").sent.length > 0;

/** The places in project `id`, other than the box's own, where something waits to be sent or attached again. */
function waitingSpots(id: string): string[] {
  const all = new Set<string>();
  eachMap((map) => {
    for (const key of map.keys()) if (key.startsWith(parked(id, "")) && (holds(key) || lostIn(key).length)) all.add(key.slice(id.length + 1));
  });
  return [...all];
}

/** Add what is kept under `there` to what is under `id`, ahead of it, which keeps its own task and quote. */
function fold(there: string, id: string) {
  const about = refs.get(there);
  if (about && refs.has(id)) taskMentions.set(there, [about, ...(taskMentions.get(there) ?? [])]);
  const text = [drafts.get(there), drafts.get(id)].filter((x) => x?.trim()).join("\n");
  eachMap(<T>(map: Map<string, T>) => {
    const [had, own] = [map.get(there), map.get(id)];
    map.delete(there);
    if (had === undefined) return;
    if (own === undefined) map.set(id, had);
    else if (Array.isArray(had) && Array.isArray(own)) map.set(id, [...new Set([...had, ...own])] as T);
  });
  drafts.set(id, text);
}

/** The person chose `channel` for what the box holds: it goes there, with what waited there. What
 *  waits there for a choice of its own changes places with it instead: this choice wasn't for that. */
function carryTo(p: Project, channel: string) {
  const to = channelSpot(channel);
  // A thread's words stay in the thread.
  if (!placeOf(p.id) && spotOf(p.id) !== to) {
    const live = built && current?.id === p.id ? built : null;
    if (live) drafts.set(p.id, live.text.value);
    const [there, from] = [parked(p.id, to), parked(p.id, spotOf(p.id))];
    if (undecided(there, channel)) {
      eachMap((map) => {
        const had = map.get(there);
        map.delete(there);
        if (had !== undefined) map.set(from, had);
      });
    } else fold(there, p.id);
    places.set(p.id, to);
    if (live) take(live, p, to);
  }
  chooseFor(p.id, channel);
}

/** A removed channel is back under another id: its box goes with it, and so does what another channel's
 *  box took up from it, on screen or not, unless something in there is for another channel. While the
 *  chat stays where it is, so does what its box holds, and Send asks where that goes. */
onPutBack((id, was, now, stays) => {
  const [from, to] = [channelSpot(was), channelSpot(now)];
  eachMap((map) => {
    const had = map.get(parked(id, from));
    map.delete(parked(id, from));
    if (had !== undefined) map.set(parked(id, to), had);
  });
  if (places.get(id) === from) places.set(id, to);
  else for (const spot of waitingSpots(id)) {
    const key = parked(id, spot);
    if (spot.startsWith("#") && spot !== to && isWritten(key) && !undecided(key, now)) fold(key, parked(id, to));
  }
  const p = state.projects.find((x) => x.id === id);
  if (p && !stays && !switching && !going.has(id) && isWritten(id) && !undecided(id, now)) carryTo(p, now);
});

/** What waits in a channel that is gone can't be reached there: an empty box takes it up, and Send
 *  asks where it goes. */
function takeUpLost(b: Built, p: Project) {
  if (switching || going.has(p.id) || placeOf(p.id) || !channelsRead(p.id) || b.text.value.trim() || carries(p.id)) return;
  const lost = waitingSpots(p.id).find((spot) => spot.startsWith("#") && channelGone(p.id, spot.slice(1)));
  if (!lost) return;
  fold(parked(p.id, lost), p.id);
  // A sketch whose channel nobody knows was written in none.
  if (!isWritten(p.id) && (drafts.get(p.id)?.trim() || carries(p.id, true))) wroteIn(p.id, lost.slice(1));
  take(b, p, spotOf(p.id));
}

/** Projects whose saved words were taken up since Yoke opened. */
const restored = new Set<string>();
/** How often each project has gone from the window. Words still on their way when it went are never
 *  put back, though it may be listed again by then. */
const drops = new Map<string, number>();
const dropsOf = (id: string) => drops.get(id) ?? 0;
/** `drops` of the box's project when the box took its words. */
let tookAt = 0;

function restore(id: string) {
  if (restored.has(id)) return;
  restored.add(id);
  for (const [spot, kept] of Object.entries(savedBox(id))) {
    const key = heldAt(id, spot);
    if (kept.text) drafts.set(key, kept.text);
    if (kept.about) refs.set(key, kept.about);
    if (kept.mentions) taskMentions.set(key, kept.mentions);
    if (kept.pastes) pastes.set(key, kept.pastes.map((text) => ({ text })));
    if (kept.reply) chooseReply(key, kept.reply);
    if (kept.written) swapWritten((map) => map.set(key, kept.written!));
    if (kept.files) noteLost(key, kept.files);
  }
}

/** What the box holds under `key`, without what a message on its way took. */
function keptUnder(key: string): Kept | null {
  const g = going.get(key);
  const mine = g && !g.returning ? g : null;
  const live = built && current?.id === key ? built.text.value : "";
  const reply = replyFor(key);
  const about = refs.get(key);
  const some = <T>(list: T[] | undefined) => (list?.length ? list : undefined);
  const { sent } = messageFor(key, "");
  // A sketch is attached as its picture and its drawing: one thing to attach again.
  const drawn = sent.some((x) => "sketch" in x && x.sketch);
  const kept: Kept = {
    text: [drafts.get(key), live].filter((x) => x?.trim()).join(" ") || undefined,
    about: about === mine?.about ? undefined : about,
    mentions: some(taskMentions.get(key)?.filter((x) => !mine?.mentions.includes(x))),
    pastes: some(pastes.get(key)?.filter((x) => !mine?.pasted.includes(x)).map((x) => x.text)),
    reply: reply === mine?.reply ? undefined : reply,
    files: some([...lostIn(key), ...sent.filter((x) => !mine?.sent.includes(x) && !(drawn && x.name.endsWith(".excalidraw"))).map((x) => x.name)]),
  };
  if (Object.values(kept).every((x) => x === undefined)) return null;
  return { ...kept, written: some([...channelsWritten(key)]) };
}

/** Save what every project's box holds. Not while words are moving between the box and the drafts, or
 *  wait for an earlier message with only their send holding them: what was saved before has them. */
function keepBoxes() {
  if (switching || lettingGo || waitingSends > 0) return;
  for (const id of restored) {
    if (!state.projects.some((p) => p.id === id)) continue;
    const own = keptUnder(id);
    const all: [string, Kept][] = waitingSpots(id).map((spot) => [spot, keptUnder(parked(id, spot))!]);
    saveBox(id, Object.fromEntries(own ? [[spotOf(id), own], ...all] : all));
  }
}
const KEEP_MS = 300;
let keeping: ReturnType<typeof setTimeout> | undefined;
/** Soon, not on every key: a long paste is written out whole each time. */
const keepSoon = () => void (keeping ??= setTimeout(() => {
  keeping = undefined;
  keepBoxes();
}, KEEP_MS));
addEventListener("pagehide", () => keepBoxes());

/** Back to the channel's own words at once, for something that writes there. Gives where they are
 *  kept: apart from the box while it waits elsewhere for a message on its way. */
function toChannel(p: Project): string {
  restore(p.id);
  dropThread();
  const to = channelSpot(currentChannel(p.id));
  shownPlace = to;
  if (spotOf(p.id) === to || going.has(p.id)) return heldAt(p.id, to);
  const live = built && current?.id === p.id ? built : null;
  if (live) drafts.set(p.id, live.text.value);
  swapPlace(p.id, to);
  if (live) take(live, p, to);
  return p.id;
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
    carryTo(p, channel);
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
  restore(p.id);
  const spot = place || channelSpot(currentChannel(p.id));
  const moved = shown?.id !== p.id || shownPlace !== spot;
  shown = p;
  shownPlace = spot;
  if (moved) movedOn();
  syncTerminalIcon(built.terminal, p);
  built.plus?.(p);
  showRef(built);
  built.vc.refresh();
  if (!current) take(built, p, landing(p.id, spot));
  if (current?.id === p.id) {
    // Each draw: switching channels can change who the box writes to.
    label(built, (current = p));
    showAttached(built, p);
    if (spotOf(p.id) === spot) takeUpLost(built, p);
  }
  if ((current?.id !== p.id || spotOf(p.id) !== spot) && !switching) void switchTo(built);
  keepSoon();
  return built.wrap;
}

/** What is attached to the message, why something couldn't be, and the open sketch. */
function showAttached(b: Built, p: Project) {
  b.strip.replaceChildren(...[attachmentChips(p)].filter((x) => x !== null));
  b.attachNote.replaceChildren(...[lostNote(p), attachmentNote(p)].filter((x) => x !== null));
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
const landing = (id: string, spot: string) => (going.has(id) ? spotOf(id) : spot);

function take(b: Built, p: Project, place: string) {
  current = p;
  tookAt = dropsOf(p.id);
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
  const spot = p ? spotOf(p.id) : "";
  /** Where they are kept by now: the box may have moved while a paste's dialog was open. */
  const held = () => heldAt(p!.id, spot);
  const since = p ? dropsOf(p.id) : 0;
  const without = (paste: { text: string }) => {
    if (!p) return;
    const left = (pastes.get(held()) ?? []).filter((x) => x !== paste);
    if (left.length) pastes.set(held(), left);
    else pastes.delete(held());
    showPastes(b);
    b.vc.refresh();
  };
  b.pasted.replaceChildren(
    ...(list.length ? [h("div", { class: "paste-strip" }, ...list.map((paste, i) => pastedPill(paste.text, i + 1, {
      asText: () => {
        if (p && dropsOf(p.id) !== since) return;
        const here = !!p && current?.id === p.id && held() === p.id;
        // Still written where it was pasted.
        puttingBack(() => {
          without(paste);
          if (here) insertAtCaret(b, paste.text);
        });
        if (here) showTo(b);
        else if (p && state.projects.some((x) => x.id === p.id)) drafts.set(held(), [drafts.get(held()) ?? "", paste.text].filter(Boolean).join("\n"));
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
  const anchor = reply && sourceAnchor(events, reply);
  b.ref.replaceChildren(
    ...(reply ? [replyQuote(reply, anchor ? () => showInChat(p.id, anchor) : null, () => {
      clearReply(p.id);
      showRef(b);
      b.text.focus();
    }, sourceImage(events, reply), p.id, sourceWords(events, reply))] : []),
    ...(id ? [h("div", { class: "ref-strip" }, h("span", { class: "ref-chip" }, h("span", { class: "ref-re" }, "re:"), beadChip(id, p.id), remove))] : []),
    ...(mentions.length ? [h("div", { class: "ref-strip task-mentions", style: "flex-wrap: wrap; gap: 8px" }, ...mentions)] : []),
  );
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
  keepSoon();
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
    // A project that went meanwhile, though it is back by now: the box still lets go of what it had.
    while (current && shown && (current.id !== shown.id || spotOf(current.id) !== shownPlace || dropsOf(current.id) !== tookAt)) {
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
      keepDraft(old.id, words, tookAt);
      take(b, to, place);
    }
  } finally {
    switching = false;
    b.note.hidden = true;
    b.vc.setDisabled(false);
    aimBox(b);
    if (built === b && current && current.id === shown?.id) takeUpLost(b, current);
    keepSoon();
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
    const since = tookAt;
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
          if (p) keepDraft(p.id, words, since);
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

/** Keep `words` as a project's draft, after any sent earlier that came back meanwhile, unless it has
 *  gone from the window `since`. */
function keepDraft(id: string, words: string, since: number) {
  if (dropsOf(id) === since && state.projects.some((x) => x.id === id)) drafts.set(id, [drafts.get(id) ?? "", words].filter(Boolean).join(" "));
}

/** Forget what the boxes of projects that are gone hold, the one on screen and any on its way included. */
export function dropComposers(keep: Set<string>) {
  const gone = (id: string) => !keep.has(id.split("\0")[0]);
  for (const id of places.keys()) if (gone(id)) places.delete(id);
  eachMap((map) => {
    for (const id of map.keys()) if (gone(id)) map.delete(id);
  });
  for (const id of restored) if (gone(id)) {
    restored.delete(id);
    drops.set(id, dropsOf(id) + 1);
    going.get(id)?.end();
    going.delete(id);
  }
  if (built && current && gone(current.id)) {
    const b = built;
    // A press of Send queued behind one on its way would still send what it holds.
    b.vc.controller.holdSend();
    // A box already moving may be on the page for another project by now, so it stays: `switchTo`
    // drops the words still being heard.
    if (switching) puttingBack(() => setDraft(b, ""));
    else {
      built = current = shown = null;
      handedOff += 1;
      b.vc.destroy();
    }
  }
  dropBoxes(gone);
  dropAttachments(keep);
  dropReplies(keep);
}

/**
 * Write about a task: `p`'s next message is about `id`, shown as a pill over the draft
 * (it replaces the task an earlier click picked), then the chat shows with the caret at
 * the start of the words.
 */
export function referTo(p: Project, id: string) {
  const key = toChannel(p);
  const live = built && current?.id === key ? built : null;
  const before = live ? live.text.value : (drafts.get(key) ?? "");
  // "re: <one of the project's tasks> " typed at the start gives way to the pill.
  const earlier = /^re: (\S+) /.exec(before);
  const task = earlier && (earlier[1] === id || chat.beadIds.get(p.id)?.has(earlier[1]));
  const text = (task ? before.slice(earlier[0].length) : before).trimStart();
  refs.set(key, id);
  applyDraft(p, key, text);
}

/** Puts a reference to a Library item at the end of `p`'s draft and shows the chat, caret after it. */
export function addLibraryRef(p: Project, ref: string) {
  const key = toChannel(p);
  const live = built && current?.id === key ? built : null;
  const text = withLibraryRef(live ? live.text.value : (drafts.get(key) ?? ""), ref);
  applyDraft(p, key, text, text.length);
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
  restore(p.id);
  const id = key.split("#")[0];
  const root = id && openThreadOf(p, id) ? openThread(p.id)!.root : "";
  const held = root ? heldIn(p.id, root, "") : toChannel(p);
  if (key) {
    const about = sourceAt(chat.threads.get(p.id) ?? [], key);
    if (about && !about.source.startsWith("message|")) chooseReply(held, about);
    // As a press of Reply does, this replaces what an earlier one left chosen there.
    else clearReply(held);
    if (placeOf(p.id) === root && built && current?.id === p.id) showRef(built);
  }
  if (root && placeOf(p.id) !== root) {
    // The box takes these words up as it moves there.
    drafts.set(held, edit(drafts.get(held) ?? ""));
    aim = { project: p.id, at: Infinity };
    setView("chat");
    if (built) aimBox(built);
    return;
  }
  const live = built && current?.id === held ? built : null;
  const text = edit(live ? live.text.value : drafts.get(held) ?? "");
  applyDraft(p, held, text, text.length);
}

/** Put `text`, a message that didn't go, back in the box of `p`'s channel to edit. Changes nothing and
 *  says why when words are drafted there: joined to them, it could go to someone else. */
export function editAgain(p: Project, text: string): string | null {
  // Until a thread's reply has gone, the box stays with the thread's words.
  if (placeOf(p.id) && going.has(p.id)) return "Your reply in the thread is still sending. Press Edit again once it has gone.";
  restore(p.id);
  const key = heldAt(p.id, channelSpot(currentChannel(p.id)));
  const live = built && current?.id === key ? built : null;
  if ((live ? live.text.value : (drafts.get(key) ?? "")).trim()) return "Send or clear what's in the channel's message box first, then press Edit.";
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

/** Make `text` the draft kept under `key`, on screen or not, and go to it. */
function applyDraft(p: Project, key: string, text: string, at = 0) {
  const live = built && current?.id === key ? built : null;
  if (live) {
    setDraft(live, text);
    wroteIn(key);
    showRef(live);
  } else {
    drafts.set(key, text);
    wroteIn(key, currentChannel(p.id));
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
  restore(p.id);
  const from = openThread(p.id)?.root;
  if (openThreadOf(p, ref.id)) {
    const root = openThread(p.id)!.root;
    const held = heldIn(p.id, root, "");
    if (ref.image !== undefined || from === root || !ref.source.startsWith("message|")) chooseReply(held, ref);
    // The press replaces what an earlier one left chosen there.
    else clearReply(held);
    if (placeOf(p.id) === root && built && current?.id === p.id) showRef(built);
    aim = { project: p.id, at: Infinity };
    setView("chat");
    if (built) aimBox(built);
    return;
  }
  const key = toChannel(p);
  chooseReply(key, ref);
  wroteIn(key, channel);
  const end = built && current?.id === key ? built.text.value.length : (drafts.get(key)?.length ?? 0);
  if (built && current?.id === key) showRef(built);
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
sendsWith(async (id, spot, words, alone) => {
  // The box may be moving there from another channel. One that waits for a message on its way could
  // take long, and the sketch would go when nobody expects it.
  const moving = switching || spotOf(id) !== spot;
  while (switching && !going.has(id)) await new Promise((r) => setTimeout(r, 50));
  const b = built;
  if (!b || switching || going.has(id) || current?.id !== id || shown?.id !== id || spotOf(id) !== spot || shownPlace !== spot) return false;
  if (moving) {
    // The canvas closed while the box couldn't take the caret.
    if (!document.activeElement || document.activeElement === document.body) b.text.focus();
    // A task or quote left there wasn't on screen when Send was pressed.
    if (refs.has(id) || replyFor(id)) return false;
  }
  if (b.text.value.trim() || pastes.get(id)?.length || taskMentions.get(id)?.length || !alone()) return false;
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

/** `draft` split for the box: names `p`'s chat will draw as mentions, code and quotes. */
export function mentionMarks(p: Project, draft: string): Run[] {
  const world = mentionWorld(p);
  return draftMarks(draft, splitMentions(draft, [...world.known]), (written) => {
    const agent = mentionedAgent(p, written, world);
    return agent ? agent.kind ?? "" : undefined;
  });
}

/** The icon an agent's pill in a draft shows for what runs it. */
export const agentIcon = (kind: string): Node | null => {
  const k = kindOf(kind);
  return k ? kindIcon(k) : null;
};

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
  trackSending((f) => [...going.values()].some((g) => g.sent.includes(f)));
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
      return mentionMarks(p, draft);
    },
    agentIcon,
    format: true,
    goesTo: (draft) => (current ? addressees(current, draft).join("\n") : ""),
    // Throwing hands the words back to the composer, which shows why.
    send: async (text) => {
      const steer = steerNext;
      steerNext = false;
      const p = current;
      if (!p || !state.projects.some((x) => x.id === p.id)) throw { kind: "send", message: "That project was removed from Yoke." };
      const at = handedOff;
      const since = dropsOf(p.id);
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
        const fromPlace = spotOf(p.id);
        wroteIn(p.id);
        waitingSends += 1;
        try {
          while (dropsOf(p.id) === since && going.has(p.id)) await going.get(p.id)!.over;
        } finally {
          waitingSends -= 1;
        }
        if (dropsOf(p.id) !== since) return;
        if (current?.id !== p.id || currentChannel(p.id) !== from || spotOf(p.id) !== fromPlace || waitingWords(p.id)) {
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
      mine = { pasted, mentions: mentions ?? [], about, reply: chosen, sent: outgoing.sent, returning: false, over: new Promise((done) => (over = done)), end: () => over() };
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
      if (dropsOf(p.id) !== since) return settled();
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
      /** The person went to another channel or thread meanwhile: its box shows no banner, so the chat
       *  says that this one is still unsent. */
      const saidInChat = (problem: string) => {
        if (shown?.id !== p.id || shownPlace === spotOf(p.id)) return false;
        chat.sendError.set(p.id, `Your message in ${channelName(p.id, channel)}${place ? "'s thread" : ""} wasn't sent. It's still in the message box there. ${problem}`);
        return true;
      };
      // The composer's banner says it; don't say it twice.
      if (!saidInChat(message)) chat.sendError.delete(p.id);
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
  emoji.attach(text, box);
  const menu = mentionMenu({
    text,
    box,
    project: () => (built === b ? current : null),
    accept(c, p) {
      if (c.insert === null) {
        const open = supportMentionAction();
        if (c.kind === "people" && open && c.data) {
          // The @ and what was typed after it go: the conversation opens beside the chat instead.
          const caret = text.selectionStart ?? text.value.length;
          const at = mentionAt(text.value, caret);
          if (at) setDraft(b, text.value.slice(0, at.start) + text.value.slice(caret));
          open(p, c.data as SupportMember);
          return;
        }
        setMode({ kind: "settings" });
        return;
      }
      if (c.bead) {
        wroteIn(p.id);
        taskMentions.set(p.id, [...new Set([...(taskMentions.get(p.id) ?? []), c.bead])]);
        showRef(b);
      }
      return c.insert;
    },
    write: (draft) => setDraft(b, draft),
  });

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
  const taking = () => (current?.id === shown?.id && !switching && !text.disabled ? current : null);
  function attachImages(transfer: DataTransfer | null): boolean {
    const p = taking();
    const images = Array.from(transfer?.files ?? []).filter(isPng);
    if (!p || !images.length) return false;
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
    vc.el.classList.add("drop");
  });
  vc.el.addEventListener("dragleave", () => vc.el.classList.remove("drop"));
  vc.el.addEventListener("drop", (e) => {
    vc.el.classList.remove("drop");
    const p = taking();
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (!p || !dropped.length) return;
    e.preventDefault();
    void attachDropped(p, dropped);
  });
  text.addEventListener("blur", () => {
    steerNext = false;
    // The window lost focus, not the box.
    if (document.activeElement === text) menu.hide();
    // Chrome also blurs the box when a draw moves it. keepingFocus has focused it again once that's done.
    else queueMicrotask(() => document.activeElement !== text && menu.hide());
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
      // ⌥↩ steers: the composer's own Enter sends, and its send reads this.
      const enter = e.key === "Enter" && !e.shiftKey;
      if (!browserGuest && enter) steerNext = e.altKey && !menu.open() && !!text.value.trim();
      if (menu.key(e)) return;
      if (enter && steerNext && !sendsNow(e)) {
        // ⌥↩ still steers where only ⌘↩ sends.
        e.preventDefault();
        e.stopPropagation();
        vc.controller.sendNow();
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
