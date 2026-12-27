import { state } from "./app";
import { signedInPerson } from "./signin";

/** Account ids separate people on a shared install; an unsigned host has a local preference. */
export function chatPreferencePerson(): string {
  return signedInPerson()?.user_id ?? (state.role === "guest" ? `guest:${state.joined?.[0]?.member ?? "local"}` : "local-host");
}
