# Memory credit price sheet

Checked 13 December 2026. **Approved: 3 credits per billable conversation minute,
charged per second (0.05 credit/second).** One credit is $0.01. This is a published-price
transfer-cost estimate, not a measurement of Sparkle’s underlying model/hosting cost.

## Unit and cost

Memory sends text turns, not audio. It now opens explicit `medium: chat`:
Sparkle bills chat words at **600 words/minute**, rounded up to whole cumulative
conversation seconds, ignoring gaps between messages. Its language-aware speech
estimator supplies the word count. Updating a turn charges only incremental
metered seconds. Reading results is not streaming audio. Debit authoritative
retained seconds, rather than estimating charges from timestamps or turn counts.

| Basis | Cost to Yoke | Suggested sale price | Gross margin |
| --- | ---: | ---: | ---: |
| Pro marginal conversation minute | $0.015 | $0.03 = 3 credits | ($0.03 − $0.015) / $0.03 = 50% |
| One billable second | $0.00025 | $0.0005 = 0.05 credit | 50% |
| Illustrative 100-word chat turn, 10 seconds (estimate) | $0.0025 | 0.5 credit | 50% |
| Future audio, one stream, Pro marginal | $0.015 + $0.012 = $0.027/min | 5.4 credits/min | 50% |

Pro costs $29/month including 5,000 live minutes; thereafter $0.015/minute.
For M monthly text minutes, estimated invoice is
`$29 + $0.015 × max(M − 5,000, 0)`; average cost is that divided by M.
At 1,000 minutes this is $0.029/minute (only 3.33% margin at our price);
at 10,000 it is $104/10,000 = $0.0104/minute (65.33% margin).
Thus 50% is the **marginal**, not guaranteed all-in margin. Free allows 1,000 live
minutes, then refuses new conversations. Scale has a $500 minimum, 5,000 included
minutes and graduated $0.012/$0.009/$0.006 rates; Enterprise is by agreement.
Do not count free allowances as a permanent zero cost or choose a paid plan here.
The founder owns Sparkle: these published prices are a conservative proxy for Yoke’s cost;
no internal cost breakdown or partner transfer agreement was supplied. Relay overhead,
tax and future payment fees are excluded. 50% margin means doubling cost, not adding 50%.

## What the free 100 credits buys

`100 / 3 = 33⅓ billable minutes = 2,000 seconds`, with estimated marginal cost $0.50.
At 600 words/minute, that is approximately **20,000 chat words**, or **200
100-word turns** (100 human/agent exchanges). These are illustrative estimates,
not observed typical use; language-aware counting and per-conversation rounding
can change them. A 30-turn day at 100 words/turn uses about 5 minutes = 15 credits;
a 600-turn day uses 100 minutes = 300 credits, so the grant covers about one third
of that day. The grant is once per person, never a daily refill. One credit has
1,000,000 integer units, making the approved price exactly **50,000 units/second**.
The earlier sheet's 20-second timestamp example described legacy speech-mode
Memory; explicit chat mode supersedes it without changing the approved minute price.

## Sources and integration limits

- [Public pricing](https://sparkle.ai/pricing), fetched directly on the date above:
  Pro/Scale rates, included minutes, per-second billing, span-or-speech rule and
  $0.012 per audio stream-minute surcharge. Text has no transcription charge.
- [Current chat meter](https://github.com/sparklecomputer/sparkle/blob/d1b85dd3307992501ca8bdadac7e4a29d2273203/go/internal/services/conversation/meter.go#L11)
  and [billing rates](https://github.com/sparklecomputer/sparkle/blob/d1b85dd3307992501ca8bdadac7e4a29d2273203/go/internal/services/billing/pricing.go#L12).
- [Partner API](https://github.com/sparklecomputer/sparkle/pull/30) merged. Its
  original `monthly_minutes` cap and whole-minute usage cannot enforce exact
  credits across month resets. The funded relay additionally requires cumulative
  second-level allowance/usage and narrow member-key scopes; an older API fails
  closed before issuing a funded credential. No deployment is included.
- [Memory turn construction](../../src-tauri/src/sparkle.rs) (`SLOT`, `MAX_TURNS`,
  live add) and [text-only API calls](../../src-tauri/src/sparkle_live.rs).
- **Ticket source mismatch:** named `drodio/sparkle` at
  [968b6a8](https://github.com/drodio/sparkle/blob/968b6a8eaca8ea612ee17bf5d12fc765ed39f2f7/apps/web/src/app/pricing/page.tsx#L21)
  prices a coding-agent desktop app ($99 license), not Memory’s conversation API.
  Used `sparklecomputer/sparkle`, identified by Yoke’s relay README line 206, instead.
  No standalone spec section or Done-when clause exists in the bead; this sheet
  follows the ticket’s explicit deliverables. Partner deployment remains an operational prerequisite; the founder has approved the
  3-credits/minute price. This sheet makes no deployment change.

## Read aloud (Mac voices)

Added 14 December 2026. **1 credit per started 1,000 spoken characters, at least
1 credit per playback.** Speech is made by the Mac's own voices, so Yoke has no
provider cost; the price follows the founder's rule that read-aloud charges credits even
on Mac voices. Characters are counted after text preparation (code blocks and URLs
removed), in Unicode code points. Stopping early is not refunded; listening to the
same reply again is a new playback and charges again.

| Reply | Characters | Credits |
| --- | ---: | ---: |
| Median reply | 603 | 1 |
| p90 reply | 1,489 | 2 |
| Longest one charge allows | 100,000 | 100 |

The 100 sign-up credits cover about 80 to 100 replies at this mix.
