import { env, runInDurableObject } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { SIGNUP_UNITS } from "../src/credits";
import { googleChunks } from "../src/googleTts";
import worker, { type Env } from "../src/index";
import fixture from "./fixtures/google-silence.json";
import { signedUp } from "./signedUp";

const VOICE = "natural-us-c";
const PRICE = 3200;
const TEST_KEY = "mock-google-key-not-a-credential";
const UPSTREAM_DETAIL = "provider-account-detail";
let subjects = 0, operations = 0;
let user: string, bearer: string, settings: Env;
let rate: ReturnType<typeof vi.fn<NonNullable<Env["SPEECH_RL"]>["limit"]>>;
let upstream: MockInstance<typeof fetch>;

function operation() {
  return `01ARZ3NDEKTSV4RRFFQ69G${(operations++).toString(16).toUpperCase().padStart(4, "0")}`;
}

async function token(subject: string) {
  await signedUp(subject);
  return new SignJWT({ client_id: env.CLERK_AUDIENCE }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(subject).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
}

function send(body: unknown, auth: string | null = bearer, init: RequestInit = {}) {
  return worker.fetch(new Request("https://relay.test/api/speech", {
    method: "POST", body: JSON.stringify(body),
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), "content-type": "application/json" }, ...init,
  }), settings);
}

const input = (text = "Two words", op = operation()) => ({ operation: op, voice: VOICE, text });
const account = (subject = user) => env.CREDITS.get(env.CREDITS.idFromName(subject));
const charges = async () => (await account().account()).entries.filter(entry => entry.operation.startsWith("speech:"));

function google(init: RequestInit | undefined) {
  const body = JSON.parse(String(init?.body));
  const names = [...body.input.ssml.matchAll(/name="(w\d+)"/g)].map(m => m[1]);
  return Response.json({ audioContent: fixture.audioContent, timepoints: names.map((markName, i) => ({ markName, timeSeconds: 0.4 * i / names.length })) });
}

function streamEvents(response: Response) {
  return response.arrayBuffer().then(body => new TextDecoder().decode(body).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)));
}

beforeEach(async () => {
  user = `user_paidspeech${subjects++}`;
  bearer = await token(user);
  rate = vi.fn().mockResolvedValue({ success: true });
  settings = { ...env, SPEECH_RL: { limit: rate }, SPEECH_ENABLED: "true", SPEECH_MONTHLY_CHARS: "1000000",
    SPEECH_UNITS_PER_CHAR: String(PRICE), GOOGLE_TTS_API_KEY: TEST_KEY, SPEECH_ALLOWED_USERS: "*" };
  upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => google(init));
  await runInDurableObject(account("!speech-global-budget"), (_instance, state) => { state.storage.sql.exec("DELETE FROM speech_usage"); });
});

afterEach(() => vi.restoreAllMocks());

it("checks the method, Clerk token, kill switch and explicit configuration", async () => {
  expect((await send(undefined, bearer, { method: "PUT" })).status).toBe(405);
  for (const invalid of [null, "forged"]) expect((await send(input(), invalid)).status).toBe(401);
  for (const fields of [
    { SPEECH_ENABLED: undefined }, { SPEECH_ENABLED: "false" }, { SPEECH_MONTHLY_CHARS: "0" },
    { SPEECH_UNITS_PER_CHAR: "3200.5" }, { GOOGLE_TTS_API_KEY: undefined }, { SPEECH_RL: undefined },
  ]) {
    const saved = settings;
    settings = { ...settings, ...fields };
    const response = await send(input());
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    settings = saved;
  }
  expect(upstream).not.toHaveBeenCalled();
  expect(await charges()).toEqual([]);
});

it("speaks only for the accounts it names, and nobody until it names some", async () => {
  for (const list of [undefined, "", "user_other", `${user}2, user_other`]) {
    settings.SPEECH_ALLOWED_USERS = list;
    const refused = await send(input());
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "speech_unavailable" });
  }
  expect(rate).not.toHaveBeenCalled();
  expect(upstream).not.toHaveBeenCalled();
  expect(await charges()).toEqual([]);
  settings.SPEECH_ALLOWED_USERS = `user_other, ${user}`;
  const spoken = await send(input());
  expect(spoken.status).toBe(200);
  expect((await streamEvents(spoken)).map(event => event.type)).toEqual(["audio", "words", "done"]);
});

