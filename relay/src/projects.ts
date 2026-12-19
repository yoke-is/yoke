import { ClerkUnavailable, profile, verifyToken } from "./clerk";
import type { Env } from "./index";
import type { Directory } from "./mail";

/** The object that notes which projects an address is invited to. No person's id looks like it. */
export const invitedAt = (env: { DIRECTORY: DurableObjectNamespace<Directory> }, address: string) =>
  env.DIRECTORY.get(env.DIRECTORY.idFromName(`email:${address}`));

const answer = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** `GET /api/projects`: the server projects the caller made or is in, and those an address of theirs
 *  is invited to. The directories only say which rooms to ask; each room answers for itself. */
export async function myProjects(request: Request, env: Env): Promise<Response> {
  const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!token) return answer({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `projects:${token.user}` })).success) return answer({ error: "rate_limited" }, 429);
  const room = (id: string) => env.ROOMS.get(env.ROOMS.idFromName(id));
  try {
    const person = await profile(env, token.user, token.issuer);
    if (!person) return answer({ error: "not_member" }, 403);
    const mine = env.DIRECTORY.get(env.DIRECTORY.idFromName(token.user));
    const [made, joined] = await Promise.all([mine.rooms(), mine.notedProjects()]);
    const projects = await Promise.all([
      ...made.filter((r) => r.kind === "project").map((r) => room(r.room).projectFor(token.user, token.issuer)),
      ...joined.map(async (r) => {
        const found = await room(r.room).projectFor(token.user, token.issuer);
        if (found === "not_member") await mine.dropProject(r.room, r.at);
        return found;
      }),
    ]);
    const invites = await Promise.all((person.verified ?? []).map(async (address) => {
      const box = invitedAt(env, address);
      return Promise.all((await box.notedProjects()).map(async (r) => {
        const found = await room(r.room).inviteFor(address);
        if (!found) await box.dropProject(r.room, r.at);
        return found;
      }));
    }));
    const here = projects.filter((p) => typeof p === "object");
    const seen = new Set(here.filter((p) => p.admitted).map((p) => p.project));
    return answer({ projects: here, invites: invites.flat().filter((i) => i && !seen.has(i.project) && seen.add(i.project)) });
  } catch (e) {
    if (e instanceof ClerkUnavailable) return answer({ error: "identity_unavailable" }, 503);
    throw e;
  }
}
