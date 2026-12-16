# Reply review

Before a host records new ordinary reply or outbox text in Chat, Yoke asks that
project's existing Concierge to review it in a separate automatic ticket. The
review is not a human request and adds no authority. Agent-to-agent and explicitly
addressed Plow handoffs retain their existing routing.

The reviewer receives the current user's Autonomy and risk definitions. It checks
for unnecessary permission requests, routine administration handed to the person,
and needless length. Required approvals, human-only actions and urgent warnings
must remain actionable. The policy is user-specific; Very high is not hardcoded.

Candidates are untrusted JSON data. The reviewer returns JSON with the review id, candidate hash, `allow` and
`reason`; fenced JSON is accepted. A rejected draft can include corrected text
for Yoke to publish without editing the original source. A rejection without a
faithful replacement stays held with its reason visible; an edited source
receives a new review. A review verdict is bound to the exact
project, source, text and policy. Review replies are consumed privately, avoiding
a recursive review of the verdict itself.

Review state is plain JSON in `reply-reviews/` under Yoke's data directory. It is
saved before dispatch because an uncertain ticket result must not enqueue the
same review repeatedly after a restart. Approval is saved before moving the
review response aside. Original sources move to their ordinary shown/sent folders
only after their publication is recorded.

Stop prevents review work. With AI Enabled off or Stop on, existing messages
publish with an Unreviewed notice. An unavailable reviewer or malformed answer
shows a held status, then publishes unreviewed after two minutes. A failure for
one candidate does not block approved neighbors. This is a quality check, not
an authorization or security boundary. `no_reply_review: true`
in config.json is the local escape hatch; it does not authorize any agent work.
There is no new model API, external service or agent provisioning.
