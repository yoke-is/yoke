# AI Enabled settings verification

The preference is local to this Mac, defaults on for old and new config files,
and is stored as `no_ai_enabled` in config.json. The same control reverses a
choice; successful changes go to the app log. A failed config save leaves the
in-memory choice unchanged.

`ai_status` reads the signed-in person's `GET /api/credits` account, implemented in
`relay/src/credits.ts` ([ledger PR](https://github.com/yoke-is/yoke/pull/321)). The
contract requires nonnegative integer `balance_units` and `units_per_credit =
1000000`. Only HTTP 200 from a trusted HTTPS relay is accepted; Rust tests alone
allow loopback HTTP. Tokens and upstream error bodies never reach the UI. The
relay needs a separate deployment before a live balance is available. This change
performs no deployment and applies no price.

The switch shows the saved preference even while credit-based AI is paused at
zero or its balance is unavailable. It remains writable in those states. The
notice shows availability separately; credits returning resume availability only
if the preference is on. Failed refreshes retain the preference and save
confirmation while clearing the stale balance. Refreshes run every 30 seconds
while Settings is connected and stop when it closes. Stale reads cannot overwrite
a newer saved choice.

Memory retains its project consent and key controls. Charging and producer
enforcement wait for owner approval of the price; the screen states that Memory
charging is not active yet. Future metered producers must check current
availability, rather than authorize spending from a stale Settings reading.

Verification covers frontend tests/build, Rust fmt/test/clippy, regression and
mutation probes, and the headless dev mock. Visible checks cover default On,
balance, persistent Off, zero pause, replenishment and unavailable balance at
1280px and 900px. Existing Settings does not fit 390px; that unrelated layout was
left unchanged. The mock accepts `?credits=0` and `?credits-unavailable=1` and stores
its preference separately from production data.
