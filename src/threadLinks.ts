// Keeps the secret link to a thread up to date with the thread. Only the window knows how messages
// group into a thread and which of them stay with the host, so it sends the Mac the thread's words
// again once the chat changes; the Mac seals them under the link's own key, or refuses (a thread
// with anything written in a private channel in it, `thread_open` in item_share_snapshots.rs).

import { call, state } from "./app";
import { chat } from "./chat";
import { threadLinkNow } from "./components/chatView";
import { linkText } from "./components/secretLinkButton";
import { channelsOf } from "./components/channelsPanel";
import { mentionTable } from "./itemSharePublisher";
import { keepStopped, setStopped, type ThreadLinkState } from "./threadLinkState";
import { roleIn } from "./role";
import { threadLinked } from "./threadLogic";
import type { ChatEvent } from "./thread";

/** As often as the Mac looks at the tasks and epics that have links (`EVERY` in item_share_snapshots.rs). */
export const THREAD_LINKS_MS = 20_000;

type Followed = [project: string, target: { kind: "message"; id: string }];

/** What each link was last brought up to date with. Each change to a chat, or to the channels and
 *  the names of threads, makes a new object. */
const sent = new Map<string, { events: readonly ChatEvent[]; channels: unknown; names: string }>();
let sending = false;

/** Sends the Mac each followed thread whose chat, name or people changed since it last took it. One
 *  that fails, or that the Mac couldn't send yet, goes again at the next pass. */
export async function refreshThreadLinks() {
  if (sending) return;
  sending = true;
  try {
    const followed = (await call<Followed[] | null>("item_shares_followed")) ?? [];
    const keys = new Set(followed.map(([project, { id }]) => `${project}|${id}`));
    for (const key of sent.keys()) if (!keys.has(key)) sent.delete(key);
    keepStopped((key) => keys.has(key));
    for (const [project, target] of followed) {
      const key = `${project}|${target.id}`;
      const events = chat.threads.get(project);
      const p = state.projects.find((x) => x.id === project);
      const root = threadLinked(target.id);
      if (!p || !events || root === null || roleIn(project) !== "host") continue;
      const channels = channelsOf(project);
      const table = mentionTable(project);
      const names = JSON.stringify(table);
      const last = sent.get(key);
      if (last?.events === events && last.channels === channels && last.names === names) continue;
      try {
        const now = threadLinkNow(p, root);
        if (now) {
          const stands = await call<ThreadLinkState>("item_share_update", { id: project, target, title: now.title, text: linkText(now.text), who: table.who, people: table.names });
          if (stands === "later") continue;
          setStopped(key, stands);
        }
        sent.set(key, { events, channels, names });
      } catch (e) {
        console.warn("yoke: couldn't bring a thread's link up to date", e);
      }
    }
  } catch {
    // Stopped, or the links can't be read: the next pass asks again.
  } finally {
    sending = false;
  }
}

export function keepThreadLinks() {
  setInterval(() => void refreshThreadLinks(), THREAD_LINKS_MS);
}
