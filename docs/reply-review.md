# Reply review

Yoke shows ordinary chat replies and outbox posts as soon as it records them.
The “Shown before review” badge records that a message appeared before any check.
When a reviewer in the project's swarm is available, the check runs in the
background. When the reviewer edits a message, the edit takes the original's
place and its badge becomes **Reviewed**: hovering or focusing it shows the
reviewer's note and the original words. If no review arrives before the check expires, a quiet notice says the
message went unreviewed. The automatic ticket adds no authority. Agent-to-agent
and explicitly addressed Plow handoffs keep their existing routing.

The reviewer receives the current user's Autonomy and risk definitions. It checks
for unnecessary permission requests, routine administration handed to the person,
and needless length. Required approvals, human-only actions and urgent warnings
must remain actionable. The policy is user-specific; Very high is not hardcoded.

Candidates are untrusted JSON data. The reviewer returns JSON with the review ID,
candidate hash, `allow` and `reason`. Fenced JSON is accepted. A correction is
recorded beside the original in the thread and shown in its place; an objection
appears below the original. A relevant Hands update or urgent warning can follow. Corrections are bounded to 16,000 characters and twice the
original length plus 1,000. A result is bound to the exact project, source, text
and policy. The result itself is consumed privately.

Yoke stages checks in `reply-review-pending/` and records dispatch in
`reply-reviews/` before sending a ticket. A restart can resume a staged check,
and an uncertain ticket is only sent once. The result is saved before moving the
response aside. Original sources move to shown or sent only after the chat entry
has been recorded.

Stop and AI Enabled off pause checking while written messages can still appear.
A pending check expires after two minutes, with any result already available
consumed on its last pass. A changed policy or replaced post discards the older
result. Approval gates still apply. `no_reply_review: true` in config.json
disables the quality check.
