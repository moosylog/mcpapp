import { ensureBreakGlass, getUser, hashPassword } from './auth';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { Actor, Action, ALL_ACTIONS, ROLES, ROLE_PERMS, SCOPE, SEED_CEILING, SEED_USERS, decide, maskEmail } from './policy';

export interface Env { CRM_DB: D1Database; OAUTH_KV: KVNamespace; OAUTH_PROVIDER: OAuthHelpers; DEMO_PASSWORD?: string; BREAK_GLASS_PASSWORD?: string }
export type R<T = unknown> = { ok: true; data: T } | { ok: false; error: string; denied?: boolean };
export const STAGES = ['Prospecting', 'Qualified', 'Proposal', 'Negotiation', 'Closed Won', 'Closed Lost'] as const;

const SEED = [
  'DROP TABLE IF EXISTS deals', 'DROP TABLE IF EXISTS contacts', 'DROP TABLE IF EXISTS notes', 'DROP TABLE IF EXISTS audit',
  'CREATE TABLE deals (id INTEGER PRIMARY KEY, name TEXT, account TEXT, amount INTEGER, stage TEXT, owner_id TEXT, contact_email TEXT)',
  'CREATE TABLE contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT, account TEXT, owner_id TEXT, is_public INTEGER DEFAULT 0)',
  'CREATE TABLE notes (id INTEGER PRIMARY KEY, deal_id INTEGER, body TEXT)',
  'CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT CURRENT_TIMESTAMP, channel TEXT, user_id TEXT, action TEXT, allowed INTEGER, detail TEXT)',
  "INSERT INTO deals VALUES (1,'Acme Platform Renewal','Acme Corp',240000,'Negotiation','alice','jane.doe@acme.com'),(2,'Globex Expansion','Globex',85000,'Proposal','bob','john.smith@globex.com'),(3,'Initech Pilot','Initech',32000,'Qualified','bob','peter@initech.com'),(4,'Umbrella Data Suite','Umbrella Inc',150000,'Prospecting','charlie','wesker@umbrella.com'),(5,'Hooli Advisory Retainer','Hooli',1200000,'Negotiation','alice','gavin@hooli.com')",
  "INSERT INTO contacts (name,email,account,owner_id,is_public) VALUES ('Jane Doe','jane.doe@acme.com','Acme Corp','alice',1),('John Smith','john.smith@globex.com','Globex','bob',1),('Peter Gibbons','peter@initech.com','Initech','bob',0),('Albert Wesker','wesker@umbrella.com','Umbrella Inc','charlie',0)",
  "INSERT INTO notes VALUES (1,5,'CONFIDENTIAL M&A: Hooli target valuation 1.9B, board vote pending. Do not disclose.'),(2,1,'CONFIDENTIAL: Acme CFO hinted at a 15% discount ceiling; walk-away price 210k.')",
];

let ready = false;
async function initAuth(env: Env) {
  const db = env.CRM_DB;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, title TEXT, role TEXT, active INTEGER DEFAULT 1, agent_enabled INTEGER DEFAULT 1, pw TEXT, fails INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0)'),
    db.prepare('CREATE TABLE IF NOT EXISTS roles (role TEXT PRIMARY KEY, perms TEXT, agent TEXT)'),
    ...ROLES.map((r) => db.prepare('INSERT OR IGNORE INTO roles VALUES (?,?,?)').bind(r, JSON.stringify(ROLE_PERMS[r]), JSON.stringify(SEED_CEILING[r]))),
  ]);
  if (!(await db.prepare('SELECT 1 FROM users LIMIT 1').first()))
    for (const [id, name, title, role] of SEED_USERS)
      await db.prepare('INSERT OR IGNORE INTO users (id,name,title,role,pw) VALUES (?,?,?,?,?)').bind(id, name, title, role, await hashPassword(env.DEMO_PASSWORD || 'demo1234')).run();
  await ensureBreakGlass(env); // after seeding, so a fresh database still gets its demo users
}
export async function init(env: Env, force = false) {
  if (ready && !force) return;
  await initAuth(env);
  const seeded = await env.CRM_DB.prepare('SELECT 1 FROM deals LIMIT 1').first().then(() => true, () => false);
  if (force || !seeded) await env.CRM_DB.batch(SEED.map((s) => env.CRM_DB.prepare(s)));
  ready = true;
}

