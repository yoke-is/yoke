import { secretFor, verifyToken } from "./clerk";
import { CloudflareError, takeDownAll } from "./deploy";
import type { Env } from "./index";

const answer = (error: string, status: number) =>
  new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Delete the signed-in person's account: their Memory first, then their live previews and what
 * the relay kept for their deploys, then the item links shared from their rooms, then their Macs'
 * node keys, then their Clerk user. A failed step leaves the Clerk identity in place, so the same person can retry. */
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
  if (!env.SPARKLE_PARTNER_KEY || !key) return answer("account_deletion_unavailable", 503);
  let clerk: URL;
  try {
    clerk = new URL(env.CLERK_API_URL ?? "https://api.clerk.com");
  } catch {
    return answer("account_deletion_unavailable", 503);
  }
  if (clerk.protocol !== "https:" || clerk.username || clerk.password || clerk.search || clerk.hash) return answer("account_deletion_unavailable", 503);
  try {
    const purged = await env.CREDITS.get(env.CREDITS.idFromName(person.user)).purgeMemory(person.user);
    if ("error" in purged) return answer("memory_purge_failed", 502);
  } catch {
    return answer("memory_purge_failed", 502);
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
    // Their shared item links go too: once the account is gone, no one could revoke them. The
    // marker covers rooms the directory doesn't list; the rooms it lists are cleared now.
    const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(person.user));
    await directory.markDeleted();
    for (const { room } of await directory.rooms()) {
      await env.ROOMS.get(env.ROOMS.idFromName(room)).closeItemShares(person.user);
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
