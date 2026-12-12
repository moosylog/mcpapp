import { BREAK_GLASS_ID, ensureBreakGlass, getUser, hashPassword } from './auth';
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { Actor, Action, ALL_ACTIONS, GROUPS, ROLES, ROLE_PERMS, SCOPE, SCOPE_LABEL, SEED_CEILING, SEED_USERS, decide, inScope, maskEmail, maskPhone } from './policy';

export interface Env { CRM_DB: D1Database; OAUTH_KV: KVNamespace; OAUTH_PROVIDER: OAuthHelpers; DEMO_PASSWORD?: string; BREAK_GLASS_PASSWORD?: string }
export type R<T = unknown> = { ok: true; data: T } | { ok: false; error: string; code?: 'denied' | 'not_found' | 'invalid' };
export const STAGES = ['Prospecting', 'Qualified', 'Proposal', 'Negotiation', 'Closed Won', 'Closed Lost'] as const;
export const STAGE_PROB: Record<string, number> = { Prospecting: 10, Qualified: 25, Proposal: 50, Negotiation: 75, 'Closed Won': 100, 'Closed Lost': 0 };
export const CONTACT_STATUSES = ['Lead', 'Customer', 'Inactive'] as const;
type In = Record<string, any>;

const ok = <T>(data: T): R<T> => ({ ok: true, data });
const denied = (error: string): R<never> => ({ ok: false, error, code: 'denied' });
const missing = (error: string): R<never> => ({ ok: false, error, code: 'not_found' });
const invalid = (error: string): R<never> => ({ ok: false, error, code: 'invalid' });
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

/* ------------------------------------------------------------------ schema + seed */

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)',
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, title TEXT, role TEXT, active INTEGER DEFAULT 1, agent_enabled INTEGER DEFAULT 1, pw TEXT, fails INTEGER DEFAULT 0, locked_until INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS roles (role TEXT PRIMARY KEY, perms TEXT, agent TEXT)',
  'CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT, account TEXT, owner_id TEXT, is_public INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS deals (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, account TEXT, amount INTEGER, stage TEXT, owner_id TEXT, contact_email TEXT)',
  'CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, done INTEGER DEFAULT 0, owner_id TEXT)',
  'CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, deal_id INTEGER, body TEXT)',
  'CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT DEFAULT CURRENT_TIMESTAMP, channel TEXT, user_id TEXT, action TEXT, allowed INTEGER, detail TEXT)',
  'CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT, owner TEXT, purpose TEXT, role TEXT, scopes TEXT, data_scope TEXT, active INTEGER DEFAULT 1, expires_at TEXT, created_at TEXT, last_used_at TEXT)',
  'CREATE TABLE IF NOT EXISTS agent_credentials (id TEXT PRIMARY KEY, agent_id TEXT, secret_hash TEXT, created_at TEXT, expires_at TEXT, revoked_at TEXT)',
];
// Demo system agents. They have no secret until an admin creates one. `scopes` narrows the role's agent ceiling, never widens it.
// [id, owner, purpose, role, scopes, data scope, active, expires_at]
const SEED_AGENTS: [string, string, string, string, string[] | null, object, number, string | null][] = [
  ['pipeline-bot', 'bob', 'Reads deals and updates stages for a set of accounts', 'sales_rep', ['crm:deals.read', 'crm:deals.write'], { accounts: ['Acme Corp', 'Globex', 'Initech'] }, 1, null],
  ['enrichment-agent', 'charlie', 'Reads and creates contacts', 'sales_rep', ['crm:contacts.read', 'crm:contacts.create'], {}, 1, null],
  ['report-agent', 'diana', 'Read-only deal reporting, masked emails', 'auditor', ['crm:deals.read'], {}, 1, null],
  ['disabled-bot', 'alice', 'Demo: a disabled agent', 'auditor', null, {}, 0, null],
  ['expired-bot', 'alice', 'Demo: an expired agent', 'auditor', null, {}, 1, '2026-01-01T00:00:00.000Z'],
];
// Columns added after the first release. ALTER TABLE keeps data in databases created by older versions.
const COLUMNS: Record<string, [string, string][]> = {
  contacts: [['phone', 'TEXT'], ['job_title', 'TEXT'], ['status', 'TEXT'], ['created_at', 'TEXT'], ['updated_at', 'TEXT'], ['updated_by', 'TEXT'], ['via', 'TEXT']],
  deals: [['contact_id', 'INTEGER'], ['close_date', 'TEXT'], ['created_at', 'TEXT'], ['updated_at', 'TEXT'], ['updated_by', 'TEXT'], ['via', 'TEXT']],
  audit: [['principal_type', 'TEXT'], ['agent_id', 'TEXT'], ['owner', 'TEXT'], ['credential_id', 'TEXT'], ['token_id', 'TEXT']],
  tasks: [['due_date', 'TEXT'], ['contact_id', 'INTEGER'], ['deal_id', 'INTEGER'], ['created_at', 'TEXT'], ['updated_at', 'TEXT'], ['updated_by', 'TEXT'], ['via', 'TEXT']],
  notes: [['contact_id', 'INTEGER'], ['author_id', 'TEXT'], ['confidential', 'INTEGER DEFAULT 0'], ['created_at', 'TEXT'], ['via', 'TEXT']],
};
const OLD_ACTIONS: Action[] = ['deals:read', 'deals:update', 'deals:delete', 'contacts:read', 'contacts:create', 'notes:read_confidential'];
const SCHEMA_VERSION = 2;

