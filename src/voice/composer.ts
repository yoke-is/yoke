import { appModals } from "../components/modal";
// The chat composer with voice: listening bar (which carries the send countdown), text box,
// Send / Push to talk / Speak, Auto-send and Send button. Amber on a mode button means the mic is live: Speak whenever it's
// the mode, Push to talk while held (the talk key or the button itself); red means the mic failed. Self-contained: give it a `send` callback and mount `el`.
//
//   const composer = createVoiceComposer({ send: (text) => postToThread(text) });
//   container.append(composer.el);
//
// In a build without the `voice` feature the voice modes are disabled and it is a plain composer.
import { cmdReturn, cmdReturnSends, sendKeyHint, sendsNow } from "../sendKey";
import "./voice.css";
import { DRAFT_REPLACED } from "./draftReplaced";
import { replyAudioNotice } from "../components/replyAudioNotice";
import { createElement as createIcon, Volume2, VolumeX } from "lucide";
import { onStop } from "../stopSignal";
import { onSpeechOutput, onRepliesMuted, repliesMuted, setRepliesMuted, setSpeakMode, setSpeakPolicy, speakPicked, type SpeechOutput } from "../speech/playback";
import { tauriVoiceBackend, type VoiceBackend } from "./backend";
import { MODES, VoiceController, LEVEL_HISTORY, type Prefs, type VoiceView } from "./controller";
import { BACKGROUND, ELSEWHERE, NOTE_RECORDS, OUTPUT_PAUSED, SPEAK_TIP, banner, barHeights, barState, heldLine, MODE_LABEL, modeDisabledReason } from "./present";
import { bindPushToTalk } from "./pushToTalk";
import { dropVoice, hearsVoice, noteRecording, onVoiceHolder, takeVoice, whereToTell } from "./holder";
import { withSettingsLinks } from "../settingsLink";
import { bridgeFnKey, holdFnFor, talkKeyShort, TALK_KEY_CHANGED } from "./talkKey";
import { followEnds, formatsAt, nextItem, press, spaceAt, tidied, toSend, typedOnFence, unpaired, type Ends, type Followed, type Format } from "./formatLogic";
import { glyphs, sameKey } from "../shortcutsLogic";
import { Bold, Code, Italic, List, ListOrdered, SquareCode, Strikethrough, type IconNode } from "lucide";
import { onMac, runNodes, textBox, type AgentIcon, type Run } from "./textBox";

