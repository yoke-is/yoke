// The person's notes to themselves, from Help's Send DM: kept in a file on this Mac by the Rust side
// (`to_self` in dm.rs) and sent nowhere. Each account signed in here has its own.
import { call, render } from "./app";
import { plainSentence } from "./logic";

export interface SelfNote {
  id: string;
  text: string;
  when: number;
}

/** Whose notes are open, by account. */
let open: string | null = null;
let notes: { of: string; list: SelfNote[] } | null = null;
let readError: string | null = null;
/** Accounts whose notes were deleted this session: their panel offers Undo, which dm.rs allows for a day. */
const deleted = new Set<string>();
/** Reads begun, so one that answers late never replaces a newer one. */
let reads = 0;

export const selfOpen = (): string | null => open;
export const selfNotes = (account: string): SelfNote[] | null => (notes?.of === account ? notes.list : null);
export const selfReadError = (): string | null => readError;
export const selfDeleted = (account: string): boolean => deleted.has(account);

export function openSelf(account: string): void {
  open = account;
  readError = null;
  void read(account);
}

export function closeSelf(): void {
  open = null;
}

async function read(account: string): Promise<void> {
  const mine = ++reads;
  try {
    const list = await call<SelfNote[]>("self_dm_list", { expectedUser: account });
    if (mine !== reads) return;
    notes = { of: account, list };
    readError = null;
  } catch (e) {
    if (mine !== reads) return;
    readError = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read your notes." });
  }
  render();
}

/** Keep `text`. Resolves with an error sentence, or null. */
export async function addNote(account: string, text: string): Promise<string | null> {
  try {
    await call("self_dm_add", { expectedUser: account, text });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't save that." });
  }
  await read(account);
  return null;
}

export async function deleteNotes(account: string): Promise<string | null> {
  try {
    await call("self_dm_delete", { expectedUser: account });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't delete your notes." });
  }
  deleted.add(account);
  await read(account);
  return null;
}

/** Undo: bring back the notes deleted last. */
export async function undeleteNotes(account: string): Promise<string | null> {
  let back: boolean;
  try {
    back = await call<boolean>("self_dm_undelete", { expectedUser: account });
  } catch (e) {
    return plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't bring your notes back." });
  }
  deleted.delete(account);
  await read(account);
  return back ? null : "There's nothing left to bring back.";
}