async function columnsOf(db: D1Database, table: string): Promise<string[]> {
  return (await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map((r) => r.name);
}
async function ensureColumns(db: D1Database) {
  for (const [table, cols] of Object.entries(COLUMNS)) {
    const have = await columnsOf(db, table);
    for (const [name, type] of cols) if (!have.includes(name)) await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`).run().catch(() => {}); // another isolate may have added it
  }
}
const metaGet = (db: D1Database, k: string) => db.prepare('SELECT v FROM meta WHERE k=?').bind(k).first<{ v: string }>().then((r) => r?.v ?? null);
const metaSet = (db: D1Database, k: string, v: string) => db.prepare('INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, v).run();

function seedStatements(db: D1Database) {
  const t = now();
  const p = (sql: string, ...b: any[]) => db.prepare(sql).bind(...b);
  const contacts: any[][] = [
    [1, 'Jane Doe', 'jane.doe@acme.com', 'Acme Corp', 'alice', 1, '+1 415 555 0142', 'VP Procurement', 'Customer'],
    [2, 'John Smith', 'john.smith@globex.com', 'Globex', 'bob', 1, '+1 212 555 0170', 'Head of IT', 'Lead'],
    [3, 'Peter Gibbons', 'peter@initech.com', 'Initech', 'bob', 0, '+1 512 555 0119', 'Engineering Manager', 'Lead'],
    [4, 'Albert Wesker', 'wesker@umbrella.com', 'Umbrella Inc', 'charlie', 0, '+1 617 555 0133', 'Research Director', 'Lead'],
    [5, 'Gavin Belson', 'gavin@hooli.com', 'Hooli', 'alice', 0, '+1 650 555 0101', 'CEO', 'Customer'],
    [6, 'Dana Reyes', 'dana.reyes@globex.com', 'Globex', 'bob', 1, '+1 212 555 0188', 'Finance Controller', 'Lead'],
    [7, 'Priya Nair', 'priya.nair@initech.com', 'Initech', 'bob', 0, '+1 512 555 0127', 'CTO', 'Lead'],
    [8, 'Marcus Webb', 'marcus.webb@stark.example', 'Stark Industries', 'charlie', 1, '+1 310 555 0164', 'COO', 'Lead'],
  ];
  const deals: any[][] = [
    [1, 'Acme Platform Renewal', 'Acme Corp', 240000, 'Negotiation', 'alice', 'jane.doe@acme.com', 1, day(21)],
    [2, 'Globex Expansion', 'Globex', 85000, 'Proposal', 'bob', 'john.smith@globex.com', 2, day(35)],
    [3, 'Initech Pilot', 'Initech', 32000, 'Qualified', 'bob', 'peter@initech.com', 3, day(50)],
    [4, 'Umbrella Data Suite', 'Umbrella Inc', 150000, 'Prospecting', 'charlie', 'wesker@umbrella.com', 4, day(90)],
    [5, 'Hooli Advisory Retainer', 'Hooli', 1200000, 'Negotiation', 'alice', 'gavin@hooli.com', 5, day(30)],
    [6, 'Stark Analytics Pilot', 'Stark Industries', 54000, 'Qualified', 'charlie', 'marcus.webb@stark.example', 8, day(60)],
    [7, 'Globex Support Upgrade', 'Globex', 18000, 'Closed Won', 'bob', 'dana.reyes@globex.com', 6, day(-12)],
  ];
  const tasks: any[][] = [
    [1, 'Send revised proposal to Globex', day(2), 0, 'bob', 2, 2], [2, 'Follow up with Initech on pilot scope', day(-1), 0, 'bob', 3, 3],
    [3, 'Book discovery call with Umbrella', day(0), 0, 'charlie', 4, 4], [4, 'Prepare Acme renewal pricing options', day(3), 0, 'alice', 1, 1],
    [5, 'Send intro email to Stark Industries', day(1), 0, 'charlie', 8, 6], [6, 'Log Globex support upgrade in billing', day(-10), 1, 'bob', 6, 7],
    [7, 'Quarterly pipeline review', day(5), 0, 'alice', null, null],
  ];
  const notes: any[][] = [
    [1, 5, 5, 'CONFIDENTIAL M&A: Hooli target valuation 1.9B, board vote pending. Do not disclose.', 'alice', 1],
    [2, 1, 1, 'CONFIDENTIAL: Acme CFO hinted at a 15% discount ceiling; walk-away price 210k.', 'alice', 1],
    [3, 2, 2, 'John wants SSO and audit logs in the proposal. Budget approved for Q1.', 'bob', 0],
    [4, 3, 3, 'Peter is the champion. Security questionnaire has to be answered before procurement starts.', 'bob', 0],
    [5, 4, 4, 'Cold intro from the conference. Interested in a data suite demo, no budget owner identified yet.', 'charlie', 0],
  ];
  return [
    ...contacts.map((c) => p('INSERT OR IGNORE INTO contacts (id,name,email,account,owner_id,is_public,phone,job_title,status,created_at,updated_at,updated_by,via) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', ...c, t, t, c[4], 'web_ui')),
    ...deals.map((d) => p('INSERT OR IGNORE INTO deals (id,name,account,amount,stage,owner_id,contact_email,contact_id,close_date,created_at,updated_at,updated_by,via) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', ...d, t, t, d[5], 'web_ui')),
    ...tasks.map((x) => p('INSERT OR IGNORE INTO tasks (id,title,due_date,done,owner_id,contact_id,deal_id,created_at,updated_at,updated_by,via) VALUES (?,?,?,?,?,?,?,?,?,?,?)', ...x, t, t, x[4], 'web_ui')),
    ...notes.map((n) => p('INSERT OR IGNORE INTO notes (id,deal_id,contact_id,body,author_id,confidential,created_at,via) VALUES (?,?,?,?,?,?,?,?)', ...n, t, 'web_ui')),
  ];
}

async function migrateRoles(db: D1Database) {
  // Roles saved by an older version only know the original six actions. Add the defaults for the new ones; never touch what an admin chose.
  const oldScopes = OLD_ACTIONS.map((x) => SCOPE[x]);
  for (const r of (await db.prepare('SELECT * FROM roles').all<{ role: string; perms: string; agent: string }>()).results) {
    if (!(ROLES as readonly string[]).includes(r.role)) continue;
    const role = r.role as (typeof ROLES)[number];
    const perms = [...new Set([...JSON.parse(r.perms || '[]'), ...ROLE_PERMS[role].filter((x) => !OLD_ACTIONS.includes(x))])];
    const agent = [...new Set([...JSON.parse(r.agent || '[]'), ...SEED_CEILING[role].filter((x) => !oldScopes.includes(x))])];
    await db.prepare('UPDATE roles SET perms=?, agent=? WHERE role=?').bind(JSON.stringify(perms), JSON.stringify(agent), role).run();
  }
}

let ready: Promise<void> | null = null;
export function init(env: Env, force = false): Promise<void> {
  if (!ready || force) ready = run(env, force).catch((e) => { ready = null; throw e; });
  return ready;
}
async function run(env: Env, force: boolean) {
  const db = env.CRM_DB;
  if (force) await db.batch(['deals', 'contacts', 'tasks', 'notes', 'audit'].map((t) => db.prepare(`DROP TABLE IF EXISTS ${t}`)));
  // A reset restores the demo agents to their starting setup. Agents an admin created, and every secret, stay.
  if (force) await db.batch(SEED_AGENTS.map((x) => db.prepare('DELETE FROM agents WHERE id=?').bind(x[0])));
  const hadNotes = (await columnsOf(db, 'notes')).length > 0;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  const legacyNotes = hadNotes && !(await columnsOf(db, 'notes')).includes('confidential');
  await ensureColumns(db);
  if (legacyNotes) await db.prepare('UPDATE notes SET confidential=1').run(); // every note in v1 was confidential
  await db.prepare("UPDATE contacts SET status='Lead' WHERE status IS NULL OR status=''").run(); // contacts from v1 have no status yet

  await db.batch(ROLES.map((r) => db.prepare('INSERT OR IGNORE INTO roles VALUES (?,?,?)').bind(r, JSON.stringify(ROLE_PERMS[r]), JSON.stringify(SEED_CEILING[r]))));
  if (Number((await metaGet(db, 'schema')) ?? 0) < SCHEMA_VERSION) { await migrateRoles(db); await metaSet(db, 'schema', String(SCHEMA_VERSION)); }

  if (!(await db.prepare('SELECT 1 FROM users LIMIT 1').first())) {
    const pw = await hashPassword(env.DEMO_PASSWORD || 'demo1234');
    await db.batch(SEED_USERS.map(([id, name, title, role]) => db.prepare('INSERT OR IGNORE INTO users (id,name,title,role,pw) VALUES (?,?,?,?,?)').bind(id, name, title, role, pw)));
  }
  await db.batch(SEED_AGENTS.map(([id, owner, purpose, role, scopes, data, active, expires]) => db.prepare('INSERT OR IGNORE INTO agents (id,name,owner,purpose,role,scopes,data_scope,active,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(id, id, owner, purpose, role, scopes && JSON.stringify(scopes), JSON.stringify(data), active, expires, now())));
  await ensureBreakGlass(env); // after seeding, so a fresh database still gets its demo users
  if (force || !(await metaGet(db, 'seeded'))) {
    const empty = !(await db.prepare('SELECT 1 FROM deals LIMIT 1').first()) && !(await db.prepare('SELECT 1 FROM contacts LIMIT 1').first());
    if (force || empty) await db.batch(seedStatements(db));
    await metaSet(db, 'seeded', '1');
  }
}
// Also restore role permissions and agent ceilings, otherwise an emptied ceiling survives a "reset".
export async function reset(env: Env) { await env.CRM_DB.prepare('DELETE FROM roles').run(); await init(env, true); }

/* ------------------------------------------------------------------ audit + guards */

export async function log(env: Env, a: Actor, action: string, allowed: boolean, detail: string) {
  const db = env.CRM_DB;
  const g = a.agent, type = g ? 'system' : a.channel === 'web_ui' ? 'user' : 'delegated';
  await db.prepare('INSERT INTO audit (channel,user_id,action,allowed,detail,principal_type,agent_id,owner,credential_id,token_id) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(a.channel, a.userId, action, allowed ? 1 : 0, detail.slice(0, 400), type, g?.id ?? null, g?.owner ?? null, g?.credentialId ?? null, g?.tokenId ?? null).run();
  if (Math.random() < 0.02) await db.prepare('DELETE FROM audit WHERE id < (SELECT MAX(id) - 5000 FROM audit)').run(); // keep the trail bounded
}
type Res = Parameters<typeof decide>[2];
async function gate(env: Env, a: Actor, action: Action, detail: string, res?: Res): Promise<string | null> {
  const d = decide(a, action, res);
  await log(env, a, action, d.allowed, d.allowed ? detail : `${detail} (${d.reason})`);
  return d.allowed ? null : d.reason!;
}
const can = (a: Actor, x: Action, res?: { owner_id?: string | null }) => decide(a, x, res).allowed;

type Table = 'contacts' | 'deals' | 'tasks' | 'notes';
const LABEL: Record<Table, string> = { contacts: 'contact', deals: 'deal', tasks: 'task', notes: 'note' };
const ownerOf = (t: Table, row: any) => (t === 'notes' ? row.author_id : row.owner_id);
// Rows an actor must not know exist.
function visible(a: Actor, t: Table, row: any) {
  if (a.agent && (t === 'contacts' || t === 'deals') && !inScope(a.agent.dataScope, row)) return false;
  if (t === 'contacts' && a.role === 'contractor') return !!row.is_public;
  if (t === 'notes' && row.confidential) return can(a, 'notes:read_confidential');
  return true;
}
// Load a row and decide in one step. A caller without the role permission learns nothing about whether the row exists.
async function guard(env: Env, a: Actor, action: Action, t: Table, id: number, detail: string): Promise<{ row: any } | { err: R<never> }> {
  await init(env);
  if (!Number.isInteger(id) || id < 1) return { err: invalid('id must be a positive integer') };
  if (!can(a, action)) return { err: denied((await gate(env, a, action, detail))!) };
  const row = await env.CRM_DB.prepare(`SELECT * FROM ${t} WHERE id=?`).bind(id).first<any>();
  if (!row || !visible(a, t, row)) {
    if (!a.agent) return { err: missing(`${LABEL[t]} ${id} not found`) };
    // Same answer for "missing" and "out of scope", so an agent cannot probe for rows. The refusal is logged.
    const why = `${LABEL[t]} ${id} is outside this agent's data scope or does not exist`;
    await log(env, a, action, false, `${detail} (${why})`);
    return { err: denied(why) };
  }
  const err = await gate(env, a, action, detail, { owner_id: ownerOf(t, row), account: row.account, stage: row.stage });
  return err ? { err: denied(err) } : { row };
}

/* ------------------------------------------------------------------ validation helpers */

const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const truthy = (v: any) => v === true || v === 1 || v === '1' || v === 'true';
const like = (q: string) => `%${String(q).trim().replace(/[\\%_]/g, '\\$&')}%`;
const page = (f: In) => ({ limit: Math.min(Math.max(Number(f.limit) || 50, 1), 500), offset: Math.max(Number(f.offset) || 0, 0) });

function text(b: In, k: string, max: number, v: In, errs: string[], required = false) {
  if (b[k] === undefined) { if (required) errs.push(`${k} is required`); return; }
  const s = String(b[k] ?? '').trim();
  if (required && !s) errs.push(`${k} cannot be empty`);
  else if (s.length > max) errs.push(`${k} is too long (max ${max} characters)`);
  else v[k] = s;
}
function oneOf(b: In, k: string, list: readonly string[], v: In, errs: string[]) {
  if (b[k] === undefined) return;
  if (!list.includes(b[k])) errs.push(`${k} must be one of: ${list.join(', ')}`); else v[k] = b[k];
}
function date(b: In, k: string, v: In, errs: string[]) {
  if (b[k] === undefined) return;
  const s = String(b[k] ?? '').trim();
  if (s && !isDate(s)) errs.push(`${k} must look like 2026-03-31`); else v[k] = s || null;
}
function email(b: In, k: string, v: In, errs: string[]) {
  if (b[k] === undefined) return;
  const s = String(b[k] ?? '').trim().toLowerCase();
  if (s && (s.length > 200 || !isEmail(s))) errs.push(`${k} is not a valid email address`); else v[k] = s;
}
const done = (v: In, errs: string[]): { v: In } | R<never> => (errs.length ? invalid(errs.join('; ')) : { v });
const isErr = (x: any): x is R<never> => x && x.ok === false;

function readContact(b: In, create: boolean) {
  const v: In = {}, e: string[] = [];
  text(b, 'name', 120, v, e, create); email(b, 'email', v, e); text(b, 'phone', 40, v, e); text(b, 'job_title', 100, v, e); text(b, 'account', 120, v, e); oneOf(b, 'status', CONTACT_STATUSES, v, e);
  if (b.is_public !== undefined) v.is_public = truthy(b.is_public) ? 1 : 0;
  if (create && !b.name) e.push('name is required');
  return done(v, e);
}
function readDeal(b: In, create: boolean) {
  const v: In = {}, e: string[] = [];
  text(b, 'name', 200, v, e, create); text(b, 'account', 120, v, e); oneOf(b, 'stage', STAGES, v, e); date(b, 'close_date', v, e); email(b, 'contact_email', v, e);
  if (b.amount !== undefined) { const n = Number(b.amount); if (!Number.isFinite(n) || n < 0 || n > 1e12) e.push('amount must be a number from 0 to 1,000,000,000,000'); else v.amount = Math.round(n); }
  return done(v, e);
}
function readTask(b: In, create: boolean) {
  const v: In = {}, e: string[] = [];
  text(b, 'title', 200, v, e, create); date(b, 'due_date', v, e);
  if (b.done !== undefined) v.done = truthy(b.done) ? 1 : 0;
  return done(v, e);
}
const changedKeys = (before: In, v: In) => Object.keys(v).filter((k) => String(v[k] ?? '') !== String(before[k] ?? ''));

// Only admins may hand a record to someone else.
async function outOfScope(env: Env, a: Actor, action: Action, row: { account?: string | null; stage?: string | null }, detail: string) {
  return a.agent ? gate(env, a, action, detail, { account: row.account ?? '', stage: row.stage }) : null;
}
function scopeWhere(a: Actor, t: 'contacts' | 'deals', c: string[], b: any[]) {
  const d = a.agent?.dataScope;
  for (const [col, list] of [['account', d?.accounts], ['stage', t === 'deals' ? d?.stages : undefined]] as const) {
    if (!list) continue;
    c.push(list.length ? `${col} COLLATE NOCASE IN (${list.map(() => '?').join(',')})` : '1=0');
    b.push(...list);
  }
}
async function resolveOwner(env: Env, a: Actor, wanted: any): Promise<string | undefined | R<never>> {
  if (wanted === undefined || wanted === null || wanted === '') return undefined;
  const id = String(wanted).trim().toLowerCase();
  if (id === a.userId) return id;
  if (a.role !== 'admin' || a.agent) return denied('only admins can assign records to another owner');
  const u = await env.CRM_DB.prepare('SELECT 1 FROM users WHERE id=? AND active=1').bind(id).first();
  return u ? id : invalid(`owner '${id}' is not an active user`);
}
// Links to other records must point at something the actor may see.
async function linkContact(env: Env, a: Actor, id: any): Promise<number | null | R<never>> {
  if (id === null || id === '' ) return null;
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) return invalid('contact_id must be a positive integer');
  const row = await env.CRM_DB.prepare('SELECT * FROM contacts WHERE id=?').bind(n).first<any>();
  return row && can(a, 'contacts:read') && visible(a, 'contacts', row) ? n : invalid(`contact ${n} not found`);
}
async function linkDeal(env: Env, a: Actor, id: any): Promise<number | null | R<never>> {
  if (id === null || id === '') return null;
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) return invalid('deal_id must be a positive integer');
  const row = await env.CRM_DB.prepare('SELECT id FROM deals WHERE id=?').bind(n).first();
  return row && can(a, 'deals:read') ? n : invalid(`deal ${n} not found`);
}
async function insert(env: Env, a: Actor, table: Table, v: In, extra: In = {}) {
  const all: In = { ...v, ...extra, created_at: now(), updated_at: now(), updated_by: a.userId, via: a.channel };
  if (table === 'notes') { delete all.updated_at; delete all.updated_by; }
  const cols = Object.keys(all);
  const r = await env.CRM_DB.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...cols.map((c) => all[c] ?? null)).run();
  return env.CRM_DB.prepare(`SELECT * FROM ${table} WHERE id=?`).bind(r.meta.last_row_id).first<any>();
}
async function update(env: Env, a: Actor, table: Table, id: number, v: In) {
  const cols = Object.keys(v);
  await env.CRM_DB.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c}=?`).join(',')}, updated_at=?, updated_by=?, via=? WHERE id=?`).bind(...cols.map((c) => v[c] ?? null), now(), a.userId, a.channel, id).run();
  return env.CRM_DB.prepare(`SELECT * FROM ${table} WHERE id=?`).bind(id).first<any>();
}

