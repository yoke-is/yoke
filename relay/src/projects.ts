import { DurableObject } from "cloudflare:workers";
import type { ProjectDetails, ProjectPlan, ConsoleAccess } from "../../src/serverProjects";
import { jsonWithin } from "./body";
import { profile, verifyToken } from "./clerk";
import type { Env } from "./index";
import { isEmail } from "./inviteEmail";
import { fields, readPlan, serverOrigin } from "../../src/serverProjectPlan";
import { projectRoute, type Route } from "./projectRoutes";
import { randomHex, sha256 } from "./room";
import { cleanName } from "./text";

type Actor = { subject: string; email: string; name: string };
type Result = { status: number; body: unknown };
const ok = (body: unknown = {}, status = 200): Result => ({ status, body });
const error = (status: number, code: string) => ok({ error: code }, status);
const missing = error(404, "not_found");
const forbidden = error(403, "owner_required");
const reply = ({ body, status }: Result) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Only the Worker calls the directory. Neither a subject nor an email from the request identifies the caller. */
export async function projects(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const route = projectRoute(url.pathname);
  if (!route || url.search) return reply(missing);
  const method = request.method;
  if (!route.methods.includes(method)) return reply(error(405, "method_not_allowed"));
  const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
  if (!token) return reply(error(401, "unauthorized"));
  if (env.PROJECTS_RL && !(await env.PROJECTS_RL.limit({ key: token.user })).success) return reply(error(429, "rate_limited"));
  let body: unknown;
  if (method === "PUT" || (method === "POST" && route.collection !== "accept")) {
    const parsed = await jsonWithin(request);
    if (parsed instanceof Response) return parsed;
    body = parsed.body;
    if (!body) return reply(error(400, "invalid_body"));
  } else if (request.body) {
    // Empty browser POSTs may still have a stream. Refuse the first byte of any payload.
    for await (const chunk of request.body) {
      if (chunk.byteLength) return reply(error(400, "unexpected_body"));
    }
  }

  try {
    const person = await profile(env, token.user, token.issuer, true);
    if (!person || !isEmail(person.email)) return reply(error(403, "verified_email_required"));
    const actor = { subject: await sha256(token.user), email: person.email.toLowerCase(), name: cleanName(person.name) };
    const server = env.PROJECTS.get(env.PROJECTS.idFromName(token.issuer));
    return reply(await server.handle(actor, method, route, body));
  } catch {
    // No request, identity service answer or storage error belongs in a log or a client response.
    return reply(error(503, "directory_unavailable"));
  }
}

type Row = { id: string; owner: string; plan: string; revision: number };
type Member = { id: string; subject: string | null; email: string; console_access: ConsoleAccess };
const leaseMs = 90_000;

/** One SQLite directory per identity issuer. A grant, its list entry and its revocation are
 * the same row. A pending row matches verified mail. Acceptance pins it to the subject. */
