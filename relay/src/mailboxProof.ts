/** Verification strategies that prove the person controls the mailbox. Another OAuth provider's word
 *  doesn't count: some, Microsoft's multi-tenant sign-in among them, let a tenant claim any address. */
const PROOFS = new Set(["email_code", "email_link", "from_oauth_google"]);

/** Clerk's reserved test addresses, which reach no mailbox. */
const RESERVED = /\+clerk_test.*@/isu;

/** Whether Clerk verified an address by a proof that the person reads its mail. */
export function provesMailbox({ email_address, verification }: { email_address: string; verification?: { status?: string; strategy?: string } | null }): boolean {
  return verification?.status === "verified" && PROOFS.has(verification.strategy ?? "") && !RESERVED.test(email_address);
}

/** Whether a code emailed to an address would add anything: Clerk calls it verified, on another word than a mailbox proof. */
export function needsCode(a: { email_address: string; verification?: { status?: string; strategy?: string } | null }): boolean {
  return a.verification?.status === "verified" && !provesMailbox(a) && !RESERVED.test(a.email_address);
}