// Auditor agents see masked contact details.
const maskDeal = (a: Actor, d: any) => (a.channel !== 'web_ui' && a.role === 'auditor' ? { ...d, contact_email: maskEmail(d.contact_email) } : d);
const maskContact = (a: Actor, c: any) => (a.channel !== 'web_ui' && a.role === 'auditor' ? { ...c, email: maskEmail(c.email), phone: maskPhone(c.phone) } : c);

/* ------------------------------------------------------------------ contacts */

const CONTACT_FIELDS = ['name', 'email', 'phone', 'job_title', 'account', 'status', 'is_public', 'owner_id'];
const used = (b: In, fields: string[]) => fields.filter((f) => b[f] !== undefined).join(', ') || 'no fields';

export async function listContacts(env: Env, a: Actor, f: In = {}): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'contacts:read', `list contacts${f.query ? ` matching "${String(f.query).slice(0, 60)}"` : ''}`); if (err) return denied(err);
  const c: string[] = [], b: any[] = [];
  if (a.role === 'contractor') c.push('is_public=1');
  scopeWhere(a, 'contacts', c, b);
  if (f.query) { const l = like(f.query); c.push("(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR account LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR job_title LIKE ? ESCAPE '\\')"); b.push(l, l, l, l, l); }
  if (f.status) { c.push('status=?'); b.push(f.status); }
  if (f.account) { c.push('account=? COLLATE NOCASE'); b.push(f.account); }
  if (f.owner_id) { c.push('owner_id=?'); b.push(f.owner_id === 'me' ? a.userId : f.owner_id); }
  const w = c.length ? `WHERE ${c.join(' AND ')}` : '', { limit, offset } = page(f);
  const total = (await env.CRM_DB.prepare(`SELECT COUNT(*) n FROM contacts ${w}`).bind(...b).first<{ n: number }>())!.n;
  const { results } = await env.CRM_DB.prepare(`SELECT * FROM contacts ${w} ORDER BY name COLLATE NOCASE, id LIMIT ? OFFSET ?`).bind(...b, limit, offset).all<any>();
  return ok({ total, count: results.length, offset, items: results.map((x) => maskContact(a, x)) });
}
export async function getContact(env: Env, a: Actor, id: number): Promise<R> {
  const g = await guardRead(env, a, 'contacts:read', 'contacts', id, `get contact ${id}`); if ('err' in g) return g.err;
  const c = g.row, db = env.CRM_DB, hidden: string[] = [];
  const rel = async <T>(action: Action, name: string, sql: string, ...b: any[]) => { if (!can(a, action)) { hidden.push(name); return undefined; } return (await db.prepare(sql).bind(...b).all<any>()).results as T[]; };
  const deals = await rel<any>('deals:read', 'deals', 'SELECT * FROM deals WHERE contact_id=? ORDER BY id', id);
  const tasks = await rel<any>('tasks:read', 'tasks', 'SELECT * FROM tasks WHERE contact_id=? ORDER BY done, due_date, id', id);
  const notes = await rel<any>('notes:read', 'notes', `SELECT * FROM notes WHERE contact_id=? ${can(a, 'notes:read_confidential') ? '' : 'AND confidential=0'} ORDER BY id DESC`, id);
  return ok({ contact: maskContact(a, c), deals: deals?.filter((d) => visible(a, 'deals', d)).map((d) => maskDeal(a, d)), tasks, notes, ...(hidden.length ? { not_included_because_of_permissions: hidden } : {}) });
}
// Read-style guard: only the role/scope check, no row ownership.
async function guardRead(env: Env, a: Actor, action: Action, t: Table, id: number, detail: string): Promise<{ row: any } | { err: R<never> }> {
  return guard(env, a, action, t, id, detail);
}