export class ProjectServer extends DurableObject<Env> {
  private sql: SqlStorage;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users(subject TEXT PRIMARY KEY, email TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted(subject TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS projects(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
        local_id TEXT, name TEXT NOT NULL, environment TEXT NOT NULL, revision INTEGER NOT NULL, plan TEXT NOT NULL,
        UNIQUE(owner,local_id));
      CREATE TABLE IF NOT EXISTS members(
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects ON DELETE CASCADE,
        subject TEXT REFERENCES users ON DELETE CASCADE, email TEXT NOT NULL, console_access TEXT NOT NULL,
        UNIQUE(project,subject), UNIQUE(project,email));
      CREATE INDEX IF NOT EXISTS by_user ON members(subject);
      CREATE INDEX IF NOT EXISTS by_invitation ON members(email) WHERE subject IS NULL;
      CREATE TABLE IF NOT EXISTS consoles(
        project TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, agent TEXT NOT NULL, origin TEXT NOT NULL,
        expires INTEGER NOT NULL, PRIMARY KEY(project,agent));
      CREATE INDEX IF NOT EXISTS by_expiry ON consoles(expires);
    `);
  }

  async purge(user: string, issuer: string) {
    const subject = await sha256(user);
    // An invitation may predate the first directory visit or a change of primary address.
    const pending = this.sql.exec("SELECT 1 FROM members WHERE subject IS NULL LIMIT 1").toArray().length;
    const current = pending ? await profile(this.env, user, issuer, true) : null;
    this.ctx.storage.transactionSync(() => {
      // Fence requests whose profile check raced account deletion.
      this.sql.exec("INSERT OR IGNORE INTO deleted VALUES (?)", subject);
      if (current?.email) this.sql.exec("DELETE FROM members WHERE subject IS NULL AND email=?", current.email.toLowerCase());
      this.sql.exec("DELETE FROM users WHERE subject=?", subject);
    });
  }

  async alarm() {
    this.sql.exec("DELETE FROM consoles WHERE expires<=?", Date.now());
    const next = this.sql.exec<{ expires: number }>("SELECT expires FROM consoles ORDER BY expires LIMIT 1").toArray()[0];
    if (next) await this.ctx.storage.setAlarm(next.expires);
  }

  async handle(actor: Actor, method: string, route: Route, body: unknown): Promise<Result> {
    const result = this.ctx.storage.transactionSync(() => this.dispatch(actor, method, route, body));
    if (route.collection === "consoles" && method === "PUT" && result.status === 200
        && await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + leaseMs);
    return result;
  }

  private dispatch(actor: Actor, method: string, { id, collection, key }: Route, body: unknown): Result {
    const { subject, email, name } = actor;
    const sql = this.sql;
    if (sql.exec("SELECT 1 FROM deleted WHERE subject=?", subject).toArray().length) return error(403, "account_deleted");
    sql.exec(`INSERT INTO users VALUES (?,?) ON CONFLICT(subject) DO UPDATE SET email=excluded.email
      WHERE email!=excluded.email`, subject, email);
    if (!id) {
      if (method === "POST") return this.save(actor, body);
      const links = sql.exec(`SELECT p.id,p.name,p.environment,m.id AS membership,u.email AS owner_email,
        CASE WHEN p.owner=? THEN 'owner' ELSE 'member' END AS role,
        CASE WHEN m.subject IS NULL THEN 'invited' ELSE 'accepted' END AS status
        FROM members m JOIN projects p ON p.id=m.project JOIN users u ON p.owner=u.subject
        WHERE m.subject=? OR (m.subject IS NULL AND m.email=?)
        ORDER BY m.subject IS NOT NULL,p.name COLLATE NOCASE,p.id`, subject, subject, email).toArray();
      return ok({ user: { name, email }, projects: links });
    }

    const row = sql.exec<Row>("SELECT id,owner,plan,revision FROM projects WHERE id=?", id).toArray()[0];
    if (!row) return missing;
    const owner = row.owner === subject;
    const member = sql.exec<Member>("SELECT * FROM members WHERE project=? AND subject=?", id, subject).toArray()[0];
    if (collection === "accept") {
      if (member) return member.id === key ? ok() : error(409, "already_joined");
      const changed = sql.exec("UPDATE members SET subject=? WHERE project=? AND id=? AND email=? AND subject IS NULL",
        subject, id, key, email);
      return changed.rowsWritten ? ok() : missing;
    }
    if (collection === "members" && method === "DELETE") {
      const removed = sql.exec(`DELETE FROM members WHERE project=? AND id=? AND subject IS NOT ?
        AND (? OR subject=? OR (subject IS NULL AND email=?))`, id, key, row.owner, Number(owner), subject, email);
      return removed.rowsWritten ? ok() : missing;
    }
    if (!member) return missing;
    if (method === "GET") return this.details(row, owner, member.console_access);
    if (!owner) return forbidden;
    if (collection === "members") {
      if (!fields(body, ["email", "console_access"]) || typeof body.email !== "string") return error(400, "invalid_invitation");
      const address = body.email.trim().toLowerCase();
      const access = body.console_access ?? "none";
      if (!isEmail(address) || (access !== "none" && access !== "view" && access !== "type")) return error(400, "invalid_invitation");
      if (address === email || sql.exec(`SELECT 1 FROM members m LEFT JOIN users u ON u.subject=m.subject
          WHERE m.project=? AND (m.email=? OR u.email=?)`, id, address, address).toArray().length) return error(409, "already_invited");
      if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM members WHERE project=?", id).one().n >= 100) return error(409, "member_limit");
      const membership = randomHex(16);
      sql.exec("INSERT INTO members VALUES (?,?,NULL,?,?)", membership, id, address, access);
      return ok({ membership, status: "invited" }, 201);
    }
    if (collection === "consoles") {
      if (method === "DELETE") {
        sql.exec("DELETE FROM consoles WHERE project=? AND agent=?", id, key);
        return ok();
      }
      const origin = fields(body, ["origin"]) && serverOrigin(body.origin, "wss");
      if (!origin) return error(400, "invalid_origin");
      if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM consoles WHERE project=? AND agent!=? AND expires>?", id, key, Date.now()).one().n >= 64)
        return error(409, "console_limit");
      const expires = Date.now() + leaseMs;
      sql.exec("INSERT OR REPLACE INTO consoles VALUES (?,?,?,?)", id, key, origin, expires);
      return ok({ expires });
    }
    if (method === "PUT") return this.save(actor, body, row);
    sql.exec("DELETE FROM projects WHERE id=?", id);
    return ok();
  }

  private save(actor: Actor, body: unknown, row?: Row): Result {
    const plan = readPlan(body, !!row);
    if (!plan) return error(400, "invalid_plan");
    const { subject, email } = actor;
    const sql = this.sql;
    const id = row?.id ?? randomHex(16);
    if (plan.local_id && sql.exec("SELECT 1 FROM projects WHERE owner=? AND local_id=? AND id!=?", subject, plan.local_id, id).toArray().length)
      return error(409, "already_linked");
    const values = [plan.local_id, plan.name, plan.environment, JSON.stringify(plan)];
    if (row) {
      if ((body as { revision?: number }).revision !== row.revision) return error(409, "stale_revision");
      sql.exec("UPDATE projects SET local_id=?,name=?,environment=?,plan=?,revision=revision+1 WHERE id=?", ...values, id);
    } else {
      if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM projects WHERE owner=?", subject).one().n >= 100) return error(409, "project_limit");
      sql.exec("INSERT INTO projects(id,owner,revision,local_id,name,environment,plan) VALUES (?,?,1,?,?,?,?)", id, subject, ...values);
      sql.exec("INSERT INTO members VALUES (?,?,?,?,'type')", randomHex(16), id, subject, email);
    }
    return this.details({ id, owner: subject, revision: (row?.revision ?? 0) + 1, plan: JSON.stringify(plan) }, true, "type", row ? 200 : 201);
  }

  private details(row: Row, owner: boolean, access: ConsoleAccess, status = 200) {
    const { id, revision } = row;
    const plan: ProjectPlan = JSON.parse(row.plan);
    const consoles = access === "none" ? [] : this.sql.exec<{ agent: string; origin: string; expires: number }>(
      "SELECT agent,origin,expires FROM consoles WHERE project=? AND expires>? ORDER BY agent", id, Date.now(),
    ).toArray().map(({ agent, origin, expires }) => {
      const url = origin + "/" + id + "/consoles/" + agent;
      return { agent, expires, view: url + "/view", ...(access === "type" ? { type: url + "/type" } : {}) };
    });
    const result: ProjectDetails = { id, revision, ...plan, effective_beads_repo: plan.beads_repo ?? plan.base_repo,
      role: owner ? "owner" : "member", consoles };
    if (owner) result.members = this.sql.exec<NonNullable<ProjectDetails["members"]>[number]>(
      `SELECT id AS membership,email,console_access,CASE WHEN subject IS NULL THEN 'invited' ELSE 'accepted' END AS status
      FROM members WHERE project=? AND subject IS NOT ? ORDER BY email`, id, row.owner,
    ).toArray();
    return ok(result, status);
  }
}
