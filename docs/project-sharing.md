# Project sharing

The first person signing in receives a Clerk organization with the creator role (org:admin). Clerk automatic first-organization creation must be enabled. The hosted page also prepares an organization for an existing signed-in user who has no memberships, activates it, and only then resumes OAuth consent. It reuses an existing active organization or membership instead of creating another.

OAuth fixes organization grants at consent time. Refreshing an earlier token cannot add org_id. A saved session without an organization continues authorization using the existing browser session; it never creates an org-less room or tells the person to ask an owner. The relay verifies the owner's current Clerk organization membership. New project rooms explicitly use project-scoped admission: a valid single-use link plus a verified Clerk profile grants only a room membership. It never grants Clerk organization membership. Removing an invited person revokes their room access, including sockets. Clerk profiles use the existing five-minute membership cache. Invited people whose accounts are banned, locked or deleted lose access once it expires; an identity-provider outage fails closed for stale profiles. Older rooms without the `guest_scope` marker retain their original organization membership rules. Phone control rooms retain their existing same-owner rules.

Invite people continues directly into the Share dialog after authorization. It offers a secret link per role (Owner, Collaborator, Viewer); Create secret link copies it, and opening a role shows its link with a copy button and Revoke. Anyone who opens a link joins the project with that role at once, and it keeps working until the host revokes it. Each link shows how many people joined through it. A removed person can't come back through a link they already hold. Invite by email sends a single-use link, and whoever opens it waits for Admit. Yoke's relay emails it when it is set up to ([relay/README.md](../relay/README.md), `RESEND_API_KEY`); otherwise, or when that fails, the message opens in the host's own mail app for them to send. The dialog then shows Emailed or Mail opened under the address box and lists each invite under People the same way, until Yoke quits, with a button that withdraws it so its link lets nobody in. Withdrawing one doesn't remove whoever already used it, and the dialog says so then. The People list shows everyone with their role and a Remove button. Existing rooms are reused and unreadable sharing state fails safely. Stop sharing a project in Settings › Shared projects › Stop sharing. The sidebar shows the signed-in name and welcome message.

## Hosted email-code page

The relay serves /sign-in and /sign-up using a public Clerk publishable key. Unknown emails start signup automatically only for Clerk form_identifier_not_found; other failures never create an account. Clerk verifies codes, completes required names, activates the session and organization, then returns to the pinned desktop authorization URL. Existing browser sessions show Continue as the signed-in person and Use a different account; no repeat signup is required. Multiple memberships without an active organization are chosen in OAuth consent, never by list ordering. Development redirects use Clerk redirectWithAuth so the authorization server receives session context.

Configure matching CLERK_PUBLISHABLE_KEY, CLERK_ISSUER and CLERK_AUDIENCE; set Clerk sign-in/up paths to the hosted page and route /auth-logo.svg. Production instance/domain activation remains separate. No DNS targets should be inferred from a development hostname. External browser S256 PKCE remains because the enabled Google provider rejects embedded browsers.

A live verification must check the actual OAuth access token org_id, signature and kid against the configured issuer JWKS. Discovery advertising org_id is not evidence that a token carries it. Do not store or print tokens in evidence.

## Rehearsing an invited person on one Mac

People run these steps; agents never launch the app. The host and the invited person need two Yoke sign-ins (two email addresses): the relay refuses to let a project's host join it through an invite, and Yoke says "This is your own project: open it from your projects instead."

The simplest route is a second macOS user. It has its own Keychain, browser, data folder and `yoke://` link handling, and runs the same installed Yoke.app. The clipboard doesn't cross users, and an invite link works for whoever opens it first (a secret link carries the room key too), so send it privately to the second user's email and open it there, never through a shared folder. In the second user, choose Join with a link, not Host on this Mac.

The other route is a dev build beside the installed app, in the same user (see [README.md](../README.md), "A dev build …"):

- A dev build keeps its own folder (`is.yoke.app.dev`) and its own Keychain sign-in. `YOKE_DATA_DIR` alone on the installed app moves only the folder: that copy still shares the host's Keychain sign-in, so it signs in as the host, and signing out in one signs out the other.
- A dev build has no Clerk settings built in by default, so it can't sign in or join until `YOKE_CLERK_ISSUER` and `YOKE_CLERK_CLIENT_ID` are set when it starts (or written to `clerk.json`, as the README says).
- Paste the original invite link into the dev build's Join with a link field. Don't click it in the browser: `yoke://` links open the installed app, which hosts and turns them away.
- The browser still holds the host's Clerk session. On the sign-in page pick Use a different account, or sign in from a Private window.
- Each instance has its own Stop and its own `stopped.json`: the invited person's Stop halts only their own connection. Use the Stop button in the window you mean, since the two compete for ⌃⌥⌘.

Not yet seen working: signing in as the invited person live in this setup, which instance gets the Stop key, and whether one instance's Stop leaves the other running.
