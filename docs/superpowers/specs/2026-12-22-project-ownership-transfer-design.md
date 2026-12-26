# Transfer project ownership

## Decision

The current Owner offers ownership to one admitted member. That member accepts while
signed in as themselves. Acceptance changes the single Owner atomically; making an
offer changes no permissions. An Admin cannot offer or accept for someone else.

Stored and wire role names stay unchanged. The room's `meta("owner")` is the single
Owner identity. The member role `owner` means Admin and never grants ownership.

Transfer requires a completed move to the project server (`tasks_on_server`), both
when offered and when accepted. A project still on a Mac offers the existing move
flow first, with: “Move this project to its server before transferring ownership.”
An incomplete or failed move is insufficient.

## What moves

The server remains the authority for tasks, memories, channels and project chat. Its
room identity and history stay the same. Local folders, repositories, Library files,
agent sessions, signed-in provider accounts and device credentials stay with their
existing owners. Transferring a project grants no control of another person's Mac
or agents. Existing per-member agent request authorization remains in force.

The old Owner remains an admitted Admin. The new Owner obtains Owner-only project
administration and access to all project channels. Historical copies already read
by the old Owner cannot be recalled. No payment account or personal credit balance
is transferred; acceptance must not silently change who pays for an existing service.
If a service currently binds payment authorization to the room Owner implicitly,
that coupling must be settled before enabling transfer, rather than charging a new
person as a side effect.

Warning before offering: “You will give ownership of this project to [person] when
they accept. You will remain an Admin and lose Owner-only controls. Files and agents
on your devices stay yours. They will be able to read every project channel.”
The recipient sees the same limits before “Accept ownership”. Neither screen claims
that acceptance succeeded until the server confirms it.

## One authoritative transition

Keep one durable offer per room, bound to its current Owner identity and an ownership
revision. Store the offer id, current Owner, recipient member id, revision, creation
time and expiry (24 hours). A replacement offer invalidates its predecessor. The
Owner can cancel; the recipient can decline; expiry changes no permissions.

Every request uses the existing verified desktop or browser session authentication.
An offer id identifies an operation; possession grants no authority. Use member ids,
never an email address or a client-supplied role, to select the recipient.

Acceptance rechecks, after all asynchronous authentication/profile work and within
the room's synchronous storage transaction: the offer is current and unexpired,
the authenticated caller is its recipient, both accounts remain eligible, the
recipient is still admitted, the recorded Owner/revision still match, and the server
move is complete. It then changes the Owner, ensures both membership rows have the
intended Admin access, consumes the offer, increments the revision and appends the
ownership event in one transaction. Never interleave an await inside this transition.

Retries of the same successful acceptance return the same result to its participants;
they cannot accept a later offer or transfer ownership back. Stale offers fail without
changing either role. An unreachable server is “Couldn't confirm”; refresh the state
instead of starting another offer or reversing a potentially completed transfer.

## Existing authority must follow the transition

Updating the Owner field alone is insufficient:

- Recreate/invalidate the cached `ProjectLog`, whose constructor captures the Owner.
  Re-evaluate channel access and Owner-only actions using the new identity immediately.
- Close existing room and log sockets at the boundary. Reconnects derive privileges
  from authoritative current membership; an old socket attachment saying `host` or
  `remote` never retains Owner powers. In-flight requests recheck ownership after awaits.
- Reuse existing secure device/key provisioning for the new Owner's supported devices.
  Preserve existing signature verification and trust checks. Never copy the old
  person's private device credentials. Do not enable transfer until the new Owner can
  administer the room through the supported protocol and the old Owner cannot.
- Refresh desktop local Owner/guest state from the authoritative identity. An old app
  reconnecting with saved host state must be refused as Owner and recover as Admin;
  until refreshed it must not overwrite authoritative server data or gain remote-device
  access. New clients interpret missing transfer capability as unsupported.
- Directory listings are indexes, not authority. Make the room discoverable for both
  participants before committing; repair any remaining index updates durably afterward.
  Stale creator-directory entries must not let old-account deletion erase the project.
  Audit deletion, export, room listing, deployment and account-erasure paths explicitly.

Do not announce completion or enable acceptance while any of these conditions is
unimplemented. Capability detection must represent the complete supported flow.

## API contract

Proposed additions under `/api/projects/{project}/ownership` use the existing API's
authentication and no-store responses. Unknown clients need no role-value migration.

`GET` returns the current Owner and revision; a pending offer is visible only to its
participants. Example participant response (all fields shown):

```json
{"owner":"member-a","revision":3,"offer":{"id":"offer-1","from":"member-a","to":"member-b","revision":3,"createdAt":1800000000000,"expiresAt":1800086400000}}
```

`POST` with `{"to":"member-b","revision":3}` offers ownership, returning that state.
`POST /{offer}/accept` with `{"revision":3}` returns
`{"owner":"member-b","revision":4,"offer":null}` after the committed transition.
`DELETE /{offer}` cancels or declines without changing ownership. Nonparticipants
cannot read an offer or clear it. Invalid identity is 401, forbidden action 403,
stale state or a project not moved 409, and malformed input 400. Errors use the
existing `{ "error": "code" }` shape; UI maps codes to actionable text.

## Validation and delivery

Implement the complete relay, desktop and browser flow together after this design
lands. Align user-visible role terms with the Owner/Admin rename; retain wire values.
No dormant offer or half-working acceptance endpoint ships separately.

Adversarial tests exercise the real desktop and browser credential paths: Admin,
Collaborator, Viewer, outsider, wrong recipient, forged identity, revoked member,
deleted account, expired/replaced/cancelled offer, two accepts, replay after another
transfer, restart, interrupted response, and failed/incomplete server move. Assert
that rejected attempts leave the authoritative Owner and permissions unchanged.

Integration tests hold old Owner sockets open across acceptance and attempt each
Owner-only action through them and through stale desktop state. Prime `ProjectLog`
before acceptance to expose cached authority. Test account deletion and discovery
with stale directory indexes. New Owner administration must work without access to
the old Owner's devices; old Owner retains only Admin rights. Existing member roles,
invites and project history remain valid.

Use two test accounts for a complete offer/accept exchange, including an offline old
Owner after the offer, and prove a non-Owner offer is refused by the server. Mock UI
checks show the warning, pending offer, decline/cancel, expiry and unconfirmed result.
Run relevant relay, Rust and frontend suites and require an adversarial review before
queueing. Production acceptance is never exercised on a person's real project as a test.
