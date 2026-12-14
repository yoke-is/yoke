import type { Link } from "./shellLogic";

/** Success and denial are remembered for a pairing/account/foreground context.
 * Transient failures retry on later hellos at most three times, ten seconds apart.
 * An explicit refresh can observe changed OS permissions.
 */
export function createPushRegistration(register: () => Promise<unknown>, now = Date.now) {
  let generation = 0;
  let attempted = false;
  let attempts = 0;
  let retryAfter = 0;
  let inFlight: Promise<void> | null = null;
  let latest: Link = { kind: "unpaired" };
  const reset = () => { generation++; attempted = false; attempts = 0; retryAfter = 0; };
  async function update(link: Link): Promise<void> {
    const previous = latest.kind;
    latest = link;
    if (link.kind !== "connected" && link.kind !== "away") {
      if (previous !== link.kind && ["unpaired", "signed_out", "mismatch", "removed", "retired", "deleted"].includes(link.kind)) reset();
      return;
    }
    if (attempted || inFlight || attempts >= 3 || now() < retryAfter) return;
    attempted = true;
    attempts++;
    const turn = generation;
    const mine = Promise.resolve().then(register).then(() => {}, (error: unknown) => {
      // Permission denial is a decision. Other failures get a small retry budget
      // on later hellos, with spacing rather than a retry loop during relay flaps.
      if (turn === generation && error !== "denied") {
        attempted = false;
        retryAfter = now() + 10_000;
      }
    }).finally(() => {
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
