// Chat state and actions: each project's thread, sending, and polling for replies.

import { call, refreshProject, render, state } from "./app";
import type { Project, UiError } from "./logic";
import { route, turns, type ChatEvent, type Turn } from "./thread";

export const chat = {
  threads: new Map<string, ChatEvent[]>(),
  /** Why a message's replies couldn't be checked on the last poll, by message id. */
  pollError: new Map<string, string>(),
  sendError: new Map<string, string>(),
};

const POLL_MS = 4000;
/** The backend stops polling for an answer after a day; so does this. */
const POLL_FOR_MS = 24 * 60 * 60 * 1000;
const STATUS_MS = 20_000;
const polling = new Set<string>();

export function threadTurns(projectId: string): Turn[] {
  return turns(chat.threads.get(projectId) ?? []);
}

export async function loadThreads(projects: Project[]) {
  await Promise.all(
    projects
      .filter((p) => !chat.threads.has(p.id))
      .map(async (p) => {
        try {
          chat.threads.set(p.id, await call<ChatEvent[]>("chat_history", { id: p.id }));
        } catch (e) {
          chat.sendError.set(p.id, `couldn't load this thread: ${(e as UiError).message}`);
        }
      }),
  );
  render();
}

/** Send in `p`'s thread, to whoever the text @-mentions (default: p's chief of staff). */
export async function sendMessage(p: Project, text: string): Promise<boolean> {
  return sendTo(p, route(text, p, state.projects).project, text);
}

/** Send the same text again to the same chief of staff. */
export function askAgain(p: Project, t: Turn) {
  void sendTo(p, t.to, t.text);
}

async function sendTo(p: Project, to: string, text: string): Promise<boolean> {
  chat.sendError.delete(p.id);
  try {
    const e = await call<ChatEvent>("chat_send", { id: p.id, to, text });
    chat.threads.set(p.id, [...(chat.threads.get(p.id) ?? []), e]);
    render();
    if (to !== p.id) refreshProject(to);
    return true;
  } catch (e) {
    chat.sendError.set(p.id, (e as UiError).message);
    render();
    return false;
  }
}

async function poll(id: string) {
  if (polling.has(id)) return;
  polling.add(id);
  try {
    const { events, errors } = await call<{ events: ChatEvent[]; errors: [string, string][] }>("chat_poll", { id });
    const ids = new Set(turns(events).map((t) => t.id));
    const before = JSON.stringify([...chat.pollError].filter(([m]) => ids.has(m)));
    for (const m of ids) chat.pollError.delete(m);
    for (const [m, why] of errors) chat.pollError.set(m, why);
    const changed = events.length !== (chat.threads.get(id)?.length ?? 0) || before !== JSON.stringify(errors);
    chat.threads.set(id, events);
    if (changed) render();
  } catch (e) {
    for (const t of open(id)) chat.pollError.set(t.id, (e as UiError).message);
    render();
  } finally {
    polling.delete(id);
  }
}

function open(id: string): Turn[] {
  return threadTurns(id).filter((t) => !t.answered && inWindow(t) && state.projects.some((p) => p.id === t.to));
}

export function inWindow(t: Turn): boolean {
  return Date.now() - t.at < POLL_FOR_MS;
}

/** Poll every thread with an open message; keep the answering kitchens' state fresh. */
export function startPolling() {
  setInterval(() => {
    for (const id of chat.threads.keys()) if (open(id).length) void poll(id);
  }, POLL_MS);
  setInterval(() => {
    const targets = new Set<string>();
    for (const id of chat.threads.keys()) for (const t of open(id)) targets.add(t.to);
    for (const id of targets) if (state.projects.some((p) => p.id === id)) refreshProject(id);
  }, STATUS_MS);
}
