const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new chat message id, a ULID as the core makes one: the time in ms as 10 characters, then
 *  16 random ones. A send carries it so a retry of the same press reuses it. */
export function newMessageId(now = Date.now(), random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  let time = "";
  for (let t = now, i = 0; i < 10; i++, t = Math.floor(t / 32)) time = CROCKFORD[t % 32] + time;
  return time + Array.from(random(16), (b) => CROCKFORD[b % 32]).join("");
}
