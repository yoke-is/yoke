# Puts the verified kitchen in Yoke's worker folder, unless Yoke's copy there is to stay.
case "$(own_age)" in
  none) put=1 ;;
  # An older build may refuse what a newer one saved.
  newer|unread) put= ;;
  *) put=1
    if printf '%s  %s\n' "$hash" "$own" | shasum -a 256 -c - >/dev/null 2>&1; then put=
    elif [ -n "$keep" ] && "$own" ls >/dev/null 2>&1 </dev/null; then put=; fi ;;
esac
if [ -n "$put" ]; then
  fetch_artifact
  close_in "$scratch/kitchen" "$kitchen_build"
fi
