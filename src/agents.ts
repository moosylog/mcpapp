// System agents: service principals that sign in with the OAuth 2.0 client credentials grant (client_secret_basic).
import { random } from './auth';
import { Env, R, STAGES, init, log } from './crm';
import type { SystemProps } from './mcp';
import { AGENT_HARD_DENY, ALL_ACTIONS, ALL_SCOPES, Action, Actor, DataScope, ROLES, Role, SCOPE } from './policy';

const TTL = 600; // seconds. No refresh token: the agent authenticates again.
const PREFIX = 'crms_';
interface Agent { id: string; name: string | null; owner: string; purpose: string | null; role: Role; scopes: string | null; data_scope: string | null; active: number; expires_at: string | null }

const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join('');
const now = () => new Date().toISOString();
const live = (expires: string | null) => !expires || expires > now();
const getAgent = (env: Env, id: string) => env.CRM_DB.prepare('SELECT * FROM agents WHERE id=?').bind(id).first<Agent>();

// What this agent may hold right now: role perms ∩ role agent ceiling ∩ its own grants, minus the hard-deny list.
async function grants(env: Env, g: Agent) {
  const r = await env.CRM_DB.prepare('SELECT * FROM roles WHERE role=?').bind(g.role).first<{ perms: string; agent: string }>();
  const perms: Action[] = JSON.parse(r?.perms ?? '[]'), ceiling: string[] = JSON.parse(r?.agent ?? '[]'), own: string[] | null = g.scopes ? JSON.parse(g.scopes) : null;
  const scopes = ALL_ACTIONS.filter((x) => perms.includes(x) && !AGENT_HARD_DENY.includes(x)).map((x) => SCOPE[x]).filter((s) => ceiling.includes(s) && (!own || own.includes(s)));
  return { perms, scopes };
}
const actorFor = (g: Agent, perms: Action[], ceiling: string[], scopes: string[], credentialId: string, tokenId: string): Actor => ({
  userId: `agent:${g.id}`, role: g.role, channel: 'mcp_system', scopes, perms, ceiling,
  agent: { id: g.id, owner: g.owner, credentialId, tokenId, dataScope: JSON.parse(g.data_scope || '{}') as DataScope },
});

export async function loadSystemActor(env: Env, p: SystemProps): Promise<Actor | null> {
  await init(env);
  const g = await getAgent(env, p.agentId);
  const c = await env.CRM_DB.prepare('SELECT * FROM agent_credentials WHERE id=? AND agent_id=?').bind(p.credentialId, p.agentId).first<{ expires_at: string | null; revoked_at: string | null }>();
  if (!g?.active || !live(g.expires_at) || !c || c.revoked_at || !live(c.expires_at)) return null;
  const { perms, scopes } = await grants(env, g);
  return actorFor(g, perms, scopes, p.scopes, p.credentialId, p.tokenId);
}

// The library calls this for bearer tokens it did not issue.
export async function resolveSystemToken({ token, env }: { token: string; env: Env }) {
  if (!token.startsWith(PREFIX)) return null;
  const t = await env.OAUTH_KV.get<SystemProps & { resource: string; expires: number }>(`systoken:${await sha256(token)}`, 'json');
  if (!t || t.expires < Date.now()) return null;
  const { resource, expires: _e, ...props } = t;
  return { props, audience: resource };
}