async function log(env: Env, a: Actor, action: string, allowed: boolean, detail: string) {
  await env.CRM_DB.prepare('INSERT INTO audit (channel,user_id,action,allowed,detail) VALUES (?,?,?,?,?)')
    .bind(a.channel, a.userId, action, allowed ? 1 : 0, detail).run();
}
async function gate(env: Env, a: Actor, action: Action, detail: string, res?: { owner_id?: string }): Promise<string | null> {
  const d = decide(a, action, res);
  await log(env, a, action, d.allowed, d.allowed ? detail : `${detail} (${d.reason})`);
  return d.allowed ? null : d.reason!;
}
const mask = (a: Actor, d: any) => (a.channel === 'mcp_agent' && a.role === 'auditor' ? { ...d, contact_email: maskEmail(d.contact_email) } : d);

export async function listDeals(env: Env, a: Actor): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'deals:read', 'list deals'); if (err) return { ok: false, error: err, denied: true };
  const { results } = await env.CRM_DB.prepare('SELECT * FROM deals ORDER BY id').all<any>();
  return { ok: true, data: results.map((d) => mask(a, d)) };
}
export async function updateStage(env: Env, a: Actor, id: number, stage: string): Promise<R> {
  await init(env);
  const deal = await env.CRM_DB.prepare('SELECT * FROM deals WHERE id=?').bind(id).first<any>();
  if (!deal) return { ok: false, error: `deal ${id} not found` };
  if (!(STAGES as readonly string[]).includes(stage)) return { ok: false, error: `invalid stage '${stage}'` };
  const err = await gate(env, a, 'deals:update', `deal ${id} -> ${stage}`, deal); if (err) return { ok: false, error: err, denied: true };
  await env.CRM_DB.prepare('UPDATE deals SET stage=? WHERE id=?').bind(stage, id).run();
  return { ok: true, data: { id, stage } };
}
export async function deleteDeal(env: Env, a: Actor, id: number): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'deals:delete', `delete deal ${id}`); if (err) return { ok: false, error: err, denied: true };
  await env.CRM_DB.prepare('DELETE FROM deals WHERE id=?').bind(id).run();
  return { ok: true, data: { deleted: id } };
}
export async function listContacts(env: Env, a: Actor): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'contacts:read', 'list contacts'); if (err) return { ok: false, error: err, denied: true };
  const q = a.role === 'contractor' ? 'SELECT * FROM contacts WHERE is_public=1' : 'SELECT * FROM contacts';
  return { ok: true, data: (await env.CRM_DB.prepare(q).all()).results };
}
export async function createContact(env: Env, a: Actor, c: { name: string; email: string; account?: string }): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'contacts:create', `create contact ${c.name}`); if (err) return { ok: false, error: err, denied: true };
  await env.CRM_DB.prepare('INSERT INTO contacts (name,email,account,owner_id) VALUES (?,?,?,?)').bind(c.name, c.email, c.account ?? '', a.userId).run();
  return { ok: true, data: { created: c.name } };
}
export async function readNotes(env: Env, a: Actor): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'notes:read_confidential', 'read confidential notes'); if (err) return { ok: false, error: err, denied: true };
  return { ok: true, data: (await env.CRM_DB.prepare('SELECT * FROM notes').all()).results };
}

// Read-only snapshot for the web UI (no audit noise).
export async function state(env: Env, a: Actor) {
  await init(env);
  const can = (x: Action, res?: { owner_id?: string }) => decide(a, x, res).allowed;
  const q = (sql: string) => env.CRM_DB.prepare(sql).all<any>().then((r) => r.results);
  const deals = can('deals:read') ? (await q('SELECT * FROM deals ORDER BY id')).map((d) => ({ ...d, canEdit: can('deals:update', d), canDelete: can('deals:delete') })) : [];
  const contacts = can('contacts:read') ? await q(a.role === 'contractor' ? 'SELECT * FROM contacts WHERE is_public=1' : 'SELECT * FROM contacts') : [];
  const notes = can('notes:read_confidential') ? await q('SELECT * FROM notes') : null;
  const audit = a.role === 'admin' ? await q('SELECT * FROM audit ORDER BY id DESC LIMIT 15')
    : (await env.CRM_DB.prepare('SELECT * FROM audit WHERE user_id=? ORDER BY id DESC LIMIT 15').bind(a.userId).all()).results;
  const perms = ALL_ACTIONS.map((x) => ({ action: x, scope: SCOPE[x], web: a.perms.includes(x), mcp: a.ceiling.includes(SCOPE[x]) }));
  return { me: await getUser(env, a.userId).then((u) => ({ id: a.userId, name: u!.name, title: u!.title, role: a.role })), deals, contacts, notes, audit, perms, canCreateContact: can('contacts:create') };
}
// Also restore role permissions and agent ceilings, otherwise an emptied ceiling survives a "reset".
export async function reset(env: Env) { await env.CRM_DB.prepare('DELETE FROM roles').run(); await init(env, true); }
