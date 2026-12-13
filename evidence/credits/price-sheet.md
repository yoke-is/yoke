# Memory credit price sheet

Checked 13 December 2026. **Recommend 3 credits per billable conversation minute,
charged per second (0.05 credit/second).** One credit is $0.01. This is a provisional
transfer-cost estimate, not a measurement of Sparkle’s underlying model/hosting cost.

## Unit and cost

Memory sends text turns, not audio. Sparkle bills whole conversation seconds:
`ceil(max(final-turn timestamp span, estimated speech seconds, longest audio stream))`.
Speech is normally 150 words/minute, with language-aware counting. Updating a turn
does not bill it twice; debit only incremental metered seconds. Reading the results
stream is not streaming audio. Yoke spaces turns 20 seconds apart and gives each a
10-second duration: N contiguous turns span `20N − 10` seconds; long text can dominate.
A reopened conversation, replay or long gap needs its actual meter, not a flat turn fee.

| Basis | Cost to Yoke | Suggested sale price | Gross margin |
| --- | ---: | ---: | ---: |
| Pro marginal conversation minute | $0.015 | $0.03 = 3 credits | ($0.03 − $0.015) / $0.03 = 50% |
| One billable second | $0.00025 | $0.0005 = 0.05 credit | 50% |
| Typical additional short turn, 20 seconds (estimate) | $0.005 | 1 credit | 50% |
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
DROdio owns Sparkle: these published prices are a conservative proxy for Yoke’s cost;
no internal cost breakdown or partner transfer agreement was supplied. Relay overhead,
tax and future payment fees are excluded. 50% margin means doubling cost, not adding 50%.

## What the free 100 credits buys

`100 / 3 = 33⅓ billable minutes = 2,000 seconds`, with estimated marginal cost $0.50.
**Illustrative day, not observed usage:** 100 short turns in one conversation,
at most about 50 words each: `(20 × 100 − 10) / 60 = 33⅙ minutes`, costing
99.5 credits, leaving 0.5. That is roughly 50 human/agent exchanges in a day.
A light 30-turn day costs 29.5 credits. A 300-turn initial catch-up spans 99⅚ minutes
and would cost 299.5 credits: the free grant cannot pay for that whole batch.
Dense text or gaps can buy fewer turns; do not advertise a guaranteed turn count.
The grant is once per new person, not renewed daily. Keep fractional credits in
integer subunits (at least twentieths of a credit); do not round each request up.

## Sources and integration limits

- [Public pricing](https://sparkle.ai/pricing), fetched directly on the date above:
  Pro/Scale rates, included minutes, per-second billing, span-or-speech rule and
  $0.012 per audio stream-minute surcharge. Text has no transcription charge.
- [API meter](https://github.com/sparklecomputer/sparkle/blob/6309028b39204f7416e5b1ebd811eb5701cace08/go/internal/services/conversation/meter.go#L5)
  and [billing rates](https://github.com/sparklecomputer/sparkle/blob/6309028b39204f7416e5b1ebd811eb5701cace08/go/internal/services/billing/pricing.go#L12).
- [Partner contract, proposed PR 30](https://github.com/sparklecomputer/sparkle/pull/30)
  (OPEN when checked), [member cap](https://github.com/sparklecomputer/sparkle/blob/afbe7266631ef0d3bf2148c94309cf52a831b44c/go/internal/services/partner/manager.go#L52):
  `monthly_minutes` caps **conversation** usage per member per UTC month, including
  text; it is not an audio-only cap or a dollar/credit ledger. Default Yoke cap is
  300 minutes ([relay source](../../relay/src/sparkle.ts)); at our price that is
  900 credits, not the 100-credit grant. Provisioning remains explicitly undeployed
  pending payer/owner choice ([relay README](../../relay/README.md#memory-provisioning-not-deployed)).
- [Memory turn construction](../../src-tauri/src/sparkle.rs) (`SLOT`, `MAX_TURNS`,
  live add) and [text-only API calls](../../src-tauri/src/sparkle_live.rs).
- **Ticket source mismatch:** named `drodio/sparkle` at
  [968b6a8](https://github.com/drodio/sparkle/blob/968b6a8eaca8ea612ee17bf5d12fc765ed39f2f7/apps/web/src/app/pricing/page.tsx#L21)
  prices a coding-agent desktop app ($99 license), not Memory’s conversation API.
  Used `sparklecomputer/sparkle`, identified by Yoke’s relay README line 206, instead.
  No standalone spec section or Done-when clause exists in the bead; this sheet
  follows the ticket’s explicit deliverables. Confirm partner deployment and actual
  cost agreement before enabling paid metering; this sheet makes no deployment change.