async function createContactRow(env: Env, a: Actor, c: In): Promise<R> {
  const p = readContact(c, true); if (isErr(p)) return p;
  const owner = await resolveOwner(env, a, c.owner_id); if (isErr(owner)) return owner;
  if (p.v.email) {
    const dup = await env.CRM_DB.prepare('SELECT * FROM contacts WHERE email=? COLLATE NOCASE').bind(p.v.email).first<any>();
    if (dup) return invalid(`a contact with this email already exists${visible(a, 'contacts', dup) && can(a, 'contacts:read') ? ` (id ${dup.id}, ${dup.name})` : ''}`);
  }
  const e = await outOfScope(env, a, 'contacts:create', { account: p.v.account }, `create contact in account '${p.v.account ?? ''}'`); if (e) return denied(e);
  const row = await insert(env, a, 'contacts', { status: 'Lead', is_public: 0, ...p.v }, { owner_id: owner ?? a.userId });
  return ok(maskContact(a, row));
}
export async function createContact(env: Env, a: Actor, c: In): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'contacts:create', `create contact ${String(c.name ?? '').slice(0, 80)}`); if (err) return denied(err);
  return createContactRow(env, a, c);
}
export async function importContacts(env: Env, a: Actor, rows: In[]): Promise<R> {
  await init(env);
  if (!Array.isArray(rows) || !rows.length) return invalid('no rows to import');
  if (rows.length > 200) return invalid('import up to 200 contacts at a time');
  const err = await gate(env, a, 'contacts:create', `import ${rows.length} contacts`); if (err) return denied(err);
  const created: any[] = [], skipped: { row: number; error: string }[] = [];
  for (const [i, r] of rows.entries()) { const res = await createContactRow(env, a, r); res.ok ? created.push(res.data) : skipped.push({ row: i + 1, error: res.error }); }
  return ok({ created: created.length, skipped, items: created });
}
export async function updateContact(env: Env, a: Actor, id: number, b: In): Promise<R> {
  const g = await guard(env, a, 'contacts:update', 'contacts', id, `update contact ${id} (${used(b, CONTACT_FIELDS)})`); if ('err' in g) return g.err;
  const p = readContact(b, false); if (isErr(p)) return p;
  const owner = await resolveOwner(env, a, b.owner_id); if (isErr(owner)) return owner;
  if (owner) p.v.owner_id = owner;
  if (p.v.email && p.v.email !== g.row.email) {
    const dup = await env.CRM_DB.prepare('SELECT id FROM contacts WHERE email=? COLLATE NOCASE AND id<>?').bind(p.v.email, id).first<any>();
    if (dup) return invalid(`another contact already uses this email (id ${dup.id})`);
  }
  const e = await outOfScope(env, a, 'contacts:update', { account: p.v.account ?? g.row.account }, `move contact ${id} to another account`); if (e) return denied(e);
  const changed = changedKeys(g.row, p.v);
  if (!changed.length) return ok({ ...maskContact(a, g.row), unchanged: true });
  return ok(maskContact(a, await update(env, a, 'contacts', id, Object.fromEntries(changed.map((k) => [k, p.v[k]])))));
}
export async function deleteContact(env: Env, a: Actor, id: number): Promise<R> {
  const g = await guard(env, a, 'contacts:delete', 'contacts', id, `delete contact ${id}`); if ('err' in g) return g.err;
  const db = env.CRM_DB;
  await db.batch([
    db.prepare('UPDATE deals SET contact_id=NULL WHERE contact_id=?').bind(id), db.prepare('UPDATE tasks SET contact_id=NULL WHERE contact_id=?').bind(id),
    db.prepare('UPDATE notes SET contact_id=NULL WHERE contact_id=?').bind(id), db.prepare('DELETE FROM notes WHERE contact_id IS NULL AND deal_id IS NULL AND confidential=0'),
    db.prepare('DELETE FROM contacts WHERE id=?').bind(id),
  ]);
  await log(env, a, 'contacts:delete', true, `deleted contact ${id} "${g.row.name}"`);
  return ok({ deleted: id, name: g.row.name });
}

