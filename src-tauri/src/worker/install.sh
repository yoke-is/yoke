set -eu
umask 077
[ "$(uname -s)" = Darwin ] || exit 20
case "$(uname -m)" in arm64) node_arch=arm64; rust_arch=aarch64 ;; x86_64) node_arch=x64; rust_arch=x86_64 ;; *) exit 20 ;; esac
[ "$(df -Pk "$HOME" | awk 'END {print $4}')" -ge 6291456 ] || exit 21
for dir in "$root" "$root/bin" "$root/node" "$root/cargo" "$root/rustup" "$root/npm"; do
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
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1; then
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
if ! codex --version >/dev/null 2>&1; then
  npm_config_cache="$scratch/npm-cache" npm install --global --prefix "$root/npm" --ignore-scripts --no-audit --no-fund @openai/codex </dev/null & child=$!
  wait "$child"; child=''
fi
if ! claude --version >/dev/null 2>&1; then
  npm_config_cache="$scratch/npm-cache" npm install --global --prefix "$root/npm" --no-audit --no-fund @anthropic-ai/claude-code </dev/null & child=$!
  wait "$child"; child=''
fi
# Shims are created only where no executable is already found. Existing tool setups stay intact.
mkdir -p "$HOME/.local/bin"
for tool in node npm rustc cargo codex claude kitchen tmux; do
  if ! PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" command -v "$tool" >/dev/null 2>&1; then
    dest="$HOME/.local/bin/$tool"
    [ ! -e "$dest" ] && [ ! -L "$dest" ] || continue
    case "$tool" in node|npm) exec_path="$root/node/bin/$tool" ;; rustc|cargo) exec_path="$root/cargo/bin/$tool" ;; codex|claude) exec_path="$root/npm/bin/$tool" ;; kitchen|tmux) exec_path="$root/bin/$tool" ;; esac
    [ -x "$exec_path" ] || continue
    # Fixed home-relative paths avoid interpolating shell metacharacters from a user path.
    profile=''
    [ "$tool" != claude ] || profile='export CLAUDE_CONFIG_DIR="$HOME/.local/share/yoke-worker/claude"'
    printf '#!/bin/sh\n# Yoke worker tool shim\n%s\nexport CARGO_HOME="$HOME/.local/share/yoke-worker/cargo" RUSTUP_HOME="$HOME/.local/share/yoke-worker/rustup"\nexport PATH="$HOME/.local/share/yoke-worker/bin:$HOME/.local/share/yoke-worker/node/bin:$HOME/.local/share/yoke-worker/cargo/bin:$HOME/.local/share/yoke-worker/npm/bin:$PATH"\nexec %s "$@"\n' "$profile" "$tool" > "$dest"
    chmod 700 "$dest"
  fi
done
for tool in codex node rustc claude; do "$tool" --version >/dev/null 2>&1 || exit 23; done
for tool in kitchen tmux; do command -v "$tool" >/dev/null 2>&1 || exit 23; done
printf 'Tools installed\n'
