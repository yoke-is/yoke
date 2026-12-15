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
# New SDKs expose pipe2, which is unavailable on the oldest supported worker Macs.
export ac_cv_func_pipe2=no
# One universal session host can be transferred to either kind of worker Mac.
for cpu in arm64 x86_64; do
  case "$cpu" in arm64) host=aarch64-apple-darwin ;; *) host=x86_64-apple-darwin ;; esac
  mkdir "$cpu"
  (
    cd "$cpu"
    mkdir libevent tmux prefix
    tar xzf ../libevent.tar.gz -C libevent --strip-components 1
    tar xzf ../tmux.tar.gz -C tmux --strip-components 1
    export CC="clang -arch $cpu" CFLAGS="-arch $cpu" LDFLAGS="-arch $cpu"
    (cd libevent && ./configure --host="$host" --prefix="$work/$cpu/prefix" --disable-shared --enable-static --disable-openssl \
      --disable-samples --disable-libevent-regress >/dev/null && make -j4 >/dev/null && make install >/dev/null)
    (cd tmux && LIBEVENT_CFLAGS="-I$work/$cpu/prefix/include" LIBEVENT_CORE_CFLAGS="-I$work/$cpu/prefix/include" \
      LIBEVENT_LIBS="$work/$cpu/prefix/lib/libevent.a" LIBEVENT_CORE_LIBS="$work/$cpu/prefix/lib/libevent_core.a" \
      ./configure --host="$host" --disable-utf8proc >/dev/null && make -j4 >/dev/null)
    if otool -L tmux/tmux | tail -n +2 | grep -v -E '^\s+/usr/lib/|^\s+/System/'; then
      echo "build-tmux: links a library outside the system" >&2
      exit 1
    fi
  )
done
mkdir -p "$(dirname "$out")"
lipo -create arm64/tmux/tmux x86_64/tmux/tmux -output "$out"
for cpu in arm64 x86_64; do lipo "$out" -verify_arch "$cpu"; done
chmod 755 "$out"
# The worker receives this executable outside the app bundle.
codesign --force --sign - "$out"
echo "$out"
