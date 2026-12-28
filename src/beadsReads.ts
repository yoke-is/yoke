/** A number for each read of a project's task list, taken before the read starts. Several readers
 *  (the chat's poll, the Board's, Memory's) can be in flight at once, so a list that started
 *  earlier can land after one that started later; its number says it is the older one. */
let last = 0;
/** When the latest reads began, by number. */
const began = new Map<number, number>();

export function beadsRead(): number {
  began.set(++last, Date.now());
  began.delete(last - 100);
  return last;
}

/** When read `read` began, unless that is forgotten: many began since. */
export const beadsReadAt = (read: number): number | undefined => began.get(read);
