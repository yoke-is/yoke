#!/bin/bash
# Test .github/workflows/relay-staging.yml: it deploys only the staging Worker, only from main,
# never on a pull request (whose code would run with the token), and skips cleanly with a notice
# while the relay-staging environment has no token.
# Also: relay/package.json's check:production-access, run before asking to deploy production, only reads.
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

# Every file outside relay/ that the relay is built from (its sources' imports, followed through
# the files they reach, and the app's Rust files the redactor compiles) is in the push paths, so a
# change to only that file still deploys staging.
paths=$(awk '/^    paths:$/ { on = 1; next } on && /^[[:space:]]*$/ { next } on && /^      - / { sub(/^      - /, ""); gsub(/^["\047]|["\047]$/, ""); print; next } on { exit }' <<<"$code")
outside=$(node -e '
  const fs = require("fs"), path = require("path");
  const seen = new Set(), out = new Set();
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const resolve = (from, spec) => {
    const base = path.normalize(path.join(path.dirname(from), spec));
    for (const f of [base, base + ".ts", base + ".js", path.join(base, "index.ts")])
      if (fs.existsSync(f) && fs.statSync(f).isFile()) return f;
    return base;
  };
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!file.startsWith("relay/")) out.add(file);
    if (!/\.(ts|js|mjs)$/.test(file) || !fs.existsSync(file)) return;
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["\x27](\.[^"\x27]+)["\x27]/g)) visit(resolve(file, m[1]));
  };
  walk("relay/src").filter((f) => /\.(ts|js|mjs)$/.test(f) && !/\.d\.ts$/.test(f)).forEach(visit);
  for (const f of walk("relay/redact-wasm/src").filter((f) => f.endsWith(".rs")))
    for (const m of fs.readFileSync(f, "utf8").matchAll(/#\[path\s*=\s*"([^"]+)"\]/g))
      out.add(path.normalize(path.join(path.dirname(f), m[1])));
  console.log([...out].sort().join("\n"));
')
[ -n "$outside" ] || bad "found no file outside relay/ that the relay builds from"
# Each module the redactor names by #[path] was found, so neither half of the scan can drop out.
modules=$(cat relay/redact-wasm/src/*.rs | grep -c '#\[path')
[ "$modules" -gt 0 ] && [ "$(grep -c '^src-tauri/' <<<"$outside")" -eq "$modules" ] && ok "found each of the redactor's $modules app modules" || bad "found $(grep -c '^src-tauri/' <<<"$outside") of the redactor's $modules #[path] modules"
# A negated path would take a file back out, which the matching below doesn't model.
grep -q '^!' <<<"$paths" && bad "a negated push path; check the files below by hand" || ok "no negated push paths"
covered() { # file; whether one of the push paths matches it
  local p re
  while IFS= read -r p; do
    re=$(printf '%s' "$p" | sed -e 's/[.]/\\./g' -e 's/\*\*/@@/g' -e 's/\*/[^\/]*/g' -e 's/@@/.*/g')
    grep -Eqx "$re" <<<"$1" && return 0
  done <<<"$paths"
  return 1
}
while IFS= read -r f; do
  [ -n "$f" ] || continue
  covered "$f" && ok "runs for $f, which the relay is built from" || bad "the relay is built from $f, but a change to it alone doesn't deploy staging"
done <<<"$outside"
grep -q "if: github.ref == 'refs/heads/main'" <<<"$code" && ok "the job runs only on main" || bad "the job isn't limited to main"
grep -q 'environment: relay-staging' <<<"$code" && ok "uses the relay-staging environment" || bad "no relay-staging environment"
grep -qi 'production' <<<"$code" && bad "the workflow mentions production outside comments" || ok "never names production"
deploys=$(grep -E 'wrangler|npm run deploy' <<<"$code")
[ "$deploys" = "        run: npm run deploy:staging --ignore-scripts" ] && ok "deploys only with deploy:staging" || bad "unexpected deploy commands: $deploys"
script=$(node -p 'require("./relay/package.json").scripts["deploy:staging"]')
[ "$script" = 'node scripts/required-secrets.mjs staging && wrangler deploy --env="" --var BUILD_COMMIT:$(git rev-parse HEAD)$(git diff --quiet HEAD || echo -dirty)' ] && ok "deploy:staging is the top-level (staging) Worker, stamped with its commit, once its required secrets are set" || bad "deploy:staging is now: $script"
grep -q 'WANT: \${{ github.sha }}' <<<"$code" && grep -q "jq -r '.commit" <<<"$code" && ok "after the deploy, staging must name this run's commit" || bad "no check that staging runs this run's commit"
access=$(node -p 'require("./relay/package.json").scripts["check:production-access"]')
expected="CI=1 wrangler deployments list --env production > /dev/null && echo 'Production relay reachable (read access only; deploy rights not checked).'"
[ "$access" = "$expected" ] && ok "check:production-access only reads production, without a login prompt" || bad "check:production-access is now: $access"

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
# The redactor's build runs cargo, and so crates' build scripts: it runs before, without the token.
grep 'run: rustup target add wasm32-unknown-unknown && npm run build:redact' <<<"$flat" | grep -q 'secrets\.' && bad "the redactor's build gets a secret" || ok "the redactor's build gets no secret"
build_at=$(grep -n 'npm run build:redact' <<<"$flat" | cut -d: -f1); deploy_at=$(grep -n 'run: npm run deploy:staging' <<<"$flat" | cut -d: -f1)
[ -n "$build_at" ] && [ -n "$deploy_at" ] && [ "$build_at" -lt "$deploy_at" ] && ok "the redactor is built before the deploy" || bad "no redactor build before the deploy"
node -p 'require("./relay/package.json").scripts["predeploy:staging"]' | grep -qx 'npm run build:redact' && ok "predeploy:staging is only that build, which --ignore-scripts skips" || bad "predeploy:staging changed"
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

probe=$(awk '
  /name: Staging Room storage answers after the deploy/ { step = 1; next }
  step && /^        run: \|/ { body = 1; next }
  body && /^          / { sub(/^          /, ""); print; next }
  body { exit }
' "$wf")
[ -n "$probe" ] || { echo "FAIL can't read the Room storage check"; exit 1; }

stub=$(mktemp -d)
trap 'rm -f "$stub/curl"; rmdir "$stub"' EXIT
cat > "$stub/curl" <<'CURL'
#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) response=$2; shift ;;
    https://*) url=$1 ;;
  esac
  shift
done
[ "$url" = 'https://relay-staging.yoke.is/api/rooms/00000000000000000000000000000000/members' ] || exit 2
printf '%s' "$probe_response" > "$response"
printf '%s' "$probe_status"
CURL
chmod +x "$stub/curl"
run_probe() {
  PATH="$stub:$PATH" probe_status="$1" probe_response="$2" bash -euo pipefail -c "$probe"
}
run_probe 404 '{"error":"no_room"}' && ok "missing synthetic Room proves storage is reachable" || bad "the valid storage result failed"
run_probe 500 '{"error":"storage_refused"}' && bad "storage refusal passed the deploy check" || ok "storage refusal fails the deploy check"
run_probe 404 '{"error":"not_found"}' && bad "an unrelated 404 passed the deploy check" || ok "only a Room-level 404 passes"

exit $fail