it("says the voice is on by default only for an account it names, while it can speak", async () => {
  const asked = async (auth: string | null = bearer) => worker.fetch(new Request("https://relay.test/api/speech", {
    headers: auth ? { authorization: `Bearer ${auth}` } : {},
  }), settings);
  expect((await asked(null)).status).toBe(401);
  expect(await (await asked()).json()).toEqual({ on_by_default: false });
  settings.SPEECH_ALLOWED_USERS = user;
  expect(await (await asked()).json()).toEqual({ on_by_default: true });
  expect(await (await asked(await token("user_unlisted"))).json()).toEqual({ on_by_default: false });
  settings.GOOGLE_TTS_API_KEY = undefined;
  expect(await (await asked()).json()).toEqual({ on_by_default: false });
  expect(upstream).not.toHaveBeenCalled();
});

it("refuses foreign catalogue IDs, invalid ULIDs, oversized text, context and request bodies", async () => {
  for (const changes of [
    { operation: "invalid" }, { voice: "en-US-Wavenet-A" }, { text: "" }, { text: "\u0000" },
    { text: "😀".repeat(1001) }, { previous_text: "x".repeat(301) }, { next_text: null },
    { ignored: "x" }, { text: "x".repeat(21 * 1024) },
  ]) expect((await send({ ...input(), ...changes })).status).toBe(400);
  expect(upstream).not.toHaveBeenCalled();
  expect(await charges()).toEqual([]);
});

it("uses a rate limit under the verified speech subject", async () => {
  rate.mockResolvedValueOnce({ success: false });
  expect((await send(input())).status).toBe(429);
  expect(rate).toHaveBeenCalledExactlyOnceWith({ key: `speech:${user}` });
  expect(upstream).not.toHaveBeenCalled();
  expect(await charges()).toEqual([]);
});

