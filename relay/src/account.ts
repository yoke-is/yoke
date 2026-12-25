import { verifyToken, type ClerkEnv } from "./clerk";

export interface AccountEnv extends ClerkEnv {
  SPARKLE_PARTNER_KEY?: string;
  SPARKLE_API_URL?: string;
  ROOMS_RL?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}
const answer = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

/** Purge Memory before deleting Clerk: a failed purge must leave an identity able to retry. */
export async function deleteAccount(request: Request, env: AccountEnv): Promise<Response> {
  if (request.method !== "DELETE") return answer("method_not_allowed", 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const person = await verifyToken(bearer, env);
  if (!person) return answer("unauthorized", 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `delete-account:${person.user}` })).success) return answer("rate_limited", 429);
  if (!env.SPARKLE_PARTNER_KEY || !env.CLERK_SECRET_KEY) return answer("account_deletion_unavailable", 503);
  try {
    const sparkle = new URL(env.SPARKLE_API_URL ?? "https://api.sparkle.ai/public/v1");
    const clerk = new URL(env.CLERK_API_URL ?? "https://api.clerk.com");
    if ([sparkle, clerk].some((u) => u.protocol !== "https:" || u.username || u.password || u.search || u.hash)) return answer("account_deletion_unavailable", 503);
    const purge = await fetch(`${sparkle.href.replace(/\/$/, "")}/partner/members/${person.user}`, {
      method: "DELETE", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "X-API-Key": env.SPARKLE_PARTNER_KEY },
    });
    if (!purge.ok) return answer("memory_purge_failed", 502);
    const removed = await fetch(new URL(`/v1/users/${person.user}`, clerk), {
      method: "DELETE", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` },
    });
    if (!removed.ok && removed.status !== 404) return answer("account_deletion_failed", 502);
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  } catch {
    return answer("account_deletion_failed", 502);
  }
}
