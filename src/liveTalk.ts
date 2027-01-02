import { connectionPauseReason, connectionsRunning, onResume, onStop } from "./stopSignal";

/** Live: people in a project talk, agents listen, and what the agents make shows in a box of its own.
 *  Where the talk and the agents' work come from is a `LiveSource`. The app has none until calls
 *  work, so it shows no Live tab; the mock page's plays a recorded conversation. */

export type LivePerson = { id: string; name: string };

/** What an agent shows. Never the words people said: text that scrolls by takes attention from the talk. */
export type LiveContent =
  /** `src` is a `data:image/` address: the window loads nothing from elsewhere for one. */
  | { kind: "picture"; src: string; alt: string }
  /** The whole page in Markdown, as it now reads. */
  | { kind: "page"; text: string };

/** One thing an agent is making. A later version takes the earlier one's place. */
export type LiveWork = {
  id: string;
  agent: string;
  title: string;
  /** How many versions have come; 0 while the first is being made. */
  version: number;
  making: boolean;
  content: LiveContent | null;
};

export type LiveEvent =
  | { type: "people"; people: LivePerson[] }
  /** Who is speaking now, by id. */
  | { type: "speaking"; who: string | null }
  | { type: "making"; id: string; agent: string; title: string }
  | { type: "made"; id: string; agent: string; title: string; content: LiveContent }
  /** The talk is over, or this person is out of it. */
  | { type: "ended" };

export type LiveCall = { leave(): void };

export interface LiveSource {
  /** Whether people can talk in this project at all. */
  offered(project: string): boolean;
  /** Joins the project's talk. `tell` may be called before this resolves and is ignored once left. */
  join(project: string, tell: (event: LiveEvent) => void): Promise<LiveCall>;
}

export type Talk = {
  state: "off" | "joining" | "on";
  people: LivePerson[];
  speaking: string | null;
  /** In the order they were begun, so nothing jumps as versions come. Kept after the talk. */
  works: LiveWork[];
  /** The one that changed last. */
  latest: string | null;
  problem: string | null;
};

const OFF: Talk = { state: "off", people: [], speaking: null, works: [], latest: null, problem: null };

/** `talk` once `event` has happened. */
export function heard(talk: Talk, event: LiveEvent): Talk {
  switch (event.type) {
    case "people":
      return { ...talk, people: event.people, speaking: event.people.some((p) => p.id === talk.speaking) ? talk.speaking : null };
    case "speaking":
      return { ...talk, speaking: event.who };
    case "making":
    case "made": {
      const was = talk.works.find((w) => w.id === event.id);
      const made = event.type === "made";
      const now: LiveWork = {
        id: event.id,
        agent: event.agent,
        title: event.title,
        version: (was?.version ?? 0) + (made ? 1 : 0),
        making: !made,
        content: made ? event.content : was?.content ?? null,
      };
      return {
        ...talk,
        works: was ? talk.works.map((w) => (w === was ? now : w)) : [...talk.works, now],
        latest: made ? now.id : talk.latest,
      };
    }
    case "ended":
      // What was only begun has nothing to show; a finished version stays.
      return { ...talk, state: "off", people: [], speaking: null, works: talk.works.filter((w) => w.content).map((w) => ({ ...w, making: false })) };
  }
}

let source: LiveSource | null = null;
const talks = new Map<string, Talk>();
type Mine = { project: string; call: LiveCall | null };
/** The one talk this person is in or joining: nobody can be in two. */
let current: Mine | null = null;
const listeners = new Set<(project: string) => void>();

export function setLiveSource(next: LiveSource | null) {
  leaveLive();
  source = next;
  talks.clear();
}

export const liveOffered = (project: string): boolean => source?.offered(project) ?? false;
export const talkOf = (project: string): Talk => talks.get(project) ?? OFF;
/** The project whose talk this person is in or joining. */
export const liveIn = (): string | null => current?.project ?? null;

/** Call `fn` with the project each time its talk changes; returns the unsubscribe. */
export function onLive(fn: (project: string) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function put(project: string, talk: Talk) {
  talks.set(project, talk);
  for (const fn of [...listeners]) fn(project);
}

export async function joinLive(project: string): Promise<void> {
  if (!source || current || !liveOffered(project)) return;
  if (!connectionsRunning()) return put(project, { ...talkOf(project), problem: connectionPauseReason("talking") });
  const mine: Mine = { project, call: null };
  current = mine;
  put(project, { ...talkOf(project), state: "joining", problem: null });
  try {
    const call = await source.join(project, (event) => {
      if (current !== mine) return;
      if (event.type === "ended") return leaveLive();
      put(project, heard(talkOf(project), event));
    });
    // Left, or everything stopped, while it was joining.
    if (current !== mine) return call.leave();
    mine.call = call;
    put(project, { ...talkOf(project), state: "on" });
  } catch (e) {
    console.error("joining a live talk", e);
    if (current !== mine) return;
    current = null;
    put(project, { ...heard(talkOf(project), { type: "ended" }), problem: "Couldn't join. Try again." });
  }
}

export function leaveLive() {
  const was = current;
  if (!was) return;
  current = null;
  put(was.project, heard(talkOf(was.project), { type: "ended" }));
  was.call?.leave();
}

/** Leaves and forgets the talks of projects this person can no longer see. */
export function keepLive(allowed: (project: string) => boolean) {
  if (current && !allowed(current.project)) leaveLive();
  for (const id of [...talks.keys()]) if (!allowed(id)) talks.delete(id);
}

onStop(leaveLive);
// What a stop kept from starting can start again.
onResume(() => { for (const [id, talk] of talks) if (talk.problem) put(id, { ...talk, problem: null }); });