/* ------------------------------------------------------------------ deals */

const DEAL_FIELDS = ['name', 'account', 'amount', 'stage', 'close_date', 'contact_id', 'contact_email', 'owner_id'];

export async function listDeals(env: Env, a: Actor, f: In = {}): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'deals:read', `list deals${f.query ? ` matching "${String(f.query).slice(0, 60)}"` : ''}`); if (err) return denied(err);
  const c: string[] = [], b: any[] = [];
  scopeWhere(a, 'deals', c, b);
  if (f.query) { const l = like(f.query); c.push("(name LIKE ? ESCAPE '\\' OR account LIKE ? ESCAPE '\\' OR contact_email LIKE ? ESCAPE '\\')"); b.push(l, l, l); }
  if (f.stage) { c.push('stage=?'); b.push(f.stage); }
  if (f.open === true) c.push("stage NOT LIKE 'Closed%'");
  if (f.owner_id) { c.push('owner_id=?'); b.push(f.owner_id === 'me' ? a.userId : f.owner_id); }
  if (f.contact_id) { c.push('contact_id=?'); b.push(Number(f.contact_id)); }
  const w = c.length ? `WHERE ${c.join(' AND ')}` : '', { limit, offset } = page(f);
  const total = (await env.CRM_DB.prepare(`SELECT COUNT(*) n FROM deals ${w}`).bind(...b).first<{ n: number }>())!.n;
  const { results } = await env.CRM_DB.prepare(`SELECT * FROM deals ${w} ORDER BY id LIMIT ? OFFSET ?`).bind(...b, limit, offset).all<any>();
  return ok({ total, count: results.length, offset, items: results.map((d) => maskDeal(a, d)) });
}
export async function getDeal(env: Env, a: Actor, id: number): Promise<R> {
  const g = await guardRead(env, a, 'deals:read', 'deals', id, `get deal ${id}`); if ('err' in g) return g.err;
  const db = env.CRM_DB, hidden: string[] = [];
  const contact = g.row.contact_id && can(a, 'contacts:read') ? await db.prepare('SELECT * FROM contacts WHERE id=?').bind(g.row.contact_id).first<any>() : null;
  if (!can(a, 'contacts:read')) hidden.push('contact');
  let tasks, notes;
  if (can(a, 'tasks:read')) tasks = (await db.prepare('SELECT * FROM tasks WHERE deal_id=? ORDER BY done, due_date, id').bind(id).all<any>()).results; else hidden.push('tasks');
  if (can(a, 'notes:read')) notes = (await db.prepare(`SELECT * FROM notes WHERE deal_id=? ${can(a, 'notes:read_confidential') ? '' : 'AND confidential=0'} ORDER BY id DESC`).bind(id).all<any>()).results; else hidden.push('notes');
  return ok({ deal: maskDeal(a, g.row), contact: contact && visible(a, 'contacts', contact) ? maskContact(a, contact) : null, tasks, notes, ...(hidden.length ? { not_included_because_of_permissions: hidden } : {}) });
}
export async function createDeal(env: Env, a: Actor, b: In): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'deals:create', `create deal ${String(b.name ?? '').slice(0, 80)}`); if (err) return denied(err);
  const p = readDeal(b, true); if (isErr(p)) return p;
  const owner = await resolveOwner(env, a, b.owner_id); if (isErr(owner)) return owner;
  const cid = await linkContact(env, a, b.contact_id); if (isErr(cid)) return cid;
  if (cid) {
    const c = await env.CRM_DB.prepare('SELECT email,account FROM contacts WHERE id=?').bind(cid).first<any>();
    if (p.v.contact_email === undefined) p.v.contact_email = c.email;
    if (p.v.account === undefined) p.v.account = c.account;
  }
  const e = await outOfScope(env, a, 'deals:create', { account: p.v.account, stage: p.v.stage ?? 'Prospecting' }, `create deal in account '${p.v.account ?? ''}'`); if (e) return denied(e);
  const row = await insert(env, a, 'deals', { account: '', amount: 0, stage: 'Prospecting', contact_email: '', ...p.v }, { owner_id: owner ?? a.userId, contact_id: cid ?? null });
  return ok(maskDeal(a, row));
}
export async function updateDeal(env: Env, a: Actor, id: number, b: In, detail?: string): Promise<R> {
  const g = await guard(env, a, 'deals:update', 'deals', id, detail ?? `update deal ${id} (${used(b, DEAL_FIELDS)})`); if ('err' in g) return g.err;
  const p = readDeal(b, false); if (isErr(p)) return p;
  const owner = await resolveOwner(env, a, b.owner_id); if (isErr(owner)) return owner;
  if (owner) p.v.owner_id = owner;
  if (b.contact_id !== undefined) {
    const cid = await linkContact(env, a, b.contact_id); if (isErr(cid)) return cid;
    p.v.contact_id = cid;
    if (cid && b.contact_email === undefined) p.v.contact_email = (await env.CRM_DB.prepare('SELECT email FROM contacts WHERE id=?').bind(cid).first<any>())!.email;
  }
  if (p.v.stage && p.v.stage !== g.row.stage && p.v.stage.startsWith('Closed') && b.close_date === undefined) p.v.close_date = today();
  const e = await outOfScope(env, a, 'deals:update', { account: p.v.account ?? g.row.account, stage: p.v.stage ?? g.row.stage }, `move deal ${id} out of scope`); if (e) return denied(e);
  const changed = changedKeys(g.row, p.v);
  if (!changed.length) return ok({ ...maskDeal(a, g.row), unchanged: true });
  return ok(maskDeal(a, await update(env, a, 'deals', id, Object.fromEntries(changed.map((k) => [k, p.v[k]])))));
}
export async function updateStage(env: Env, a: Actor, id: number, stage: string): Promise<R> {
  if (!(STAGES as readonly string[]).includes(stage)) { await init(env); return invalid(`invalid stage '${stage}'`); }
  const r = await updateDeal(env, a, id, { stage }, `deal ${id} -> ${stage}`);
  return r.ok ? ok({ id, stage }) : r;
}
export async function deleteDeal(env: Env, a: Actor, id: number): Promise<R> {
  const g = await guard(env, a, 'deals:delete', 'deals', id, `delete deal ${id}`); if ('err' in g) return g.err;
  const db = env.CRM_DB;
  await db.batch([
    db.prepare('UPDATE tasks SET deal_id=NULL WHERE deal_id=?').bind(id), db.prepare('UPDATE notes SET deal_id=NULL WHERE deal_id=?').bind(id),
    db.prepare('DELETE FROM notes WHERE contact_id IS NULL AND deal_id IS NULL AND confidential=0'), db.prepare('DELETE FROM deals WHERE id=?').bind(id),
  ]);
  await log(env, a, 'deals:delete', true, `deleted deal ${id} "${g.row.name}"`);
  return ok({ deleted: id, name: g.row.name });
}

