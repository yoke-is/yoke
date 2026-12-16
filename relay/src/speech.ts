import { verifyToken } from "./clerk";
import { UNITS_PER_CREDIT } from "./credits";
import { GOOGLE_VOICES, SpeechFailure, googleChunks, googleSpeechChunks, type GoogleTtsEnv, type SpeechEvent } from "./googleTts";
import type { Env } from "./index";

export interface SpeechEnv extends GoogleTtsEnv {
  SPEECH_ENABLED?: string;
  SPEECH_MONTHLY_CHARS?: string;
  SPEECH_UNITS_PER_CHAR?: string;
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
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const person = await verifyToken(bearer, env);
  if (!person) return json({ error: "unauthorized" }, 401);
  if (!path) return synthesize(request, env, person.user);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `speech:${person.user}` })).success) return json({ error: "rate_limited" }, 429);

  const body = await request.json<{ operation?: unknown; chars?: unknown }>().catch(() => null);
  if (typeof body?.operation !== "string" || !OPERATION.test(body.operation)) return json({ error: "invalid_operation" }, 400);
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

type SpeechInput = { operation?: unknown; voice?: unknown; text?: unknown; previous_text?: unknown; next_text?: unknown };
const inputFields = new Set(["operation", "voice", "text", "previous_text", "next_text"]);

/** Bound even chunked requests before decoding JSON. A per-text check comes after parsing. */
async function speechInput(request: Request): Promise<SpeechInput | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0, body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_REQUEST_BYTES) return null;
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch { return null; }
  finally { void reader.cancel().catch(() => {}); }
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

async function synthesize(request: Request, env: Env, user: string) {
  const monthly = positiveInteger(env.SPEECH_MONTHLY_CHARS);
  const price = positiveInteger(env.SPEECH_UNITS_PER_CHAR);
  if (env.SPEECH_ENABLED !== "true" || !monthly || !price || !env.GOOGLE_TTS_API_KEY?.trim() || !env.SPEECH_RL) {
    return json({ error: "speech_unavailable" }, 503);
  }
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
  const account = env.CREDITS.get(env.CREDITS.idFromName(user));
  const budget = env.CREDITS.get(env.CREDITS.idFromName(GLOBAL_BUDGET));
  const reservation = crypto.randomUUID();
  let attempted = false;
  let settlement: Promise<void> | undefined;
  const finish = (withheldChars = 0) => settlement ??= account.finishSpeech(reservation, attempted, withheldChars);
  const events = googleSpeechChunks(chunks, voice, env, signal);
  let first: Clip | Extract<SpeechEvent, { type: "done" }>;
  try {
    const error = await account.reserveSpeech(operation, reservation, [...text].length, billableChars, price);
    if (error) return json({ error }, error === "insufficient_credits" ? 402 : error === "operation_closed" ? 409 : 429);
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
