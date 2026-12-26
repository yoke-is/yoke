const SPACE = /\p{White_Space}/u;

/** `s` without the white space around it, as Rust's `str::trim` reads white space. JavaScript's own
 *  `trim` also takes U+FEFF and leaves U+0085, so a line would be a picture or a code fence in the
 *  window and not for the agent, or the other way round. */
export function trimSpace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && SPACE.test(s[start])) start++;
  while (end > start && SPACE.test(s[end - 1])) end--;
  return s.slice(start, end);
}
