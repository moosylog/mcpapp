import { Env, init } from './crm';
import { ALL_ACTIONS, Action, Actor, Role, SCOPE } from './policy';

export interface User { id: string; name: string; title: string; role: Role; active: number; agent_enabled: number; pw: string; fails: number; locked_until: number }
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
export const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));

export async function hashPassword(password: string, salt = random().slice(0, 32)) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, key, 256);
  return `${salt}:${hex(bits)}`;
}
// Break-glass account. Its password is never stored or editable: it comes from the BREAK_GLASS_PASSWORD secret
// (default 'admin'). Whatever happens to the users table, the next sign-in puts the row back, and the account is never locked out.
export const BREAK_GLASS_ID = 'admin';
const breakGlassPassword = (env: Env) => env.BREAK_GLASS_PASSWORD || 'admin';
export async function ensureBreakGlass(env: Env) {
  await env.CRM_DB.prepare(`INSERT INTO users (id,name,title,role,active,agent_enabled,pw,fails,locked_until) VALUES (?,?,?,'admin',1,1,'!',0,0)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,title=excluded.title,role='admin',active=1,pw='!',fails=0,locked_until=0`)
    .bind(BREAK_GLASS_ID, 'Break-glass admin', 'Emergency access').run();
}
async function sameSecret(a: string, b: string) {
  const d = (x: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(x));
  const [x, y] = await Promise.all([d(a), d(b)]);
  return crypto.subtle.timingSafeEqual(x, y);
}
export const getUser = (env: Env, id: string) => env.CRM_DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first<User>();

// Roles and user status are read on every request, so admin changes apply immediately, even to live tokens.
export async function loadActor(env: Env, userId: string, channel: Actor['channel'], scopes: string[] = []): Promise<Actor | null> {
  await init(env);
  const u = await getUser(env, userId);
  if (!u?.active) return null;
  const glass = u.id === BREAK_GLASS_ID; // break-glass is always a full admin, even if the admin role was edited
  const role: Role = glass ? 'admin' : u.role;
  const r = await env.CRM_DB.prepare('SELECT * FROM roles WHERE role=?').bind(role).first<{ perms: string; agent: string }>();
  const perms: Action[] = glass ? ALL_ACTIONS : JSON.parse(r?.perms ?? '[]');
  // An agent ceiling can never exceed what the role itself may do.
  const ceiling = u.agent_enabled ? (JSON.parse(r?.agent ?? '[]') as string[]).filter((s) => perms.some((p) => SCOPE[p] === s)) : [];
  return { userId, role, channel, scopes, perms, ceiling };
}

const cookie = (req: Request) => req.headers.get('Cookie')?.match(/(?:^|;\s*)sid=([a-f0-9]+)/)?.[1];
const setCookie = (req: Request, v: string, age: number) =>
  `sid=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${new URL(req.url).protocol === 'https:' ? '; Secure' : ''}`;

export const SESSION_TTL = 28800; // seconds
export interface SessionMeta { c: number; s: number; ua: string; ip: string } // started, last seen, browser, address (ms)
export async function sessionUser(req: Request, env: Env): Promise<string | null> {
  await init(env);
  const sid = cookie(req);
  if (!sid) return null;
  const { value, metadata } = await env.OAUTH_KV.getWithMetadata<SessionMeta>(`session:${sid}`);
  // "Last seen" is written at most every two minutes, keeping the original expiry, so monitoring costs almost no writes.
  if (value && metadata && Date.now() - metadata.s > 120000) {
    const expiration = Math.floor((metadata.c + SESSION_TTL * 1000) / 1000);
    if (expiration > Date.now() / 1000 + 90) {
      const m = { ...metadata, s: Date.now() };
      try {
        await env.OAUTH_KV.put(`session:${sid}`, value, { expiration, metadata: m });
        await env.OAUTH_KV.put(`usess:${value}:${sid}`, '1', { expiration, metadata: m });
      } catch { /* monitoring only: never block a request */ }
    }
  }
  return value;
}
// Verifies a password and applies the lockout rule: five failures lock the account for 15 minutes.
export async function verifyPassword(env: Env, u: User | null, password: string): Promise<boolean> {
  const hash = await hashPassword(password, u?.pw.split(':')[0]); // hash even for unknown users
  if (!u || !u.active || u.locked_until > Date.now()) return false;
  if (hash !== u.pw) {
    const fails = u.fails + 1;
    await env.CRM_DB.prepare('UPDATE users SET fails=?, locked_until=? WHERE id=?').bind(fails % 5, fails >= 5 ? Date.now() + 900000 : 0, u.id).run();
    return false;
  }
  if (u.fails) await env.CRM_DB.prepare('UPDATE users SET fails=0 WHERE id=?').bind(u.id).run();
  return true;
}
async function startSession(req: Request, env: Env, id: string) {
  const sid = random(), t = Date.now();
  const metadata: SessionMeta = { c: t, s: t, ua: (req.headers.get('User-Agent') ?? '').slice(0, 200), ip: req.headers.get('CF-Connecting-IP') ?? '' };
  await env.OAUTH_KV.put(`session:${sid}`, id, { expirationTtl: SESSION_TTL, metadata });
  await env.OAUTH_KV.put(`usess:${id}:${sid}`, '1', { expirationTtl: SESSION_TTL, metadata });
  return setCookie(req, sid, SESSION_TTL);
}
export async function login(req: Request, env: Env, id: string, password: string): Promise<string | null> {
  await init(env);
  if (id === BREAK_GLASS_ID) {
    if (!(await sameSecret(password, breakGlassPassword(env)))) return null; // no lockout, so the account cannot be locked by guessing
    await ensureBreakGlass(env);
    await env.CRM_DB.prepare("INSERT INTO audit (channel,user_id,action,allowed,detail) VALUES ('web_ui',?,'break_glass:login',1,'break-glass sign-in')").bind(id).run();
    return startSession(req, env, id);
  }
  const u = await getUser(env, id);
  if (!(await verifyPassword(env, u, password))) return null;
  return startSession(req, env, id);
}
export async function logout(req: Request, env: Env) {
  const sid = cookie(req);
  if (sid) {
    const id = await env.OAUTH_KV.get(`session:${sid}`);
    await env.OAUTH_KV.delete(`session:${sid}`);
    if (id) await env.OAUTH_KV.delete(`usess:${id}:${sid}`);
  }
  return setCookie(req, '', 0);
}
// Ends every web session of a user, optionally keeping the one that made the request.
export async function endSessions(env: Env, userId: string, keep?: string) {
  for (const k of (await env.OAUTH_KV.list({ prefix: `usess:${userId}:` })).keys) {
    const sid = k.name.split(':')[2];
    if (sid === keep) continue;
    await env.OAUTH_KV.delete(`session:${sid}`);
    await env.OAUTH_KV.delete(k.name);
  }
}
export async function endSession(env: Env, userId: string, sid: string) {
  await env.OAUTH_KV.delete(`session:${sid}`);
  await env.OAUTH_KV.delete(`usess:${userId}:${sid}`);
}
export const currentSid = cookie;
