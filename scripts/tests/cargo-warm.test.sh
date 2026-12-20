#!/usr/bin/env bash
# Tests for scripts/cargo-warm.py through scripts/cargo-slot.sh, with the real cargo: a new
# checkout's first build starts from the third-party crates another checkout compiled, and never
# from that checkout's own code. The third-party crates come from a git repository made here, so
# nothing is downloaded. Needs macOS. Run: bash scripts/tests/cargo-warm.test.sh
set -uo pipefail
script="$(cd "$(dirname "$0")/../.." && pwd)/scripts/cargo-slot.sh"
tmp="$(cd "$(mktemp -d)" && pwd -P)"; trap 'rm -rf "$tmp"' EXIT
unset CI CARGO_TARGET_DIR CARGO_BUILD_TARGET_DIR CARGO_BUILD_BUILD_DIR RUSTC_WRAPPER LEAF \
  YOKE_CARGO YOKE_CARGO_SLOT_DIR YOKE_CARGO_WARM_DIR
git_local_env=$(git rev-parse --local-env-vars) || exit 1
while IFS= read -r name; do unset "$name"; done <<< "$git_local_env"
# The toolchain is the real one. Everything else goes in a home folder of our own.
export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" HOME="$tmp" CARGO_HOME="$tmp/cargo-home" CARGO_TERM_COLOR=never YOKE_CARGO_LOAD=0
warm="$tmp/.cache/yoke/cargo-warm"

failures=0
expect() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected $2, got $3"; failures=$((failures + 1)); fi
}

