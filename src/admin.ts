import { log, type Env } from './crm';
import { BREAK_GLASS_ID, SESSION_TTL, SessionMeta, User, endSession, endSessions, getUser, hashPassword, verifyPassword } from './auth';
import { listAgents } from './agents';
import { ALL_ACTIONS, ALL_SCOPES, Actor, GROUPS, ROLES, SCOPE, SCOPE_LABEL } from './policy';

type Result = { ok: boolean; error?: string; [k: string]: unknown };
const fail = (error: string): Result => ({ ok: false, error });
// The break-glass account is fixed. These come back as 403 so the UI and API clients see a refusal, not a bad request.
const fixed = (what: string): Result => ({ ok: false, error: `'${BREAK_GLASS_ID}' is the break-glass account: ${what}`, code: 'denied' });
const grantsOf = async (env: Env, userId: string) =>
  (await env.OAUTH_PROVIDER.listUserGrants(userId)).items.map((g: any) => ({ id: g.id, userId, client: g.metadata?.client ?? g.clientId, scopes: g.scope, created: g.createdAt, expires: g.expiresAt }));

export async function revokeAll(env: Env, userId: string) {
  for (const g of await grantsOf(env, userId)) await env.OAUTH_PROVIDER.revokeGrant(g.id, userId);
}
// Everyone sees their own connected agents; admins also get users, roles and all grants.
export async function access(env: Env, a: Actor) {
  const actions = ALL_ACTIONS.map((x) => ({ action: x, scope: SCOPE[x], label: SCOPE_LABEL[SCOPE[x]] }));
  if (a.role !== 'admin') return { grants: await grantsOf(env, a.userId), actions, groups: GROUPS };
  const db = env.CRM_DB;
  const users = (await db.prepare('SELECT id,name,title,role,active,agent_enabled,locked_until FROM users ORDER BY name COLLATE NOCASE').all<User>()).results
    .map(({ locked_until, ...u }) => ({ ...u, locked: locked_until > Date.now() }));
  const roles = (await db.prepare('SELECT * FROM roles').all<any>()).results.map((r) => ({ role: r.role, perms: JSON.parse(r.perms), agent: JSON.parse(r.agent) }));
  const owned: Record<string, Record<string, number>> = {};
  for (const t of ['contacts', 'deals', 'tasks'])
    for (const r of (await db.prepare(`SELECT owner_id id, COUNT(*) n FROM ${t} GROUP BY owner_id`).all<{ id: string; n: number }>()).results) (owned[r.id] ??= {})[t] = r.n;
  const grants = (await Promise.all(users.map((u) => grantsOf(env, u.id)))).flat();
  const accounts = (await db.prepare("SELECT DISTINCT account FROM deals WHERE account<>'' UNION SELECT DISTINCT account FROM contacts WHERE account<>'' ORDER BY 1").all<{ account: string }>()).results.map((r) => r.account);
  return { grants, users: users.map((u) => ({ ...u, owned: owned[u.id] ?? {}, fixed: u.id === BREAK_GLASS_ID })), roles, actions, groups: GROUPS, agents: await listAgents(env), accounts };
}
export async function revoke(env: Env, a: Actor, userId: string, grantId: string): Promise<Result> {
  if (userId !== a.userId && a.role !== 'admin') return fail('admin only');
  await env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
  return { ok: true };
}

export async function saveUser(env: Env, a: Actor, b: any): Promise<Result> {
  if (a.role !== 'admin') return fail('admin only');
  const id = String(b.id ?? '').trim().toLowerCase();
  if (id === BREAK_GLASS_ID) return fixed('its password, role and status are fixed and cannot be changed');
  if (!/^[a-z0-9_]{2,20}$/.test(id)) return fail('username must be 2 to 20 letters, digits or _');
  const old = await getUser(env, id);
  if (b.create && old) return fail('that username is taken');
  if (!b.create && !old) return fail('user not found');
  const role = b.role ?? old?.role;
  if (!(ROLES as readonly string[]).includes(role)) return fail('unknown role');
  const active = Number(b.active ?? old?.active ?? 1);
  if (id === a.userId && (!active || role !== 'admin')) return fail('you cannot disable or demote yourself');
  const name = String(b.name ?? old?.name ?? id).trim() || id, title = String(b.title ?? old?.title ?? '').trim();
  if (name.length > 80 || title.length > 80) return fail('name and title can be at most 80 characters');
  if ((!old || b.password) && String(b.password ?? '').length < 8) return fail('password needs at least 8 characters');
  const pw = b.password ? await hashPassword(String(b.password)) : old!.pw;
  await env.CRM_DB.prepare(`INSERT INTO users (id,name,title,role,active,agent_enabled,pw) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,title=excluded.title,role=excluded.role,active=excluded.active,agent_enabled=excluded.agent_enabled,pw=excluded.pw,fails=0,locked_until=0`)
    .bind(id, name, title, role, active, Number(b.agent_enabled ?? old?.agent_enabled ?? 1), pw).run();
  // Disabling an account or changing its password ends its sessions and disconnects its agents.
  if (old && (!active || b.password)) { await endSessions(env, id); await revokeAll(env, id); }
  return { ok: true };
}

