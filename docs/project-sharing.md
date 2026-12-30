# Project sharing

The first person signing in receives a Clerk organization with the creator role (org:admin). Clerk automatic first-organization creation must be enabled. The hosted page also prepares an organization for an existing signed-in user who has no memberships, activates it, and only then resumes OAuth consent. It reuses an existing active organization or membership instead of creating another.

OAuth fixes organization grants at consent time. Refreshing an earlier token cannot add org_id. A saved session without an organization continues authorization using the existing browser session; it never creates an org-less room or tells the person to ask an owner. The relay verifies the owner's current Clerk organization membership. New project rooms explicitly use project-scoped admission: a valid single-use link plus a verified Clerk profile grants only a room membership. It never grants Clerk organization membership. Removing an invited person revokes their room access, including sockets. Clerk profiles use the existing five-minute membership cache. Invited people whose accounts are banned, locked or deleted lose access once it expires; an identity-provider outage fails closed for stale profiles. Older rooms without the `guest_scope` marker retain their original organization membership rules. Phone control rooms retain their existing same-owner rules.

Invite people continues directly into the Share dialog after authorization. Pick a role (Admin, Team lead, Collaborator or Viewer) and how long the link lasts; Create secret link makes it and copies it. A role has one live link, so creating another copies the one it has and says so. Invite history, open until the host folds it, lists each link with who made it and who joined through it, a copy button, a way to change how long it lasts, and a trash button that revokes that link alone. Anyone who opens a link joins the project with that role at once, and it keeps working until it runs out or the host revokes it. A removed person can't come back through a link they already hold. Invite by email sends a single-use link, and whoever opens it waits for Admit. Yoke's relay emails it when it is set up to ([relay/README.md](../relay/README.md), `RESEND_API_KEY`); otherwise, or when that fails, Yoke turns that invite's link off, says it couldn't be emailed, and offers Copy invite link, which makes a new single-use link for the host to send. The dialog shows Emailed to and the address under the address box, and lists each invite under People as Emailed, Link copied or Link made (when the clipboard refused it), until Yoke quits, with a button that withdraws it so its link lets nobody in. Withdrawing one doesn't remove whoever already used it, and the dialog says so then. The People list shows everyone with their role and a Remove button. Existing rooms are reused and unreadable sharing state fails safely. Stop sharing a project in Settings › Shared projects › Stop sharing. The sidebar shows the signed-in name and welcome message.

New invite links include the project and offered role in the address, as in `/join/arcanist/editor/<room>` for a Collaborator invite. The join server receives that path. The invite secret stays in the fragment after `#`. The fragment names a relay only when it differs from the link's host. The relay grants the role stored for the invite secret, and existing links still open.

## Shared-page comments: relay foundation

The relay offers a separate comment inbox for shared pages. Page controls and the Mac's intake are not connected yet. Comments are off by default and only the project's creator can open them for a page. A signed-in Viewer can comment on a page they may read, and a signed-in person outside the project can comment on a page shared with anyone. This does not grant project membership or let a Viewer send a chat reply. Authors see only their own comments; blocking an author stops new submissions but preserves their own deletion control, as do closing comments and removing membership.

The API uses `POST /api/rooms/<room>/shares/<share>/comments` with `{id,sealed}`. `GET` on that path returns only the caller's kept or taken comments, and `DELETE .../comments/<id>` removes only their own. The creator uses `PUT .../comments/open` with `{open}`, `GET .../comments/blocked`, and `PUT` or `DELETE .../comments/blocked/<account>`. A shared-page read advertises `comments: true` only while open. The creator polls `GET /api/rooms/<room>/comments`, saves the returned sealed comments, then confirms with `POST .../comments/taken` and `{ids,deleted}`. Polling returns up to 200 comments and 200 deletion tombstones per batch; confirming a batch exposes the next. A late confirmation never swallows a deletion made after the read.

Ciphertext and names expire after 30 days or leave sooner on confirmation or author deletion. Account deletion also erases account ids and times. Deleting a link clears its comment records and switches, but cannot delete a copy already saved by a host. Comment ids stay reserved room-wide. Per person and page, the relay permits 10 new comments per rolling hour and 30 per rolling day, counting those deleted or taken; up to 1,000 sealed comments may await collection on one page. These comments never become agent input automatically. Named audiences, the page's comment form and the host's local collection are separate later steps.

## Project details

When a project is shared, Yoke sends the people invited to it, and its agents' tickets, the project's ID, the GitHub repositories listed for it and which storage it uses ([project storage](project-storage.md)). The repository list is empty unless one was saved in an earlier version, so sharing a folder never publishes its Git remotes. JSONL stays on the host Mac even when chat is also archived.

Share the project through **Invite people**. Opening the same checkout separately creates a separate Yoke project. The host finds the project's ID under **Project details** in its chat, with a button to copy it. The ID identifies the host's project and scopes storage; a matching name or GitHub repository alone doesn't confirm two people are in the same project.

The host’s Yoke includes project details in new agent tickets. Guests send work to that same swarm.

Yoke has no control for the repository list. One saved in an earlier version stays in the host's `projects.json` and is still sent. A shared project publishes the latest record at the next room sync. The relay keeps one encrypted record per room until replaced or the room is deleted. Admitted members, including Viewers, can receive it when the host is offline. A disconnected app can show a saved copy. Removing a member stops future access but cannot recall copies they already received.

