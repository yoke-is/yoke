import { createRemoteJWKSet, importSPKI, jwtVerify, type JWTVerifyGetKey } from "jose";

/** Clerk's public config (vars) and secret key (a Worker secret). Unset means every Clerk check fails closed. */
export interface ClerkEnv {
  CLERK_ISSUER?: string;
  CLERK_AUDIENCE?: string;
  CLERK_JWT_KEY?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_API_URL?: string;
}

export interface Person {
  role: string;
  name: string;
  email: string;
  /** The org's own name, when Clerk gave it. */
  org_name?: string;
}

/** Clerk could not be asked. Callers refuse new joins rather than guess. */
export class ClerkUnavailable extends Error {}

const keys = new Map<string, Promise<CryptoKey | JWTVerifyGetKey>>();

function key(env: ClerkEnv): Promise<CryptoKey | JWTVerifyGetKey> {
  const id = env.CLERK_JWT_KEY ?? env.CLERK_ISSUER!;
  if (!keys.has(id)) {
    keys.set(
      id,
      env.CLERK_JWT_KEY
        ? importSPKI(env.CLERK_JWT_KEY, "RS256")
        : Promise.resolve(createRemoteJWKSet(new URL("/.well-known/jwks.json", env.CLERK_ISSUER))),
    );
  }
  return keys.get(id)!;
}

/** The user id and expiry (ms) of a valid Clerk OAuth access token, or null. */
export async function verifyToken(token: unknown, env: ClerkEnv): Promise<{ user: string; exp: number } | null> {
  if (typeof token !== "string" || !token || !env.CLERK_ISSUER || !env.CLERK_AUDIENCE) return null;
  try {
    const k = await key(env);
    // Clerk names the OAuth app in client_id; aud appears only when the client asks for a resource.
    const { payload } = await jwtVerify(token, k as CryptoKey, {
      issuer: env.CLERK_ISSUER,
      typ: "at+jwt",
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "client_id"],
    });
    if (payload.client_id !== env.CLERK_AUDIENCE) return null;
    if (payload.aud !== undefined && ![payload.aud].flat().includes(env.CLERK_AUDIENCE)) return null;
    return /^user_\w+$/.test(payload.sub!) ? { user: payload.sub!, exp: payload.exp! * 1000 } : null;
  } catch {
    return null;
  }
}

/** The user's role, name and email in the org, from Clerk's Backend API; null if not a member. */
export async function membership(env: ClerkEnv, org: string, user: string): Promise<Person | null> {
  if (!env.CLERK_SECRET_KEY) throw new ClerkUnavailable("no secret key");
  const url = new URL(`/v1/organizations/${org}/memberships`, env.CLERK_API_URL ?? "https://api.clerk.com");
  url.searchParams.set("user_id", user);
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${env.CLERK_SECRET_KEY}` } });
  } catch {
    throw new ClerkUnavailable("unreachable");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ClerkUnavailable(`status ${res.status}`);
  const body = await res
    .json<{ data?: { role: string; organization?: { name?: unknown }; public_user_data?: Record<string, string | null> }[] }>()
    .catch(() => {
      throw new ClerkUnavailable("unreadable answer");
    });
  const m = body.data?.find((d) => d.public_user_data?.user_id === user);
  if (!m) return null;
  const u = m.public_user_data!;
  const email = u.identifier ?? "";
  const person: Person = { role: m.role, name: [u.first_name, u.last_name].filter(Boolean).join(" ") || email, email };
  const org_name = typeof m.organization?.name === "string" ? m.organization.name.trim() : "";
  if (org_name) person.org_name = org_name;
  return person;
}
