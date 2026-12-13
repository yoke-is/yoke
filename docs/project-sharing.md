# Project sharing

The first person signing in receives a Clerk organization with the creator role (org:admin). Clerk automatic first-organization creation must be enabled. The hosted page also prepares an organization for an existing signed-in user who has no memberships, activates it, and only then resumes OAuth consent. It reuses an existing active organization or membership instead of creating another.

OAuth fixes organization grants at consent time. Refreshing an earlier token cannot add org_id. A saved session without an organization continues authorization using the existing browser session; it never creates an org-less room or tells the person to ask an owner. The relay verifies the owner's current Clerk organization membership. New project rooms explicitly use project-scoped guest admission: a valid single-use link plus a verified Clerk profile grants only a room membership. It never grants Clerk organization membership. Guest removal revokes room access, including sockets. Clerk profiles use the existing five-minute membership cache. Banned, locked or deleted guests lose access once it expires; an identity-provider outage fails closed for stale profiles. Older rooms without the guest-scope marker retain their original organization membership rules. Phone control rooms retain their existing same-owner rules.

Invite people continues directly into the project invite controls after authorization. Existing rooms are reused, unreadable sharing state fails safely, and Close room is available in those controls. The sidebar shows the signed-in name and welcome message.

## Hosted email-code page

The relay serves /sign-in and /sign-up using a public Clerk publishable key. Unknown emails start signup automatically only for Clerk form_identifier_not_found; other failures never create an account. Clerk verifies codes, completes required names, activates the session and organization, then returns to the pinned desktop authorization URL. Existing browser sessions show Continue as the signed-in person and Use a different account; no repeat signup is required. Multiple memberships without an active organization are chosen in OAuth consent, never by list ordering. Development redirects use Clerk redirectWithAuth so the authorization server receives session context.

Configure matching CLERK_PUBLISHABLE_KEY, CLERK_ISSUER and CLERK_AUDIENCE; set Clerk sign-in/up paths to the hosted page and route /auth-logo.svg. Production instance/domain activation remains separate. No DNS targets should be inferred from a development hostname. External browser S256 PKCE remains because the enabled Google provider rejects embedded browsers.

A live verification must check the actual OAuth access token org_id, signature and kid against the configured issuer JWKS. Discovery advertising org_id is not evidence that a token carries it. Do not store or print tokens in evidence.