// Removes a user and hands everything they own to someone else, so no record is left without an owner.
export async function deleteUser(env: Env, a: Actor, b: any): Promise<Result> {
  if (a.role !== 'admin') return fail('admin only');
  const id = String(b.id ?? '').trim().toLowerCase();
  if (id === BREAK_GLASS_ID) return fixed('it is the way back in and cannot be deleted');
  if (id === a.userId) return fail('you cannot delete yourself');
  if (!(await getUser(env, id))) return fail('user not found');
  const to = String(b.reassignTo ?? a.userId).trim().toLowerCase();
  const target = await getUser(env, to);
  if (to === id || !target?.active) return fail('choose an active user to take over their records');
  const db = env.CRM_DB;
  await db.batch([
    ...['contacts', 'deals', 'tasks'].map((t) => db.prepare(`UPDATE ${t} SET owner_id=? WHERE owner_id=?`).bind(to, id)),
    db.prepare('UPDATE notes SET author_id=? WHERE author_id=?').bind(to, id),
    db.prepare('DELETE FROM users WHERE id=?').bind(id),
  ]);
  await endSessions(env, id); await revokeAll(env, id);
  return { ok: true };
}

export async function saveRole(env: Env, a: Actor, b: any): Promise<Result> {
  if (a.role !== 'admin') return fail('admin only');
  if (!(ROLES as readonly string[]).includes(String(b.role))) return fail('unknown role');
  const perms = ALL_ACTIONS.filter((x) => b.perms?.includes(x));
  const agent = ALL_SCOPES.filter((x) => b.agent?.includes(x));
  await env.CRM_DB.prepare('UPDATE roles SET perms=?, agent=? WHERE role=?').bind(JSON.stringify(perms), JSON.stringify(agent), String(b.role)).run();
  return { ok: true };
}

// Self-service: everyone can edit their own profile and change their own password.
export async function saveProfile(env: Env, a: Actor, b: any): Promise<Result> {
  if (a.userId === BREAK_GLASS_ID) return fixed('its name and title are fixed');
  const name = String(b.name ?? '').trim(), title = String(b.title ?? '').trim();
  if (!name) return fail('name cannot be empty');
  if (name.length > 80 || title.length > 80) return fail('name and title can be at most 80 characters');
  await env.CRM_DB.prepare('UPDATE users SET name=?, title=? WHERE id=?').bind(name, title, a.userId).run();
  return { ok: true };
}
export async function changePassword(env: Env, a: Actor, b: any, sid?: string): Promise<Result> {
  if (a.userId === BREAK_GLASS_ID) return fixed('its password is fixed and cannot be changed');
  const next = String(b.next ?? '');
  if (next.length < 8) return fail('new password needs at least 8 characters');
  if (next === String(b.current ?? '')) return fail('choose a password you have not used just now');
  const u = await getUser(env, a.userId);
  if (!(await verifyPassword(env, u ?? null, String(b.current ?? '')))) return fail('current password is wrong');
  await env.CRM_DB.prepare('UPDATE users SET pw=?, fails=0, locked_until=0 WHERE id=?').bind(await hashPassword(next), a.userId).run();
  await endSessions(env, a.userId, sid); await revokeAll(env, a.userId);
  return { ok: true };
}

// ---- Connections: everything that is, or could be, connected right now ----
const browserName = (ua = '') => {
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ua ? 'Browser' : 'Unknown browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${b} on ${os}` : b;
};
const listAll = async (kv: KVNamespace, prefix: string) => {
  const out: any[] = []; let cursor: string | undefined;
  for (let i = 0; i < 10; i++) { const r: any = await kv.list({ prefix, cursor, limit: 1000 }); out.push(...r.keys); if (r.list_complete) break; cursor = r.cursor; }
  return out;
};
const tsMs = (ts?: string | null) => { if (!ts) return null; const t = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(ts) ? ts : ts.replace(' ', 'T') + 'Z'); return Number.isNaN(t) ? null : t; };
const newest = (...v: (number | null | undefined)[]) => { const l = v.filter((x): x is number => !!x); return l.length ? Math.max(...l) : null; };
const OFF: Record<string, string> = { disabled: 'Disabled', expired: 'Expired', no_secret: 'No secret yet', secret_expired: 'Secret expired' };

