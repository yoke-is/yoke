// Words for Share's Domain row: a project on the project server open to everyone with a verified
// mailbox at an email domain. The relay checks and stores the domain; these only say it.

/** One domain the project is open to, as `room_domains` lists it. */
export interface SharingDomain {
  domain: string;
  role: string;
  created?: number;
  /** How many people in the project joined through it. */
  joined: number;
}

/** What `room_domains` answers for a project on the server. */
export interface SharingDomains {
  domains: SharingDomain[];
  /** The server counts no sign-in for domains, so no one can join through one. */
  not_set_up: boolean;
}

/** In place of the form then. The core says the same when it refuses to add one (`domains.rs`). */
export const NOT_SET_UP = "Sharing with a domain isn't set up on this server. Invite people by email instead.";

/** What the host typed, as the relay will store it for an ordinary name: trimmed, lowercase,
 *  without a leading `@` or a trailing dot. Empty when nothing is typed. */
export function typedDomain(typed: string): string {
  return typed.trim().toLowerCase().replace(/^@+/, "").replace(/\.$/, "");
}

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);

/** Beside a domain: how many joined through it. */
export function joinedLabel(n: number): string {
  return n === 0 ? "No one joined yet" : `${n} joined`;
}

/** What Remove asks before it takes the domain and its people out. */
export function removeQuestion(d: Pick<SharingDomain, "domain" | "joined">): string {
  return d.joined === 0
    ? `Remove ${d.domain}? No one has joined through it yet.`
    : `Remove ${d.domain} and the ${people(d.joined)} who joined through it?`;
}

/** What Share says once the relay removed a domain and `removed` people with it. */
export function removedNote(domain: string, removed: number): string {
  return removed === 0 ? `Removed ${domain}.` : `Removed ${domain} and the ${people(removed)} who joined through it.`;
}

/** The help under the Domain row. Names the typed domain once it looks like one. */
export function domainHelp(typed: string): string {
  const d = typedDomain(typed);
  const named = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? `a verified ${d} email` : "a verified email at the domain";
  return `Anyone who can sign in with ${named} joins at the role you pick, without your Admit.`;
}
