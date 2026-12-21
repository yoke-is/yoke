// What a window holds unsent (drafts, a recording) is handed to the core before the window reloads,
// and taken back after. The core reloads the window when a project it may be showing closes to
// whoever is signed in; it keeps a closed project's pieces where this window can't read them, and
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

/** Takes back what the last window handed over, and reloads, keeping everything, when the core says
 *  a project closed. `reload` is the page's own reload; a test passes its own. */
export function watchClosing(reload: () => void = () => location.reload()) {
  void invoke<Carried[]>("drafts_take").then(restore, () => {});
  // A project opened again: what was kept for it may come back.
  void listen("project-opened", () => void invoke<Carried[]>("drafts_take").then(restore, () => {}));
  void listen("project-closing", async () => {
    try {
      await handOver();
    } catch {
      // Not taken: this window doesn't reload itself and drop it. The core still reloads a window
      // that doesn't answer, and logs that what it held wasn't handed over.
      return;
    }
    reload();
  });
}
