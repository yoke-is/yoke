import { verifyToken, type Verified } from "./clerk";
import { UNITS_PER_CREDIT } from "./credits";
import { creditAccount, noVerifiedEmail } from "./creditAccount";
import { GOOGLE_VOICES, SpeechFailure, googleChunks, googleSpeechChunks, type GoogleTtsEnv, type SpeechEvent } from "./googleTts";
import { listed } from "./deploy";
import type { Env } from "./index";
import { jsonWithin } from "./body";

export interface SpeechEnv extends GoogleTtsEnv {
  SPEECH_ENABLED?: string;
  SPEECH_MONTHLY_CHARS?: string;
  SPEECH_UNITS_PER_CHAR?: string;
  SPEECH_ALLOWED_USERS?: string;
  SPEECH_RL?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

const OPERATION = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_REQUEST_BYTES = 20 * 1024;
const SPEECH_DEADLINE_MS = 55_000;
const GLOBAL_BUDGET = "!speech-global-budget";

/** The longest reply one charge may cover; longer text is refused rather than capped. */
export const MAX_SPEECH_CHARS = 100_000;

/** One credit per started thousand spoken characters, never less than one per playback. */
export const speechCredits = (chars: number) => Math.max(1, Math.ceil(chars / 1000));

const json = (data: unknown, status: number) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store" },
});

/** Both speech paths use the account of the verified Clerk subject. The older Mac charge
 * route takes only the reported character count. */
export async function speech(request: Request, env: Env, path: string): Promise<Response> {
  if (path !== "" && path !== "/charge") return json({ error: "not_found" }, 404);
  const asks = !path && request.method === "GET";
  if (!asks && request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const person = await verifyToken(bearer, env);
  if (!person) return json({ error: "unauthorized" }, 401);
  if (asks) return json({ on_by_default: !!configured(env) && listed(env.SPEECH_ALLOWED_USERS, person.user) }, 200);
  if (!path) return synthesize(request, env, person);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `speech:${person.user}` })).success) return json({ error: "rate_limited" }, 429);

  const readBody = await jsonWithin<{ operation?: unknown; chars?: unknown }>(request);
  if (readBody instanceof Response) return readBody;
  const body = readBody.body;
  if (typeof body?.operation !== "string" || !OPERATION.test(body.operation)) return json({ error: "invalid_operation" }, 400);
  const chars = body.chars;
  if (typeof chars !== "number" || !Number.isSafeInteger(chars) || chars < 1 || chars > MAX_SPEECH_CHARS) return json({ error: "invalid_chars" }, 400);

  let result;
  try {
    result = await (await creditAccount(env, person)).debit({ operation: `speech:${body.operation}`, amount_units: speechCredits(chars) * UNITS_PER_CREDIT, feature: "read_aloud" });
  } catch (e) {
    return noVerifiedEmail(e) ?? json({ error: "credits_unavailable" }, 502);
  }
  if (result.ok) return json({ ok: true, balance_units: result.entry.balance_units }, 200);
  if (result.error === "insufficient_credits") return json({ error: "insufficient_credits" }, 402);
  if (result.error === "operation_conflict") return json({ error: "operation_conflict" }, 409);
  if (result.error === "billing_hold" || result.error === "account_closed") return json({ error: result.error }, 409);
  return json({ error: result.error }, 400);
}

type SpeechInput = { operation?: unknown; voice?: unknown; text?: unknown; previous_text?: unknown; next_text?: unknown };
const inputFields = new Set(["operation", "voice", "text", "previous_text", "next_text"]);

/** Bound even chunked requests before decoding JSON. A per-text check comes after parsing. */
async function speechInput(request: Request): Promise<SpeechInput | null> {
  const read = await jsonWithin<SpeechInput>(request, MAX_REQUEST_BYTES);
  return read instanceof Response ? null : read.body;
}

function positiveInteger(value: string | undefined) {
  if (!value || !/^[1-9]\d*$/.test(value)) return 0;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : 0;
}

type Clip = { type: "clip"; audio: Extract<SpeechEvent, { type: "audio" }>; words: Extract<SpeechEvent, { type: "words" }> };

async function nextClip(events: AsyncGenerator<SpeechEvent>): Promise<Clip | Extract<SpeechEvent, { type: "done" }>> {
  const first = await events.next();
  if (!first.done && first.value.type === "done") return first.value;
  if (first.done || first.value.type !== "audio") throw new SpeechFailure("speech_provider_failed");
  const second = await events.next();
  if (second.done || second.value.type !== "words") throw new SpeechFailure("speech_provider_failed");
  return { type: "clip", audio: first.value, words: second.value };
}

/** The month's characters and the price of one, or null while Google speech is off. */
function configured(env: Env) {
  const monthly = positiveInteger(env.SPEECH_MONTHLY_CHARS);
  const price = positiveInteger(env.SPEECH_UNITS_PER_CHAR);
  return env.SPEECH_ENABLED === "true" && monthly && price && env.GOOGLE_TTS_API_KEY?.trim() ? { monthly, price } : null;
}

