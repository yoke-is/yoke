import { verifyToken } from "./clerk";
import { creditAccount, noVerifiedEmail } from "./creditAccount";
import type { Env } from "./index";
import { jsonWithin } from "./body";

export interface SparkleEnv {
  /** Worker secret; never sent to a device or kept in a room. */
  SPARKLE_PARTNER_KEY?: string;
  SPARKLE_API_URL?: string;
  /** "dry-run" logs which of Yoke's moments an organization needs and writes none. */
  SPARKLE_MOMENTS?: string;
}

const json = (data: unknown, status: number) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

/** A member is always the verified Clerk subject, never an id supplied by the app. */
export async function memory(request: Request, env: Env, path: string): Promise<Response> {
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const person = await verifyToken(bearer, env);
  if (!person) return json({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `memory:${person.user}` })).success) return json({ error: "rate_limited" }, 429);

  // Opened only once the request is known to be one that reads or changes the account: opening a
  // new one can ask Clerk, which a malformed request shouldn't wait on.
  const open = () => creditAccount(env, person);
  if ((path === "/authorize" || path === "/settle") && request.method === "POST") {
    const readBody = await jsonWithin<{ operation?: unknown; seconds?: unknown }>(request);
    if (readBody instanceof Response) return readBody;
    const body = readBody.body;
    if (typeof body?.operation !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(body.operation)) return json({ error: "invalid_operation" }, 400);
    if (path === "/authorize" && (typeof body.seconds !== "number" || !Number.isSafeInteger(body.seconds) || body.seconds < 1 || body.seconds > 2000)) return json({ error: "invalid_allowance" }, 400);
    const started = Date.now();
    try {
      const account = await open();
      const result = path === "/authorize"
        ? await account.authorizeMemory(person.user, body.operation, body.seconds as number)
        : await account.settleMemory(body.operation);
      // Before the app reads, so a first read already finds memories. The app waits 25 s in all.
      if ("raw_key" in result) await account.setUpMoments(person.user, started + 12_000).catch(() => {});
      return json(result, "error" in result ? 409 : 200);
    } catch (e) { return noVerifiedEmail(e) ?? json({ error: "memory_unavailable" }, 502); }
  }
  // Old clients cannot mint an unmetered, long-lived key once charging is available.
  if (path === "/keys" && request.method === "POST") return json({ error: "upgrade_required" }, 410);
  const single = path.match(/^\/keys\/([A-Za-z0-9_-]{1,128})$/);
  const remove = request.method === "DELETE" && (path === "/member" || path === "/keys" || single);
  if (!remove) return json({ error: "method_not_allowed" }, 405);
  if (!env.SPARKLE_PARTNER_KEY) return json({ error: "memory_not_configured" }, 503);
  if (path === "/member") {
    const result = await env.CREDITS.get(env.CREDITS.idFromName(person.user)).purgeMemory(person.user);
    return "error" in result ? json({ error: "memory_unavailable" }, 502) : new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }
  try {
    const base = new URL(env.SPARKLE_API_URL ?? "https://api.sparkle.ai/public/v1");
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
      return json({ error: "memory_not_configured" }, 503);
    }
    const member = `${base.href.replace(/\/$/, "")}/partner/members/${person.user}`;
    const send = (url: string, method: string, body?: unknown, id?: string) => fetch(url, {
      method, redirect: "manual", signal: AbortSignal.timeout(15_000),
      headers: { "X-API-Key": env.SPARKLE_PARTNER_KEY!, "content-type": "application/json", ...(id ? { "Idempotency-Key": id } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // Close the funded allowance before erasing the counter or revoking device keys.
    if (!single) {
      // A ledger that never started has no allowance to close, and settling would start it at zero.
      const account = env.CREDITS.get(env.CREDITS.idFromName(person.user));
      const settled = await account.started() ? await account.settleMemory() : { ok: true };
      if ("error" in settled) return json({ error: "memory_unavailable" }, 502);
    }
    const suffix = single ? `/keys/${single[1]}` : "/keys";
    const removed = await send(`${member}${suffix}`, "DELETE");
    // A single key already revoked is gone; don't make a device retry its removal forever.
    if (!removed.ok && !(single && removed.status === 404)) {
      void removed.body?.cancel().catch(() => {});
      return json({ error: "memory_unavailable" }, 502);
    }
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  } catch {
    // Neither an upstream body nor an exception may expose either key to the app or a log.
    return json({ error: "memory_unavailable" }, 502);
  }
}
