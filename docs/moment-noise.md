# Feedback on found moments

Memory's **Dismiss find** hides a Sparkle find locally. It does not delete the
source chat, a saved memory, or anything in Sparkle. **Dismissed finds** retains
the person and time of each current dismissal and offers **Undo dismissal**, even
after restarting Yoke. The local cache records both dismissal and restoration.

Settings → Memory → **Moment noise** shows unique fires and current dismissals
per moment name across projects with Memory enabled on this Mac. A fire is a
unique Sparkle moment ID in one project, not a poll, stream update, or billing
event. Replayed IDs count once; the first observed kind owns the fire. Existing
cached finds seed the counts on upgrade. Undo removes a dismissal from the rate
without removing its audit entry or its fire.

When more than half a kind's finds are dismissed, Settings suggests considering
switching it off in Sparkle. Yoke never changes enabled defaults or a person's
choices from these counts. Counts describe retained local history, not all
historical activity in a Sparkle organization. Turning Memory off for a project
deletes its cache, including this history and feedback.

Local counts read the latest atomic checkpoint without waiting for a Sparkle
stream. If a stream is writing a project, dismissal returns a busy message and
can be retried. If history cannot be read, Settings names the affected projects,
explicitly excludes their counts and explains how to reset local history by
turning Memory off and on. Readable projects remain visible. No corrupt file is
silently overwritten.
