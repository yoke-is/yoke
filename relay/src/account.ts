import { secretFor, verifiedAddresses, verifyToken } from "./clerk";
import { closeStripeTestAccount } from "./stripeCredits";
import { markSignupSpent } from "./creditAccount";
import { CloudflareError, takeDownAll } from "./deploy";
import { jsonWithin } from "./body";
import type { Env } from "./index";
import type { ErasedProject } from "./room";

const answer = (error: string, status: number) =>
  new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** The projects whose log goes with `user`'s account, or throws when a room can't say. None once a
 *  deletion has begun: by then the logs are going, and a retry must be able to finish. */
async function erasedWith(env: Env, user: string): Promise<ErasedProject[]> {
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(user));
  if (await directory.accountDeleted()) return [];
  const made = (await directory.rooms()).filter((r) => r.kind === "project");
  const asked = await Promise.all(made.map(({ room }) => env.ROOMS.get(env.ROOMS.idFromName(room)).erasedWith(user, room)));
  return asked.filter((p) => p !== null);
}

/** `GET /api/account/projects`: what deleting the caller's account would erase for everyone, and
 *  how many other people are in each. It never leaves one out: if a room can't answer, neither does this. */
export async function accountProjects(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return answer("method_not_allowed", 405);
  const person = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!person) return answer("unauthorized", 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `account-projects:${person.user}` })).success) return answer("rate_limited", 429);
  try {
    return Response.json({ projects: await erasedWith(env, person.user) }, { headers: { "cache-control": "no-store" } });
  } catch {
    return answer("projects_unavailable", 503);
  }
}

/** Delete the signed-in person's account: their Memory first (nothing to purge when it was never
 * funded and there is no partner key), then their live previews and what
 * the relay kept for their deploys, then what hosted apps keep for them, then their place in projects others made, then the item links
 * shared from their rooms, then their Macs'
 * node keys, then, when their ledger had a sign-up grant, a claim on each of their verified
 * mailboxes, then their Clerk user. A failed step leaves the Clerk identity in place, so the same person can retry. */
