[ -n "$dir" ] || dir=$HOME
cd -- "$dir" 2>/dev/null || exit 3
printf '%s' "$(pwd -P)"
for d in */; do
  [ -d "$d" ] && printf '\0%s' "${d%/}"
done
exit 0