/* ------------------------------------------------------------------ tasks */

const TASK_FIELDS = ['title', 'due_date', 'done', 'contact_id', 'deal_id', 'owner_id'];

export async function listTasks(env: Env, a: Actor, f: In = {}): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'tasks:read', 'list tasks'); if (err) return denied(err);
  const c: string[] = [], b: any[] = [], status = f.status ?? 'open';
  if (status === 'open') c.push('done=0'); else if (status === 'done') c.push('done=1');
  if (f.owner_id) { c.push('owner_id=?'); b.push(f.owner_id === 'me' ? a.userId : f.owner_id); }
  if (f.due_before) { c.push("due_date<>'' AND due_date<=?"); b.push(f.due_before); }
  if (f.contact_id) { c.push('contact_id=?'); b.push(Number(f.contact_id)); }
  if (f.deal_id) { c.push('deal_id=?'); b.push(Number(f.deal_id)); }
  if (f.query) { c.push("title LIKE ? ESCAPE '\\'"); b.push(like(f.query)); }
  const w = c.length ? `WHERE ${c.join(' AND ')}` : '', { limit, offset } = page(f);
  const total = (await env.CRM_DB.prepare(`SELECT COUNT(*) n FROM tasks ${w}`).bind(...b).first<{ n: number }>())!.n;
  const { results } = await env.CRM_DB.prepare(`SELECT * FROM tasks ${w} ORDER BY done, (due_date IS NULL OR due_date=''), due_date, id LIMIT ? OFFSET ?`).bind(...b, limit, offset).all<any>();
  return ok({ total, count: results.length, offset, today: today(), items: results });
}
export async function createTask(env: Env, a: Actor, b: In): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'tasks:create', `create task ${String(b.title ?? '').slice(0, 80)}`); if (err) return denied(err);
  const p = readTask(b, true); if (isErr(p)) return p;
  const owner = await resolveOwner(env, a, b.owner_id); if (isErr(owner)) return owner;
  const cid = await linkContact(env, a, b.contact_id ?? null); if (isErr(cid)) return cid;
  const did = await linkDeal(env, a, b.deal_id ?? null); if (isErr(did)) return did;
  return ok(await insert(env, a, 'tasks', { done: 0, due_date: null, ...p.v }, { owner_id: owner ?? a.userId, contact_id: cid, deal_id: did }));
}
export async function updateTask(env: Env, a: Actor, id: number, b: In): Promise<R> {
  const g = await guard(env, a, 'tasks:update', 'tasks', id, `update task ${id} (${used(b, TASK_FIELDS)})`); if ('err' in g) return g.err;
  const p = readTask(b, false); if (isErr(p)) return p;
  const owner = await resolveOwner(env, a, b.owner_id); if (isErr(owner)) return owner;
  if (owner) p.v.owner_id = owner;
  if (b.contact_id !== undefined) { const cid = await linkContact(env, a, b.contact_id); if (isErr(cid)) return cid; p.v.contact_id = cid; }
  if (b.deal_id !== undefined) { const did = await linkDeal(env, a, b.deal_id); if (isErr(did)) return did; p.v.deal_id = did; }
  const changed = changedKeys(g.row, p.v);
  if (!changed.length) return ok({ ...g.row, unchanged: true });
  return ok(await update(env, a, 'tasks', id, Object.fromEntries(changed.map((k) => [k, p.v[k]]))));
}
export async function deleteTask(env: Env, a: Actor, id: number): Promise<R> {
  const g = await guard(env, a, 'tasks:delete', 'tasks', id, `delete task ${id}`); if ('err' in g) return g.err;
  await env.CRM_DB.prepare('DELETE FROM tasks WHERE id=?').bind(id).run();
  await log(env, a, 'tasks:delete', true, `deleted task ${id} "${g.row.title}"`);
  return ok({ deleted: id, title: g.row.title });
}

