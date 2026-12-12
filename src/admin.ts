import type { Env } from './crm';
import { BREAK_GLASS_ID, User, getUser, hashPassword } from './auth';
import { ALL_ACTIONS, ALL_SCOPES, Actor, ROLES } from './policy';

type Result = { ok: boolean; error?: string };
const grantsOf = async (env: Env, userId: string) =>
  (await env.OAUTH_PROVIDER.listUserGrants(userId)).items.map((g: any) => ({ id: g.id, userId, client: g.metadata?.client ?? g.clientId, scopes: g.scope, created: g.createdAt }));

export async function revokeAll(env: Env, userId: string) {
  for (const g of await grantsOf(env, userId)) await env.OAUTH_PROVIDER.revokeGrant(g.id, userId);
}
// Everyone sees their own connected agents; admins also get users, roles and all grants.
export async function access(env: Env, a: Actor) {
  if (a.role !== 'admin') return { grants: await grantsOf(env, a.userId) };
  const users = (await env.CRM_DB.prepare('SELECT id,name,title,role,active,agent_enabled FROM users ORDER BY id').all<User>()).results
    .map((u) => ({ ...u, fixed: u.id === BREAK_GLASS_ID }));
  const roles = (await env.CRM_DB.prepare('SELECT * FROM roles').all<any>()).results.map((r) => ({ role: r.role, perms: JSON.parse(r.perms), agent: JSON.parse(r.agent) }));
  const grants = (await Promise.all(users.map((u) => grantsOf(env, u.id)))).flat();
  return { grants, users, roles, actions: ALL_ACTIONS };
}
export async function revoke(env: Env, a: Actor, userId: string, grantId: string): Promise<Result> {
  if (userId !== a.userId && a.role !== 'admin') return { ok: false, error: 'admin only' };
  await env.OAUTH_PROVIDER.revokeGrant(grantId, userId);
  return { ok: true };
}
export async function saveUser(env: Env, a: Actor, b: any): Promise<Result> {
  const fail = (error: string) => ({ ok: false, error });
  if (a.role !== 'admin') return fail('admin only');
  const id = String(b.id ?? '').trim().toLowerCase();
  if (id === BREAK_GLASS_ID) return fail(`'${BREAK_GLASS_ID}' is the break-glass account: its password, role and status are fixed and cannot be changed`);
  if (!/^[a-z0-9_]{2,20}$/.test(id)) return fail('username must be 2 to 20 letters, digits or _');
  const old = await getUser(env, id);
  if (b.create && old) return fail('that username is taken');
  const role = b.role ?? old?.role;
  if (!(ROLES as readonly string[]).includes(role)) return fail('unknown role');
  const active = Number(b.active ?? old?.active ?? 1);
  if (id === a.userId && (!active || role !== 'admin')) return fail('you cannot disable or demote yourself');
  if ((!old || b.password) && String(b.password ?? '').length < 8) return fail('password needs at least 8 characters');
  const pw = b.password ? await hashPassword(String(b.password)) : old!.pw;
  await env.CRM_DB.prepare(`INSERT INTO users (id,name,title,role,active,agent_enabled,pw) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,title=excluded.title,role=excluded.role,active=excluded.active,agent_enabled=excluded.agent_enabled,pw=excluded.pw,fails=0,locked_until=0`)
    .bind(id, b.name || old?.name || id, b.title ?? old?.title ?? '', role, active, Number(b.agent_enabled ?? old?.agent_enabled ?? 1), pw).run();
  if (!active || b.password) await revokeAll(env, id);
  return { ok: true };
}
export async function saveRole(env: Env, a: Actor, b: any): Promise<Result> {
  if (a.role !== 'admin') return { ok: false, error: 'admin only' };
  const perms = ALL_ACTIONS.filter((x) => b.perms?.includes(x));
  const agent = ALL_SCOPES.filter((x) => b.agent?.includes(x));
  await env.CRM_DB.prepare('UPDATE roles SET perms=?, agent=? WHERE role=?').bind(JSON.stringify(perms), JSON.stringify(agent), String(b.role)).run();
  return { ok: true };
}