const activeControllers = new Set<VoiceController>();
const shortcutRoots = new Set<HTMLElement>();
function visibleForReturn(root: HTMLElement): boolean {
  if (!root.isConnected) return false;
  for (let node: Element | null = root; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (node.hasAttribute("hidden") || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
  }
  return true;
}
export const voiceBlocksRestart = () => [...activeControllers].some(controller => controller.blocksRestart());

export interface VoiceComposerOptions {
  send: (text: string) => void | Promise<void>;
  /** The id of the thread `send` writes to now, for the voice log. */
  thread?: () => string | undefined;
  backend?: VoiceBackend;
  placeholder?: string;
  prefs?: Prefs;
  /** Icon buttons drawn just left of Send (the chat's terminal). */
  tools?: HTMLElement[];
  /** Shown inside the box above the words (what's attached to the message); the box grows to hold it. */
  above?: HTMLElement;
  /** Whether Send may go with no words (something is attached); call `refresh` when it changes. */
  canSendEmpty?: () => boolean;
  /** Whether Send waits for the person to choose where the words go. */
  waits?: () => boolean;
  /** A send was asked for: it goes now, or once the one before it has. */
  onSend?: () => void;
  /** A send that was asked for won't run. */
  onSendDropped?: () => void;
  /** Where words are being said, and told when words said there reach the draft. */
  place?: () => string | undefined;
  onWords?: (place: string) => void;
  /** Where the talk key's hold is heard; defaults to `window`. */
  keyTarget?: EventTarget;
  /** Listen only while `el` is on the page, as well as in front; see {@link VoiceComposer.refreshFront}. */
  onlyOnScreen?: boolean;
  /** Not the main composer: it hears the person only once it is used, or `takeVoice` gives it the
   *  voice, so one that appears beside another never takes what is being said there. */
  standsBy?: boolean;
  /** The draft split into runs, drawn over the words: `pill` ones as pills (the chat's @-mentions),
   *  `code` and `tick` ones as code and its dimmed backticks, `quote` ones (with their `>` marked)
   *  as a quote, and each run's `looks` as formatting. The runs' texts must join back into the draft. */
  marks?: (draft: string) => Run[];
  /** Whether a row of format buttons sits over the words, with their keys. For a box whose words are
   *  sent as Markdown and whose `marks` draw it. */
  format?: boolean;
  /** Who a draft would go to, beyond its @-mentions, so that no words are moved on sending where that would change it. */
  goesTo?: (draft: string) => string;
  /** The icon an agent's pill in the draft shows for what runs it. */
  agentIcon?: AgentIcon;
}

export interface VoiceComposer {
  el: HTMLElement;
  controller: VoiceController;
  focus(): void;
  setDisabled(disabled: boolean): void;
  /** Re-check whether it is in front, after `el` was put on or taken off the page. */
  refreshFront(): void;
  /** Redraw after something outside the composer changed, such as `canSendEmpty`. */
  refresh(): void;
  /** An answer was marked as room conversation: count it in the composer where the person will see
   *  the notice about it (see `whereToTell`), or this one. */
  noteRoomConversation(): void;
  destroy(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

/** A press on the Push to talk button shorter than this is a click, not talk. */
const MIN_HOLD_MS = 300;

/** The format buttons in order, a gap before each new group, and the keys each has. */
const FORMATS: { format: Format; name: string; glyph: IconNode; accel?: string; gap?: boolean }[] = [
  { format: "strong", name: "Bold", glyph: Bold, accel: "Cmd+B" },
  { format: "em", name: "Italic", glyph: Italic, accel: "Cmd+I" },
  { format: "del", name: "Strikethrough", glyph: Strikethrough, accel: "Cmd+Shift+X" },
  { format: "ol", name: "Numbered list", glyph: ListOrdered, accel: "Cmd+Shift+7", gap: true },
  { format: "ul", name: "Bulleted list", glyph: List, accel: "Cmd+Shift+8" },
  { format: "code", name: "Code", glyph: Code, accel: "Cmd+E", gap: true },
  { format: "fence", name: "Code block", glyph: SquareCode },
];

/** Keys that move the caret or selection without typing: they pause the countdown like typing. */
const CARET_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

export const localPrefs: Prefs = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      // private mode or quota: preferences just don't persist
    }
  },
};

/** Each composer's re-read of the saved mode and Auto-send, so they agree while two are on the page. */
const prefReaders = new Set<() => void>();
/** Room conversation is counted across them all: the person may answer in one, then in another. */
const roomReplies = { at: [] as number[] };
const composers = new Set<{ el: HTMLElement; standsBy: boolean; controller: VoiceController }>();