// Web sessions, user agents (delegated grants) and system agents in one list. Times are in ms.
export async function connections(env: Env, currentSid?: string) {
  const db = env.CRM_DB, kv = env.OAUTH_KV, now = Date.now();
  const users = (await db.prepare('SELECT id,name FROM users').all<{ id: string; name: string }>()).results;
  const who = (id: string) => users.find((u) => u.id === id)?.name ?? id;
  const last = async (channel: string, col: 'user_id' | 'agent_id') => {
    const m = new Map<string, number>();
    for (const r of (await db.prepare(`SELECT ${col} k, MAX(ts) t FROM audit WHERE channel=? AND ${col} IS NOT NULL GROUP BY ${col}`).bind(channel).all<{ k: string; t: string }>()).results) m.set(r.k, tsMs(r.t) ?? 0);
    return m;
  };
  const [lastWeb, lastObo, lastSys, sessions, sysConn, agents] = await Promise.all([last('web_ui', 'user_id'), last('mcp_agent', 'user_id'), last('mcp_system', 'agent_id'), listAll(kv, 'usess:'), listAll(kv, 'sysconn:'), listAgents(env)]);
  const items: any[] = [];
  for (const k of sessions) {
    const [, userId, sid] = k.name.split(':'), m = k.metadata as SessionMeta | null, exp = (k.expiration ?? 0) * 1000;
    if (!userId || !sid || exp <= now) continue;
    const since = m?.c ?? exp - SESSION_TTL * 1000, seen = m?.s ?? lastWeb.get(userId) ?? since;
    items.push({ type: 'web', id: sid, userId, who: who(userId), detail: [browserName(m?.ua), m?.ip].filter(Boolean).join(' · '), since, expires: exp, lastActive: seen, status: now - seen < 300000 ? 'active' : 'idle', current: sid === currentSid });
  }
  const obo = await Promise.all(users.map(async (u) => {
    const gs = (await env.OAUTH_PROVIDER.listUserGrants(u.id)).items as any[];
    return Promise.all(gs.map(async (g) => {
      const live = (await listAll(kv, `token:${u.id}:${g.id}:`)).map((k) => (k.expiration ?? 0) * 1000).filter((e) => e > now);
      return { type: 'delegated', id: g.id, userId: u.id, who: u.name, detail: `${g.metadata?.client ?? g.clientId} · ${g.scope.length} permission${g.scope.length === 1 ? '' : 's'}`, since: g.createdAt * 1000, expires: g.expiresAt ? g.expiresAt * 1000 : null, tokenExpires: live.length ? Math.max(...live) : null, lastActive: lastObo.get(u.id) ?? null, status: live.length ? 'active' : 'idle' };
    }));
  }));
  items.push(...obo.flat());
  for (const g of agents as any[]) {
    const toks = sysConn.filter((k) => k.name.split(':')[1] === g.id && (k.expiration ?? 0) * 1000 > now);
    const issued = toks.map((k) => (k.metadata as any)?.issued).filter(Boolean) as number[];
    items.push({ type: 'system', id: g.id, userId: g.owner, who: g.name, detail: `${g.id} · owner ${who(g.owner)} · ${String(g.role).replace('_', ' ')}`, since: issued.length ? Math.min(...issued) : null, expires: toks.length ? Math.max(...toks.map((k) => k.expiration * 1000)) : null, lastActive: newest(tsMs(g.lastUsedAt), lastSys.get(g.id)), status: toks.length ? 'active' : g.status === 'active' ? 'idle' : 'off', statusLabel: OFF[g.status] ?? '' });
  }
  return { now, items };
}
export async function endWebSession(env: Env, a: Actor, b: any, currentSid?: string): Promise<Result> {
  if (a.role !== 'admin') return fail('admin only');
  const userId = String(b.userId ?? ''), sid = String(b.id ?? '');
  if (!/^[a-f0-9]+$/.test(sid) || !/^[a-z0-9_]+$/.test(userId)) return fail('unknown session');
  if (sid === currentSid) return fail('This is your own session. Use Sign out instead.');
  await endSession(env, userId, sid);
  await log(env, a, 'session:end', true, `ended a web session of ${userId}`);
  return { ok: true };
}
