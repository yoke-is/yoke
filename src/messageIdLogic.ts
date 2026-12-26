/** In front of the id of a message read from the project's server (`FROM_SERVER` in
 *  src-tauri/src/project_chat.rs), as a pattern: other messages' ids go without. */
export const FROM_SERVER = "(?:s-)?";

/** A chat message's id as text cites it, as a pattern: a ULID, 26 Crockford base-32 characters. */
export const MESSAGE_ID = `${FROM_SERVER}[0-7][0-9A-HJKMNP-TV-Z]{25}`;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new chat message id, a ULID as the core makes one: the time in ms as 10 characters, then
 *  16 random ones. A send carries it so a retry of the same press reuses it. */
export function newMessageId(now = Date.now(), random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  let time = "";
  for (let t = now, i = 0; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32] + time;
  return time + Array.from(random(16), (b) => CROCKFORD[b % 32]).join("");
}
