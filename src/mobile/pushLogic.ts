import type { Link } from "./shellLogic";

/** A relay hello proves that the signed-in account may register in this Mac's room.
 * Permission and registry failures don't disconnect the phone; foreground reconnect retries.
 */
export async function registerForLink(link: Link, register: () => Promise<unknown>): Promise<void> {
  if (link.kind !== "connected" && link.kind !== "away") return;
  await register().catch(() => {});
}
