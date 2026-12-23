/**
 * The address the relay's per-address limits count a client by: an IPv4 address as itself, an IPv6 one by its
 * /64 (`2001:db8:aa:1::`), since one client usually holds a whole /64 and could take a new address per request.
 * An IPv4-mapped IPv6 address (`::ffff:203.0.113.4`, `::ffff:cb00:7104`, any spelling) is its IPv4 client.
 * Anything else stays as it is. The hosted relay (src/senderAddress.ts) and the self-hosted front door both use
 * this, so it uses nothing only Node has.
 */
export function clientKey(address) {
  const plain = String(address ?? "").trim();
  const v6 = plain.replace(/%.*$/, "");
  if (!/^[0-9a-f:.]+$/i.test(v6)) return plain;
  let host;
  try {
    // Written in full lowercase hex, with at most one `::`.
    host = new URL(`http://[${v6}]/`).hostname.slice(1, -1);
  } catch {
    return plain;
  }
  const [head, tail] = host.split("::");
  const parts = (part) => (part ? part.split(":") : []);
  const named = tail === undefined ? parts(head) : [...parts(head), ...Array(8 - parts(head).length - parts(tail).length).fill("0"), ...parts(tail)];
  const g = named.map((x) => parseInt(x, 16));
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  return `${named.slice(0, 4).join(":")}::`;
}
