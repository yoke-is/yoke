# Google speech adapter

`relay/src/googleTts.ts` implements the Google Neural2 provider behind the
provider-neutral speech event contract. It accepts **prepared, redacted plain
text**, a catalogue ID from `GOOGLE_VOICES`, and the Worker secret
`GOOGLE_TTS_API_KEY`. The secret must be restricted to the Text-to-Speech API.
It is sent in `x-goog-api-key` to one fixed HTTPS endpoint, never in a URL.

## Metered relay endpoint

`POST /api/speech` requires a Clerk bearer token and accepts JSON with
`operation` (a ULID), `voice` (a catalogue ID) and `text` (1–1,000 Unicode code
points of prepared and redacted text). Optional `previous_text` and `next_text`
are limited to 300 code points each and are discarded for Google. The app checks
the Google voice preference, AI Enabled, Stop and any known zero balance before
sending text. The signed-in account pays for speech.
The existing `POST /api/speech/charge` still supports the Mac voice.

Successful responses stream the events below as NDJSON with `Cache-Control:
no-store`. A failed request before the first clip returns a JSON error. A stream
that fails after publishing a clip closes without `done`. A repeated operation
returns HTTP 409 with `operation_closed`. It cannot restart synthesis. An account with
no verified email address gets HTTP 409 with `verified_email_required`, uncharged.

The relay allows 30 requests per minute per verified account, one active request
per account and 20,000 input code points per UTC day. The shared monthly budget
uses one shared counter and counts reservations for Google-billable SSML.
Provider failure and cancellation leave that reservation counted. The
account ledger records each audio/alignment pair just before putting it in the
response stream and refunds remaining clips. If a stop prevents a recorded pair
from entering the stream, settlement refunds that pair too. After an abrupt
Worker failure, the next account access settles the expired reservation and
counts the last recorded pair as handed off because delivery is unknown. Only
the operation, credit amounts and usage counts are retained.

The endpoint requires `SPEECH_ENABLED=true`, positive integer settings
`SPEECH_MONTHLY_CHARS` and `SPEECH_UNITS_PER_CHAR`, and the Worker secret
`GOOGLE_TTS_API_KEY`. `SPEECH_ALLOWED_USERS` names the accounts that get it
(Clerk user ids separated by commas or spaces, or `*` for everyone); unset, no
account does. Anyone else gets the same `speech_unavailable` as when it is off,
before any text is read, and the app uses the Mac voice. `GET /api/speech`, with
the same token, answers `{"on_by_default": true}` for an account the list names
(not for `*`) while speech is configured, so an app can turn the voice on for it.

Both relays use 3,200 ledger units per Google-billable character. Google has no
hard spending limit, so `SPEECH_MONTHLY_CHARS` is the limit: once a UTC month's
characters are used, the relay answers 429 `monthly_limit` and sends Google
nothing more. Staging's 100,000 and production's 1,400,000 come to at most $24
a month at $16 per million characters. Production lists only chosen accounts.

## Adapter contract

`googleSpeech(text, catalogueId, env, abortSignal?)` is an async generator of:

```ts
{ type: "audio", mp3_b64: string }
{ type: "words", words: [{ start_ms, end_ms, text_start, text_end }] }
{ type: "done", chars_billed: number }
```

Each audio event is followed by its word list. Timings are milliseconds **within
that clip**; text offsets are UTF-16 units into the **full original input**. Play
clips in order and reset the audio clock for each. Playback speed changes the
player's clock, not the word list. Completion occurs once, after every clip.
An error or cancellation ends the generator without completion. Alignment errors
are deliberately strict; the metered caller must refund a clip that fails before
its audio event rather than charging for unplayable output. Earlier emitted clips
may already have incurred provider usage. This adapter does not debit or refund.
Do not retry a
partially completed synthesis blindly: earlier clips may already be billable.

Inputs contain 1–1,000 Unicode code points and non-whitespace text. XML control
characters and lone surrogates are refused. Every whitespace-delimited spoken
token gets a mark; unusually long tokens can span clips at code-point boundaries.
All text is XML-escaped, including text that looks like SSML. Paragraph breaks
start new clips; otherwise splitting prefers whole tokens and accounts for the
UTF-8 bytes of the complete marked SSML, including wrappers. Whitespace-only
fragments are not synthesized. Every request fits Google's 5,000-byte cap.

The adapter selects only the twenty curated Neural2 voices (ten women and ten
men, across US, UK, Australian and Indian English). Provider IDs, MP3 format and
mark timepoint selection are fixed by the adapter. Unknown catalogue IDs fail
before any provider request. No caller-supplied URL, SSML, model or key is used.