/* ------------------------------------------------------------------ notes */

export async function listNotes(env: Env, a: Actor, f: In = {}): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'notes:read', 'list notes'); if (err) return denied(err);
  const c = ['confidential=0'], b: any[] = [];
  if (f.contact_id) { c.push('contact_id=?'); b.push(Number(f.contact_id)); }
  if (f.deal_id) { c.push('deal_id=?'); b.push(Number(f.deal_id)); }
  const { limit, offset } = page(f);
  const { results } = await env.CRM_DB.prepare(`SELECT * FROM notes WHERE ${c.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(...b, limit, offset).all<any>();
  return ok({ count: results.length, offset, items: results });
}
export async function addNote(env: Env, a: Actor, b: In): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'notes:create', `add note${b.contact_id ? ` to contact ${b.contact_id}` : ''}${b.deal_id ? ` to deal ${b.deal_id}` : ''}`); if (err) return denied(err);
  const body = String(b.body ?? '').trim();
  if (!body) return invalid('body is required');
  if (body.length > 4000) return invalid('body is too long (max 4000 characters)');
  if (!b.contact_id && !b.deal_id) return invalid('attach the note to a contact_id or a deal_id');
  const confidential = truthy(b.confidential) ? 1 : 0;
  if (confidential) { const e = await gate(env, a, 'notes:read_confidential', 'create confidential note'); if (e) return denied(e); }
  const cid = await linkContact(env, a, b.contact_id ?? null); if (isErr(cid)) return cid;
  const did = await linkDeal(env, a, b.deal_id ?? null); if (isErr(did)) return did;
  return ok(await insert(env, a, 'notes', { body, confidential }, { contact_id: cid, deal_id: did, author_id: a.userId }));
}
export async function deleteNote(env: Env, a: Actor, id: number): Promise<R> {
  const g = await guard(env, a, 'notes:delete', 'notes', id, `delete note ${id}`); if ('err' in g) return g.err;
  await env.CRM_DB.prepare('DELETE FROM notes WHERE id=?').bind(id).run();
  return ok({ deleted: id });
}
export async function readNotes(env: Env, a: Actor): Promise<R> {
  await init(env);
  const err = await gate(env, a, 'notes:read_confidential', 'read confidential notes'); if (err) return denied(err);
  return ok((await env.CRM_DB.prepare('SELECT * FROM notes WHERE confidential=1 ORDER BY id').all()).results);
}

/* ------------------------------------------------------------------ search, summary, export */

export async function searchAll(env: Env, a: Actor, query: string, limit = 10): Promise<R> {
  await init(env);
  const q = String(query ?? '').trim();
  if (!q) return invalid('query is required');
  const f = { query: q, limit: Math.min(limit, 25), status: undefined }, out: In = {}, skipped: string[] = [];
  const run = async (key: string, action: Action, fn: () => Promise<R>) => {
    if (!can(a, action)) { skipped.push(`${key}: ${SCOPE[action]} not available`); return; }
    const r = await fn(); if (r.ok) out[key] = (r.data as any).items;
  };
  await run('contacts', 'contacts:read', () => listContacts(env, a, f));
  await run('deals', 'deals:read', () => listDeals(env, a, f));
  await run('tasks', 'tasks:read', () => listTasks(env, a, { ...f, status: 'all' }));
  if (!Object.keys(out).length) return denied(`this session can search none of contacts, deals or tasks (${skipped.join('; ')})`);
  return ok({ ...out, ...(skipped.length ? { skipped } : {}) });
}

export function pipelineStats(deals: any[]) {
  const open = deals.filter((d) => !String(d.stage).startsWith('Closed')), won = deals.filter((d) => d.stage === 'Closed Won'), lost = deals.filter((d) => d.stage === 'Closed Lost');
  const sum = (l: any[], w = (_: any) => 1) => l.reduce((t, d) => t + Number(d.amount || 0) * w(d), 0);
  return {
    open_count: open.length, open_value: sum(open), weighted_value: Math.round(sum(open, (d) => (STAGE_PROB[d.stage] ?? 0) / 100)),
    won_count: won.length, won_value: sum(won), lost_count: lost.length, lost_value: sum(lost),
    by_stage: STAGES.map((s) => ({ stage: s, count: deals.filter((d) => d.stage === s).length, value: sum(deals.filter((d) => d.stage === s)) })),
  };
}
export async function summary(env: Env, a: Actor): Promise<R> {
  await init(env);
  const parts = { deals: can(a, 'deals:read'), tasks: can(a, 'tasks:read'), contacts: can(a, 'contacts:read') };
  if (!Object.values(parts).some(Boolean)) return denied((await gate(env, a, 'deals:read', 'crm summary'))!);
  await log(env, a, 'summary', true, 'crm summary');
  const db = env.CRM_DB, out: In = { as_of: today() };
  if (parts.deals) out.pipeline = pipelineStats((await db.prepare('SELECT * FROM deals').all<any>()).results.filter((d) => visible(a, 'deals', d)));
  if (parts.tasks) {
    const t = (await db.prepare('SELECT * FROM tasks WHERE done=0').all<any>()).results;
    out.tasks = { open: t.length, overdue: t.filter((x) => x.due_date && x.due_date < today()).length, due_today: t.filter((x) => x.due_date === today()).length, mine_open: t.filter((x) => x.owner_id === a.userId).length };
  }
  if (parts.contacts) out.contacts = { total: (await db.prepare('SELECT * FROM contacts').all<any>()).results.filter((x) => visible(a, 'contacts', x)).length };
  return ok(out);
}

const csvCell = (v: any) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export async function exportCsv(env: Env, a: Actor, kind: string): Promise<R<{ name: string; csv: string }>> {
  await init(env);
  const spec: Record<string, { action: Action; sql: string; cols: string[] }> = {
    contacts: { action: 'contacts:read', sql: `SELECT * FROM contacts ${a.role === 'contractor' ? 'WHERE is_public=1' : ''} ORDER BY name COLLATE NOCASE`, cols: ['id', 'name', 'email', 'phone', 'job_title', 'account', 'status', 'owner_id', 'is_public', 'created_at', 'updated_at'] },
    deals: { action: 'deals:read', sql: 'SELECT * FROM deals ORDER BY id', cols: ['id', 'name', 'account', 'amount', 'stage', 'owner_id', 'contact_email', 'close_date', 'created_at', 'updated_at'] },
    tasks: { action: 'tasks:read', sql: 'SELECT * FROM tasks ORDER BY id', cols: ['id', 'title', 'due_date', 'done', 'owner_id', 'contact_id', 'deal_id', 'created_at', 'updated_at'] },
  };
  const s = spec[kind]; if (!s) return invalid('unknown export');
  const err = await gate(env, a, s.action, `export ${kind} as CSV`); if (err) return denied(err);
  const rows = (await env.CRM_DB.prepare(s.sql).all<any>()).results;
  return ok({ name: `${kind}-${today()}.csv`, csv: [s.cols.join(','), ...rows.map((r) => s.cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n' });
}

/* ------------------------------------------------------------------ audit query */

// Filtered activity for the Activity tab. Admins see every principal; everyone else sees their own rows.
// Query: channel=web_ui|mcp_agent|mcp_system, agent=<system agent id>, denied=1, limit (default 100, at most 500).
export async function auditList(env: Env, a: Actor, qs: URLSearchParams) {
  await init(env);
  const where: string[] = [], bind: unknown[] = [];
  if (a.role !== 'admin') { where.push('user_id=?'); bind.push(a.userId); }
  const channel = qs.get('channel');
  if (channel && ['web_ui', 'mcp_agent', 'mcp_system'].includes(channel)) { where.push('channel=?'); bind.push(channel); }
  const agent = qs.get('agent');
  if (agent) { where.push('agent_id=?'); bind.push(agent); }
  if (qs.get('denied') === '1') where.push('allowed=0');
  const limit = Math.min(500, Math.max(1, Number(qs.get('limit')) || 100));
  return (await env.CRM_DB.prepare(`SELECT * FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).bind(...bind, limit).all<any>()).results;
}

