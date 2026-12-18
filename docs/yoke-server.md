# Yoke Server

Yoke Server keeps a project directory available while the project’s Macs are offline. The web app uses the existing Yoke sign-in. Each Clerk issuer has a separate SQLite directory in the relay Worker. The server can read this metadata. Encrypted room messages, one-time room invites and the local Mac registry have separate lifecycles.

## Add or join a project

Sign in to Yoke on the web. Choose **Yoke Server** on the welcome screen or in your account menu.

1. Choose **Add project**. To start with an existing Mac project, use **Project registry → Copy for an agent** on the Mac, then **Import from Yoke for Mac → Use details** in the browser. Only the project ID, environment, GitHub names and sync choice populate the form. Check the first repository is the base. The pasted text stays in the browser.
2. Choose Local (dev), Staging or Prod. List one GitHub repository per line as `owner/repo`. An empty Beads repository follows the base even when it changes. An explicit Beads repository can be separate.
3. Choose GitHub commits or Linear. For Linear, add a team or project link. For chat, enter the project's HTTPS Plow server address. Leave it blank until you have one. Save the project. Owners can edit, undo a saved edit, or remove the directory entry.
4. Under **People**, invite the person's primary Yoke email. They see **Invited** in their directory and can accept or decline. After acceptance both sides see **Accepted**. The owner can revoke a pending invitation or remove a member. Members can leave. Invites appear in the app only.

This version records the plan and opens service links. Each computer keeps its checkouts, Beads database, credentials and sync processes. Linear holds its issues and Plow handles chat at the selected server. Saving a link does not move conversations, enable a Mac sync job, grant provider access or join an encrypted room. Server changes do not overwrite Mac settings.

## API

Use the existing Yoke OAuth access token as a Bearer token. The server checks the account and verified primary email with Clerk. Project IDs and membership IDs are server-generated. No route takes a caller identity from the request body. Send JSON with a maximum size of 16 KiB. All paths below are relative to `/api/projects`.

| Method | Path | Result |
| --- | --- | --- |
| GET | root | Current user and their invited and accepted links. Pending links include project name, environment, owner email and membership ID. |
| POST | root | Create a project and accepted owner membership. Only name and base repository are required. |
| GET | `/{id}` | Accepted members receive the plan, revision, effective Beads repository and available console addresses. Only the owner receives the list of invitees. |
| PUT | `/{id}` | Owner replaces the plan with its current `revision`. A stale edit returns 409. |
| DELETE | `/{id}` | Owner removes the project, all membership links and console addresses. |
| POST | `/{id}/members` | Owner invites with `{"email":"sam@example.org","console_access":"none"}`. Access defaults to `none`. |
| POST | `/{id}/accept/{membership}` | Accept a pending invitation for the verified address, binding it to the account even if its email later changes. Send an empty body. |
| DELETE | `/{id}/members/{membership}` | Revoke, remove, decline or leave. An owner cannot leave their own project. |
| PUT | `/{id}/consoles/{agent}` | Owner publishes or renews a 90-second endpoint listing with `{"origin":"wss://worker.example.org"}`. |
| DELETE | `/{id}/consoles/{agent}` | Owner withdraws a listing. |

A complete plan for a Linear project looks like this.

```json
{
  "name": "Atlas",
  "environment": "staging",
  "local_id": "atlas-1",
  "base_repo": "atlas/core",
  "additional_repos": ["atlas/ios"],
  "beads_repo": null,
  "sync": "linear",
  "linear_url": "https://linear.app/atlas/project/atlas-123/overview",
  "plow_server": "https://chat.example.org"
}
```

For GitHub commits set `sync` to `github` and `linear_url` to null. The environment defaults to `local` and also accepts `staging` and `prod`. A Mac ID can be linked once per owner. This version allows 64 project repositories including the base, 100 projects per owner, 100 people per project including pending invitations and 64 current agent listings per project.

## Console discovery

A worker using the owner's authorization can publish its WSS origin under an agent ID and renew before expiry. Yoke Server derives the worker paths `/{id}/consoles/{agent}/view` and `/{id}/consoles/{agent}/type`. The owner sees both. An accepted member gets no addresses by default, just the view address for `view`, or both for `type`. The web directory displays the addresses and expiry. Reads omit expired listings and an alarm removes them.

Addresses are public identifiers to anyone who knows the route pattern. They confer no authority. The worker must independently authenticate each client, check membership and the requested permission, and close revoked sessions. Never send a Yoke bearer token to a worker origin learned from the directory. The server has no stream or terminal endpoint. The worker and client still need a direct authenticated transport for live viewing and typing.

Account deletion removes owned directory projects, that account's memberships and pending invitations for its current verified primary email. A one-way account identifier remains to block in-flight requests from recreating a deleted account.

## Local verification

Run `npm run build:web` in the repository root. In `relay/`, run `npm run typecheck`, `npm test -- test/projects.test.ts` and `npm run check:bundle`. Tests use local Worker storage, generated signing keys and synthetic Clerk profiles. The browser tests are in `src/web/projectDirectory.test.ts`. Deployment requires the relay's `v5-projects` migration and matching web build. No Mac registry is uploaded during deployment.