An older host or relay may provide no registry. Update the relay and host, then reconnect. Local projects still have a registry on the host. Yoke has no public directory of projects.

## Hosting and joining on one Mac

A Mac that hosts projects can also join projects others share with it, and so can one that hosts nothing. Opening an invite link there opens Add a project with the link filled in, and the joined project then shows in the sidebar next to the Mac's own, marked Shared by its host. It can be in several shared projects at once. Each has its own connection, key, role, unsent messages and saved file (one in `guest.json`, which a later join takes once it is free, and each other one in `guest-rooms/`), so leaving one, or being removed from it, changes nothing in the others. The sidebar lists them in the order they were first joined. A saved file that can't be opened stays as it is, is never written over by a new join, and is tried again at each launch. If its project is joined again meanwhile, it moves to `guest-unopened/`, which nothing opens, and leaving the project deletes it there too. A new invite to a project it is already in asks the person to leave that one first, unless the project no longer lets them in. An earlier version of Yoke opens only the project in `guest.json`; the others stay on disk for the next update. In the browser, a tab still has one shared project open at a time.

Host and guest are roles in a project, not of the app. In a joined project a hosting Mac does exactly what any guest's Mac does: what is written there goes to the host's agents, Speak's Auto-send starts off and is kept apart from the Mac's own, and everything that runs a tool is refused. Its own projects keep their agents, tools and background work, also after a restart and after leaving. Window code asks `isGuestIn(project)` (`src/role.ts`), and the core asks `Guest::mode_in(project)` (`src-tauri/src/guest.rs`); `state.role` and `Guest::mode` say only whether this Mac hosts at all. The core refuses a host-only command that names any joined project anywhere in its arguments, and a call that names no project is never taken to mean one of several.

## Hosted email-code page

The relay serves /sign-in and /sign-up using a public Clerk publishable key. Unknown emails start signup automatically only for Clerk form_identifier_not_found; other failures never create an account. Clerk verifies codes, completes required names, activates the session and organization, then returns to the pinned desktop authorization URL. Existing browser sessions show Continue as the signed-in person and Use a different account; no repeat signup is required. Multiple memberships without an active organization are chosen in OAuth consent, never by list ordering. Development redirects use Clerk redirectWithAuth so the authorization server receives session context.

Configure matching CLERK_PUBLISHABLE_KEY, CLERK_ISSUER and CLERK_AUDIENCE; set Clerk sign-in/up paths to the hosted page and route /auth-logo.svg. Production instance/domain activation remains separate. No DNS targets should be inferred from a development hostname. External browser S256 PKCE remains because the enabled Google provider rejects embedded browsers.

A live verification must check the actual OAuth access token org_id, signature and kid against the configured issuer JWKS. Discovery advertising org_id is not evidence that a token carries it. Do not store or print tokens in evidence.

## Rehearsing an invited person on one Mac

People run these steps; agents never launch the app. The host and the invited person need two Yoke sign-ins (two email addresses): the relay refuses to let a project's host join it through an invite, and Yoke says "This is your own project: open it from your projects instead."

The simplest route is a second macOS user. It has its own Keychain, browser, data folder and `yoke://` link handling, and runs the same installed Yoke.app. The clipboard doesn't cross users, and an invite link works for whoever opens it first (a secret link carries the room key too), so send it privately to the second user's email and open it there, never through a shared folder. In the second user, choose Join with a link. To rehearse someone who already hosts, choose Host on this Mac there first and open the link afterwards.

The other route is a dev build beside the installed app, in the same user (see [README.md](../README.md), "A dev build …"):

- A dev build keeps its own folder (`is.yoke.app.dev`) and its own Keychain sign-in. `YOKE_DATA_DIR` alone on the installed app moves only the folder: that copy still shares the host's Keychain sign-in, so it signs in as the host, and signing out in one signs out the other.
- A dev build has no Clerk settings built in by default, so it can't sign in or join until `YOKE_CLERK_ISSUER` and `YOKE_CLERK_CLIENT_ID` are set when it starts (or written to `clerk.json`, as the README says).
- Paste the original invite link into the dev build's Join with a link field. Don't click it in the browser: `yoke://` links open the installed app, which is signed in as the host and can't join its own project.
- The browser still holds the host's Clerk session. On the sign-in page pick Use a different account, or sign in from a Private window.
- Each instance has its own Stop and its own `stopped.json`: the invited person's Stop halts only their own connection. Press ⌘. in the window you mean, since the two compete for ⌃⌥⌘.

### Without the app

`two_macs_that_host_join_each_others_projects_through_a_live_relay` (`src-tauri/src/guest.rs`, ignored by default) runs two people as two processes, each with a fresh home folder, data folder and sign-in, through a relay you start. Each hosts a project and joins the other's with the app's own code, and a stand-in swarm answers. It opens no window, so agents can run it. The comment above it has the commands.

Not yet seen working: signing in as the invited person live in this setup, which instance gets the Stop key, and whether one instance's Stop leaves the other running.

The decisions that code and tests cite as `(D9)` and the like are in [multiplayer-decisions.md](multiplayer-decisions.md).