/* ------------------------------------------------------------------ web UI snapshot */

// Read-only snapshot for the web UI (no audit noise).
export async function state(env: Env, a: Actor) {
  await init(env);
  const q = (sql: string, ...b: any[]) => env.CRM_DB.prepare(sql).bind(...b).all<any>().then((r) => r.results);
  const row = (t: Table, r: any) => ({ ...r, canEdit: can(a, `${t}:update` as Action, { owner_id: ownerOf(t, r) }), canDelete: can(a, `${t}:delete` as Action, { owner_id: ownerOf(t, r) }) });
  const contacts = can(a, 'contacts:read') ? (await q(`SELECT * FROM contacts ${a.role === 'contractor' ? 'WHERE is_public=1' : ''} ORDER BY name COLLATE NOCASE LIMIT 1000`)).map((r) => row('contacts', r)) : [];
  const deals = can(a, 'deals:read') ? (await q('SELECT * FROM deals ORDER BY id LIMIT 1000')).map((r) => row('deals', r)) : [];
  const tasks = can(a, 'tasks:read') ? (await q("SELECT * FROM tasks ORDER BY done, (due_date IS NULL OR due_date=''), due_date, id LIMIT 1000")).map((r) => row('tasks', r)) : [];
  const notes = can(a, 'notes:read') || can(a, 'notes:read_confidential')
    ? (await q('SELECT * FROM notes ORDER BY id DESC LIMIT 1000')).filter((n) => (n.confidential ? can(a, 'notes:read_confidential') : can(a, 'notes:read'))).map((n) => ({ ...n, canDelete: can(a, 'notes:delete', { owner_id: n.author_id }) }))
    : [];
  const audit = a.role === 'admin' ? await q('SELECT * FROM audit ORDER BY id DESC LIMIT 100') : await q('SELECT * FROM audit WHERE user_id=? ORDER BY id DESC LIMIT 100', a.userId);
  const perms = ALL_ACTIONS.map((x) => ({ action: x, scope: SCOPE[x], label: SCOPE_LABEL[SCOPE[x]], web: a.perms.includes(x), mcp: a.ceiling.includes(SCOPE[x]) }));
  const team = a.role === 'contractor' ? [] : await q('SELECT id,name FROM users WHERE active=1 ORDER BY name');
  const me = await getUser(env, a.userId);
  return {
    me: { id: a.userId, name: me!.name, title: me!.title, role: a.role, fixed: a.userId === BREAK_GLASS_ID },
    team, deals, contacts, tasks, notes, audit, perms, groups: GROUPS,
    can: { createContact: can(a, 'contacts:create'), createDeal: can(a, 'deals:create'), createTask: can(a, 'tasks:create'), addNote: can(a, 'notes:create'), confidential: can(a, 'notes:read_confidential'), assignOwner: a.role === 'admin' },
    meta: { stages: STAGES, statuses: CONTACT_STATUSES, probability: STAGE_PROB, today: today() },
  };
}
