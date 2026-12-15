import { verifyToken } from "./clerk";
import { UNITS_PER_CREDIT } from "./credits";
import type { Env } from "./index";

/** The longest reply one charge may cover; longer text is refused rather than capped. */
export const MAX_SPEECH_CHARS = 100_000;

/** One credit per started thousand spoken characters, never less than one per playback. */
export const speechCredits = (chars: number) => Math.max(1, Math.ceil(chars / 1000));

const json = (data: unknown, status: number) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

/** Speech is synthesized on the Mac, so the relay meters only what the app reports before playing:
 * a character count, never the text. The account is always the verified Clerk subject. */
export async function speech(request: Request, env: Env, path: string): Promise<Response> {
  if (path !== "/charge") return json({ error: "not_found" }, 404);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const person = await verifyToken(bearer, env);
  if (!person) return json({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `speech:${person.user}` })).success) return json({ error: "rate_limited" }, 429);

  const body = await request.json<{ operation?: unknown; chars?: unknown }>().catch(() => null);
  if (typeof body?.operation !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(body.operation)) return json({ error: "invalid_operation" }, 400);
  const chars = body.chars;
  if (typeof chars !== "number" || !Number.isSafeInteger(chars) || chars < 1 || chars > MAX_SPEECH_CHARS) return json({ error: "invalid_chars" }, 400);

  const account = env.CREDITS.get(env.CREDITS.idFromName(person.user));
  let result;
  try {
    result = await account.debit({ operation: `speech:${body.operation}`, amount_units: speechCredits(chars) * UNITS_PER_CREDIT, feature: "read_aloud" });
  } catch {
    return json({ error: "credits_unavailable" }, 502);
  }
  if (result.ok) return json({ ok: true, balance_units: result.entry.balance_units }, 200);
  if (result.error === "insufficient_credits") return json({ error: "insufficient_credits" }, 402);
  if (result.error === "operation_conflict") return json({ error: "operation_conflict" }, 409);
  return json({ error: result.error }, 400);
}
