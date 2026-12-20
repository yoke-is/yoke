// The key held for Push to talk, chosen in Settings > Push to talk. Fn (Globe) unless the person
// picked another, so everyone who never chose one moves with the default.
//
// The page never sees Fn: WKWebView drops it. The Rust side (src-tauri/src/voice/talk_key.rs)
// reads it and sends each press and release on TALK_KEY_EVENT, which `bridgeFnKey` replays where
// the keyboard is as a keydown or keyup with the code "Fn", so the hold gesture hears it like any
// key and the terminal drawer can keep it from the hold as it keeps ⌘.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type TalkKey = "Fn" | "MetaLeft" | "MetaRight" | "AltRight";

export const DEFAULT_TALK_KEY: TalkKey = "Fn";

/** Each choice: its name in Settings and the short name the composer draws as a key pill ("[Fn] to talk"). */
export const TALK_KEYS: readonly { key: TalkKey; label: string; short: string }[] = [
  { key: "Fn", label: "Fn (Globe), bottom left", short: "Fn" },
  { key: "MetaLeft", label: "Left ⌘ Command", short: "left ⌘" },
  { key: "MetaRight", label: "Right ⌘ Command", short: "right ⌘" },
  { key: "AltRight", label: "Right ⌥ Option", short: "right ⌥" },
];

export const TALK_KEY_PREF = "yoke.voice.talkKey";
/** On `document` when the choice changes, so captions redraw. */
export const TALK_KEY_CHANGED = "yoke:talk-key-changed";
/** The Rust side's Fn press (`down: true`) or release. */
export const TALK_KEY_EVENT = "voice://talk-key";

const isTalkKeyName = (v: string | null): v is TalkKey => TALK_KEYS.some((k) => k.key === v);

export function talkKey(): TalkKey {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(TALK_KEY_PREF);
  } catch {
    // no storage: the default
  }
  return isTalkKeyName(saved) ? saved : DEFAULT_TALK_KEY;
}

export function talkKeyShort(key = talkKey()): string {
  return TALK_KEYS.find((k) => k.key === key)!.short;
}

/** Whether a key event is the talk key, by its physical key, so left and right ⌘ differ. */
export function isTalkKey(e: { code?: string }, key = talkKey()): boolean {
  return e.code === key;
}

/** The composers on the page in Push to talk now. Fn is kept from macOS only while one is, so in
 *  Send or Speak, or with no composer, Fn opens the emoji picker or dictation as macOS set it.
 *  Yoke has one window, so the Rust side's one flag is this window's; a reload says it again at
 *  the first composer's first draw. */
const holding = new Set<object>();
let told: boolean | null = null;

/** Tell the Rust side whether to keep Fn from macOS (its emoji picker and dictation). */
function tellNative() {
  const on = talkKey() === "Fn" && holding.size > 0;
  if (on === told) return;
  // Kept even when the call fails, so a build without voice asks once per change, not per redraw.
  told = on;
  invoke("voice_talk_key", { fnKey: on }).catch(() => {
    // a build without voice: there is no Push to talk to hold Fn for
  });
}

/** A composer entered (`true`) or left Push to talk, or went away. */
export function holdFnFor(owner: object, ptt: boolean) {
  if (ptt) holding.add(owner);
  else holding.delete(owner);
  tellNative();
}

export function setTalkKey(key: TalkKey) {
  try {
    localStorage.setItem(TALK_KEY_PREF, key);
  } catch {
    // private mode or quota: the choice lasts until the window reloads
  }
  tellNative();
  document.dispatchEvent(new Event(TALK_KEY_CHANGED));
}

let bridged = false;

/** Start replaying the Rust side's Fn presses on `window`; once per window. */
export function bridgeFnKey() {
  if (bridged) return;
  bridged = true;
  void listen<{ down: boolean }>(TALK_KEY_EVENT, (e) => {
    const at = document.activeElement ?? document.body;
    at.dispatchEvent(new KeyboardEvent(e.payload.down ? "keydown" : "keyup", { key: "Fn", code: "Fn", bubbles: true }));
  }).catch(() => {
    bridged = false;
  });
}
