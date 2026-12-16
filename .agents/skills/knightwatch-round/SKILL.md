---
name: knightwatch-round
description: Use before queueing or merging a yoke PR: wait for KnightWatch's one review, answer each finding on the PR, then land. One round, no loop.
---
# One KnightWatch round before merge

KnightWatch reviews every yoke PR on its own; don't post a trigger. Its review is a PR
comment with numbered findings, and it sets a `knightwatch` status on the commit it reviewed.
The required `knightwatch-gate` check (`scripts/ci/knightwatch-gate.sh`) holds the merge until
this round is done.

1. Wait for the review. Read the status on your head:
   `gh api repos/yoke-is/yoke/commits/SHA/status --jq '.statuses[]|select(.context=="knightwatch")|.state'`
   - `pending`: the review is running (usually 5–10 min). Wait for it; don't queue.
   - `success`: land.
   - `failure`: go to step 2.
   - No status on your head: if KnightWatch reviewed an earlier head of this PR, answer that
     review (step 2). If it never reviewed the PR, land 45 min after you opened it.
2. Answer every finding in one comment. Its first line is `KnightWatch round:`, then one line
   per finding number:
   - `1. Fixed in <sha7>: <what changed>.`
   - `2. Declined: <why: the REVIEW.md or AGENTS.md rule it conflicts with, or why it can't happen>.`
   - `3. Deferred: filed as a follow-up bead.` (no bead ID: PR text is public)
   Every [blocking], [high], [medium] and [open] finding needs one of these lines; the gate counts
   only these three forms. An [open] finding is a question: answer it, and say what you changed.
   A [low] may be `Skipped (low).`
   Simplifications (fewer lines, less code) are applied by default, not declined: they are often
   the most valuable findings.
   A separate review of your own does not answer KnightWatch's findings.
3. Push your fixes, then land as AGENTS.md says. Don't ask for another review: one round is the
   rule. Exception: if a fix rewrote more than about 50 lines or touched sign-in, keys or the
   relay, post `/srosro-update-review` once and repeat steps 1–2 on that review.
4. Never edit or delete KnightWatch's comment, and never reply with a bare "ack".
