import { verifyToken } from "./clerk";
import type { Env } from "./index";

export interface SparkleEnv {
  /** Worker secret; never sent to a device or kept in a room. */
  SPARKLE_PARTNER_KEY?: string;
  SPARKLE_API_URL?: string;
  SPARKLE_MONTHLY_MINUTES?: string;
}

const json = (data: unknown, status: number) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});
const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

/** A member is always the verified Clerk subject, never an id supplied by the app. */
export async function memory(request: Request, env: Env, path: string): Promise<Response> {
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const person = await verifyToken(bearer, env);
  if (!person) return json({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `memory:${person.user}` })).success) return json({ error: "rate_limited" }, 429);

  const mint = path === "/keys" && request.method === "POST";
  const single = path.match(/^\/keys\/([A-Za-z0-9_-]{1,128})$/);
  const remove = request.method === "DELETE" && (path === "/member" || path === "/keys" || single);
  if (!mint && !remove) return json({ error: "method_not_allowed" }, 405);
  const minutes = env.SPARKLE_MONTHLY_MINUTES ?? "300";
  if (!env.SPARKLE_PARTNER_KEY || !/^\d+$/.test(minutes) || !Number.isSafeInteger(Number(minutes))) {
    return json({ error: "memory_not_configured" }, 503);
  }
  let device: string | undefined;
  if (mint) {
    const body = await request.json<{ device?: unknown }>().catch(() => null);
    if (!identifier(body?.device)) return json({ error: "bad_device" }, 400);
    device = body.device;
  }
  try {
    const base = new URL(env.SPARKLE_API_URL ?? "https://api.sparkle.ai/public/v1");
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
      return json({ error: "memory_not_configured" }, 503);
    }
    const member = `${base.href.replace(/\/$/, "")}/partner/members/${person.user}`;
    const send = (url: string, method: string, body?: unknown, id?: string) => fetch(url, {
      method, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { "X-API-Key": env.SPARKLE_PARTNER_KEY!, "content-type": "application/json", ...(id ? { "Idempotency-Key": id } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (mint) {
      // A JWT can outlive account deletion. Never recreate a purged member for a deleted identity.
      if (!env.CLERK_SECRET_KEY) return json({ error: "memory_not_configured" }, 503);
      const clerk = new URL(env.CLERK_API_URL ?? "https://api.clerk.com");
      if (clerk.protocol !== "https:" || clerk.username || clerk.password) return json({ error: "memory_not_configured" }, 503);
      const identity = await fetch(new URL(`/v1/users/${person.user}`, clerk), {
        headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (identity.status === 404) return json({ error: "unauthorized" }, 401);
      if (!identity.ok) return json({ error: "identity_unavailable" }, 503);
      const provisioned = await send(member, "PUT", { monthly_minutes: Number(minutes) });
      if (!provisioned.ok) return json({ error: "memory_unavailable" }, 502);
      // Both pieces are allow-listed and ':' cannot occur in either, so pairs cannot collide.
      const issued = await send(`${member}/keys`, "POST", {}, `${person.user}:${device}`);
      if (!issued.ok) return json({ error: "memory_unavailable" }, 502);
      const key = await issued.json<{ raw_key?: unknown; api_key?: { id?: unknown } }>();
      if (typeof key.raw_key !== "string" || !/^spk_(test|live)_[A-Za-z0-9_-]+$/.test(key.raw_key) || !identifier(key.api_key?.id)) {
        return json({ error: "memory_unavailable" }, 502);
      }
      // A retry behind the same verified session and member/device idempotency key
      // intentionally recovers the same raw key if the first response was lost.
      return json({ raw_key: key.raw_key, key_id: key.api_key.id }, 201);
    }
    const suffix = path === "/member" ? "" : single ? `/keys/${single[1]}` : "/keys";
    const removed = await send(`${member}${suffix}`, "DELETE");
    // A single key already revoked is gone; don't make a device retry its removal forever.
    if (!removed.ok && !(single && removed.status === 404)) return json({ error: "memory_unavailable" }, 502);
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  } catch {
    // Neither an upstream body nor an exception may expose either key to the app or a log.
    return json({ error: "memory_unavailable" }, 502);
  }
}
