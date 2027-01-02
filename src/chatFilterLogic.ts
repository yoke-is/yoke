// Which of a channel's threads its filters leave, and the filters each channel has on.

import type { Turn } from "./thread";
import type { TurnGroup } from "./threadLogic";

export type ChatFlag = "needs" | "unread" | "mine" | "link" | "pinned";
/** `from`: who started the thread, as the chat keys them. Every filter that is on must fit. */
export interface ChatFilters { flags: ReadonlySet<ChatFlag>; from: string | null }
/** What the filters ask of one thread, each worked out only when a filter needs it. */
export interface ThreadFacts { from: () => string; is: Record<ChatFlag, () => boolean> }

const NONE: ChatFilters = { flags: new Set(), from: null };

/** Kept while Yoke is open: a chat that opened with threads missing, days after they were filtered out, would
 *  look as though they were lost. */
const filters = new Map<string, ChatFilters>();
const placeKey = (project: string, channel: string) => `${project}|${channel}`;
export const chatFilters = (project: string, channel: string): ChatFilters => filters.get(placeKey(project, channel)) ?? NONE;
export const filtersOn = (f: ChatFilters): number => f.flags.size + (f.from === null ? 0 : 1);
/** The same for the same filters, whatever order they were picked in; empty with none on. */
export const filtersKey = (f: ChatFilters): string => (filtersOn(f) ? JSON.stringify([[...f.flags].sort(), f.from]) : "");

export function setChatFilters(project: string, channel: string, f: ChatFilters) {
  if (filtersOn(f)) filters.set(placeKey(project, channel), f);
  else filters.delete(placeKey(project, channel));
}
export const clearChatFilters = (project: string, channel: string) => setChatFilters(project, channel, NONE);
/** Only the threads that need the person's answer. */
export const filterNeeds = (project: string, channel: string) => setChatFilters(project, channel, { flags: new Set(["needs"]), from: null });

/** The channels whose next draw starts at the end, rather than where the person was before its filters. */
const toEnd = new Set<string>();
/** The person sent something in `channel`: its filters, which could hide it, come off. Whether any were on. */
export function unfilterSent(project: string, channel: string): boolean {
  if (!filtersOn(chatFilters(project, channel))) return false;
  clearChatFilters(project, channel);
  toEnd.add(placeKey(project, channel));
  return true;
}
/** Whether `channel`, drawn without filters, starts at its end. Asked once. */
export const startsAtEnd = (project: string, channel: string): boolean => toEnd.delete(placeKey(project, channel));

export function toggleChatFlag(project: string, channel: string, flag: ChatFlag) {
  const now = chatFilters(project, channel);
  const flags = new Set(now.flags);
  if (!flags.delete(flag)) flags.add(flag);
  setChatFilters(project, channel, { ...now, flags });
}
/** Picking the one already picked takes the filter off. */
export function pickChatFrom(project: string, channel: string, from: string) {
  const now = chatFilters(project, channel);
  setChatFilters(project, channel, { ...now, from: now.from === from ? null : from });
}

export const fitsFilters = (f: ChatFilters, facts: ThreadFacts): boolean =>
  (f.from === null || facts.from() === f.from) && [...f.flags].every((flag) => facts.is[flag]());

const WEB = /\bhttps?:\/\/[^\s<>]/i;
/** Whether a message or an answer in `turns` has a web address. Progress lines and Yoke's notes aren't messages. */
export const hasLink = (turns: readonly Turn[]): boolean =>
  turns.some((t) => WEB.test(t.text) || t.replies.some((r) => r.isFinal && !r.note && WEB.test(r.text)));

/** `top`'s thread, its first message and all under it. */
export const wholeThread = (top: TurnGroup, under: ReadonlyMap<string, TurnGroup[]>): Turn[] => [top, ...(under.get(top[0].id) ?? [])].flat();

export const filteredWords = (shown: number, all: number): string => `${shown} of ${all} ${all === 1 ? "thread" : "threads"}`;
export const hiddenWords = (hidden: number): string => (hidden === 1 ? "1 thread is hidden by filters." : `${hidden} threads are hidden by filters.`);
export const owedWords = (owed: number): string => (owed === 1 ? "1 needs your answer" : `${owed} need your answer`);