export function createVoiceComposer(opts: VoiceComposerOptions): VoiceComposer {
  const root = el("div", "vc");
  shortcutRoots.add(root);
  root.addEventListener("focusin", () => { shortcutRoots.delete(root); shortcutRoots.add(root); takeVoice(root); });
  // WebKit doesn't focus a button that is pressed, and the mode buttons are how voice is started.
  root.addEventListener("pointerdown", () => takeVoice(root), true);
  let output: SpeechOutput = { active: false, muted: false, levels: [] };

  const listen = el("div", "vc-listen", { "aria-live": "polite" });
  const level = el("div", "vc-level", { "aria-hidden": "true" });
  const bars = Array.from({ length: LEVEL_HISTORY }, () => level.appendChild(el("i")));
  const stateEl = el("span", "vc-state");
  const stateDot = stateEl.appendChild(el("span", "vc-dot"));
  const stateText = stateEl.appendChild(el("span"));
  const hintEl = el("span", "vc-hint");
  /** `key` as a key pill, then `rest`: "[Fn] to talk". */
  const keyed = (key: string, rest: string) => {
    const k = el("kbd", "talk-key");
    k.textContent = key;
    return [k, rest];
  };
  const returnKey = el("kbd", "kbd-pill");
  void stateDot;
  const muteBtn = el("button", "vc-mute", { type: "button" });
  muteBtn.addEventListener("click", () => setRepliesMuted(!(output.active ? output.muted : repliesMuted())));
  listen.append(level, stateEl, hintEl, muteBtn);

  const bannerEl = el("div", "vc-banner", { role: "status" });
  const bannerText = bannerEl.appendChild(el("span"));
  const settingsBtn = bannerEl.appendChild(el("button", "vc-link", { type: "button" }));
  settingsBtn.textContent = "Open System Settings";
  const retryBtn = bannerEl.appendChild(el("button", "vc-link", { type: "button" }));
  retryBtn.textContent = "Try again";

  // Speech Speak held because it wasn't the owner's voice.
  const heldEl = el("div", "vc-held", { role: "status" });
  const heldTag = heldEl.appendChild(el("span", "vc-tag"));
  heldTag.textContent = "Not you";
  const heldText = heldEl.appendChild(el("span", "vc-held-text"));
  const claimBtn = heldEl.appendChild(el("button", "vc-link", { type: "button" }));
  claimBtn.textContent = "It was me";
  const dismissBtn = heldEl.appendChild(el("button", "vc-link", { type: "button" }));
  dismissBtn.textContent = "Dismiss";
  heldEl.hidden = true;

  const box = el("div", "vc-box");
  const text = textBox({ label: "Message", className: "vc-text", marks: opts.marks, icon: opts.agentIcon });
  text.placeholder = opts.placeholder ?? "Message";
  const row = el("div", "vc-row");
  const modes = el("div", "vc-modes", { role: "group", "aria-label": "Input mode" });
  const modeBtns = MODES.map((m) => {
    const b = modes.appendChild(el("button", "", { type: "button", "aria-pressed": "false", "data-mode": m }));
    if (m !== "ptt") b.textContent = MODE_LABEL[m];
    // After a mic failure, a click on Speak tries the mic again; Push to talk tries it when held.
    b.addEventListener("click", () => {
      if (m === "speak" && b.dataset.mic === "error") controller.retry();
      else controller.pickMode(m);
      if (m === "speak" && controller.view().mode === "speak") speakPicked();
    });
    return b;
  });
  // Its label names the talk key ("[Fn] to talk"), so render() draws it and redraws it when the key changes.
  const pttBtn = modeBtns[MODES.indexOf("ptt")];
  const toggle = el("button", "vc-toggle", { type: "button", role: "switch", "aria-checked": "true" });
  toggle.append(el("span", "vc-sw"), "Auto-send");
  const spacer = el("span", "vc-spacer");
  const sendBtn = el("button", "vc-send", { type: "button" });
  sendBtn.textContent = "Send";
  const tools = el("div", "vc-tools");
  tools.append(...(opts.tools ?? []));
  row.append(modes, toggle, spacer, tools, sendBtn);
  // The words still being transcribed, drawn after the draft's last character: a layer over the
  // box with the same font and wrapping holds an invisible copy of the draft, then the words.
  const field = el("div", "vc-field");
  const ghost = el("div", "vc-ghost", { "aria-hidden": "true" });
  const ghostDraft = ghost.appendChild(el("span", "vc-ghost-draft"));
  const liveEl = ghost.appendChild(el("span", "vc-interim"));
  field.append(text, ghost);
  const formatRow = el("div", "vc-format", { role: "toolbar", "aria-label": "Formatting" });
  const mac = onMac();
  const formatBtns = FORMATS.map((f) => {
    const b = el("button", f.gap ? "vc-tool vc-gap" : "vc-tool", { type: "button", "aria-label": f.name, "aria-pressed": "false" });
    b.title = f.accel ? `${f.name} (${mac ? glyphs(f.accel) : f.accel.replace("Cmd", "Ctrl")})` : f.name;
    // One Tab stop for the row; the arrow keys go along it.
    b.tabIndex = f === FORMATS[0] ? 0 : -1;
    b.append(createIcon(f.glyph, { width: 15, height: 15, "aria-hidden": "true" }));
    // The box keeps its caret and selection.
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => format(f.format));
    return b;
  });
  formatRow.append(...formatBtns);
  formatRow.addEventListener("keydown", (e) => {
    const at = formatBtns.indexOf(e.target as HTMLButtonElement);
    const last = formatBtns.length - 1;
    const to = e.key === "ArrowRight" ? (at === last ? 0 : at + 1) : e.key === "ArrowLeft" ? (at === 0 ? last : at - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : -1;
    if (at < 0 || to < 0 || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    formatBtns.forEach((b, i) => (b.tabIndex = i === to ? 0 : -1));
    formatBtns[to].focus();
  });
  if (opts.format) box.append(formatRow);
  box.append(...(opts.above ? [opts.above] : []), field, row);
  const replyNotice = replyAudioNotice();
  root.append(listen, bannerEl, heldEl, replyNotice.el, box, sendKeyHint());

  let disabled = false;

  const autosize = () => {
    // Held while the text is measured: given the room for a moment, the chat above would move up.
    root.style.minHeight = `${root.offsetHeight}px`;
    text.style.height = "auto";
    text.style.paddingBottom = ghost.style.paddingBottom = "";
    // Room under the draft for live words that wrap past it, so the box grows and scrolls to them.
    const extra = Math.max(0, ghost.scrollHeight - text.scrollHeight);
    if (extra) text.style.paddingBottom = ghost.style.paddingBottom = `calc(6px + ${extra}px)`;
    text.style.height = `${Math.min(text.scrollHeight, 200)}px`;
    void root.offsetHeight; // WebKit lets go early unless it is laid out first.
    root.style.minHeight = "";
    field.dataset.scrollManaged = String(Boolean(liveEl.textContent));
    if (liveEl.textContent) text.scrollTop = text.scrollHeight;
    ghost.scrollTop = text.scrollTop;
  };

  // The layer's copy of the draft is drawn as the box draws it (code in its own font), so the
  // live words start where the draft ends.
  let drawnMarks = "";
  const drawDraft = () => {
    const runs = opts.marks?.(text.value) ?? [{ text: text.value }];
    const key = JSON.stringify(runs);
    if (ghostDraft.textContent === text.value && key === drawnMarks) return;
    drawnMarks = key;
    ghostDraft.replaceChildren(...runNodes(runs, opts.agentIcon));
  };

  // Where the formats turned on here end, followed through whatever changes the draft.
  let ends: Ends = [];
  let followed = "";
  // They are kept with the box's steps of Undo, which bring back words whose ends a comparison of
  // the drafts can't find again.
  const follow = (event?: Event) => {
    const stepped = /^history/.test((event as InputEvent | undefined)?.inputType ?? "");
    ends = (stepped && (text.kept as Ends | undefined)) || followEnds(ends, followed, text.value, event && text.selectionEnd);
    text.kept = ends;
    followed = text.value;
  };
  const apply = ({ edit, ends: left }: Followed, join = false) => {
    // Moving the caret alone is no step of Undo.
    if (edit.start === edit.end && !edit.insert) text.setSelectionRange(edit.from, edit.to);
    else text.put(edit, join);
    followed = text.value;
    ends = left;
    text.kept = ends;
    showFormats();
  };
  const format = (f: Format) => {
    if (disabled) return;
    // Like a key in the box, it holds the send countdown even where it changes nothing.
    controller.gesture();
    text.focus();
    follow();
    const edit = press(text.value, text.selectionStart, text.selectionEnd, f, ends, opts.goesTo);
    if (edit) apply(edit);
  };
  /** Each button says whether its format is on where the caret is. */
  const showFormats = () => {
    if (!opts.format) return;
    const on = formatsAt(text.value, text.selectionStart, text.selectionEnd);
    formatBtns.forEach((b, i) => b.setAttribute("aria-pressed", String(on.has(FORMATS[i].format))));
  };
  const onCaret = () => {
    if (document.activeElement === text) showFormats();
  };
  if (opts.format) document.addEventListener("selectionchange", onCaret);

  /** Backspace with the caret just after a pill, or inside it, takes the whole name away. */
  const takePill = (): boolean => {
    const caret = text.selectionStart;
    if (!opts.marks || caret === null || caret !== text.selectionEnd) return false;
    let start = 0;
    for (const run of opts.marks(text.value)) {
      const end = start + run.text.length;
      if (run.mark === "pill" && start < caret && caret <= end) {
        // An edit of the box's own, so Undo brings the name back.
        text.setRangeText("", start, end, "start");
        return true;
      }
      start = end;
    }
    return false;
  };

  const prefs = opts.prefs ?? localPrefs;
  const reloadPrefs = () => controller.reloadPrefs();
  const hears = () => hearsVoice(root, !!opts.standsBy);
  const onScreen = () => (!opts.onlyOnScreen || root.isConnected) && hears();
  const inFront = () => !document.hidden && document.hasFocus() && onScreen();
  const controller = new VoiceController({
    inFront,
    backend: opts.backend ?? tauriVoiceBackend(),
    send: opts.send,
    asSent: (draft, to) => {
      follow();
      if (draft !== text.value) return draft;
      return opts.format && to === "send" ? toSend(draft, ends, opts.goesTo) : tidied(draft, ends);
    },
    thread: opts.thread,
    canSendEmpty: opts.canSendEmpty,
    waits: opts.waits,
    onSend: opts.onSend,
    onSendDropped: opts.onSendDropped,
    place: opts.place,
    onWords: opts.onWords,
    roomReplies,
    prefs: {
      get: (key) => prefs.get(key),
      set(key, value) {
        prefs.set(key, value);
        for (const reload of [...prefReaders]) if (reload !== reloadPrefs) reload();
      },
    },
    onChange: (v) => render(v),
    onDraftReplaced: (draft) => {
      follow();
      text.value = draft;
      follow();
      text.setSelectionRange(draft.length, draft.length);
      autosize();
      // No input event comes with it: this tells whoever reads the box's words that they changed.
      text.dispatchEvent(new Event(DRAFT_REPLACED));
      showFormats();
    },
  });
  // Everything stopped: voice turns off, so the mic closes and a countdown doesn't send. The
  // draft stays in the box, and voice stays off until the person turns it on again.
  const speakPolicy = {
    eligible: () => root.isConnected && onScreen() && controller.canStartAutomaticReply(),
    prepare: () => controller.prepareAutomaticReply(),
    release: () => controller.releaseAutomaticReply(),
  };
  activeControllers.add(controller);
  const unplayback = onSpeechOutput(state => {
    output = state;
    controller.setPlayback(state.active);
    render(controller.view());
  });
  const unmute = onRepliesMuted(() => render(controller.view()));
  const unstop = onStop(() => controller.setMode("send"));

  function publishSpeakMode(v: VoiceView) {
    setSpeakPolicy(controller, speakPolicy);
    setSpeakMode(v.mode === "speak", controller);
    holdFnFor(controller, v.mode === "ptt" && root.isConnected);
  }
  const attachment = new MutationObserver(() => publishSpeakMode(controller.view()));
  attachment.observe(document.body, { childList: true, subtree: true });

  function render(v: VoiceView) {
    publishSpeakMode(v);
    const shownBar = barState(v, output.muted);
    // Yoke is in front, but a voice note has the mic or the person is using another message box.
    const talkWaits = noteRecording() && v.mode === "ptt" && shownBar.tone === "idle";
    const elsewhere = talkWaits ? NOTE_RECORDS
      : shownBar.caption === BACKGROUND && !document.hidden && document.hasFocus() && !hears() ? (noteRecording() ? NOTE_RECORDS : ELSEWHERE) : null;
    const bar = elsewhere ? { ...shownBar, caption: elsewhere, captionKey: undefined } : shownBar;
    const muted = output.active ? output.muted : repliesMuted();
    muteBtn.hidden = v.mode !== "speak" || !v.available;
    // One toggle: its name stays and its pressed state says whether it's on. Muted replies are
    // still made and charged, only silent, so the tooltip says so.
    if (muteBtn.getAttribute("aria-pressed") !== String(muted)) {
      const glyph = createIcon(muted ? VolumeX : Volume2, { width: 14, height: 14, "aria-hidden": "true" });
      muteBtn.replaceChildren(glyph);
      muteBtn.setAttribute("aria-label", "Mute reply audio");
      muteBtn.setAttribute("aria-pressed", String(muted));
      muteBtn.title = muted ? "Reply audio is muted. Replies still play silently and use credits as usual." : "Mute reply audio. Muted replies still play silently and use credits as usual.";
    }
    listen.hidden = !bar.visible;
    listen.dataset.tone = bar.tone;
    listen.toggleAttribute("data-notice", bar.caption === v.notice);
    if (stateText.textContent !== bar.caption) {
      const key = bar.captionKey;
      stateText.replaceChildren(...(key && bar.caption.startsWith(key) ? keyed(key, bar.caption.slice(key.length)) : [bar.caption]));
    }
    const talk = talkKeyShort();
    if (pttBtn.textContent !== `${talk} to talk`) pttBtn.replaceChildren(...keyed(talk, " to talk"));
    // The visible label names the key; the mode keeps its name for screen readers, and outside
    // Push to talk it says the key works only once the mode is chosen.
    const pttName = v.mode === "ptt" ? `Push to talk: hold ${talk} to talk` : `Push to talk: choose it, then hold ${talk} to talk`;
    if (pttBtn.getAttribute("aria-label") !== pttName) pttBtn.setAttribute("aria-label", pttName);
    const live = v.interim && text.value && !/\s$/.test(text.value) ? ` ${v.interim}` : v.interim;
    if (ghostDraft.textContent !== text.value || liveEl.textContent !== live) {
      drawDraft();
      liveEl.textContent = live;
      autosize();
    }
    text.classList.toggle("vc-hush", !!v.interim);
    const sendNow = !!bar.sendNow && !disabled;
    root.dataset.sendNow = String(sendNow);
    const sendKey = !cmdReturnSends() ? "↩" : cmdReturn() === "⌘Return" ? "⌘↩" : "Ctrl+↩";
    if (returnKey.textContent !== sendKey) {
      returnKey.textContent = sendKey;
      returnKey.setAttribute("aria-label", cmdReturnSends() ? cmdReturn() : "Return");
    }
    const hint = sendNow ? `${sendKey} to send now` : bar.hint ?? "";
    if (hintEl.textContent !== hint) hintEl.replaceChildren(...(sendNow ? [returnKey, " to send now"] : [hint]));
    listen.style.setProperty("--vc-progress", `${Math.round((bar.progress ?? 0) * 100)}%`);
    const response = bar.tone === "responding";
    level.toggleAttribute("data-unmeasured", response && output.levels.length === 0);
    const heights = response
      ? [...Array(Math.max(0, LEVEL_HISTORY - output.levels.length)).fill(0), ...output.levels].map(height => ({ height, speech: height > 0 }))
      : barHeights(bar.levels ? v.levels : [], LEVEL_HISTORY);
    heights.forEach((h, i) => {
      bars[i].style.height = `${Math.max(2, Math.round(h.height * 14))}px`;
      bars[i].classList.toggle("on", (bar.levels || response) && h.speech);
    });

    const b = banner(v);
    bannerEl.hidden = !b;
    if (b) {
      // Redrawn only when the words change, so a focused link in them keeps the keyboard.
      if (bannerText.dataset.text !== b.text) {
        bannerText.dataset.text = b.text;
        bannerText.replaceChildren(...withSettingsLinks(b.text));
      }
      settingsBtn.hidden = !b.settings;
      retryBtn.hidden = !b.retry;
    }

    const held = heldLine(v);
    heldEl.hidden = !held;
    heldText.textContent = held ?? "";
    heldText.title = held ?? "";
    claimBtn.disabled = disabled;

    modeBtns.forEach((btn, i) => {
      const m = MODES[i];
      btn.setAttribute("aria-pressed", String(v.mode === m));
      const why = modeDisabledReason(m, v);
      btn.disabled = disabled || !!why;
      // The selected voice mode carries the mic's state: amber live, red failed.
      const paused = m === "speak" && (v.background || v.outputPlaying);
      const live = (m === "speak" && !paused) || (m === "ptt" && v.pttHeld && !v.outputPlaying);
      btn.dataset.mic = m === "send" || v.mode !== m ? "" : bar.tone === "blocked" || v.micFailed ? "error" : live ? "live" : "";
      const failed = btn.dataset.mic === "error";
      btn.title = why ?? (m === "speak" && failed ? "Click to try the mic again" : paused ? (v.outputPlaying ? OUTPUT_PAUSED : elsewhere ?? BACKGROUND) : m === "ptt" ? (failed ? "Hold to try the mic again" : v.mode === "ptt" ? `Hold to talk, or hold ${talkKeyShort()}` : `Push to talk: choose it, then hold ${talkKeyShort()} to talk`) : m === "speak" ? SPEAK_TIP : "");
    });
    toggle.hidden = v.mode !== "speak";
    toggle.setAttribute("aria-checked", String(v.autoSend));
    toggle.disabled = disabled;

    sendBtn.disabled = disabled || !!opts.waits?.() || (!v.draft.trim() && !opts.canSendEmpty?.());
    text.disabled = disabled;
    for (const b of formatBtns) b.disabled = disabled;
  }

  text.addEventListener("scroll", () => (ghost.scrollTop = text.scrollTop));
  let composedOn = "";
  text.addEventListener("compositionstart", () => (composedOn = followed));
  text.addEventListener("input", (e) => {
    const [was, before] = [followed, ends];
    follow(e);
    const { inputType = "", isComposing } = e as InputEvent;
    // Deleting into a mark takes the rest of its format's marks along, in the same step of Undo.
    if (opts.format && before.length && !isComposing && /^(delete|insert(?!Replacement|Composition))/.test(inputType)) {
      const rest = unpaired(before, was, text.value, text.selectionEnd);
      if (rest) apply(rest, true);
    }
    // The chat draws no words on a code block's fences, so they get a line of their own.
    // An input method's words are judged once it is done, as put in at once.
    if (opts.format && !isComposing && /^insert(?!Replacement)/.test(inputType) && text.selectionStart === text.selectionEnd) {
      const off = typedOnFence(inputType === "insertCompositionText" ? composedOn : was, text.value, text.selectionEnd, ends);
      if (off) apply(off, true);
    }
    drawDraft();
    autosize();
    showFormats();
    controller.typed(text.value);
  });
  text.addEventListener("pointerdown", () => controller.gesture());
  text.addEventListener("keydown", (e) => {
    // A plain Backspace: with a modifier it keeps the box's own word or line delete.
    if (e.key === "Backspace" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.isComposing && takePill()) {
      e.preventDefault();
      return;
    }
    // On a Mac, Control's keys move the caret (⌃E, ⌃B).
    if (opts.format && !e.isComposing && !e.altKey && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) {
      const f = FORMATS.find((x) => x.accel && sameKey(x.accel, e));
      if (f) {
        e.preventDefault();
        format(f.format);
        return;
      }
    }
    // The key that adds a line: Shift+Return, and Return by itself where ⌘Return sends.
    if (opts.format && e.key === "Enter" && !sendsNow(e) && !e.isComposing && !e.metaKey && !e.ctrlKey && !e.altKey) {
      follow();
      const edit = nextItem(text.value, text.selectionStart, text.selectionEnd, ends);
      if (edit) {
        e.preventDefault();
        apply(edit);
        return;
      }
    }
    if (opts.format && e.key === " " && !e.isComposing && !e.metaKey && !e.ctrlKey && !e.altKey) {
      follow();
      const edit = spaceAt(text.value, text.selectionStart, text.selectionEnd, ends);
      if (edit) {
        e.preventDefault();
        apply(edit);
        return;
      }
    }
    if (CARET_KEYS.has(e.key) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a")) controller.gesture();
    if (!sendsNow(e)) return;
    e.preventDefault();
    if (!disabled) controller.sendNow();
  });
  sendBtn.addEventListener("click", () => controller.sendNow());
  toggle.addEventListener("click", () => controller.setAutoSend(!controller.view().autoSend));
  settingsBtn.addEventListener("click", () => controller.openSettings());
  retryBtn.addEventListener("click", () => controller.retry());
  claimBtn.addEventListener("click", () => {
    controller.claimHeld();
    text.focus();
  });
  dismissBtn.addEventListener("click", () => controller.dismissHeld());
  // Once Push to talk is the mode, hold its button to talk, for when a hand isn't on the keyboard.
  // A click (shorter than a hold) talks to no one, so it never sends the draft.
  // Holding it is the whole interaction: its recording state must show while it is held.
  pttBtn.dataset.noPressHold = "";
  let pressedAt = 0;
  pttBtn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || controller.view().mode !== "ptt" || disabled || noteRecording()) return;
    e.preventDefault();
    pttBtn.setPointerCapture?.(e.pointerId);
    pressedAt = Date.now();
    controller.pttDown();
  });
  pttBtn.addEventListener("pointerup", () => (Date.now() - pressedAt < MIN_HOLD_MS ? controller.pttAbandon() : controller.pttUp()));
  pttBtn.addEventListener("pointercancel", () => controller.pttAbandon());

  const keyTarget = opts.keyTarget ?? window;
  const onReturn = (event: Event) => {
    const e = event as KeyboardEvent;
    if (!sendsNow(e) || e.altKey || (!cmdReturnSends() && (e.ctrlKey || e.metaKey)) || e.defaultPrevented || disabled || !root.isConnected || !onScreen() || !barState(controller.view()).sendNow) return;
    const target = e.target instanceof Element ? e.target : null;
    const modeButton = modeBtns.includes(target as HTMLButtonElement);
    const page = !target || target === document.body || target === document.documentElement || target === root;
    if ((!modeButton && !page) || !visibleForReturn(root) || appModals('dialog[open], [aria-modal="true"]').length) return;
    if (!modeButton && [...shortcutRoots].filter(el => visibleForReturn(el) && el.dataset.sendNow === "true").at(-1) !== root) return;
    e.preventDefault();
    controller.sendNow();
  };
  keyTarget.addEventListener("keydown", onReturn);
  const unbindPtt = bindPushToTalk(keyTarget, {
    onHoldStart: () => {
      if (!disabled && onScreen()) controller.pttDown();
    },
    onHoldEnd: () => controller.pttUp(),
    onAbandon: () => controller.pttAbandon(),
  });
  const onFocus = () => {
    controller.setBackground(!onScreen());
    if (controller.view().problem) void controller.refreshStatus();
  };
  const onBlur = () => controller.setBackground(true);
  const onVisibility = () => controller.setBackground(!inFront());
  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onBlur);
  document.addEventListener("visibilitychange", onVisibility);
  controller.setBackground(!inFront());
  const forNote = () => {
    if (noteRecording()) controller.noteTakesMic();
  };
  forNote();
  const refreshFront = () => {
    forNote();
    if (!onScreen()) controller.pttAbandon();
    controller.setBackground(!inFront());
    render(controller.view());
  };
  const unholder = onVoiceHolder(refreshFront);
  prefReaders.add(reloadPrefs);
  const listed = { el: root, standsBy: !!opts.standsBy, controller };
  composers.add(listed);
  const ticker = window.setInterval(() => controller.tick(), 100);
  const onTalkKey = () => render(controller.view());
  document.addEventListener(TALK_KEY_CHANGED, onTalkKey);
  bridgeFnKey();

  render(controller.view());
  void controller.init();

  return {
    el: root,
    controller,
    focus: () => text.focus(),
    setDisabled(d: boolean) {
      disabled = d;
      render(controller.view());
    },
    refresh: () => (text.redraw(), drawDraft(), render(controller.view())),
    refreshFront,
    noteRoomConversation() {
      (whereToTell([...composers]) ?? listed).controller.noteRoomConversation();
    },
    destroy() {
      unholder();
      prefReaders.delete(reloadPrefs);
      composers.delete(listed);
      dropVoice(root);
      window.clearInterval(ticker);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener(TALK_KEY_CHANGED, onTalkKey);
      document.removeEventListener("selectionchange", onCaret);
      holdFnFor(controller, false);
      unbindPtt();
      keyTarget.removeEventListener("keydown", onReturn);
      unstop();
      unplayback();
      unmute();
      replyNotice.destroy();
      attachment.disconnect();
      setSpeakMode(false, controller);
      setSpeakPolicy(controller, null);
      activeControllers.delete(controller);
      shortcutRoots.delete(root);
      controller.destroy();
      root.remove();
    },
  };
}
