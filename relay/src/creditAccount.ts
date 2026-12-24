// Apart from credits.ts, so a route module can open a person's account without importing what
// credits.ts imports (deploy.ts among them).
import type { ClerkEnv } from "./clerk";
import type { CreditEnv } from "./credits";

/** Whether a new account gets the sign-up grant: only for a sign-in from the server's main instance. */
export function grantsSignup(env: ClerkEnv, issuer: string | undefined): boolean {
  const main = env.CLERK_ISSUER?.replace(/\/+$/, "");
  return !!main && issuer?.replace(/\/+$/, "") === main;
}

/** The credit account of a verified person, started with the sign-up grant only as `grantsSignup`
 * allows. Every route that reads or spends a person's credits gets their account here. */
export async function creditAccount(env: CreditEnv, person: { user: string; issuer: string }) {
  const account = env.CREDITS.get(env.CREDITS.idFromName(person.user));
  await account.open(grantsSignup(env, person.issuer));
  return account;
}
