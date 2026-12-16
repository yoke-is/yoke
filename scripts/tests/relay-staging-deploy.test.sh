#!/bin/bash
# Test .github/workflows/relay-staging.yml: it deploys only the staging Worker, only from main,
# never on a pull request (whose code would run with the token), and skips cleanly with a notice
# while the relay-staging environment has no token.
set -uo pipefail
cd "$(dirname "$0")/../.."
wf=.github/workflows/relay-staging.yml
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

# The file without comments, so a comment naming production can't pass or fail a check.
code=$(sed -e 's/^[[:space:]]*#.*$//' -e 's/[[:space:]]#.*$//' "$wf")

grep -q '^  push:$' <<<"$code" && ok "runs on push" || bad "no push trigger"
grep -q 'branches: \[main\]' <<<"$code" && ok "push is main only" || bad "push isn't limited to main"
grep -q -- '- relay/\*\*' <<<"$code" && ok "runs for relay/ changes" || bad "no relay/** paths filter"
grep -qF -- '- src/invitePath.ts' <<<"$code" && ok "runs for shared invite path changes" || bad "no shared invite path filter"
grep -Eq 'pull_request|workflow_run' <<<"$code" && bad "a PR or workflow_run trigger would run branch code with the token" || ok "no PR triggers"
grep -q "if: github.ref == 'refs/heads/main'" <<<"$code" && ok "the job runs only on main" || bad "the job isn't limited to main"
grep -q 'environment: relay-staging' <<<"$code" && ok "uses the relay-staging environment" || bad "no relay-staging environment"
grep -qi 'production' <<<"$code" && bad "the workflow mentions production outside comments" || ok "never names production"
deploys=$(grep -E 'wrangler|npm run deploy' <<<"$code")
[ "$deploys" = "        run: npm run deploy:staging" ] && ok "deploys only with deploy:staging" || bad "unexpected deploy commands: $deploys"
script=$(node -p 'require("./relay/package.json").scripts["deploy:staging"]')
[ "$script" = 'wrangler deploy --env=""' ] && ok "deploy:staging is the top-level (staging) Worker" || bad "deploy:staging is now: $script"

# Run the token check step as Actions would, with and without the secret.
check=$(awk '
  /- id: token/ { step = 1; next }
  step && /^        run: \|/ { body = 1; next }
  body && /^          / { sub(/^          /, ""); print; next }
  body { exit }
' "$wf")
[ -n "$check" ] || { echo "FAIL can't read the token step"; exit 1; }
run_check() { # token value; prints the step's output, then its GITHUB_OUTPUT
  local out
  out=$(mktemp)
  CLOUDFLARE_API_TOKEN="$1" GITHUB_OUTPUT="$out" bash -euo pipefail -c "$check"
  cat "$out"
  rm -f "$out"
}
missing=$(run_check "")
grep -qx 'ready=false' <<<"$missing" && ok "no token: deploy skipped" || bad "no token didn't skip: $missing"
grep -q '^::notice title=Relay staging not deployed::' <<<"$missing" && ok "no token: says so in a notice" || bad "no token gave no notice"
present=$(run_check "token-value")
grep -qx 'ready=true' <<<"$present" && ok "token set: deploys" || bad "token set didn't deploy: $present"
grep -q 'token-value' <<<"$present" && bad "the step printed the token" || ok "the token isn't printed"
# Only the check and the deploy step get the token: not the job, so not npm ci's install scripts.
grep -q '^    env:$' <<<"$code" && bad "the job passes env to every step" || ok "no job-wide env"
# Each step as one line, so a step's env can be checked wherever it sits in the step.
flat=$(sed -n '/^    steps:$/,$p' <<<"$code" | awk '/^      - /{ if (s) print s; s = "" } { s = s " " $0 } END { print s }')
grep 'run: npm ci' <<<"$flat" | grep -q 'secrets\.' && bad "npm ci gets a secret" || ok "npm ci gets no secret"
grep 'id: token' <<<"$flat" | grep -q 'secrets.CLOUDFLARE_API_TOKEN' && ok "the check gets the token" || bad "the check has no token to check"
grep 'run: npm run deploy:staging' <<<"$flat" | grep -q 'secrets.CLOUDFLARE_API_TOKEN' && ok "the deploy gets the token" || bad "the deploy has no token"
others=$(grep 'secrets\.' <<<"$flat" | grep -v 'id: token' | grep -vc 'run: npm run deploy:staging')
[ "$others" -eq 0 ] && ok "no other step gets a secret" || bad "$others other steps get a secret"
grep 'uses: actions/checkout' <<<"$flat" | grep -q 'persist-credentials: false' && ok "checkout leaves no token on disk" || bad "checkout persists the GitHub token"
# Every deploy step waits on the check, so none runs without the token.
body=$(sed -n '/^    steps:$/,$p' <<<"$code")
steps=$(grep -c '^      - ' <<<"$body")
gated=$(grep -c "^      - if: steps.token.outputs.ready == 'true'" <<<"$body")
first=$(grep -m1 '^      - ' <<<"$body")
[ "$first" = "      - id: token" ] && ok "the token check runs first" || bad "the first step is: $first"
[ "$gated" -eq $((steps - 1)) ] && ok "every step after the check is gated ($gated)" || bad "$gated of $((steps - 1)) steps after the check are gated"

exit $fail
