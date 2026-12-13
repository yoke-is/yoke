# Project sharing

The explicit Invite people action prepares sharing immediately; Close room in the same dialog reverses it. A person can share a local project after signing in, even when their Clerk account has no organization. The app requests a project-scoped room. The relay verifies the access token and fetches the current Clerk user profile; that verified person becomes the room owner. No project files or project name are sent during room creation. Public email sign-up is intentional. New project room creation is limited both by client IP and verified Clerk user: ten requests per sixty seconds per key per location, best effort. Rotating IP addresses does not bypass the user limit. There is no lifetime per-account room quota.

The project room records its owner and invited people. An invitation remains single-use and expires after seven days. Redeeming it requires a valid access token and an active Clerk profile; the room atomically consumes the invitation before adding the person. The owner still admits them before they can send shared work. Removing someone removes their room membership and closes their sockets. Clerk profile validity is cached for the same membership TTL as legacy organization rooms; banned or locked accounts, including the owner, are denied when that cache expires. The owner does not bypass the identity check. No Clerk organization membership is created or granted by an invitation.

Existing organization-backed rooms retain their organization membership checks. Control rooms for phones also retain their organization and same-owner checks. They cannot request the new project scope. An existing room cannot change scope through its public routes.

The `scope` value is recorded in room metadata. An older room with no scope marker is organization-backed. The `org` field remains populated for those rooms, and is empty for a new project-scoped room. Both formats continue to use the Clerk identity protocol and sealed room frames.

Clerk account creation, production domains and page branding are configured independently. The desktop sign-in continues to use an external browser with S256 PKCE; credentials and verification codes are never entered into Yoke's webview.

## Hosted email-code page

The relay serves `/sign-in` and `/sign-up` using a public Clerk publishable key. It starts an email-code sign-in; only `form_identifier_not_found` starts sign-up automatically. Other provider failures never create another account. Codes are verified by Clerk, and a session is activated only after Clerk reports completion. Required first/last names can be completed after email verification.

A native request resumes only `/oauth/authorize` on the configured issuer for the configured desktop client and the authorization-code grant. Unknown or unrelated redirect destinations are refused. The page has a no-store policy, a per-response script nonce, no referrer, and cannot be framed. It never receives the Clerk backend secret.

Before activating this page, configure the public `CLERK_PUBLISHABLE_KEY`, the matching `CLERK_ISSUER` and `CLERK_AUDIENCE`, and the existing backend secret. Set Clerk's sign-in and sign-up paths to the hosted page and route those paths and `/auth-logo.svg` to this Worker. Use the generated Clerk production DNS records; do not infer record targets from the development hostname. Keep the development instance available until production OAuth, PKCE, issuer/audience, JWT signature and email-code flows are verified. `dev/sign-up.html` is only a visual preview and performs no real authentication.
