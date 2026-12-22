// What a window holds unsent (drafts, a recording) is handed to the core before the window reloads,
// and taken back after. The core reloads the window when a project it may be showing closes to
// whoever is signed in, or someone else signs in; it keeps a closed project's pieces where this window can't read them, and
// gives them back once that project opens again to the account that wrote them.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** One unsent piece: which store (`place`), its key there, and its text, which only the store reads. */
export interface Carried {
  project: string | null;
  place: string;
  key: string;
  text: string;
}

interface Store {
  place: string;
  give(): Carried[] | Promise<Carried[]>;
  take(items: Carried[]): void;
}

const stores: Store[] = [];
/** Taken back before their store registered, by place. */
const waiting = new Map<string, Carried[]>();

/** Registers a store of unsent pieces: `give` lists them all (finishing what is under way), and
 *  `take` puts back those a reload carried. */
export function carry(place: string, give: Store["give"], take: Store["take"]) {
  stores.push({ place, give, take });
  const early = waiting.get(place);
  if (early) {
    waiting.delete(place);
    take(early);
  }
}

/** Every unsent piece of every store. A store that fails gives nothing rather than stopping the rest. */
export async function gather(): Promise<Carried[]> {
  const given = await Promise.all(stores.map(async (s) => {
    try {
      return (await s.give()).map((c) => ({ ...c, place: s.place }));
    } catch {
      return [];
    }
  }));
  return given.flat().filter((c) => c.text.trim() !== "");
}

/** Hands everything over to the core. Throws when the core didn't take it. */
export async function handOver(): Promise<void> {
  await invoke("drafts_keep", { drafts: await gather() });
}

/** Puts back what the core kept for this window, each piece in its own store. */
export function restore(items: Carried[]) {
  // A core that doesn't know the command, or a test's stand-in, answers with nothing to put back.
  if (!Array.isArray(items)) return;
  const by = new Map<string, Carried[]>();
  for (const c of items) by.set(c.place, [...(by.get(c.place) ?? []), c]);
  for (const [place, list] of by) {
    const store = stores.find((s) => s.place === place);
    if (store) store.take(list);
    else waiting.set(place, [...(waiting.get(place) ?? []), ...list]);
  }
}

/** Said in a window the core had to reload before it could hand over what it held. */
export const LOST = "Yoke reloaded this window when a project closed or someone else signed in, and some unsent text couldn't be kept.";

interface Watch {
  /** The page's own reload; a test passes its own. */
  reload?: () => void;
  /** Settles once the project list the window starts with has loaded: false when it wasn't put on
   *  screen (a newer load replaced it, or it failed). */
  listed: Promise<unknown>;
  /** Loads the project list again, settling as `listed` does. */
  relist: () => Promise<unknown>;
  notice: (words: string) => void;
}

/** Takes back what the core kept, once the project list holds the projects it belongs to: a store
 *  drops what belongs to a project it doesn't list. */
async function takeBack(w: Watch, list: Promise<unknown>) {
  // A list that wasn't put on screen would have the stores drop what they take: the core keeps it
  // for the next list that is. So does a window about to reload.
  if ((await list.catch(() => false)) === false) {
    owed = w;
    return;
  }
  if (closing) return;
  owed = null;
  let taken: { drafts?: Carried[]; lost?: boolean } | null = null;
  try {
    taken = await invoke<{ drafts: Carried[]; lost: boolean }>("drafts_take");
  } catch {
    return;
  }
  if (closing) {
    // Taken while this window began handing over to the next: that one gets it.
    if (taken?.drafts?.length) await invoke("drafts_return", { drafts: taken.drafts }).catch(() => {});
    if (taken?.lost) w.notice(LOST);
    return;
  }
  if (taken?.lost) w.notice(LOST);
  restore(taken?.drafts ?? []);
}

/** This window has begun handing over to the next: it takes nothing back. */
let closing = false;
/** A take-back that waits for a project list to reach the screen. */
let owed: Watch | null = null;

/** A project list reached the screen: what waited for one is taken back now. */
export function listShown() {
  if (owed) void takeBack(owed, Promise.resolve(true));
}

/** Takes back what the last window handed over, and reloads, keeping everything, when the core says
 *  a project closed or someone else signed in. */
export function watchClosing(w: Watch) {
  const reload = w.reload ?? (() => location.reload());
  void takeBack(w, w.listed);
  // A project closed, opened or changed why it is closed: list them again, then take back what
  // was kept for one that opened.
  void listen("project-access-changed", () => void takeBack(w, w.relist()));
  void listen("project-closing", async () => {
    closing = true;
    try {
      await handOver();
    } catch {
      // Not taken: this window doesn't reload itself and drop it. The core still reloads a window
      // that doesn't answer, and the next window says what was lost.
      return;
    }
    reload();
  });
}
