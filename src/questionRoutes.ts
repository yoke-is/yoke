// Whom an agent's question waits on in a shared project, as the Owner's app says in `route` lines
// (src-tauri/src/question_routes.rs). A question with none waits on everyone who reads it.
import { decodeCardChat } from "./cardChatLogic";
import { decodeReply } from "./replyLogic";
import type { Author, ChatEvent } from "./thread";

export type RouteEvent = Extract<ChatEvent, { type: "route" }>;

/** The question a message answers, as `chat_send` takes it. */
export interface Question {
  id: string;
  /** None for a post. */
  file?: string | null;
}

/** The Owner's id in a route. */
const OWNER = "host";

/** The question's `eventKey`. */
export const questionKey = (q: Question): string => (q.file == null ? `posted|${q.id}` : `reply|${q.id}|${q.file}`);

const cache = new WeakMap<readonly ChatEvent[], { length: number; routes: Map<string, RouteEvent[]> }>();

/** Every state of each routed question, oldest first, by its `eventKey`. */
function historyOf(events: readonly ChatEvent[]): Map<string, RouteEvent[]> {
  const held = cache.get(events);
  if (held?.length === events.length) return held.routes;
  const routes = new Map<string, RouteEvent[]>();
  for (const e of events) if (e.type === "route") routes.set(questionKey(e), [...(routes.get(questionKey(e)) ?? []), e]);
  for (const all of routes.values()) all.sort((a, b) => a.rev - b.rev);
  cache.set(events, { length: events.length, routes });
  return routes;
}

/** Where the question with `eventKey` `key` stands; undefined when it waits on everyone. */
export const routeFor = (events: readonly ChatEvent[], key: string): RouteEvent | undefined => historyOf(events).get(key)?.at(-1);

/** Whether `route` waits on `viewer`. */
export const waitsOn = (route: RouteEvent, viewer: Author): boolean =>
  route.waiting_on.some((p) => (viewer.role === "host" ? p.id === OWNER : !!viewer.id && p.id === viewer.id));

/** The state in which `viewer` was last asked the question at `key`, when it still waits on them:
 *  the first since it wasn't theirs. */
export function askedSince(events: readonly ChatEvent[], key: string, viewer: Author): RouteEvent | undefined {
  let since: RouteEvent | undefined;
  for (const r of historyOf(events).get(key) ?? []) since = waitsOn(r, viewer) ? (since ?? r) : undefined;
  return since;
}

/** The open questions that wait on someone other than `viewer`, newest first, by `eventKey`. One
 *  whose answer waits for the Owner's approval is the Owner's to act on, with their requests. */
export function withOthers(events: readonly ChatEvent[], viewer: Author): Map<string, RouteEvent> {
  const open = [...historyOf(events)].map(([key, all]) => [key, all.at(-1)!] as const).filter(([, r]) => !r.ended && !waitsOn(r, viewer) && !(viewer.role === "host" && r.approval));
  return new Map(open.sort(([, a], [, b]) => b.since - a.since));
}

/** The question a message with `context` answers: the one it quotes, or whose Inbox card it was
 *  typed in, while the Owner's app says whom that waits on. */
export function answersIn(events: readonly ChatEvent[], context: string | undefined): Question | undefined {
  const source = decodeReply(context)?.source;
  const card = decodeCardChat(context);
  const asked = card && !card.moved ? /^ask:[^:]+:([^:]+)$/.exec(card.card)?.[1] : undefined;
  const inCard = () => [...historyOf(events).values()].map((all) => all.at(-1)!).filter((r) => r.id === asked && !r.ended).at(-1);
  const route = source !== undefined ? routeFor(events, source) : asked !== undefined ? inCard() : undefined;
  return route && !route.ended ? { id: route.id, file: route.file ?? null } : undefined;
}

const names = (route: RouteEvent, viewer: Author) => route.waiting_on.map((p) => (waitsOn({ ...route, waiting_on: [p] }, viewer) ? "you" : p.name)).join(" and ");

/** Where an open question stands, for the line under it; undefined once it is settled. */
export function routeWords(route: RouteEvent, viewer: Author): string | undefined {
  if (route.ended) return undefined;
  if (!route.approval) return `Waiting on ${names(route, viewer)}`;
  const { by } = route.approval;
  const mine = by === viewer.id;
  const who = mine ? "You" : (route.waiting_on.find((p) => p.id === by)?.name ?? "Someone");
  return `${who} answered. Waiting on ${viewer.role === "host" ? "you" : "the Owner"} to approve`;
}

/** Why the question waits on them. A rule from a later version says nothing. */
export function routeWhy(route: RouteEvent): string {
  switch (route.why.rule) {
    case "accountable":
      return `Accountable for ${route.why.ref ?? "its task"}`;
    case "asked":
      return "It answers their message";
    case "needs_you":
      return `${route.why.ref ?? "Its task"} needs the Owner`;
    case "no_access":
      return "The person it would go to can't answer it here";
    case "left":
      return "The person asked can't answer here any more";
    case "timeout":
      return "No answer in 4 hours, so the Owner can answer it too";
    case "taken":
      return "The Owner took it over";
    case "denied":
      return "The answer was denied";
    case "withdrawn":
      return "The answer was withdrawn";
    case "not_sent":
      return "The answer didn't reach the agent";
    case "owner":
      return "It names no task or person, so it goes to the Owner";
    default:
      return "";
  }
}

/** Whether the Owner can take it over: it waits on someone else. */
export const canTake = (route: RouteEvent, viewer: Author): boolean =>
  viewer.role === "host" && !route.ended && route.waiting_on.some((p) => p.id !== OWNER);

/** Whether the Owner took it over and can still hand it back. */
export const canGiveBack = (route: RouteEvent, viewer: Author): boolean =>
  viewer.role === "host" && !route.ended && route.why.rule === "taken";