// POST /token with grant_type=client_credentials. Returns null for every other request so the OAuth library handles it.
export async function systemToken(req: Request, env: Env): Promise<Response | null> {
  if (req.method !== 'POST') return null;
  const form = await req.clone().formData().catch(() => null);
  if (form?.get('grant_type') !== 'client_credentials') return null;
  await init(env);
  const origin = req.headers.get('Origin');
  const reply = (body: object, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: {
    'content-type': 'application/json', 'cache-control': 'no-store', ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}), ...extra } });
  const fail = (error: string, error_description: string, status = 400) => reply({ error, error_description }, status, status === 401 ? { 'www-authenticate': 'Basic realm="CRM"' } : {});

  if (form.has('client_secret')) return fail('invalid_request', 'send the client secret in the Authorization header (client_secret_basic), not in the body');
  let id = '', secret = '';
  try {
    const basic = atob(req.headers.get('Authorization')?.match(/^Basic\s+(\S+)$/i)?.[1] ?? '');
    const at = basic.indexOf(':');
    const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, ' ')); // RFC 6749 section 2.3.1
    if (at > 0) { id = dec(basic.slice(0, at)); secret = dec(basic.slice(at + 1)); }
  } catch { /* malformed header: rejected below */ }
  if (!id || !secret) return fail('invalid_client', 'client authentication with HTTP Basic is required', 401);

  const g = await getAgent(env, id);
  const c = await env.CRM_DB.prepare('SELECT * FROM agent_credentials WHERE agent_id=? AND secret_hash=? AND revoked_at IS NULL').bind(id, await sha256(secret)).first<{ id: string; expires_at: string | null }>();
  const tokenId = random().slice(0, 16);
  const note = async (allowed: boolean, detail: string, scopes: string[] = []) => {
    if (g) await log(env, actorFor(g, [], [], scopes, c?.id ?? '', allowed ? tokenId : ''), 'token:issue', allowed, detail);
  };
  // One message for every authentication failure; the audit log records the real reason.
  const reason = !g ? 'unknown client' : !c ? 'wrong or revoked secret' : !g.active ? 'agent disabled' : !live(g.expires_at) ? 'agent expired' : !live(c.expires_at) ? 'secret expired' : '';
  if (reason) { await note(false, reason); return fail('invalid_client', 'client authentication failed', 401); }

  const resource = `${new URL(req.url).origin}/mcp`;
  const asked = form.getAll('resource').map(String);
  if (asked.some((r) => r !== resource)) { await note(false, `wrong resource ${asked.join(' ')}`); return fail('invalid_target', `resource must be ${resource}`); }
  const { scopes: allowed } = await grants(env, g!);
  const wanted = String(form.get('scope') ?? '').split(/\s+/).filter(Boolean);
  const scopes = wanted.length ? allowed.filter((s) => wanted.includes(s)) : allowed;
  if (!scopes.length) { await note(false, `no grantable scope in '${wanted.join(' ')}'`); return fail('invalid_scope', 'this agent is not granted any of the requested scopes'); }

  const token = PREFIX + random();
  const props: SystemProps = { kind: 'system', agentId: id, scopes, credentialId: c!.id, tokenId };
  await env.OAUTH_KV.put(`systoken:${await sha256(token)}`, JSON.stringify({ ...props, resource, expires: Date.now() + TTL * 1000 }), { expirationTtl: TTL });
  await env.OAUTH_KV.put(`sysconn:${id}:${tokenId}`, '1', { expirationTtl: TTL, metadata: { issued: Date.now(), cred: c!.id } }); // lets Admin list live system connections
  await env.CRM_DB.prepare('UPDATE agents SET last_used_at=? WHERE id=?').bind(now(), id).run();
  await note(true, `token issued for ${scopes.join(' ')}`, scopes);
  return reply({ access_token: token, token_type: 'Bearer', expires_in: TTL, scope: scopes.join(' ') });
}

export async function patchMetadata(res: Response): Promise<Response> {
  if (!res.ok) return res;
  const m: any = await res.json();
  const add = (k: string, v: string) => { m[k] = [...new Set([...(m[k] ?? []), v])]; };
  add('grant_types_supported', 'client_credentials');
  add('token_endpoint_auth_methods_supported', 'client_secret_basic');
  const headers = new Headers(res.headers); headers.delete('content-length');
  return new Response(JSON.stringify(m), { status: res.status, headers });
}

/* ------------------------------------------------------------------ admin API (used by the System agents tab) */

