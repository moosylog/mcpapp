import type { Env } from './crm';
import { getUser, loadActor, login, logout, random, sessionUser } from './auth';
import { ALL_SCOPES, GROUPS, SCOPE, SCOPE_LABEL, SENSITIVE_SCOPES } from './policy';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const page = (body: string, status = 200, title = 'Acme CRM') => new Response(
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22><rect width=%2232%22 height=%2232%22 rx=%228%22 fill=%22%231a2233%22/><circle cx=%2213%22 cy=%2216%22 r=%245.5%22 fill=%22%23fff%22/><path d=%22M21 9l7 7-7 7-7-7z%22 fill=%22%23e59a00%22/></svg>">
<link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;background:#f2f4f7;color:#1a2233;font:15px/1.5 'Instrument Sans',system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;padding:20px}
main{background:#fff;border:1px solid #dfe4eb;border-radius:12px;padding:28px;width:min(460px,100%);box-shadow:0 12px 40px rgba(26,34,51,.08)}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;margin-bottom:20px}
h1{font-size:21px;line-height:1.3;margin:0 0 8px;letter-spacing:-.01em}p{margin:0 0 12px;color:#586377}small{color:#586377}
input:not([type=checkbox]),button{font:inherit;width:100%;padding:10px 12px;margin-top:10px;border:1px solid #c9d0db;border-radius:8px;background:#fff;color:inherit}
button{cursor:pointer;font-weight:500}button:hover{background:#f7f8fa}button.go{background:#2640b5;border-color:#2640b5;color:#fff}button.go:hover{background:#1d3190}
:focus-visible{outline:2px solid #2640b5;outline-offset:2px}
fieldset{border:1px solid #dfe4eb;border-radius:8px;margin:12px 0 0;padding:6px 12px 10px}legend{font-weight:600;padding:0 6px}
label.s{display:flex;gap:10px;align-items:flex-start;margin-top:6px}label.s input{width:16px;height:16px;margin:3px 0 0;accent-color:#2640b5;flex:none}
.off{color:#8a5200}.risk{display:inline-block;font-size:12px;font-weight:600;color:#8a5200;background:#fff1d6;border-radius:99px;padding:0 8px;margin-left:6px}
.err{color:#b3302a;background:#fce9e7;border:1px solid #f1c4c0;border-radius:8px;padding:8px 12px;margin-bottom:8px}.row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
</style><main><div class="brand"><svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#1a2233"/><circle cx="13" cy="16" r="5.5" fill="#fff"/><path d="M21 9l7 7-7 7-7-7z" fill="#e59a00"/></svg>Acme CRM</div>${body}</main>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" } });

const loginPage = (next: string, error = '') => page(`<h1>Sign in</h1>${error ? `<div class="err" role="alert">${error}</div>` : '<p>Use your CRM username and password.</p>'}
<form method="POST" action="/login"><input type="hidden" name="next" value="${esc(next)}">
<input name="username" placeholder="Username" aria-label="Username" autocomplete="username" autocapitalize="none" required autofocus>
<input name="password" type="password" placeholder="Password" aria-label="Password" autocomplete="current-password" required>
<button class="go">Sign in</button></form>`, error ? 401 : 200, 'Sign in · Acme CRM');

const redirect = (to: string, cookie?: string) => new Response(null, { status: 302, headers: { location: to, ...(cookie ? { 'set-cookie': cookie } : {}) } });
// Clients may ask for scopes we don't define ("mcp", "openid", "offline_access"). Ignore those, and fall back to every CRM scope.
const requestedBy = (r: { scope?: string[] }) => (r.scope ?? []).filter((x) => ALL_SCOPES.includes(x));
const wanted = (r: { scope?: string[] }) => { const k = requestedBy(r); return k.length ? k : ALL_SCOPES; };
const safeNext = (n: string) => (n.startsWith('/authorize?') ? n : '/');

export async function handleAuth(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'POST' && req.headers.get('Origin') !== url.origin) return page('<h1>Request blocked</h1><p>This request came from another site.</p>', 403);

  if (url.pathname === '/login') {
    if (req.method !== 'POST') return loginPage(safeNext(url.searchParams.get('next') ?? '/'));
    const f = await req.formData();
    const next = safeNext(String(f.get('next')));
    const cookie = await login(req, env, String(f.get('username')).trim().toLowerCase(), String(f.get('password')));
    return cookie ? redirect(next, cookie) : loginPage(next, 'Sign-in failed. Check your username and password. After five wrong attempts the account is locked for 15 minutes.');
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
    const { request, client } = saved;
    if (f.get('decision') !== 'allow') {
      await env.OAUTH_KV.delete(key);
      const to = new URL(request.redirectUri);
      to.searchParams.set('error', 'access_denied');
      if (request.state) to.searchParams.set('state', request.state);
      return redirect(to.toString());
    }
    const requested = wanted(request);
    const granted = f.getAll('scopes').map(String).filter((s) => requested.includes(s) && actor.ceiling.includes(s));
    if (!granted.length) {
      return page(`<h1>Choose at least one permission</h1><p>An agent with no permissions could not do anything. Go back and tick what it may do, or deny the request.</p>
<form method="GET" action="/authorize">${[...url.searchParams].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}<button class="go">Back to permissions</button></form>`, 400);
    }
    await env.OAUTH_KV.delete(key);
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
  if (!actor.ceiling.length) return page(`<h1>Agent access is turned off</h1><p>Your administrator has not allowed AI agents for this account.</p>${signOut}`, 403);

  const client = info.clientName || 'An MCP client';
  const consent = random();
  await env.OAUTH_KV.put(`consent:${consent}`, JSON.stringify({ request, client, userId: actor.userId }), { expirationTtl: 600 });
  const user = (await getUser(env, actor.userId))!;
  const asked = wanted(request);
  const groups = GROUPS.map((g) => {
    const rows = g.actions.map((a) => SCOPE[a]).filter((s) => asked.includes(s)).map((s) => {
      const ok = actor.ceiling.includes(s), risky = SENSITIVE_SCOPES.includes(s), on = ok && !risky; // destructive scopes are never pre-ticked, even when a client asks for everything
      return `<label class="s ${ok ? '' : 'off'}"><input type="checkbox" name="scopes" value="${esc(s)}" ${on ? 'checked' : ''} ${ok ? '' : 'disabled'}><span>${esc(SCOPE_LABEL[s])}${risky && ok ? '<span class="risk">Off by default</span>' : ''}<br><small>${ok ? esc(s) : 'Blocked by your administrator'}</small></span></label>`;
    });
    return rows.length ? `<fieldset><legend>${esc(g.label)}</legend>${rows.join('')}</fieldset>` : '';
  }).join('');
  return page(`<h1>${esc(client)} wants to use your CRM</h1>
<p>Signed in as <b>${esc(user.name)}</b> (${esc(user.role.replace('_', ' '))}). Choose what it may do on your behalf. It can never do more than you can, and you can disconnect it later from the Agents tab. You will be sent back to ${esc(new URL(request.redirectUri).host || request.redirectUri)}.</p>
<form method="POST"><input type="hidden" name="consent" value="${consent}">${groups}
<div class="row"><button class="go" name="decision" value="allow">Allow access</button><button name="decision" value="deny">Deny</button></div></form>${signOut}`, 200, 'Allow access · Acme CRM');
}
