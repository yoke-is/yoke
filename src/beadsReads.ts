/** A number for each read of a project's task list, taken before the read starts. Several readers
 *  (the chat's poll, the Board's, Memory's) can be in flight at once, so a list that started
 *  earlier can land after one that started later; its number says it is the older one. */
let last = 0;

export function beadsRead(): number {
  return ++last;
}