async function synthesize(request: Request, env: Env, person: Verified) {
  const user = person.user;
  const settings = configured(env);
  const allowed = listed(env.SPEECH_ALLOWED_USERS, "*") || listed(env.SPEECH_ALLOWED_USERS, user);
  if (!settings || !allowed || !env.SPEECH_RL) return json({ error: "speech_unavailable" }, 503);
  const { monthly, price } = settings;
  try {
    if (!(await env.SPEECH_RL.limit({ key: `speech:${user}` })).success) return json({ error: "rate_limited" }, 429);
  } catch { return json({ error: "speech_unavailable" }, 503); }

  const input = await speechInput(request);
  if (!input || typeof input !== "object" || Object.keys(input).some(key => !inputFields.has(key))) return json({ error: "invalid_body" }, 400);
  const { operation, voice, text, previous_text, next_text } = input;
  if (typeof operation !== "string" || !OPERATION.test(operation) || operation[0] > "7") return json({ error: "invalid_operation" }, 400);
  if (typeof voice !== "string" || !GOOGLE_VOICES.some(option => option.id === voice)) return json({ error: "invalid_voice" }, 400);
  // Google Neural2 does not consume the optional neighboring text. Validate the contract and discard it.
  if ([previous_text, next_text].some(context => context !== undefined && (typeof context !== "string" || [...context].length > 300))) {
    return json({ error: "invalid_context" }, 400);
  }
  if (typeof text !== "string") return json({ error: "invalid_text" }, 400);
  let chunks: ReturnType<typeof googleChunks>;
  try { chunks = googleChunks(text); }
  catch { return json({ error: "invalid_text" }, 400); }
  const billableChars = chunks.reduce((total, chunk) => total + chunk.chars_billed, 0);
  if (!Number.isSafeInteger(billableChars * price)) return json({ error: "speech_unavailable" }, 503);

  const cancel = new AbortController();
  const now = new Date();
  // Finish within the UTC month that funded these clips, even when it is about to roll over.
  const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1);
  const deadline = AbortSignal.timeout(Math.min(SPEECH_DEADLINE_MS, monthEnd - now.getTime()));
  const signal = AbortSignal.any([cancel.signal, request.signal, deadline]);
  let account: Awaited<ReturnType<typeof creditAccount>>;
  try { account = await creditAccount(env, person); }
  catch (e) { return noVerifiedEmail(e) ?? json({ error: "speech_unavailable" }, 502); }
  const budget = env.CREDITS.get(env.CREDITS.idFromName(GLOBAL_BUDGET));
  const reservation = crypto.randomUUID();
  let attempted = false;
  let settlement: Promise<void> | undefined;
  const finish = (withheldChars = 0) => settlement ??= account.finishSpeech(reservation, attempted, withheldChars);
  const events = googleSpeechChunks(chunks, voice, env, signal);
  let first: Clip | Extract<SpeechEvent, { type: "done" }>;
  try {
    const error = await account.reserveSpeech(operation, reservation, [...text].length, billableChars, price);
    if (error) return json({ error }, error === "insufficient_credits" ? 402 : ["operation_closed", "billing_hold", "account_closed"].includes(error) ? 409 : 429);
    signal.throwIfAborted();
    if (!(await budget.spendSpeechBudget(billableChars, monthly))) {
      await finish();
      return json({ error: "monthly_limit" }, 429);
    }
    signal.throwIfAborted();
    attempted = true;
    first = await nextClip(events);
  } catch {
    await finish().catch(() => {});
    return json({ error: "speech_unavailable" }, 502);
  }

  let pending: typeof first | undefined = first;
  let pulling: Promise<void> | undefined;
  let index = 0;
  const encoder = new TextEncoder();
  async function sendClip(controller: ReadableStreamDefaultController<Uint8Array>) {
    let withheldChars = 0;
    try {
      const event = pending ?? await nextClip(events);
      pending = undefined;
      signal.throwIfAborted();
      if (event.type === "done") {
        await finish();
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        controller.close();
        return;
      }
      const bytes = encoder.encode(`${JSON.stringify(event.audio)}\n${JSON.stringify(event.words)}\n`);
      const chars = chunks[index++].chars_billed;
      // Journal the complete audio/alignment pair before handing it to the response.
      if (!(await account.deliverSpeech(reservation, chars))) throw new SpeechFailure("speech_unavailable");
      withheldChars = chars;
      signal.throwIfAborted();
      controller.enqueue(bytes);
    } catch {
      await finish(withheldChars).catch(() => {});
      if (!cancel.signal.aborted) controller.close();
    }
  }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulling = sendClip(controller);
      return pulling.finally(() => { pulling = undefined; });
    },
    async cancel() {
      cancel.abort();
      // Let the in-progress handoff settle its journal entry before closing the lease.
      await pulling?.catch(() => {});
      await finish().catch(() => {});
    },
  }, { highWaterMark: 0 });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}