Word timepoints must cover every requested mark exactly once, be finite and
nonnegative, and increase strictly in text order (zero-length words are refused). Missing or invalid alignment fails
rather than guessing. The next word's mark ends the previous word. The final
word ends at the MP3's measured frame duration, excluding metadata-only frames and applying LAME-compatible gapless delay/end padding when present.
A small Layer III parser supports MPEG-1/2/2.5, VBR frame lengths and ID3 metadata;
terminal zero padding is allowed; truncated or unrecognized audio is refused. Timepoints never extend past the clip.

Provider responses are capped at 4 MiB and each call has a 20-second deadline.
Redirects are refused. Provider bodies, exceptions, text, keys and audio are never
logged or returned as errors. Public error codes are `invalid_text`,
`invalid_voice`, `speech_unavailable`, `speech_provider_failed` and
`speech_alignment_failed`. The caller should make its HTTP response `no-store`.

## Provider checks (2026-12-16)

Official sources checked before implementation:

- [Pricing](https://cloud.google.com/text-to-speech/pricing): Standard/WaveNet
  $4, Neural2 $16, Chirp 3 HD $30 and Studio $160 per million characters after
  their free allowances. Free tiers do not change the marginal cost model.
- The same page counts input characters, including whitespace and SSML, but
  excludes **mark tags**. `chars_billed` counts the actual escaped SSML input
  excluding only generated mark tags; each clip adds its own `speak` wrapper.
  It is a provider usage count, not an approved Yoke credit price.
- [Synthesis API](https://docs.cloud.google.com/text-to-speech/docs/reference/rest/v1beta1/text/synthesize)
  confirms `v1beta1/text:synthesize`, `enableTimePointing: ["SSML_MARK"]`,
  base64 audio and named second-based timepoints.
- [Input reference](https://docs.cloud.google.com/text-to-speech/docs/reference/rpc/google.cloud.texttospeech.v1beta1#synthesisinput)
  limits input to 5,000 bytes, including marks even though marks are unbilled.
- [Voice catalogue](https://docs.cloud.google.com/text-to-speech/docs/list-voices-and-types)
  confirms Neural2 English locales en-US, en-GB, en-AU and en-IN. The adapter's
  allow-list selects twenty voices from these published entries.
- [SSML support](https://docs.cloud.google.com/text-to-speech/docs/ssml) includes
  marks for Neural2. Chirp 3 HD's supported subset excludes marks and ignores
  unsupported elements, so it cannot provide this adapter's measured alignment.

The live relay smoke test requires staging configuration. The mock runner uses
a silent fixture. Use a live sample for voice quality and provider verification.

## Verification and smoke run

```sh
cd relay
npm ci --no-audit --no-fund
bash ../scripts/slot.sh -- npx vitest run test/googleTts.test.ts test/paidSpeech.test.ts
npm run typecheck
node scripts/google-tts-smoke.mjs --mock
```

The smoke runner bundles the actual adapter into a temporary directory, uses a
valid locally generated silent MP3 plus stubbed marks, and consumes the entire
event stream. It prints counts only and removes its temporary bundle. The
fixture's 528 ms duration was independently checked with ffprobe; it contains no
Google or project audio. Workerd tests also cover XML escaping, UTF-16 offsets,
multiple clips, byte limits, malformed audio/marks, response bounds, cancellation
and sanitized provider errors. Mutation checks remove escaping, relax the byte
cap and shift text offsets; all three must fail tests before source is restored.

When the restricted **development** key exists, inject it as
`GOOGLE_TTS_API_KEY` using the approved secret runner and run
`node scripts/google-tts-smoke.mjs` without `--mock`. **Live mode makes a billable Google call.** This sends only the fixed
synthetic sentence embedded in the runner. It is a live adapter check, not an
end-to-end staged playback or billing check. Never put the key in source,
`wrangler.toml`, command arguments, screenshots or logs. This work does not
provision a Cloud project, enable billing, install a secret or deploy to production.

A second valid fixture includes an Info header and LAME-compatible gapless fields;
ffprobe reports 480 ms, compared with 528 ms for the untagged fixture. Tests cover
Xing/Info/VBRI metadata frames and terminal zero padding separately. The configured
Cloudflare Vitest plugin runs inside workerd, not Node; a runtime test verifies
signal composition and another cancels a stalled response body on a real short
deadline. See [Cloudflare testing](https://developers.cloudflare.com/workers/testing/vitest-integration/).
