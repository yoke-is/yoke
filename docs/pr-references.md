# Pull request references

Chat messages, task descriptions and comments show PR references as buttons that open the pull request in the default browser. Code stays literal. Supported forms include `PR #326`, `yoke-site#58`, `owner/repo#58` and GitHub pull-request URLs. Bare `#58` needs PR context; issue numbers remain prose. Filename-looking references and dotted repository names need PR context or a GitHub URL.

The host resolves unqualified numbers against the project's GitHub `origin`. A repository-only reference uses that origin's owner. Explicit owner/repository references and URLs carry their own destination. An unavailable origin is never replaced with a guessed repository.

The shared control is extracted from the task panel's existing PR reference button. Its state comes from `gh pr view --repo OWNER/REPO NUMBER --json state` using the host's existing GitHub CLI login. Only the repository and PR number go to GitHub. For remote projects, only the origin lookup runs on that project's host; the GitHub query uses this Mac's login. Duplicate reads share a one-minute cache, expired entries are pruned, and at most four state lookups run at once. The global stop pauses new state reads.

Open, merged and closed are reported only after a successful read. Missing GitHub CLI/login, inaccessible repositories and failed reads show a muted “state unavailable” hint. The button opens the known destination while the state is pending or unavailable and retries the state after a minute if it is still on screen. Guests can open explicit destinations but cannot query the host's GitHub login. Shorthand without a resolvable project remains unavailable.

`dev/mock.html?prs` provides sent/reply examples, all three mock states, and task comments. Use `?prs=unavailable` to simulate a failed state lookup. The mock records opened destinations in `window.__opened` instead of opening a real browser. Backend origin/state parser tests, component tests, and chat/task integration tests cover resolution and failure behavior. The GitHub CLI's state output is documented at https://cli.github.com/manual/gh_pr_view.