# Three third-party crates. `app` shares its name with the checkouts' own crate, as the ICU crate
# `yoke` does with this app. `leaf` has a build script, whose path goes into the compiled crate, so
# each checkout's copy differs, as serde's does. The script also names its sources, in cargo's home,
# as tauri's does, and its own output folder. LEAF picks what else it names, and where it keeps a file
# that `leaf` looks for when it runs.
crate() { # name version [dependencies]
  mkdir -p "$tmp/vendor/$1/src"
  printf '[package]\nname = "%s"\nversion = "%s"\nedition = "2021"\n[dependencies]\n%s\n' "$1" "$2" "${3:-}" > "$tmp/vendor/$1/Cargo.toml"
  cat > "$tmp/vendor/$1/src/lib.rs"
}
crate leaf 1.0.0 <<< 'include!(concat!(env!("OUT_DIR"), "/kept.rs"));'
crate app 9.9.9 'leaf = { path = "../leaf" }' <<< 'pub fn kept() -> &'"'"'static str { leaf::KEPT }'
crate extra 1.0.0 'leaf = { path = "../leaf" }' <<< 'pub fn kept() -> &'"'"'static str { leaf::KEPT }'
printf '[workspace]\nmembers = ["app", "leaf", "extra"]\nresolver = "2"\n' > "$tmp/vendor/Cargo.toml"
cat > "$tmp/vendor/leaf/build.rs" <<'EOF'
use std::{env, fs, path::Path};
fn main() {
    println!("cargo:rerun-if-env-changed=LEAF");
    println!("cargo:rerun-if-changed={}/build.rs", env::var("CARGO_MANIFEST_DIR").unwrap());
    let (out, leaf) = (env::var("OUT_DIR").unwrap(), env::var("LEAF").unwrap_or_default());
    if let Some(folder) = leaf.strip_prefix("waits in ") {
        fs::write(format!("{folder}/building"), "").unwrap();
        for _ in 0..600 {
            if Path::new(folder).join("go").exists() { break; }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
    let kept = match leaf.as_str() {
        "outside" => Path::new(&out).ancestors().nth(5).unwrap().join("kept").display().to_string(),
        "workspace" => Path::new(&out).ancestors().nth(6).unwrap().join("kept").display().to_string(),
        "written" | "exported" => format!("{out}/kept"),
        _ => format!("{}/build.rs", env::var("CARGO_MANIFEST_DIR").unwrap()),
    };
    if !Path::new(&kept).exists() { fs::write(&kept, "").unwrap(); }
    println!("cargo:rustc-link-search={out}{}", if leaf == "above" { "/../.." } else { "" });
    if leaf != "written" { println!("cargo:rustc-env=KEPT={kept}"); }
    let value = if leaf == "written" { format!("{kept:?}") } else { "env!(\"KEPT\")".into() };
    fs::write(format!("{out}/kept.rs"), format!("pub const KEPT: &str = {value};")).unwrap();
}
EOF
git init -q "$tmp/vendor"
git -C "$tmp/vendor" add -A
git -C "$tmp/vendor" -c core.hooksPath=/dev/null -c user.name=t -c user.email=t@example.com commit -qm vendor

# A checkout whose binary prints its own name, from its source and from its build script, and then
# whether the file `leaf` kept is there.
checkout() { # name [extra]
  local more="" use=""
  if [ "${2:-}" = extra ]; then more="extra = { git = \"file://$tmp/vendor\" }"; use="extra::kept();"; fi
  mkdir -p "$tmp/$1/src"
  cat > "$tmp/$1/Cargo.toml" <<EOF
[package]
name = "app"
version = "0.1.0"
edition = "2021"
[dependencies]
third = { package = "app", git = "file://$tmp/vendor" }
$more
[workspace]
EOF
  echo "fn main() { println!(\"cargo:rustc-env=SCRIPT=$1\"); println!(\"cargo:rerun-if-changed=build.rs\"); }" > "$tmp/$1/build.rs"
  echo "fn main() { $use println!(\"built from $1 and {}\", env!(\"SCRIPT\")); println!(\"{}\", std::path::Path::new(third::kept()).exists()); }" > "$tmp/$1/src/main.rs"
}
build() { (cd "$tmp/$1" && bash "$script" "${2:-build}" > "$tmp/$1.log" 2>&1); }
compiled() { grep -oE '^ +(Compiling|Checking) [^ ]+ v[0-9.]+' "$tmp/$1.log" | awk '{print $2, $3}' | sort | paste -sd, -; }
says() { "$tmp/$1/target/debug/app" | sed -n "$2p"; }
stand_in() { printf '#!/bin/bash\n%s\n' "$2" > "$tmp/$1"; chmod +x "$tmp/$1"; } # name script, for YOKE_CARGO
# Gives up after a minute, so whatever never happened fails the check that needed it.
wait_for() { for _ in $(seq 600); do [ ! -e "$1" ] || return 0; sleep 0.1; done; echo "timed out waiting for $1" >&2; }
export -f wait_for
everything="app v0.1.0,app v9.9.9,leaf v1.0.0"

# `two` is made first, so its files are older than everything copied into it. Cargo takes a copied
# crate for fresh when the checkout's files are older than it.
checkout two; sleep 1
checkout "the first"; build "the first"
# Cargo's build folder has no promised layout. One this script doesn't know costs speed, not
# correctness, so a new Rust release that changes it shouldn't hold up every merge.
if grep -q 'cargo-warm: cargo lays out' "$tmp/the first.log"; then
  echo "::warning::skipped: $(cargo -V) lays out its build folder in a way scripts/cargo-warm.py doesn't know"; exit 0
fi
expect "with nothing to start from, everything is compiled" "$everything" "$(compiled "the first")"

checkout off; YOKE_CARGO_WARM_DIR="" build off; st=$?
expect "an empty YOKE_CARGO_WARM_DIR turns it off" "0 $everything" "$st $(compiled off)"

expect "the warm copy holds nothing the checkout's own build script made" "" "$(grep -rl 'SCRIPT=' "$warm")"
rm -rf "${tmp:?}/the first"
build two
expect "a new checkout compiles only its own crate, though another has the same name" "app v0.1.0" "$(compiled two)"
expect "and compiles it from its own source and build script" "built from two and two" "$(says two 1)"
expect "it says what it started from" 1 "$(grep -cE 'cargo-warm: started from [0-9]+ ' "$tmp/two.log")"
marks() { (cd "$1" && ls CACHEDIR.TAG && xattr -px com.apple.metadata:com_apple_backup_excludeItem . | tr -d ' \n'); }
expect "its build folder stays out of backups, as one cargo makes does" "$(marks "$tmp/off/target")" "$(marks "$tmp/two/target")"
expect "and so do the warm copies" "$(marks "$tmp/off/target")" "$(marks "$warm")"

# Two new checkouts can build at once, each compiling everything. Here the other one finishes while
# `three` compiles. Crates from the two don't link with each other.
mv "$warm" "$tmp/finished-first"
stand_in late-cargo "cargo \"\$@\" && { [ \"\$1\" != build ] || mv '$tmp/finished-first' '$warm'; }"
checkout three extra; YOKE_CARGO="$tmp/late-cargo" build three
expect "a checkout that found nothing to start from compiled everything" "app v0.1.0,app v9.9.9,extra v1.0.0,leaf v1.0.0" "$(compiled three)"
checkout four extra; build four; st=$?
expect "a warm copy is one checkout's crates, never a mix of two" "0 app v0.1.0" "$st $(compiled four)"

build two check
checkout five extra; build five
expect "a checkout that lacks some of its crates doesn't replace it" "app v0.1.0" "$(compiled five)"

mkdir -p "$warm/2020-W01-0123456789ab/1" "$warm/1Password"
build five check
checkout six extra; build six check
expect "what a checkout compiles on top of it is kept too" "app v0.1.0" "$(compiled six)"
expect "earlier weeks' copies are deleted, and nothing else" 1Password/ "$(cd "$warm" && ls -d */ | grep -v "^$(date +%G-W%V)-")"
expect "this week keeps the newest copy, and the one before it" 2 "$(find "$warm" -mindepth 2 -maxdepth 2 -path '*-W*' | wc -l | tr -d ' ')"
printf 2020-W01-0123456789ab > "$tmp/two/target/debug/.cargo-warm"
build two test
expect "a checkout from an earlier week, or another Rust version, adds nothing" "" "$(ls "$warm" | grep 2020)"

# Cargo corrects a build script's own output folder where the script printed it, and nothing else:
# not in a crate the script handed it to (`exported`). `workspace` is the checkout's source folder,
# which is known by being in the home folder.
for LEAF in outside above written exported workspace; do
  export LEAF YOKE_CARGO_WARM_DIR="$tmp/warm-$LEAF"
  [ "$LEAF" = workspace ] || export HOME="$tmp/elsewhere"
  checkout "$LEAF-a"; build "$LEAF-a"; rm -rf "${tmp:?}/$LEAF-a"
  checkout "$LEAF-b"; build "$LEAF-b"
  expect "a build script whose results name the checkout runs again ($LEAF)" "true $everything" "$(says "$LEAF-b" 2) $(compiled "$LEAF-b")"
  export HOME="$tmp"
done
unset LEAF

# Cargo empties a crate's fingerprint while it compiles it, so a build that was cut short leaves one
# empty. The list of sources rustc was writing can be empty too.
export YOKE_CARGO_WARM_DIR="$tmp/warm-cut"
stand_in cut-cargo 'cargo "$@"; st=$?; for f in target/debug/build/leaf/*/fingerprint/lib-leaf; do [ ! -e "$f" ] || { : > "$f"; for d in "${f%/*/*}"/out/*.d; do : > "$d"; done; }; done; exit $st'
checkout cut-a; YOKE_CARGO="$tmp/cut-cargo" build cut-a
expect "a build that was cut short still has its whole crates kept" 1 "$(grep -c '^cargo-warm: kept ' "$tmp/cut-a.log")"
checkout cut-b; build cut-b
checkout cut-c; build cut-c
expect "a half-compiled crate isn't kept, so a whole one can be" "app v0.1.0" "$(compiled cut-c)"

unset YOKE_CARGO_WARM_DIR
checkout busy; mkdir -p "$tmp/busy/target/debug"
( exec 9> "$tmp/busy/target/debug/.cargo-build-lock"; python3 -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX)'
  touch "$tmp/locked"; wait_for "$tmp/compiling" ) &
wait_for "$tmp/locked"
stand_in busy-cargo "[ \"\$1\" != build ] || touch '$tmp/compiling'; exec cargo \"\$@\""
YOKE_CARGO="$tmp/busy-cargo" build busy; st=$?
expect "a folder another cargo is building in is left alone" "0 $everything" "$st $(compiled busy)"

# An editor's cargo can start building as this one ends. It is a real one, so this also shows that
# cargo holds that lock while it builds.
export YOKE_CARGO_WARM_DIR="$tmp/warm-editor"
stand_in editor-cargo "cargo \"\$@\"; st=\$?
[ \"\$1\" != build ] || { { LEAF='waits in $tmp' cargo build; touch '$tmp/built'; } > '$tmp/editors-own.log' 2>&1 & wait_for '$tmp/building'; }
exit \$st"
checkout editor; YOKE_CARGO="$tmp/editor-cargo" build editor; st=$?
expect "nothing is kept from a folder another cargo is building in" "0 0" "$st $(grep -c '^cargo-warm: ' "$tmp/editor.log")"
touch "$tmp/go"; wait_for "$tmp/built"; build editor
expect "and the first build after that keeps its crates" 1 "$(grep -c '^cargo-warm: kept ' "$tmp/editor.log")"

export YOKE_CARGO_WARM_DIR="$tmp/warm-broken"
checkout broken; echo 'compile_error!("no");' >> "$tmp/broken/src/main.rs"
build broken; st=$?
expect "a failed build keeps cargo's exit status" 101 "$st"
checkout mended; build mended
expect "and its third-party crates are kept all the same" "app v0.1.0" "$(compiled mended)"

# A build can write anything in its own folder, the name of the warm folder it belongs to included.
export YOKE_CARGO_WARM_DIR="$tmp/around/warm"
mkdir -p "$tmp/around/1" "$tmp/around/2" "$tmp/around/3"
checkout rogue
for mark in "$tmp/around" .. ""; do
  stand_in rogue-cargo "cargo \"\$@\"; st=\$?; [ \"\$1\" != build ] || printf %s '$mark' > target/debug/.cargo-warm; exit \$st"
  rm -rf "$tmp/rogue/target"; YOKE_CARGO="$tmp/rogue-cargo" build rogue
  expect "nothing is kept or deleted where a build folder says, unless this script named it (${mark##*/})" "1 1 2 3" \
    "$(grep -c '^cargo-warm: not used for this build: ValueError: ' "$tmp/rogue.log") $(ls "$tmp/around" | paste -sd' ' -)"
done
unset YOKE_CARGO_WARM_DIR

checkout blocked; : > "$tmp/a-file"; YOKE_CARGO_WARM_DIR="$tmp/a-file/warm" build blocked; st=$?
expect "a warm folder that can't be used is reported, and never stops a build" "0 1 built from blocked and blocked" \
  "$st $(grep -c '^cargo-warm: ' "$tmp/blocked.log") $(says blocked 1)"

stand_in other-cargo 'if [ "$1" = build ]; then mkdir -p target/debug/build/leaf-0a1b/out; else cargo "$@"; fi'
checkout other; YOKE_CARGO_WARM_DIR="$tmp/warm-other" YOKE_CARGO="$tmp/other-cargo" build other; st=$?
expect "a build folder laid out another way is reported, and nothing is kept" "0 1 0" \
  "$st $(grep -c 'cargo-warm: cargo lays out' "$tmp/other.log") $(find "$tmp/warm-other" -mindepth 2 2>/dev/null | wc -l | tr -d ' ')"

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
echo "all passed"
