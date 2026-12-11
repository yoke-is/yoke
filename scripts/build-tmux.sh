#!/bin/bash
# Build the tmux bundled in Yoke.app, from pinned sources, linked only to
# system libraries (libevent is built in statically; ncurses is the system's).
# Writes src-tauri/binaries/tmux-<target triple>, where Tauri's externalBin
# finds it. Usage: scripts/build-tmux.sh
set -euo pipefail

TMUX_VERSION=3.5a
TMUX_SHA256=16216bd0877170dfcc64157085ba9013610b12b082548c7c9542cc0103198951
LIBEVENT_VERSION=2.1.12-stable
LIBEVENT_SHA256=92e6de1be9ec176428fd2367677e61ceffc2ee1cb119035037a27d346b0403bb

root=$(cd "$(dirname "$0")/.." && pwd)
triple=$(rustc -vV | sed -n 's/^host: //p')
out="$root/src-tauri/binaries/tmux-$triple"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"

fetch() { # url sha256 file
  curl -fsSL "$1" -o "$3"
  echo "$2  $3" | shasum -a 256 -c - >/dev/null
}
fetch "https://github.com/libevent/libevent/releases/download/release-$LIBEVENT_VERSION/libevent-$LIBEVENT_VERSION.tar.gz" "$LIBEVENT_SHA256" libevent.tar.gz
fetch "https://github.com/tmux/tmux/releases/download/$TMUX_VERSION/tmux-$TMUX_VERSION.tar.gz" "$TMUX_SHA256" tmux.tar.gz

export MACOSX_DEPLOYMENT_TARGET=13.0
mkdir libevent tmux prefix
tar xzf libevent.tar.gz -C libevent --strip-components 1
(cd libevent && ./configure --prefix="$work/prefix" --disable-shared --enable-static --disable-openssl \
  --disable-samples --disable-libevent-regress >/dev/null && make -j4 >/dev/null && make install >/dev/null)
tar xzf tmux.tar.gz -C tmux --strip-components 1
(cd tmux && LIBEVENT_CFLAGS="-I$work/prefix/include" LIBEVENT_CORE_CFLAGS="-I$work/prefix/include" \
  LIBEVENT_LIBS="$work/prefix/lib/libevent.a" LIBEVENT_CORE_LIBS="$work/prefix/lib/libevent_core.a" \
  ./configure --disable-utf8proc >/dev/null && make -j4 >/dev/null)

# Only system libraries, so it runs on a Mac without Homebrew.
if otool -L tmux/tmux | tail -n +2 | grep -v -E '^\s+/usr/lib/|^\s+/System/'; then
  echo "build-tmux: links a library outside the system" >&2
  exit 1
fi
mkdir -p "$(dirname "$out")"
install -m 755 tmux/tmux "$out"
echo "$out"
