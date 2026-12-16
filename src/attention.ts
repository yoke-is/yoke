// What newly needs the person at this Mac: the dock badge counts it, and a banner says so when
// Yoke isn't in front. Pure tracking first; the wiring to the window and the backend after.

import { listen } from "@tauri-apps/api/event";
import { call, select, setMode, setView, showNotice, state } from "./app";
import { conciergeName } from "./agentLogic";
import { toast } from "./components/toast";
import { authorName, isMine, isRoomConversation, needsAnswer, isQuiet, isUrgent, stripMarkers, turns, type Author, type ChatEvent } from "./thread";

export interface Item {
  key: string;
  who: string;
  text: string;
}

export interface Banner {
  thread: string;
  title: string;
  body: string;
}

/** Another person's message, what the Concierge posted unasked, and each answer to one of the
 *  viewer's own (not progress notes, not room conversation). */
export function itemsIn(events: ChatEvent[], viewer: Author, concierge = "Concierge"): Item[] {
  events = events.filter(e => !(["reply", "posted", "agent_chat"].includes(e.type) && "text" in e && isQuiet(e.text)));
  const all = turns(events);
  const mine = new Map(all.filter((t) => isMine(t, viewer)).map((t) => [t.id, t]));
  const out: Item[] = all
    .filter((t) => !isMine(t, viewer))
    .map((t) => (t.posted ? { key: `posted|${t.id}`, who: concierge, text: t.replies[0]?.text ?? "" } : { key: `sent|${t.id}`, who: authorName(t.author), text: t.text }));
  for (const e of events) {
    if (e.type === "agent_chat" && (needsAnswer(e.text) || isUrgent(e.text))) out.push({ key: `agent_chat|${e.id}`, who: e.from.name, text: e.text });
    const t = mine.get(e.id);
    if (!t) continue;
    if (e.type === "reply" && e.is_final && (isUrgent(e.text) || needsAnswer(e.text) || !isRoomConversation(e.text))) out.push({ key: `reply|${e.id}|${e.file}`, who: t.label, text: e.text });
    if (e.type === "bot" && e.role === "bot") out.push({ key: `bot|${e.id}|${e.at}`, who: e.from || t.label, text: e.text });
  }
  return out;
}

/** A reply's first line or heading, as plain text short enough for a banner. */
export function firstLine(text: string, max = 140): string {
  const line =
    stripMarkers(text)
      .split("\n")
      .map((l) => l.replace(/^\s*(#+|[-*>]|\d+[.)])\s+/, "").replace(/[*_`]/g, "").trim())
      .find((l) => l && !l.startsWith("<!--")) ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** At most one banner per thread in this long; what arrives meanwhile still counts on the badge. */
export const QUIET_MS = 30_000;

export class Attention {
  private seen = new Map<string, Set<string>>();
  private unread = new Map<string, Set<string>>();
  private bannerAt = new Map<string, number>();

  /**
   * Take in a thread's events. The first look at a thread is its history: nothing in it counts.
   * After that, what is new is unread unless the viewer is `looking` at the thread, and gets a
   * banner unless Yoke is `inFront` or the thread had one in the last `QUIET_MS`.
   */
  observe(thread: string, events: ChatEvent[], viewer: Author, o: { looking: boolean; inFront: boolean; now: number; concierge?: string }): Banner | null {
    const items = itemsIn(events, viewer, o.concierge);
    const seen = this.seen.get(thread);
    if (!seen) {
      this.seen.set(thread, new Set(items.map((i) => i.key)));
      return null;
    }
    const fresh = items.filter((i) => !seen.has(i.key));
    for (const i of fresh) seen.add(i.key);
    if (!fresh.length || o.looking) return null;
    const unread = this.unread.get(thread) ?? new Set<string>();
    for (const i of fresh) unread.add(i.key);
    this.unread.set(thread, unread);
    if (o.inFront || o.now - (this.bannerAt.get(thread) ?? -Infinity) < QUIET_MS) return null;
    this.bannerAt.set(thread, o.now);
    const last = fresh[fresh.length - 1];
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : "";
    return { thread, title: `${last.who}${more}`, body: firstLine(last.text) };
  }

  read(thread: string) {
    this.unread.delete(thread);
  }

  /** Forget threads no longer shown (a removed project, a room left). */
  keepOnly(threads: Set<string>) {
    for (const map of [this.seen, this.unread, this.bannerAt]) for (const id of map.keys()) if (!threads.has(id)) map.delete(id);
  }

  count(): number {
    let n = 0;
    for (const s of this.unread.values()) n += s.size;
    return n;
  }
}

// ---- wiring ----

const attention = new Attention();
let badge = 0;

const inFront = () => document.visibilityState === "visible" && document.hasFocus();
const looking = (thread: string) => inFront() && state.mode.kind === "view" && state.view === "chat" && (state.role === "guest" || state.selected === thread);

function showBadge() {
  const n = attention.count();
  if (n === badge) return;
  badge = n;
  void call("set_badge", { count: n || null }).catch(() => {});
}

/** A thread's events, after any load or poll. */
export function noteThread(thread: string, events: ChatEvent[], viewer: Author) {
  const project = state.projects.find((p) => p.id === thread);
  const concierge = project ? conciergeName(project) : undefined;
  const banner = attention.observe(thread, events, viewer, { looking: looking(thread), inFront: inFront(), now: Date.now(), concierge });
  if (banner) void call("notify", { ...banner, title: project ? `${banner.title} · ${project.name}` : banner.title }).catch(() => {});
  showBadge();
}

/** Something about a task the person should hear: a notice in the window, and while Yoke is in the
 *  background a banner that opens `thread`. The banner may be off or missed, and a guest has no
 *  Inbox to find the news in later, so the notice line is set then too, for when they're back. */
export function tellAboutTask(thread: string, title: string, body: string) {
  showNotice(`${title}: ${body}`);
  if (!inFront()) return void call("notify", { thread, title, body }).catch(() => {});
  // The Board keeps that line in sight, unless a narrow window has another pane over it. A long
  // chat has it far above what's on screen, and the other pages don't have it.
  if (state.mode.kind !== "view" || state.view !== "board" || document.querySelector("main")?.inert) toast(`${title}: ${body}`);
}

/** The viewer is looking at the selected thread (after a render, or when the window comes to the front). */
export function noteSeen(threads: Iterable<string>) {
  attention.keepOnly(new Set(threads));
  const shown = state.role === "guest" ? state.joined?.room : state.selected;
  if (shown && looking(shown)) attention.read(shown);
  showBadge();
}

/** A click on a banner opens its thread. */
export function watchBanners(threads: () => Iterable<string>) {
  void listen<{ thread: string }>("attention://open", (e) => {
    setMode({ kind: "view" });
    setView("chat");
    if (state.projects.some((p) => p.id === e.payload.thread)) select(e.payload.thread);
    noteSeen(threads());
  });
  const back = () => noteSeen(threads());
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
}
