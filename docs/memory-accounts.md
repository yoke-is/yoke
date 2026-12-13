# Memory accounts and devices

When the relay advertises configured provisioning, signing in to Yoke sets up Memory for that person's projects. The relay provisions
a Sparkle member with its configured monthly allowance (300 minutes by default)
and returns a key for this device. The partner credential is a relay secret; it
never reaches the app. The app keeps the device key in a person-scoped Keychain
item, separate between development and release builds.

Opening Memory sends the latest unsent chat lines to Sparkle. Settings lets each
person turn a project off; this choice survives sign-out, restart and signing in
again. New projects are enabled for an initialized account. A failed setup leaves
Memory pending, with a retry button in Settings, without failing Clerk sign-in.
The global stop defers automatic setup until the person resumes and retries.

If the relay has no partner secret, is an older deployment without the capability
field, or cannot answer the capability check, a person who has never started
managed enrollment keeps the existing manual-key flow even while signed in:
manual key entry, opt-in projects and the legacy cache. No provisioning error is
shown, and no mint request is made. The public capability is checked once per
relay per app launch, with negative results cached too, so redraws and reads do
not retry it in a loop. Restart after configuring the service to discover its
new capability. Existing managed credentials and pending mint recovery never
switch to a different key or cache during an outage.

Normal sign-out retains the key. Signing in again uses it, and the app mints only
when the Keychain entry is missing. A stable device id in the person's settings
makes lost-response retries idempotent within Sparkle's 24-hour window. Only
nonsecret key ids are kept in plain files, so removal can revoke a key even when
its Keychain write failed. Results and preferences are isolated in
`memory-accounts/<user>/`; another person never falls back to a legacy manual key
or that person's cache.

The person menu offers two confirmed actions:

- **Remove this device** revokes this device's known keys, clears its Keychain
  credential and cached Memory, and signs out locally. Other devices keep their
  keys. A later sign-in starts a new device-key lifecycle.
- **Delete account** first requests the Sparkle member's purge, then deletes the
  Clerk identity, sessions and memberships. Sparkle revokes every device key and
  schedules the member's organization for permanent purge. Local projects and
  chats remain. A failed purge leaves Clerk intact so deletion can be retried.
  Pending local cleanup can finish on a later launch without a Clerk token.

These changes do not deploy the relay or create a real partner account. The
partner account's payer and owner must be decided before configuring the secret
and launching provisioning. Both provisioning and deletion fail closed while the
required relay secrets are missing. Provisioning checks Clerk user existence so
an unexpired JWT cannot recreate a deleted person's Sparkle member.
