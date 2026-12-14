# Concierge unblock reviews

The Concierge reviews tasks explicitly marked blocked or needing a person. Plain dependency waits do not wake another review. If nothing needs review, no agent ticket is sent.

The current Settings → Autonomy policy controls what the Concierge may decide, including fine-tuned merge and deployment permissions. Reviews do not count as a person's approval. Credentials, sign-ins, physical actions and irreversible commitments still need the person.

After verifying a permitted choice, the Concierge records it on the task and posts:

> Unblocked task-abcd.2: I decided to keep the reversible default.

The post explains the choice and what changed. **Change decision** drafts a correction with a link to that message. It preserves existing draft text; the person edits and sends it. Changing Autonomy controls future reviews.

A dependency that is still open stays a dependency. The Concierge removes an obsolete `needs-you` label only after verifying that no human decision remains. It does not describe a suggestion or unfinished attempt as an unblock.

Reviews check for changed work each minute, with a five-minute minimum between changed-work reviews. Unchanged requests back off from one hour to eight hours. A policy change takes effect on the next check and replaces stale pending review requests.

AI Enabled off prevents new reviews. Stop halts the review loop; Resume starts it again. Pending reply IDs survive a restart, so a missing CLI response does not immediately submit a duplicate review. Queue/completion records go to Yoke's diagnostic log; completed choices remain in task comments and chat. Unconfirmed cancellations get four attempts with increasing delays, plus a final attempt at the two-hour recovery timeout. New reviews wait during that window. After recovery, late replies remain tracked for seven days; hourly checks retry the withdrawal notice until delivery succeeds and collect late completions. A delivered notice is advisory: it does not prove the Concierge stopped. The recovery timeout can therefore overlap an unresponsive older review. An unconfirmed cancellation is logged as unconfirmed, not as success.

This feature is the explicitly requested exception to the older viewer-only/no-nudging description in `AGENTS.md`: it tickets the existing Concierge under the configured policy. It does not create, start or revive agents or kitchens, and it does not call model APIs itself.
