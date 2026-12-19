dir=$HOME/Projects
made=0
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
  mkdir -- "$dir" || exit 3
  made=1
fi
cd -- "$dir" 2>/dev/null || exit 3
printf '%s\0%s' "$(pwd -P)" "$made"
exit 0
