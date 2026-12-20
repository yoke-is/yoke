dir=$HOME/Projects
made=0
# A second setup racing this one may make it first: then it is simply there.
if [ ! -e "$dir" ] && [ ! -L "$dir" ] && mkdir -- "$dir" 2>/dev/null; then
  made=1
fi
cd -- "$dir" 2>/dev/null || exit 3
printf '%s\0%s' "$(pwd -P)" "$made"
exit 0
