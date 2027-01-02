// Shared reply playback and the visible Speak composer's conversation preferences.
import type { PlayerState } from "./player";
export type SpeechOutput = { active: boolean; levels: number[] };
let output: SpeechOutput = { active: false, levels: [] };
const listeners = new Set<(active: boolean) => void>();
const outputListeners = new Set<(state: SpeechOutput) => void>();
const modeListeners = new Set<(active: boolean) => void>();
const speakSources = new Set<object>();
const DEFAULT_SOURCE = {};
let lastSample = "", lastReply: string | null = null;
function publish(next: SpeechOutput) {
  const changed = output.active !== next.active;
  output = next;
  if (changed) for (const fn of [...listeners]) fn(next.active);
  for (const fn of [...outputListeners]) fn(next);
}
export function setSpeechPlaying(active: boolean) {
  if (active === output.active) return;
  publish({ ...output, active, levels: active ? output.levels : [] });
}
export function updateSpeechOutput(state: PlayerState) {
  const active = state.status === "playing";
  let levels = active && state.key === lastReply ? output.levels : [];
  if (!active || state.key !== lastReply) lastSample = "";
  const sample = state.level ? `${state.key}:${state.level.sequence}` : "";
  if (active && sample && sample !== lastSample && Number.isFinite(state.level!.value)) {
    levels = [...levels, Math.max(0, Math.min(1, state.level!.value))].slice(-48);
    lastSample = sample;
  }
  lastReply = state.key;
  publish({ active, levels });
}
export function onSpeechPlaying(fn: (active: boolean) => void): () => void {
  listeners.add(fn); fn(output.active); return () => void listeners.delete(fn);
}
export function onSpeechOutput(fn: (state: SpeechOutput) => void): () => void {
  outputListeners.add(fn); fn(output); return () => void outputListeners.delete(fn);
}
export function setSpeakMode(active: boolean, source: object = DEFAULT_SOURCE) {
  const before = speakSources.size > 0;
  if (active) speakSources.add(source); else speakSources.delete(source);
  const next = speakSources.size > 0;
  if (before !== next) for (const fn of [...modeListeners]) fn(next);
  publishEligibility();
}
/** A person selected Speak. A rebuilt composer restoring its saved mode is not a selection. */
const pickListeners = new Set<() => void>();
export function speakPicked() { for (const fn of [...pickListeners]) fn(); }
export function onSpeakPicked(fn: () => void): () => void {
  pickListeners.add(fn); return () => void pickListeners.delete(fn);
}
export function onSpeakMode(fn: (active: boolean) => void): () => void {
  modeListeners.add(fn); fn(speakSources.size > 0); return () => void modeListeners.delete(fn);
}

/** Selection survives focus changes; only the owning controller decides whether it can start. */
export type SpeakPolicy = { eligible(): boolean; prepare(): Promise<boolean>; release(): void };
const speakPolicies = new Map<object, SpeakPolicy>();
const eligibilityListeners = new Set<(eligible: boolean) => void>();
let eligible = false;
export const automaticReplyAllowed = () => [...speakSources].some(source => speakPolicies.get(source)?.eligible() ?? true);
function publishEligibility() {
  const next = automaticReplyAllowed();
  eligible = next;
  for (const fn of [...eligibilityListeners]) fn(next);
}
export function setSpeakPolicy(source: object, policy: SpeakPolicy | null) {
  if (policy) speakPolicies.set(source, policy); else speakPolicies.delete(source);
  publishEligibility();
}
export function onSpeakEligibility(fn: (eligible: boolean) => void) {
  eligibilityListeners.add(fn); fn(eligible);
  return () => void eligibilityListeners.delete(fn);
}
export async function prepareAutomaticReply(): Promise<{ eligible(): boolean; release(): void } | null> {
  const source = [...speakSources].find(source => speakPolicies.get(source)?.eligible() ?? true);
  if (!source) return null;
  const policy = speakPolicies.get(source);
  if (!policy) return { eligible: () => speakSources.has(source), release() {} };
  let prepared = false;
  try { prepared = await policy.prepare(); } catch { /* Release a failed capture reservation below. */ }
  if (prepared && speakSources.has(source) && policy.eligible()) return {
    eligible: () => speakSources.has(source) && policy.eligible(),
    release: () => policy.release(),
  };
  policy.release();
  return null;
}

/** Earlier versions kept a mute for reply audio under this key. It still means off, so a person who
 *  had muted replies doesn't start hearing them. */
const REPLIES_OFF_KEY = "yoke.voice.replyMuted";
let spoken = true;
try { spoken = globalThis.localStorage?.getItem(REPLIES_OFF_KEY) !== "1"; } catch { /* Storage can be unavailable. */ }
const spokenListeners = new Set<(on: boolean) => void>();
/** Whether Speak reads new replies aloud, as chosen in Settings. Off, none is made or charged. */
export const spokenReplies = () => spoken;
export function setSpokenReplies(on: boolean) {
  spoken = on;
  try { globalThis.localStorage?.setItem(REPLIES_OFF_KEY, on ? "0" : "1"); } catch { /* Keep this window's choice. */ }
  for (const fn of [...spokenListeners]) fn(on);
}
export function onSpokenReplies(fn: (on: boolean) => void): () => void {
  spokenListeners.add(fn); return () => void spokenListeners.delete(fn);
}

export type ReplyAudioNotice = { text: string; openSettings?: () => void; dismiss: () => void };
let replyNotice: ReplyAudioNotice | null = null;
const noticeListeners = new Set<(notice: ReplyAudioNotice | null) => void>();
export function setReplyAudioNotice(notice: ReplyAudioNotice | null) {
  replyNotice = notice;
  for (const fn of [...noticeListeners]) fn(notice);
}
export function onReplyAudioNotice(fn: (notice: ReplyAudioNotice | null) => void): () => void {
  noticeListeners.add(fn); fn(replyNotice);
  return () => void noticeListeners.delete(fn);
}
