/** Where a guest's Yoke in this browser keeps, per room and member, when it last told them of a
 *  blocked or done task. Forgetting this browser removes all of them. */
const PREFIX = "yoke.told.";

export const toldKey = (room: string, member: string) => `${PREFIX}${room}.${member}`;

export function forgetTold(storage: Storage | undefined = globalThis.localStorage) {
  if (!storage) return;
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(PREFIX)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}