// New secret, shown once. By default the newest previous secret keeps working for rotation; replace=true revokes all of them.
export async function rotateSecret(env: Env, a: Actor, b: Record<string, any>): Promise<R> {
  if (a.role !== 'admin') return { ok: false, error: 'admin only' };
  const id = String(b.id ?? ''), days = Number(b.days ?? 90);
  if (!(await getAgent(env, id))) return { ok: false, error: `agent '${id}' not found`, code: 'not_found' };
  if (!Number.isFinite(days) || days < 0 || days > 365) return { ok: false, error: 'days must be between 0 and 365', code: 'invalid' };
  const db = env.CRM_DB, secret = random(), credentialId = random().slice(0, 16);
  const old = (await db.prepare('SELECT id FROM agent_credentials WHERE agent_id=? AND revoked_at IS NULL ORDER BY created_at DESC, rowid DESC').bind(id).all<{ id: string }>()).results;
  for (const c of old.slice(b.replace ? 0 : 1)) await db.prepare('UPDATE agent_credentials SET revoked_at=? WHERE id=?').bind(now(), c.id).run();
  const expires = new Date(Date.now() + days * 864e5).toISOString(); // days=0 makes an already expired secret, for the demo
  await db.prepare('INSERT INTO agent_credentials (id,agent_id,secret_hash,created_at,expires_at) VALUES (?,?,?,?,?)').bind(credentialId, id, await sha256(secret), now(), expires).run();
  await log(env, a, 'agent:secret', true, `new secret ${credentialId} for ${id}${b.replace ? ', older ones revoked' : ''}`);
  return { ok: true, data: { clientId: id, clientSecret: secret, credentialId, expiresAt: expires } };
}

export async function manageAgent(env: Env, a: Actor, b: Record<string, any>): Promise<R> {
  if (a.role !== 'admin') return { ok: false, error: 'admin only' };
  if (typeof b.active !== 'boolean') return { ok: false, error: 'active must be true or false', code: 'invalid' };
  const r = await env.CRM_DB.prepare('UPDATE agents SET active=? WHERE id=?').bind(b.active ? 1 : 0, String(b.id)).run();
  if (!r.meta.changes) return { ok: false, error: `agent '${b.id}' not found`, code: 'not_found' };
  await log(env, a, 'agent:update', true, `${b.active ? 'enabled' : 'disabled'} ${b.id}`);
  return { ok: true, data: { id: b.id, active: b.active } };
}

/* ------------------------------------------------------------------ list, create, edit */

const ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const HARD_DENY_SCOPES = AGENT_HARD_DENY.map((x) => SCOPE[x]);
const invalid = (error: string): R<never> => ({ ok: false, error, code: 'invalid' });
interface Cred { id: string; agent_id: string; created_at: string; expires_at: string | null; revoked_at: string | null }
const credStatus = (c: Cred) => (c.revoked_at ? 'revoked' : !live(c.expires_at) ? 'expired' : 'active');

// Everything the System agents tab shows. Secrets are never included: only a hash is stored.
export async function listAgents(env: Env) {
  await init(env);
  const db = env.CRM_DB;
  const rows = (await db.prepare('SELECT * FROM agents ORDER BY id').all<Agent & { created_at: string; last_used_at: string | null }>()).results;
  const creds = (await db.prepare('SELECT id,agent_id,created_at,expires_at,revoked_at FROM agent_credentials ORDER BY created_at DESC, rowid DESC').all<Cred>()).results;
  const out = [];
  for (const g of rows) {
    const mine = creds.filter((c) => c.agent_id === g.id);
    const usable = mine.some((c) => credStatus(c) === 'active');
    const status = !g.active ? 'disabled' : !live(g.expires_at) ? 'expired' : usable ? 'active' : mine.some((c) => !c.revoked_at) ? 'secret_expired' : 'no_secret';
    out.push({
      id: g.id, name: g.name || g.id, owner: g.owner, purpose: g.purpose ?? '', role: g.role,
      scopes: g.scopes ? (JSON.parse(g.scopes) as string[]) : null, // null: whatever the role's agent ceiling allows
      effectiveScopes: (await grants(env, g)).scopes, dataScope: JSON.parse(g.data_scope || '{}') as DataScope,
      active: !!g.active, expiresAt: g.expires_at, createdAt: g.created_at, lastUsedAt: g.last_used_at, status,
      credentials: mine.slice(0, 6).map((c) => ({ id: c.id, createdAt: c.created_at, expiresAt: c.expires_at, revokedAt: c.revoked_at, status: credStatus(c) })),
    });
  }
  return out;
}

