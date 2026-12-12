import type { Env } from './crm';
import { getUser, loadActor, login, logout, random, sessionUser } from './auth';
import { ALL_SCOPES, SCOPE_LABEL } from './policy';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const page = (body: string, status = 200) => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Acme CRM sign-in</title>
<style>body{margin:0;background:#eef1f5;color:#1b2430;font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border:1px solid #dde3ea;border-radius:6px;padding:28px;width:min(440px,86vw)}h1{font-size:20px;margin:0 0 8px}p,small{color:#6a7686}
input:not([type=checkbox]),button{font:inherit;box-sizing:border-box;width:100%;padding:9px 10px;margin-top:8px;border:1px solid #c9d1db;border-radius:4px;background:#fff}
button.go{background:#2f5bea;color:#fff;border:0}label{display:block;margin-top:10px}.off{color:#7a3e05}.err{color:#b3261e}</style><main>${body}</main>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" } });

const loginPage = (next: string, error = '') => page(`<h1>Sign in to Acme CRM</h1>${error ? `<p class="err">${error}</p>` : ''}
<form method="POST" action="/login"><input type="hidden" name="next" value="${esc(next)}">
<input name="username" placeholder="Username" autocomplete="username" required autofocus>
<input name="password" type="password" placeholder="Password" autocomplete="current-password" required>
<button class="go">Sign in</button></form>`, error ? 401 : 200);

const redirect = (to: string, cookie?: string) => new Response(null, { status: 302, headers: { location: to, ...(cookie ? { 'set-cookie': cookie } : {}) } });
// Clients may ask for scopes we don't define ("mcp", "openid", "offline_access"). Ignore those, and fall back to every CRM scope.
const wanted = (r: { scope?: string[] }) => { const k = (r.scope ?? []).filter((x) => ALL_SCOPES.includes(x)); return k.length ? k : ALL_SCOPES; };
const safeNext = (n: string) => (n.startsWith('/authorize?') ? n : '/');

export async function handleAuth(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'POST' && req.headers.get('Origin') !== url.origin) return page('<h1>Request blocked</h1><p>Cross-site request.</p>', 403);

  if (url.pathname === '/login') {
    if (req.method !== 'POST') return loginPage(safeNext(url.searchParams.get('next') ?? '/'));
    const f = await req.formData();
    const next = safeNext(String(f.get('next')));
    const cookie = await login(req, env, String(f.get('username')).trim().toLowerCase(), String(f.get('password')));
    return cookie ? redirect(next, cookie) : loginPage(next, 'Sign-in failed. Check your details, or wait 15 minutes if the account is locked.');
  }
  if (url.pathname === '/logout' && req.method === 'POST') {
    const next = safeNext(String((await req.formData()).get('next') ?? '/'));
    return redirect(next === '/' ? '/login' : next, await logout(req, env));
  }

  // /authorize
  const here = url.pathname + url.search;
  const userId = await sessionUser(req, env);
  const actor = userId ? await loadActor(env, userId, 'mcp_agent') : null;

  if (req.method === 'POST') {
    const f = await req.formData();
    const key = `consent:${String(f.get('consent'))}`;
    const saved = await env.OAUTH_KV.get<any>(key, 'json');
    if (!actor || !saved || saved.userId !== actor.userId) return page('<h1>Request expired</h1><p>Start the connection again from your MCP client.</p>', 400);
    await env.OAUTH_KV.delete(key);
    const { request, client } = saved;
    if (f.get('decision') !== 'allow') {
      const to = new URL(request.redirectUri);
      to.searchParams.set('error', 'access_denied');
      if (request.state) to.searchParams.set('state', request.state);
      return redirect(to.toString());
    }
    const requested = wanted(request);
    const granted = f.getAll('scopes').map(String).filter((s) => requested.includes(s) && actor.ceiling.includes(s));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request, userId: actor.userId, metadata: { client }, scope: granted, props: { userId: actor.userId, scopes: granted },
    });
    return redirect(redirectTo);
  }

  // parseAuthRequest throws on an unregistered client_id or bad request; show a 400 page instead of a Worker 1101.
  let request;
  try { request = await env.OAUTH_PROVIDER.parseAuthRequest(req); }
  catch { return page('<h1>Unknown client or invalid request</h1><p>This server uses dynamic client registration. Leave the client ID and secret empty in your MCP client.</p>', 400); }
  const info = await env.OAUTH_PROVIDER.lookupClient(request.clientId);
  if (!info || !info.redirectUris.includes(request.redirectUri)) return page('<h1>Unknown client or redirect address</h1>', 400);
  if (!actor) return loginPage(here);
  const signOut = `<form method="POST" action="/logout"><input type="hidden" name="next" value="${esc(here)}"><button>Use a different account</button></form>`;
  if (!actor.ceiling.length) return page(`<h1>Agent access blocked</h1><p>Your administrator has not allowed AI agents for this account.</p>${signOut}`, 403);

  const client = info.clientName || 'An MCP client';
  const consent = random();
  await env.OAUTH_KV.put(`consent:${consent}`, JSON.stringify({ request, client, userId: actor.userId }), { expirationTtl: 600 });
  const user = (await getUser(env, actor.userId))!;
  const rows = wanted(request).map((s) => {
    const ok = actor.ceiling.includes(s);
    return `<label class="${ok ? '' : 'off'}"><input type="checkbox" name="scopes" value="${esc(s)}" ${ok ? 'checked' : 'disabled'}> ${esc(SCOPE_LABEL[s])}<br><small>${esc(s)}${ok ? '' : ', blocked by administrator policy'}</small></label>`;
  }).join('');
  return page(`<h1>${esc(client)} wants to access your CRM</h1>
<p>Signed in as ${esc(user.name)} (${esc(user.role)}). You will be sent back to ${esc(new URL(request.redirectUri).host || request.redirectUri)}.</p>
<form method="POST"><input type="hidden" name="consent" value="${consent}">${rows}
<button class="go" name="decision" value="allow">Allow access</button><button name="decision" value="deny">Deny</button></form>${signOut}`);
}
