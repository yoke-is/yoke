import { ClerkUnavailable, inviteProfile, verifyToken } from "./clerk";
import type { Env } from "./index";
import type { Directory } from "./mail";
import type { Room } from "./room";

/** The object that notes which projects an address is invited to. No person's id looks like it. */
export const invitedAt = (env: { DIRECTORY: DurableObjectNamespace<Directory> }, address: string) =>
  env.DIRECTORY.get(env.DIRECTORY.idFromName(`email:${address}`));

/** The object that notes which projects are open to everyone at a domain. No address or person's id looks like it. */
export const domainAt = (env: { DIRECTORY: DurableObjectNamespace<Directory> }, domain: string) =>
  env.DIRECTORY.get(env.DIRECTORY.idFromName(`domain:${domain}`));

const answer = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** `GET /api/projects`: the projects the caller made or is in, on the server or still on a Mac, and
 *  the server projects an address of theirs is invited to or a domain of theirs is open to. The directories only say which rooms to ask; each room answers for itself. */
export async function myProjects(request: Request, env: Env): Promise<Response> {
  const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!token) return answer({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `projects:${token.user}` })).success) return answer({ error: "rate_limited" }, 429);
  const room = (id: string) => env.ROOMS.get(env.ROOMS.idFromName(id));
  // One room that can't answer costs its own line, and the answer says a line may be missing.
  // So may one for an invite to an address of theirs that doesn't count: those are named to them,
  // whether or not anyone invited them, so the answer tells nobody that an invite waits.
  // `provable` are those of them that a code emailed there would make count (`addressProof.ts`).
  const missing: { incomplete?: true; uncounted?: string[]; provable?: string[] } = {};
  const ask = async <T>(asked: () => Promise<T>): Promise<T | "unknown"> => {
    try {
      const found = await asked();
      if (found === "unknown") missing.incomplete = true;
      return found;
    } catch (e) {
      console.error("asking a room for its listing failed:", e);
      missing.incomplete = true;
      return "unknown";
    }
  };
  const place = (id: string) => ask<Awaited<ReturnType<Room["projectFor"]>>>(async () => room(id).projectFor(token.user, token.issuer));
  try {
    const uncounted: string[] = [], provable: string[] = [];
    const person = await inviteProfile(env, token.user, token.issuer, uncounted, provable);
    if (!person) return answer({ error: "not_member" }, 403);
    if (uncounted.length) missing.uncounted = uncounted;
    if (provable.length) missing.provable = provable;
    const mine = env.DIRECTORY.get(env.DIRECTORY.idFromName(token.user));
    const [made, joined] = await Promise.all([mine.rooms(), mine.notedProjects()]);
    const projects = await Promise.all([
      ...made.filter((r) => r.kind === "project").map((r) => place(r.room)),
      ...joined.map(async (r) => {
        const found = await place(r.room);
        if (found === "not_member") {
          // A room that can't say is remembered too: deleting the account asks it again.
          const keeps = await room(r.room).keepsAnyOf(token.user).catch(() => true);
          await (keeps ? mine.leaveProject(r.room, r.at) : mine.dropProject(r.room, r.at));
        }
        return found;
      }),
    ]);
    const invites = await Promise.all((person.verified ?? []).map(async (address) => {
      const box = invitedAt(env, address);
      return Promise.all((await box.notedProjects()).map(async (r) => {
        const found = await ask<Awaited<ReturnType<Room["inviteFor"]>>>(async () => room(r.room).inviteFor(address));
        if (!found) await box.dropProject(r.room, r.at);
        return found;
      }));
    }));
    // A project open to a domain of theirs lists as an invite does, with the domain to join through.
    const open = await Promise.all((person.domains ?? []).map(async (domain) => {
      const box = domainAt(env, domain);
      return Promise.all((await box.notedProjects()).map(async (r) => {
        const found = await ask<Awaited<ReturnType<Room["domainFor"]>>>(async () => room(r.room).domainFor(domain));
        if (!found) await box.dropProject(r.room, r.at);
        return found;
      }));
    }));
    const here = projects.filter((p) => typeof p === "object");
    const seen = new Set(here.filter((p) => p.admitted).map((p) => p.project));
    return answer({ projects: here, invites: [...invites.flat(), ...open.flat()].filter((i) => i && i !== "unknown" && !seen.has(i.project) && seen.add(i.project)), ...missing });
  } catch (e) {
    if (e instanceof ClerkUnavailable) return answer({ error: "identity_unavailable" }, 503);
    throw e;
  }
}
