/** Names whose owner spells them their own way, by how a GitHub login, an email address or an older
 *  record writes them: in lower case. */
const SPELLED: ReadonlyMap<string, string> = new Map([["drodio", "DROdio"]]);

/** `name` as people read it, without the space around it. For showing only: what is stored, sent or compared, and a login inside
 *  a link, keeps the spelling it has. */
export const spelled = (name: string): string => SPELLED.get(name.trim().toLowerCase()) ?? name.trim();
