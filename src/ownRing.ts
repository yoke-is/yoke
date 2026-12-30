import { state } from "./app";
import { ringFor } from "./ringLogic";
import { signedInPerson } from "./signin";

/** The colour of the person at this window, as everyone else in a project sees it. */
export function ownRing(): string {
  const me = signedInPerson();
  return ringFor({ id: me?.user_id ?? state.joined?.[0]?.member, name: me?.name ?? "", ring: me?.ring });
}
