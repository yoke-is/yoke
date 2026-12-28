# Yoke's own kitchen on this Mac, beside the build this Yoke names, `$kitchen_build` (X.Y.Z-N).
own="$root/bin/kitchen"
own_build() { "$own" --version 2>/dev/null </dev/null | sed -nE '1s/^kitchen ([0-9]+\.[0-9]+\.[0-9]+) \(([0-9]+)\)$/\1-\2/p'; }
# none, older, same, newer, or unread when it doesn't say which release it is.
own_age() {
  [ -e "$own" ] || { echo none; return; }
  have=$(own_build)
  [ -n "$have" ] || { echo unread; return; }
  printf '%s\n%s\n' "$have" "$kitchen_build" | awk -F'[.-]' '
    NR == 1 { for (i = 1; i <= 4; i++) have[i] = $i + 0; next }
    { for (i = 1; i <= 4; i++) if (have[i] != $i + 0) { print (have[i] < $i + 0 ? "older" : "newer"); exit } print "same" }'
}
