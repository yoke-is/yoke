import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { membership, profile } from "../src/clerk";
import type { Env } from "../src/index";

afterEach(() => vi.restoreAllMocks());

/** Clerk's answer for one user, with the name fields given and their email address. */
function clerkSays(name: Record<string, string | null>) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/v1/users/")) {
      return Response.json({ id: "user_n1", ...name, primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: "nora@example.com" }] });
    }
    return Response.json({ data: [{ role: "org:member", public_user_data: { user_id: "user_n1", ...name, identifier: "nora@example.com" } }] });
  });
}

it.each([
  ["no name at all", { first_name: null, last_name: null, username: null }, ""],
  ["an address typed as the name", { first_name: "nora@example.com", last_name: null }, ""],
  // The whole name goes, not just the address in it: showing less is the safe side.
  ["an address inside the name", { first_name: "Nora (nora@example.com)", last_name: null }, ""],
  ["a name", { first_name: "Nora", last_name: "Ek" }, "Nora Ek"],
])("names someone with %s by their name, never their email", async (_, name, shown) => {
  clerkSays(name);
  const settings = env as unknown as Env;
  for (const p of [await profile(settings, "user_n1", undefined), await membership(settings, "org_t", "user_n1", undefined)]) {
    expect(p).toMatchObject({ name: shown, email: "nora@example.com" });
  }
});
