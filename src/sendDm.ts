// Help's Send DM lets the person pick who to write to, from the head of whichever conversation it
// has open. This keeps which one that is: a conversation opened any other way shows no To.

/** The conversation Send DM has open, by {@link toTeam}, {@link toPerson}, {@link TO_SELF} or {@link FINDING}. */
let at: string | null = null;
/** The words Help starts the founder's box with. */
let words = "";
/** The one project whose people To may list, for someone invited to it; null for anyone else. */
let only: string | null = null;

/** While the Yoke team is looked up, or can't be. */
export const FINDING = "finding";
export const TO_SELF = "self";
export const toTeam = (handle: string) => `team ${handle}`;
export const toPerson = (project: string, member: string) => `person ${project} ${member}`;

export function startSendDm(prefill: string, project: string | null = null): void {
  at = FINDING;
  words = prefill;
  only = project;
}

/** Send DM opened `conversation`; null once one is opened another way. */
export function sendDmAt(conversation: string | null): void {
  at = conversation;
}

export const choosesTo = (conversation: string): boolean => at === conversation;
export const onlyProject = (): string | null => only;
export const founderWords = (): string => words;
