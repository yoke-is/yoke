import { ClerkUnavailable, provableAddress, secretFor, verifyToken, type InviteEnv } from "./clerk";
import { jsonWithin } from "./body";
import type { Env } from "./index";

// A code emailed to an address Clerk already calls verified on GitHub's word, or another provider's.
// Clerk sends the code and checks it, but leaves such an address as it was, so this person's Directory
// keeps that they typed the right one, and `inviteProfile` reads it. It counts for invites sent to that
// address and for nothing else: not domains, credits or `whoami`.

const DAY_MS = 24 * 60 * 60 * 1000;
/** Codes one person may have sent in a day, over all their addresses. */
export const CODES_PER_DAY = 5;
/** Tries at one code before it is dead. */
export const CODE_TRIES = 5;
/** How long a code can be tried, whatever Clerk says of it. */
export const CODE_MS = 10 * 60 * 1000;

export const PROOF_TABLES = `
  CREATE TABLE IF NOT EXISTS address_proofs (issuer TEXT NOT NULL, id TEXT NOT NULL, address TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (issuer, id));
  CREATE TABLE IF NOT EXISTS address_codes (issuer TEXT NOT NULL, id TEXT NOT NULL, address TEXT NOT NULL, verification TEXT NOT NULL, sent INTEGER NOT NULL, tries INTEGER NOT NULL, PRIMARY KEY (issuer, id));
  CREATE TABLE IF NOT EXISTS address_code_sends (at INTEGER NOT NULL);
`;

/** One address on one Clerk account. `id` is Clerk's for that address on that account: an address taken
 *  off and added again has another, so a proof never outlives the address it was made for. */
export interface Held { issuer: string; id: string; address: string }

/** Counts one code about to be sent, unless the person had their day's worth (null). The number is for `uncountCode`. */
export function countCode(sql: SqlStorage, now: number): number | null {
  sql.exec("DELETE FROM address_code_sends WHERE at <= ?", now - DAY_MS);
  if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM address_code_sends").one().n >= CODES_PER_DAY) return null;
  return sql.exec<{ id: number }>("INSERT INTO address_code_sends (at) VALUES (?) RETURNING rowid AS id", now).one().id;
}

/** Takes back one that Clerk didn't send. No code is kept for it, so this gives nobody more tries. */
export function uncountCode(sql: SqlStorage, count: number): void {
  sql.exec("DELETE FROM address_code_sends WHERE rowid = ?", count);
}

/** Keeps which of Clerk's verifications the code just sent belongs to, in place of any before it. */
export function keepCode(sql: SqlStorage, { issuer, id, address }: Held, verification: string, now: number): void {
  sql.exec("DELETE FROM address_codes WHERE sent <= ?", now - CODE_MS);
  sql.exec("INSERT OR REPLACE INTO address_codes (issuer, id, address, verification, sent, tries) VALUES (?, ?, ?, ?, ?, 0)", issuer, id, address, verification, now);
}

/** The verification to try a code against, counting the try first; null when none is left to try. */
export function tryCode(sql: SqlStorage, { issuer, id, address }: Held, now: number): string | null {
  return sql.exec<{ verification: string }>(
    "UPDATE address_codes SET tries = tries + 1 WHERE issuer = ? AND id = ? AND address = ? AND sent > ? AND tries < ? RETURNING verification",
    issuer, id, address, now - CODE_MS, CODE_TRIES,
  ).toArray()[0]?.verification ?? null;
}

/** Records the proof, if `verification` is still the one waiting for that address. */
export function keepProof(sql: SqlStorage, { issuer, id, address }: Held, verification: string, now: number): boolean {
  if (!sql.exec("DELETE FROM address_codes WHERE issuer = ? AND id = ? AND address = ? AND verification = ?", issuer, id, address, verification).rowsWritten) return false;
  sql.exec("INSERT OR REPLACE INTO address_proofs (issuer, id, address, at) VALUES (?, ?, ?, ?)", issuer, id, address, now);
  return true;
}