type Config = { name?: string; owner?: string; purpose?: string; role?: Role; scopes?: string[] | null; data_scope?: DataScope; expires_at?: string | null };
// Checks the editable fields. Only fields that are present are returned, so an edit can change one thing.
async function readConfig(env: Env, b: Record<string, any>): Promise<{ error: string } | { v: Config }> {
  const v: Config = {};
  if ('name' in b) { v.name = String(b.name ?? '').trim(); if (v.name.length > 80) return { error: 'name can be at most 80 characters' }; }
  if ('purpose' in b) { v.purpose = String(b.purpose ?? '').trim(); if (v.purpose.length > 200) return { error: 'purpose can be at most 200 characters' }; }
  if ('owner' in b) {
    v.owner = String(b.owner ?? '').trim().toLowerCase();
    if (!(await env.CRM_DB.prepare('SELECT 1 FROM users WHERE id=?').bind(v.owner).first())) return { error: 'the owner must be an existing user' };
  }
  if ('role' in b) { if (!(ROLES as readonly string[]).includes(String(b.role))) return { error: 'unknown role' }; v.role = b.role; }
  if ('scopes' in b && b.scopes !== null) {
    if (!Array.isArray(b.scopes)) return { error: 'scopes must be a list' };
    const bad = b.scopes.filter((x: unknown) => !ALL_SCOPES.includes(String(x)));
    if (bad.length) return { error: `unknown scope ${bad.join(', ')}` };
    const never = b.scopes.filter((x: string) => HARD_DENY_SCOPES.includes(x));
    if (never.length) return { error: `${never.join(', ')} can never be granted to a system agent` };
    if (!b.scopes.length) return { error: 'grant at least one permission' };
    v.scopes = ALL_SCOPES.filter((x) => b.scopes.includes(x));
  } else if ('scopes' in b) v.scopes = null;
  if ('dataScope' in b || 'data_scope' in b) {
    const d = ('dataScope' in b ? b.dataScope : b.data_scope) as Record<string, unknown>, out: DataScope = {};
    if (!d || typeof d !== 'object' || Array.isArray(d)) return { error: 'data scope must be an object (use {} for no limit)' };
    if (d.accounts !== undefined) {
      if (!Array.isArray(d.accounts) || d.accounts.length > 50 || d.accounts.some((x) => typeof x !== 'string' || !x.trim() || x.length > 80)) return { error: 'accounts must be a list of up to 50 names' };
      out.accounts = [...new Set(d.accounts.map((x: string) => x.trim()))];
    }
    if (d.stages !== undefined) {
      if (!Array.isArray(d.stages) || d.stages.some((x) => !(STAGES as readonly string[]).includes(String(x)))) return { error: `stages must come from: ${STAGES.join(', ')}` };
      out.stages = STAGES.filter((x) => (d.stages as string[]).includes(x));
    }
    v.data_scope = out;
  }
  if ('expires' in b || 'expires_at' in b) {
    const raw = 'expires' in b ? b.expires : b.expires_at; // null removes the expiry
    if (raw === null || raw === '') v.expires_at = null;
    else {
      const t = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(raw)) ? `${raw}T23:59:59.999Z` : String(raw)); // a plain date means the end of that day
      if (Number.isNaN(t.getTime())) return { error: 'expiry must be a date such as 2027-06-30' };
      v.expires_at = t.toISOString();
    }
  }
  return { v };
}

