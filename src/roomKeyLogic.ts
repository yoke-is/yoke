// What the host's screens say about a shared project's key: changing, stopped, or out of step with
// this Mac. Rust says where it stands (`KeyState` in src-tauri/src/room/key_change.rs).
import { spelled } from "./spelledName";

export interface RoomKey {
  changing: boolean;
  /** What stopped the change's last try. */
  failed: string | null;
  /** Member and device ids the last change couldn't reach. */
  missed: [string, string][];
  /** Ids of the people let in who have no confirmed device. */
  without_device: string[];
  /** Why the host can do nothing here, in the words to show. */
  halt: string | null;
  /** Stop sharing is all `halt` leaves; otherwise it clears by itself. */
  stop_only: boolean;
  /** A change went ahead that the Keychain missed, in the words to show. */
  keychain: string | null;
}

export interface KeyLine {
  text: string;
  /** What the host can press beside it. */
  offer: "stop" | "retry" | null;
}

/** What to say of the key, most pressing first; nothing when all is well. */
export function keyLines(k: RoomKey | null | undefined): KeyLine[] {
  if (!k) return [];
  if (k.halt) return [{ text: k.halt, offer: k.stop_only ? "stop" : null }];
  const lines: KeyLine[] = [];
  if (k.failed) lines.push({ text: `Changing this project's key stopped: ${k.failed}`, offer: "retry" });
  else if (k.changing) lines.push({ text: "Changing this project's key…", offer: null });
  if (k.keychain) lines.push({ text: k.keychain, offer: "retry" });
  return lines;
}

/** Who else a Remove's key change leaves without the project, for its confirmation; null for no one. */
export function removeWarning(k: RoomKey | null | undefined, removing: string, members: readonly { id: string; name: string }[]): string | null {
  const names = members.filter((m) => m.id !== removing && k?.without_device.includes(m.id)).map((m) => spelled(m.name));
  if (!names.length) return null;
  if (names.length === 1) return `${names[0]} hasn't confirmed a device yet and loses this project until they do.`;
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)} haven't confirmed a device yet and lose this project until they do.`;
}

/** What a person's row in Share says of their devices. */
export function deviceNote(k: RoomKey | null | undefined, member: string): string | null {
  if (k?.without_device.includes(member)) return "Needs to confirm a device";
  return k?.missed.some(([m]) => m === member) ? "A device of theirs missed the new key" : null;
}
