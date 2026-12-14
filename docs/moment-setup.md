# Moment setup

Opening Memory for an enabled project reconciles Yoke's bundled
`src/memory/momentCatalog.json` with that person's Sparkle organization, before
sending new chat lines. It uses the same device key and account data folder as
Memory. Every enabled entry is selected; Yoke never silently chooses a smaller
catalog.

Missing definitions are created as drafts, then promoted. Changed definitions
are updated and promoted explicitly. Existing disabled moments stay disabled.
Other names and personal colors stay as they are. Setup never deletes a moment.
A failed pass stops. A verified failure waits up to five minutes before retrying
unchanged state; a changed key, catalog or organization state invalidates that
wait. **Retry setup** tries immediately. Other projects show cached results
while setup is running, rather than queueing their ordinary reads behind it.

Memory's **Moment setup and history** offers a preview, the recorded changes,
Undo, and explicit Resume after Undo. Preview lists proposed changes without
mutating Sparkle or creating a setup history. Changes are checkpointed in
`moment-setup.json` in the account's local data folder on this device. History and Undo are local to this device, not shared across an organization. That file contains the
requesting person's name, time, and definitions before and after each change;
it contains no API key.

Undo restores earlier definitions and their previous live version. A new
moment is disabled rather than deleted; Sparkle cannot restore a never-live
moment to its original draft state, so Undo disables it too. Newer personal
edits are left alone and reported. Undo pauses automatic setup, including after
restarting Yoke. Resume permits future reconciliation, while preserving disabled
choices. An interrupted request whose outcome cannot be verified is left alone
until a later setup pass can reconcile it.

Unavailable kinds are named in Memory even when other kinds work. A fresh list
of live definitions determines the custom kinds used for a new conversation;
when that set changes, a subsequent read collects the old conversation's pending
results and opens another for new lines. Previously sent lines are not resent.

The Sparkle source inspected for this implementation limits an organization to
25 live custom moments (`go/internal/moments/custom/custom.go:32` and
`go/internal/services/custommoment/manager.go:617`). The bundled catalog has
101 enabled definitions. Yoke reports an activation failure and the actual
unavailable names if that service limit is reached. It does not disable the
person's moments to make room or claim the entire catalog is live.

For development, `yoke-moments preview|apply|undo|resume HISTORY_FOLDER ACTOR`
uses this same implementation. Supply the API key only on standard input;
never put it in an argument or shell history. The executable requires the
`dev-tools` feature and does not open an app window. Its JSON report names
changes and unavailable moments, without printing the key. The global stop
prevents its network work just as it prevents in-app setup.

If setup cannot be verified during an ordinary read, Memory keeps showing its
cached timeline and says no new chat was sent. Explicit actions still report
failure, and rejected credentials stop all further API calls in that request.
