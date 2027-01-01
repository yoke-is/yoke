/** The id of a message sent from the web app, as a pattern: a UUID (`newId` in src/web/project.ts)
 *  after the `s-` that starts the id of any message read from the project's server (`FROM_SERVER` in
 *  src-tauri/src/project_chat.rs). */
export const WEB_MESSAGE_ID = "s-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

/** A chat message's id as text cites it, as a pattern: the web app's, or a ULID, 26 Crockford
 *  base-32 characters, with `s-` in front when it was read from the server. */
export const MESSAGE_ID = `(?:${WEB_MESSAGE_ID}|(?:s-)?[0-7][0-9A-HJKMNP-TV-Z]{25})`;

/** A citation of a chat message in text, as a pattern whose group is the message's id. */
export const MESSAGE_CITATION = `(?<![\\w./:-])(?:Yoke msg |msg-)(${MESSAGE_ID})(?![\\w-])`;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new chat message id, a ULID as the core makes one: the time in ms as 10 characters, then
 *  16 random ones. A send carries it so a retry of the same press reuses it. */
export function newMessageId(now = Date.now(), random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  let time = "";
  for (let t = now, i = 0; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32] + time;
  return time + Array.from(random(16), (b) => CROCKFORD[b % 32]).join("");
}