export async function createAgent(env: Env, a: Actor, b: Record<string, any>): Promise<R> {
  if (a.role !== 'admin') return { ok: false, error: 'admin only' };
  await init(env);
  const id = String(b.id ?? '').trim().toLowerCase();
  if (!ID_RE.test(id)) return invalid('client ID must be 3 to 40 lowercase letters, digits or hyphens, and cannot start or end with a hyphen');
  if (await getAgent(env, id)) return invalid(`client ID '${id}' is already taken`);
  for (const k of ['owner', 'role', 'scopes']) if (!(k in b) || b[k] === undefined) return invalid(`${k} is required`);
  if (b.scopes === null) return invalid('choose the permissions to grant');
  const days = b.secret === false ? 0 : Number(b.days ?? 90);
  if (!Number.isFinite(days) || days < 0 || days > 365) return invalid('days must be between 0 and 365');
  const r = await readConfig(env, b);
  if ('error' in r) return invalid(r.error);
  const v = r.v;
  await env.CRM_DB.prepare('INSERT INTO agents (id,name,owner,purpose,role,scopes,data_scope,active,expires_at,created_at) VALUES (?,?,?,?,?,?,?,1,?,?)')
    .bind(id, v.name || id, v.owner, v.purpose ?? '', v.role, JSON.stringify(v.scopes), JSON.stringify(v.data_scope ?? {}), v.expires_at ?? null, now()).run();
  await log(env, a, 'agent:create', true, `created ${id} (role ${v.role}, owner ${v.owner})`);
  const agent = (await listAgents(env)).find((x) => x.id === id);
  if (b.secret === false) return { ok: true, data: { agent } };
  const s = await rotateSecret(env, a, { id, days });
  return s.ok ? { ok: true, data: { agent: (await listAgents(env)).find((x) => x.id === id), secret: s.data } } : s;
}

// Changes role, grants, data scope, owner, purpose, name or expiry. Takes effect on the agent's next call, even with a live token.
export async function updateAgent(env: Env, a: Actor, b: Record<string, any>): Promise<R> {
  if (a.role !== 'admin') return { ok: false, error: 'admin only' };
  await init(env);
  const id = String(b.id ?? ''), old = await getAgent(env, id);
  if (!old) return { ok: false, error: `agent '${id}' not found`, code: 'not_found' };
  const r = await readConfig(env, b);
  if ('error' in r) return invalid(r.error);
  const v = r.v, sets: string[] = [], vals: unknown[] = [], changed: string[] = [];
  const set = (col: string, value: unknown, label: string, same: boolean) => { if (!same) { sets.push(`${col}=?`); vals.push(value); changed.push(label); } };
  if (v.name !== undefined) set('name', v.name || id, 'name', (old.name || id) === (v.name || id));
  if (v.purpose !== undefined) set('purpose', v.purpose, 'purpose', (old.purpose ?? '') === v.purpose);
  if (v.owner !== undefined) set('owner', v.owner, `owner ${old.owner} to ${v.owner}`, old.owner === v.owner);
  if (v.role !== undefined) set('role', v.role, `role ${old.role} to ${v.role}`, old.role === v.role);
  if (v.scopes !== undefined) { const j = v.scopes && JSON.stringify(v.scopes); set('scopes', j, 'permissions', (old.scopes ?? null) === (j ?? null)); }
  if (v.data_scope !== undefined) { const j = JSON.stringify(v.data_scope); set('data_scope', j, 'data scope', JSON.stringify(JSON.parse(old.data_scope || '{}')) === j); }
  if (v.expires_at !== undefined) set('expires_at', v.expires_at, v.expires_at ? `expiry ${v.expires_at.slice(0, 10)}` : 'expiry removed', (old.expires_at ?? null) === v.expires_at);
  if (sets.length) {
    await env.CRM_DB.prepare(`UPDATE agents SET ${sets.join(',')} WHERE id=?`).bind(...vals, id).run();
    await log(env, a, 'agent:update', true, `changed ${id}: ${changed.join(', ')}`);
  }
  return { ok: true, data: { agent: (await listAgents(env)).find((x) => x.id === id) } };
}

// Revokes one credential, for example the old secret once a rotation is finished.
export async function revokeCredential(env: Env, a: Actor, b: Record<string, any>): Promise<R> {
  if (a.role !== 'admin') return { ok: false, error: 'admin only' };
  const r = await env.CRM_DB.prepare('UPDATE agent_credentials SET revoked_at=? WHERE id=? AND agent_id=? AND revoked_at IS NULL').bind(now(), String(b.credentialId), String(b.id)).run();
  if (!r.meta.changes) return { ok: false, error: 'no such active secret for that agent', code: 'not_found' };
  await log(env, a, 'agent:secret', true, `revoked secret ${b.credentialId} of ${b.id}`);
  return { ok: true, data: { id: b.id, credentialId: b.credentialId } };
}