it("debits exact escaped SSML units before the provider, then streams only the public events", async () => {
  const body = input("One & two.\n\nAnd another.");
  const billable = googleChunks(body.text).map(clip => clip.chars_billed);
  const total = billable.reduce((sum, chars) => sum + chars, 0);
  upstream.mockImplementation(async (url, options) => {
    expect(url).toBe("https://texttospeech.googleapis.com/v1beta1/text:synthesize");
    expect(new Request(url, options).redirect).toBe("manual");
    expect(new Headers(options?.headers).get("x-goog-api-key")).toBe(TEST_KEY);
    expect(options?.body).not.toContain("private neighboring text");
    expect((await account().account()).balance_units).toBe(SIGNUP_UNITS - total * PRICE);
    return google(options);
  });

  const response = await send({ ...body, previous_text: "private neighboring text" });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const events = await streamEvents(response);
  expect(events.map(event => event.type)).toEqual(["audio", "words", "audio", "words", "done"]);
  expect(events[1].words[0]).toMatchObject({ start_ms: 0, text_start: 0, text_end: 3 });
  expect(events[3].words[0]).toMatchObject({ start_ms: 0, text_start: body.text.indexOf("And") });
  expect(events[4]).toEqual({ type: "done", chars_billed: total });
  expect(JSON.stringify(events)).not.toContain(TEST_KEY);
  expect(await charges()).toMatchObject([{ operation: `speech:${body.operation}:charge`, delta_units: -total * PRICE }]);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("refuses insufficient credits without contacting the provider", async () => {
  await account().debit({ operation: "drain", amount_units: SIGNUP_UNITS, feature: "test" });
  expect((await send(input())).status).toBe(402);
  expect(upstream).not.toHaveBeenCalled();
  expect(await charges()).toEqual([]);
});

it("holds one request per subject and consumes an operation at most once", async () => {
  const first = input();
  const response = await send(first);
  const retry = await send(first);
  expect(retry.status).toBe(409);
  expect(await retry.json()).toEqual({ error: "operation_closed" });
  const busy = await send(input());
  expect(busy.status).toBe(429);
  expect(await busy.json()).toEqual({ error: "speech_busy" });
  expect((await streamEvents(response)).at(-1)?.type).toBe("done");
  expect((await send({ ...first, text: "Different text" })).status).toBe(409);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(await charges()).toHaveLength(1);
});

it("refunds pre-audio provider errors, never echoes upstream, and leaves retries closed", async () => {
  const body = input();
  upstream.mockResolvedValueOnce(new Response(`${TEST_KEY}: ${UPSTREAM_DETAIL}`, { status: 403 }));
  const response = await send(body);
  expect(response.status).toBe(502);
  expect(await response.text()).toBe('{"error":"speech_unavailable"}');
  expect((await account().account()).balance_units).toBe(SIGNUP_UNITS);
  expect(await charges()).toMatchObject([
    { operation: `speech:${body.operation}:refund` }, { operation: `speech:${body.operation}:charge` },
  ]);
  expect((await send(body)).status).toBe(409);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it("refunds only undelivered clips after a partial failure and emits no false completion", async () => {
  const body = input("Clip one.\n\nClip two.");
  upstream.mockImplementationOnce(async (_url, options) => google(options));
  upstream.mockResolvedValueOnce(Response.json({ audioContent: fixture.audioContent, timepoints: [], detail: UPSTREAM_DETAIL }));
  const events = await streamEvents(await send(body));
  expect(events.map(event => event.type)).toEqual(["audio", "words"]);
  expect(JSON.stringify(events)).not.toContain(UPSTREAM_DETAIL);
  expect((await account().account()).balance_units).toBe(SIGNUP_UNITS - googleChunks(body.text)[0].chars_billed * PRICE);
});

it("cancels before the next provider clip and refunds clips that were not handed off", async () => {
  const body = input("First.\n\nSecond.");
  const response = await send(body);
  const reader = response.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  await reader.cancel();
  expect(upstream).toHaveBeenCalledTimes(1);
  expect((await account().account()).balance_units).toBe(SIGNUP_UNITS - googleChunks(body.text)[0].chars_billed * PRICE);
});

it("refunds a journaled clip when stop arrives before it can be enqueued", async () => {
  const stop = new AbortController();
  let prepared = 0;
  settings.CREDITS = {
    idFromName: (name: string) => env.CREDITS.idFromName(name),
    get(id: DurableObjectId) {
      const stub = env.CREDITS.get(id);
      return {
        open: (...args: Parameters<typeof stub.open>) => stub.open(...args),
        signupState: () => stub.signupState(),
        reserveSpeech: (...args: Parameters<typeof stub.reserveSpeech>) => stub.reserveSpeech(...args),
        finishSpeech: (...args: Parameters<typeof stub.finishSpeech>) => stub.finishSpeech(...args),
        spendSpeechBudget: (...args: Parameters<typeof stub.spendSpeechBudget>) => stub.spendSpeechBudget(...args),
        async deliverSpeech(...args: Parameters<typeof stub.deliverSpeech>) {
          const committed = await stub.deliverSpeech(...args);
          if (++prepared === 2) stop.abort();
          return committed;
        },
      };
    },
  } as unknown as Env["CREDITS"];
  const body = input("Played.\n\nSuppressed.");
  const response = await send(body, bearer, { signal: stop.signal });
  expect((await streamEvents(response)).map(event => event.type)).toEqual(["audio", "words"]);
  expect(prepared).toBe(2);
  expect((await account().account()).balance_units).toBe(SIGNUP_UNITS - googleChunks(body.text)[0].chars_billed * PRICE);
});

it("recovers an expired lease when the account next reads its balance", async () => {
  const body = input();
  const stalled = await send(body);
  await runInDurableObject(account(), (_instance, state) => { state.storage.sql.exec("UPDATE speech_active SET expires = 0"); });
  expect((await account().account()).balance_units).toBe(SIGNUP_UNITS);
  expect(await streamEvents(stalled)).toEqual([]);
  expect((await send(body)).status).toBe(409);
  expect((await streamEvents(await send(input()))).at(-1)?.type).toBe("done");
});

it("enforces the UTC daily limit in the account, and old UTC days do not consume it", async () => {
  const day = new Date().toISOString().slice(0, 10);
  await runInDurableObject(account(), (_instance, state) => { state.storage.sql.exec("INSERT INTO speech_usage VALUES (?, 19999)", day); });
  expect((await streamEvents(await send(input("a")))).at(-1)?.type).toBe("done");
  const refused = await send(input("b"));
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({ error: "daily_limit" });
  expect(upstream).toHaveBeenCalledTimes(1);
  await runInDurableObject(account(), (_instance, state) => { state.storage.sql.exec("UPDATE speech_usage SET period = '2000-01-01'"); });
  expect((await streamEvents(await send(input("c")))).at(-1)?.type).toBe("done");
});

it("enforces the monthly cap globally across authenticated users before using Google", async () => {
  const body = input();
  settings.SPEECH_MONTHLY_CHARS = String(googleChunks(body.text)[0].chars_billed);
  const second = await token("user_otherspeech");
  const responses = await Promise.all([send(body), send(input(), second)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 429]);
  const success = responses.find(response => response.status === 200)!;
  const refused = responses.find(response => response.status === 429)!;
  expect((await streamEvents(success)).at(-1)?.type).toBe("done");
  expect(await refused.json()).toEqual({ error: "monthly_limit" });
  expect(upstream).toHaveBeenCalledTimes(1);
  expect((await account().account()).balance_units + (await account("user_otherspeech").account()).balance_units)
    .toBe(2 * SIGNUP_UNITS - Number(settings.SPEECH_MONTHLY_CHARS) * PRICE);
});
