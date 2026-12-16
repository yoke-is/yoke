# Knightwatch GitHub App posting

Reviews still run with the person's local Codex and Claude accounts. The pinned CLI always
receives `--no-post`, including when an old queue entry says otherwise. After it exits, a
separate worker can publish its completed review as a GitHub App. The private key and
installation token are never passed to the CLI, its agents, a shell, or `gh`. The person's
GitHub login is unchanged. This follows the pinned CLI's PR-comment behavior; it does not
submit an approving review, arm a merge, or change branch protection.

Without a posting credential, reviews remain local. Operator provisioning is explicit and
limited to the configured repository names. Other repositories remain local. A configured
credential that cannot be read or authenticated fails closed; it never falls back to posting
as the person's GitHub account. The local verdict remains available when posting fails, and
the queue reports failure separately. Its log contains a fixed explanation, not API bodies,
tokens or key material.

## Operator provisioning

Build `yoke-knightwatch-app` with `dev-tools` in a trusted checkout **before** accessing the
key. Have an independent security review of that build. Never run a build tool, a repository
script, or a review agent with the credential. Pipe the secret directly from the authorized
1Password wrapper to the already-built helper; never put it in the helper's environment:

```sh
set -o pipefail
yoke-op read "op://VAULT/ITEM/PRIVATE_KEY_FIELD" | /trusted/path/yoke-knightwatch-app --app-id APP_ID --slug APP_SLUG --repo OWNER/REPO --repo OWNER/OTHER_REPO
```

The helper verifies the App identity and each repository's installation/token scope, then
saves the key and repository configuration as one credential in the Mac Keychain, service
`is.yoke.knightwatch.github-app`, account `posting`. Its access list trusts only the installed Yoke executable to read the credential, not the provisioning helper, arbitrary applications or the security CLI. The default reader is `/Applications/Yoke.app/Contents/MacOS/yoke`; use `--yoke-executable PATH` for another installation. Background reads prohibit authorization dialogs and fail closed when the Keychain is unavailable. It prints only a confirmation. The key
is never a command argument, an environment variable in the helper, or a plaintext configuration
file. Standard input is capped at 16 KiB. Verification always makes authenticated metadata/token
requests before saving, but runs no agents and posts no PR comments. If the Keychain item
already exists, provisioning refuses: delete that specific item first, then provision again.
It never updates an existing item's key data or access list. The installation ID is discovered for each repository, so a moved
installation does not require copying another credential into Yoke.

Existing completed heads are not automatically re-reviewed by provisioning. Review now can
request one again; otherwise the next new PR head uses the configured poster. Provision each
Mac that runs reviews separately. To disable posting, remove that specific Keychain item;
reviews then remain local. Global Stop prevents further posting requests and cancels the
review process; an HTTP request already sent cannot be recalled.

## Posting boundary

The App signs a backdated, nine-minute RS256 JWT and requests an installation token restricted
to one repository and Pull requests: write (plus GitHub's Metadata: read).
Unexpected App identities, installation IDs or token scopes stop the operation. HTTP goes
only to `https://api.github.com`, with redirects disabled, bounded response sizes and timeouts.

Only a new, typed, complete verdict for the queued PR and head supplies the CLI’s public `comment.md`; raw aggregator output is never substituted. The pinned CLI records a PR’s base branch name, not its reviewed base SHA, so the adapter can verify the queued base is current at publication but cannot attest which base commit the CLI used. Directory-descriptor
reads reject symlinks, hardlinks and oversized files. The current PR must still be open at the
queued head and base. Comments name the reviewed head and have a head/base marker; an existing
comment from the same App is reused on a retry and updated when a fresh review changes its text; a human's copied marker cannot suppress or redirect a post. Concurrent runners on different Macs may still race to create comments; this is not a cross-Mac exactly-once protocol.
Reviews with advisory pending items remain local and are not posted.
App comments are no more trusted than comments from gh; nothing may gate arming or merging on them.
Posting does not upgrade an incomplete review into approval. As with other outbound text,
secret screening is best effort; review content is still content produced by review agents.

GitHub's [App installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
and [JWT requirements](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)
describe the protocol. Tokens are minted on demand and kept only for that posting operation.