export async function deleteAccount(request: Request, env: Env): Promise<Response> {
  if (request.method !== "DELETE") return answer("method_not_allowed", 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  // The subject is always the verified token's, never an id the app supplies.
  const person = await verifyToken(bearer, env);
  if (!person) return answer("unauthorized", 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `delete-account:${person.user}` })).success) return answer("rate_limited", 429);
  // The person's own instance: during a move between two, the one their token came from. Known
  // before anything is deleted, so a missing key refuses the whole request.
  const key = secretFor(env, person.issuer);
  if (!key) return answer("account_deletion_unavailable", 503);
  let clerk: URL;
  try {
    clerk = new URL(env.CLERK_API_URL ?? "https://api.clerk.com");
  } catch {
    return answer("account_deletion_unavailable", 503);
  }
  if (clerk.protocol !== "https:" || clerk.username || clerk.password || clerk.search || clerk.hash) return answer("account_deletion_unavailable", 503);
  // Without the partner key a member at Sparkle can't be purged, so someone who may have one is refused
  // before anything goes. A person whose Memory was never funded has none.
  if (!env.SPARKLE_PARTNER_KEY) {
    try {
      if (await env.CREDITS.get(env.CREDITS.idFromName(person.user)).memoryEverFunded()) return answer("account_deletion_unavailable", 503);
    } catch {
      return answer("account_deletion_unavailable", 503);
    }
  }
  // Nothing goes until the person has been shown each project this erases for others: an app that
  // doesn't name one, because it is older or the project is newer than its list, is refused.
  const read = request.body ? await jsonWithin<{ erases?: unknown }>(request) : null;
  if (read instanceof Response) return read;
  const shown = Array.isArray(read?.body?.erases) ? read.body.erases : [];
  const list = env.DIRECTORY.get(env.DIRECTORY.idFromName(person.user));
  let attempt: string | undefined;
  const refuse = async (error: string, status: number) => {
    // Nothing was deleted. A mark that can't be taken off now runs out by itself.
    if (attempt) await list.cancelDelete(attempt).catch(() => {});
    return answer(error, status);
  };
  try {
    // First, so no project can become theirs between the comparison and the erasing.
    const begun = await list.beginDelete();
    attempt = begun.attempt;
    await Promise.all(begun.pending.map(async ({ room, offer }) => {
      if (await env.ROOMS.get(env.ROOMS.idFromName(room)).endOfferTo(person.user) !== "owner") await list.dropClaim(room, offer);
    }));
    if ((await erasedWith(env, person.user)).some((p) => !shown.includes(p.project))) return await refuse("projects_not_confirmed", 409);
  } catch {
    return await refuse("projects_unavailable", 503);
  }
  // Close before any destructive sweep or upstream wait: a late paid event cannot reopen it.
  try {
    await closeStripeTestAccount(env, person);
    await env.CREDITS.get(env.CREDITS.idFromName(person.user)).closeCreditAccount();
  }
  catch { return answer("account_deletion_failed", 502); }
  if (env.SPARKLE_PARTNER_KEY) {
    try {
      const purged = await env.CREDITS.get(env.CREDITS.idFromName(person.user)).purgeMemory(person.user);
      if ("error" in purged) return answer("memory_purge_failed", 502);
    } catch {
      return answer("memory_purge_failed", 502);
    }
  }
  try {
    const account = env.CREDITS.get(env.CREDITS.idFromName(person.user));
    // Blocked first, so a deploy racing the sweep, or a later one on a still-valid token, can't
    // publish a preview nothing tracks (a deploy in flight takes itself down on finding the block).
    await account.setDeployBlocked(true);
    if ((await account.liveDeploys()).length) {
      if (!env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_DEPLOY_TOKEN) {
        console.error("account takedown failed: deploys aren't configured");
        return answer("previews_takedown_failed", 502);
      }
      await takeDownAll(env, person.user, account);
    }
    await account.clearDeploys();
  } catch (e) {
    console.error("account takedown failed", e instanceof CloudflareError ? e.message : e);
    return answer("previews_takedown_failed", 502);
  }
  try {
    // What hosted apps keep for them, in anyone's app. The block above stops an app starting to keep more.
    const account = env.CREDITS.get(env.CREDITS.idFromName(person.user));
    for (const name of await account.appDataNames()) {
      await env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(name)).eraseAppData(person.user);
      await account.forgetAppData(name);
    }
  } catch {
    return answer("app_data_failed", 502);
  }
  try {
    // Out of the projects they joined, read from the list each room adds them to (rooms from before
    // that list, which they haven't opened since, aren't in it), and out of those they are out of that
    // still hold something of theirs (`keepsAnyOf`) or that they asked to join. A failed room stays on the list for the retry.
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(person.user));
    // Again while the marker is refused: a room can note itself after it was cleared, or after the list was read.
    for (let tries = 0; ; tries++) {
      for (const { room, at, left } of await directory.notedRooms()) {
        await env.ROOMS.get(env.ROOMS.idFromName(room)).forgetJoined(person.user, person.issuer);
        // Off the list once done, so a retry after a failure goes on from there.
        await directory.clearedRoom(room, at, left);
      }
      if (await directory.tryMarkDeleted()) break;
      if (tries === 4) return answer("joined_projects_failed", 502);
    }
  } catch {
    return answer("joined_projects_failed", 502);
  }
  try {
    // Their shared item links go too: once the account is gone, no one could revoke them. The
    // marker covers rooms the directory doesn't list; the rooms it lists are cleared now.
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(person.user));
    const rooms = (await directory.rooms()).map(({ room }) => env.ROOMS.idFromName(room).toString());
    // Their videos are deleted now even in a room the directory doesn't list: no one may ask there again.
    for (const room of new Set([...rooms, ...await directory.videoRooms()])) {
      await env.ROOMS.get(env.ROOMS.idFromString(room)).closeItemShares(person.user);
    }
  } catch {
    return answer("item_shares_revoke_failed", 502);
  }
  try {
    // Their Macs too: a node signs in with its key alone, so it would outlive the account.
    await env.NODES.get(env.NODES.idFromName(person.user)).revokeAll();
  } catch {
    return answer("nodes_revoke_failed", 502);
  }
  try {
    // A ledger granted before grants were claimed per mailbox claims its mailboxes now, so a new
    // account at one of them starts without one. None to read once Clerk has deleted them (a retry).
    // Without the key that names their records the deletion still goes on, unmarked.
    if (!env.SIGNUP_MAILBOX_KEY) {
      console.error("account deletion: SIGNUP_MAILBOX_KEY is not set, so no sign-up mark is kept for its mailboxes");
    } else if (await env.CREDITS.get(env.CREDITS.idFromName(person.user)).hadSignupGrant()) {
      await markSignupSpent(env, person.user, await verifiedAddresses(env, person.user, person.issuer));
    }
  } catch {
    return answer("account_deletion_failed", 502);
  }
  try {
    const removed = await fetch(new URL(`/v1/users/${encodeURIComponent(person.user)}`, clerk), {
      method: "DELETE", redirect: "manual", signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${key}` },
    });
    // Already gone counts as done: a retry after a lost response must not fail forever.
    if (!removed.ok && removed.status !== 404) {
      void removed.body?.cancel().catch(() => {});
      return answer("account_deletion_failed", 502);
    }
  } catch {
    // Neither an upstream body nor an exception may reach the app: either could carry a secret.
    return answer("account_deletion_failed", 502);
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
