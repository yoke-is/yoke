set -eu
umask 077
[ "$(uname -s)" = Darwin ] || exit 20
case "$(uname -m)" in arm64) node_arch=arm64; rust_arch=aarch64; bd_arch=arm64 ;; x86_64) node_arch=x64; rust_arch=x86_64; bd_arch=amd64 ;; *) exit 20 ;; esac
[ "$(df -Pk "$HOME" | awk 'END {print $4}')" -ge 6291456 ] || exit 21
for dir in "$root" "$root/bin" "$root/node" "$root/cargo" "$root/rustup" "$root/npm" "$root/bd" "$root/bd/bin"; do
  [ ! -L "$dir" ] || exit 22
done
mkdir -p "$root"
scratch=$(mktemp -d "$root/download.XXXXXX")
printf 'Yoke worker download scratch\n' > "$scratch/.yoke-owned"
child=''
cleanup() { [ -z "$child" ] || kill "$child" 2>/dev/null || :; rm -rf "$scratch"; }
trap cleanup EXIT HUP INT TERM
fetch() { curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location --max-time 180 --retry 2 "$1" -o "$2"; }
cd "$scratch"
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  asset="node-v26.15.0-darwin-$node_arch.tar.gz"
  fetch "https://nodejs.org/dist/v26.15.0/$asset" "$asset"
  fetch 'https://nodejs.org/dist/v26.15.0/SHASUMS256.txt' sums
  grep "  $asset\$" sums > expected
  [ -s expected ] && shasum -a 256 -c expected >/dev/null
  mkdir -p "$root/node"
  tar -xzf "$asset" --strip-components=1 -C "$root/node"
fi
export PATH="$root/node/bin:$PATH"
if ! rustc --version >/dev/null 2>&1; then
  base="https://static.rust-lang.org/rustup/dist/$rust_arch-apple-darwin"
  fetch "$base/rustup-init" rustup-init
  fetch "$base/rustup-init.sha256" rustup-init.sha256
  hash=$(awk 'NR==1 {print $1}' rustup-init.sha256)
  printf '%s  rustup-init\n' "$hash" | shasum -a 256 -c - >/dev/null
  chmod 700 rustup-init
  export CARGO_HOME="$root/cargo" RUSTUP_HOME="$root/rustup"
  ./rustup-init -y --profile minimal --no-modify-path </dev/null & child=$!
  wait "$child"; child=''
fi
export PATH="$root/cargo/bin:$root/npm/bin:$PATH"
# An npm stopped partway leaves the old copy under these names, and every later install then fails.
rm -rf "$root/npm/lib/node_modules/@openai"/.codex-* "$root/npm/lib/node_modules/@anthropic-ai"/.claude-code-*
# The latest of each, even where the Mac has a copy: an old one is what makes setup fail later.
npm_config_cache="$scratch/npm-cache" npm install --global --prefix "$root/npm" --ignore-scripts --no-audit --no-fund @openai/codex@latest </dev/null & child=$!
wait "$child"; child=''
npm_config_cache="$scratch/npm-cache" npm install --global --prefix "$root/npm" --no-audit --no-fund @anthropic-ai/claude-code@latest </dev/null & child=$!
wait "$child"; child=''
if [ "$("$root/bd/bin/bd" --version 2>/dev/null </dev/null | awk 'NR==1 {print $3}')" != "$bd_version" ]; then
  asset="beads_${bd_version}_darwin_$bd_arch.tar.gz"
  base="https://github.com/gastownhall/beads/releases/download/v$bd_version"
  fetch "$base/$asset" "$asset"
  fetch "$base/checksums.txt" bd-sums
  grep "  $asset\$" bd-sums > bd-expected
  shasum -a 256 -c bd-expected >/dev/null
  tar -xzf "$asset" ./bd
  chmod 700 bd
  mkdir -p "$root/bd/bin"
  mv -f bd "$root/bd/bin/bd"
fi
"$root/bd/bin/bd" --version >/dev/null 2>&1 </dev/null || exit 23
# Shims are created only where no executable is already found, and never for bd: one could come
# before a bd the person has where setup doesn't look. The app and its scripts find Yoke's last. Existing tool setups stay intact.
mkdir -p "$HOME/.local/bin"
# Whether the person has a `$1` of their own, other than Yoke's at `$2`, in the usual folders or on
# their login shell's PATH.
theirs() (
  set -f; IFS=:
  dirs="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$login_path"
  for dir in $dirs; do
    case "$dir" in "$root"|"$root"/*) continue ;; /*) ;; *) continue ;; esac
    [ -f "$dir/$1" ] && [ -x "$dir/$1" ] && ! [ "$dir/$1" -ef "$2" ] && exit 0
  done
  exit 1
)
for tool in node npm rustc cargo codex claude kitchen tmux; do
  dest="$HOME/.local/bin/$tool"
  case "$tool" in node|npm) from=node/bin ;; rustc|cargo) from=cargo/bin ;; codex|claude) from=npm/bin ;; kitchen|tmux) from=bin ;; esac
  [ -x "$root/$from/$tool" ] || continue
  # A shim of Yoke's own is written again: an older one ran Yoke's copy whatever the person had.
  if [ -f "$dest" ] && [ ! -L "$dest" ] && sed -n 2p "$dest" | grep -qx '# Yoke worker tool shim'; then :
  elif [ -e "$dest" ] || [ -L "$dest" ] || theirs "$tool" "$root/$from/$tool"; then continue; fi
  # Fixed home-relative paths avoid interpolating shell metacharacters from a user path.
  profile=''
  [ "$tool" != claude ] || profile='export CLAUDE_CONFIG_DIR="$HOME/.local/share/yoke-worker/claude"'
  {
    # A copy of the person's that only their terminal finds, or that they install later, runs first.
    printf '#!/bin/sh\n# Yoke worker tool shim\ntool=%s\nyokes="$HOME/.local/share/yoke-worker/%s/$tool"\n' "$tool" "$from"
    cat <<'SHIM'
set -f; IFS=:
for dir in $PATH; do
  case "$dir" in /*) ;; *) continue ;; esac
  if [ -f "$dir/$tool" ] && [ -x "$dir/$tool" ] && ! [ "$dir/$tool" -ef "$HOME/.local/bin/$tool" ] && ! [ "$dir/$tool" -ef "$yokes" ]; then
    exec "$dir/$tool" "$@"
  fi
done
unset IFS; set +f
SHIM
    printf '%s\nexport CARGO_HOME="$HOME/.local/share/yoke-worker/cargo" RUSTUP_HOME="$HOME/.local/share/yoke-worker/rustup"\nexport PATH="$HOME/.local/share/yoke-worker/bin:$HOME/.local/share/yoke-worker/node/bin:$HOME/.local/share/yoke-worker/cargo/bin:$HOME/.local/share/yoke-worker/npm/bin:$PATH"\nexec %s "$@"\n' "$profile" "$tool"
  } > "$scratch/shim"
  chmod 700 "$scratch/shim"
  mv -f "$scratch/shim" "$dest"
done
for tool in codex node rustc claude kitchen; do "$tool" --version >/dev/null 2>&1 || exit 23; done
tmux -V >/dev/null 2>&1 || exit 23
# A bd of the person's comes before Yoke's: a newer bd can't open the task databases an older one
# made without a one-way upgrade, which is theirs to choose. The app and its agents look on the login
# shell's PATH first, so that is the one that must run.
PATH="$login_path" bd --version >/dev/null 2>&1 </dev/null || exit 24
[ ! -L "$root/latest" ] || exit 22
: > "$root/latest"
printf 'Tools installed\n'
