import type { Link } from "./shellLogic";

/** One native attempt per pairing/account/foreground context. Reconnect flaps do
 * not reopen permission sheets; an explicit refresh can observe changed OS permissions.
 */
export function createPushRegistration(register: () => Promise<unknown>) {
  let generation = 0;
  let attempted = false;
  let inFlight: Promise<void> | null = null;
  let latest: Link = { kind: "unpaired" };
  const reset = () => { generation++; attempted = false; };
  async function update(link: Link): Promise<void> {
    const previous = latest.kind;
    latest = link;
    if (link.kind !== "connected" && link.kind !== "away") {
      if (previous !== link.kind && ["unpaired", "signed_out", "mismatch", "removed", "retired"].includes(link.kind)) reset();
      return;
    }
    if (attempted || inFlight) return;
    attempted = true;
    const turn = generation;
    const mine = Promise.resolve().then(register).then(() => {}, () => {}).finally(() => {
      if (inFlight === mine) inFlight = null;
      // A changed pairing waits for the old native request to settle, then tries
      // its own context rather than losing the attempt to a native busy rejection.
      if (turn !== generation) void update(latest);
    });
    inFlight = mine;
    await mine;
  }
  return { update, reset };
}