export function proofs(sql: SqlStorage, issuer: string): { id: string; address: string }[] {
  return sql.exec<{ id: string; address: string }>("SELECT id, address FROM address_proofs WHERE issuer = ?", issuer).toArray();
}

export function forgetProofs(sql: SqlStorage): void {
  for (const table of ["address_proofs", "address_codes", "address_code_sends"]) sql.exec(`DELETE FROM ${table}`);
}

const answer = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** One of Clerk's two calls for a code; its answer, or null when Clerk refused it. */
async function ask(env: InviteEnv, issuer: string, id: string, step: "prepare" | "attempt", body?: object): Promise<{ id?: unknown; status?: unknown } | null> {
  const key = secretFor(env, issuer);
  if (!key) throw new ClerkUnavailable("no secret key");
  let res: Response;
  try {
    res = await fetch(new URL(`/v1/email_addresses/${encodeURIComponent(id)}/${step}_verification`, env.CLERK_API_URL ?? "https://api.clerk.com"), {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${key}`, ...(body && { "content-type": "application/json" }) }, ...(body && { body: JSON.stringify(body) }),
    });
  } catch { throw new ClerkUnavailable("unreachable"); }
  if (res.status === 429 || res.status >= 500) throw new ClerkUnavailable(`status ${res.status}`);
  if (!res.ok) return null;
  return res.json<{ id?: unknown; status?: unknown }>().catch(() => { throw new ClerkUnavailable("unreadable answer"); });
}

/**
 * `POST /api/account/addresses/code` `{address}` emails a code to an address of the caller's that
 * invites can't use yet, and `POST /api/account/addresses/prove` `{address, code}` tries one. Which
 * addresses are theirs is Clerk's word, asked each time, and never the body's.
 */
export async function proveAddress(request: Request, env: Env, step: "code" | "prove"): Promise<Response> {
  if (request.method !== "POST") return answer({ error: "method_not_allowed" }, 405);
  const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!token) return answer({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `address-${step}:${token.user}` })).success) return answer({ error: "rate_limited" }, 429);
  const sent = await jsonWithin<{ address?: unknown; code?: unknown }>(request);
  if (sent instanceof Response) return sent;
  const { address, code } = sent.body ?? {};
  if (step === "prove" && (typeof code !== "string" || !/^\d{6}$/.test(code))) return answer({ error: "wrong_code" }, 400);
  try {
    const held = await provableAddress(env, token.user, token.issuer, address);
    if (!held) return answer({ error: "no_address" }, 404);
    // Proved already, as when the answer that said so was lost.
    if (held === "proved") return answer({ proved: true });
    const mine = env.DIRECTORY.get(env.DIRECTORY.idFromName(token.user));
    if (step === "code") {
      const count = await mine.countAddressCode();
      if (count === null) return answer({ error: "too_many_codes" }, 429);
      let verification: string;
      try {
        const made = await ask(env, token.issuer, held.id, "prepare");
        if (typeof made?.id !== "string") throw new ClerkUnavailable("no code was sent");
        verification = made.id;
      } catch (e) {
        await mine.uncountAddressCode(count);
        throw e;
      }
      await mine.keepAddressCode(held, verification);
      return answer({ sent: true });
    }
    const verification = await mine.tryAddressCode(held);
    if (!verification) return answer({ error: "code_expired" }, 410);
    const tried = await ask(env, token.issuer, held.id, "attempt", { verification_id: verification, code });
    if (tried?.status === "unverified") return answer({ error: "wrong_code" }, 400);
    if (tried?.status !== "verified" || tried.id !== verification) return answer({ error: "code_expired" }, 410);
    return (await mine.keepAddressProof(held, verification)) ? answer({ proved: true }) : answer({ error: "code_expired" }, 410);
  } catch (e) {
    if (e instanceof ClerkUnavailable) return answer({ error: "identity_unavailable" }, 503);
    throw e;
  }
}
