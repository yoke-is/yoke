import { env } from "cloudflare:test";

/** Starts `user`'s ledger with the sign-up grant, as a first visit from the main instance does when
 * no earlier account used their mailbox, for tests of other things: the routes otherwise ask Clerk
 * for the person's addresses first. */
export async function signedUp(user: string) {
  await env.CREDITS.get(env.CREDITS.idFromName(user)).open(true, true);
}
