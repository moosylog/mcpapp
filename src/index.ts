import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp';
import UI from './ui.html';
import CLIENT from './client.html';
import { Env, createContact, deleteDeal, reset, state, updateStage } from './crm';
import { MCP_ERR, buildServer, Props } from './mcp';
import { handleAuth } from './oauth';
import { loadActor, sessionUser } from './auth';
import { access, revoke, saveRole, saveUser } from './admin';
import { ALL_SCOPES } from './policy';

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

async function api(request: Request, env: Env, path: string): Promise<Response> {
  const userId = await sessionUser(request, env);
  const a = userId ? await loadActor(env, userId, 'web_ui') : null;
  if (!a) return json({ error: 'sign in required' }, 401);
  if (request.method === 'POST' && request.headers.get('Origin') !== new URL(request.url).origin) return json({ error: 'cross-site request' }, 403);
  if (path === '/api/access') return json(await access(env, a));
  if (path === '/api/state') return json(await state(env, a));
  if (request.method !== 'POST') return json({ error: 'not found' }, 404);
  const b: any = await request.json().catch(() => ({}));
  switch (path) {
    case '/api/grants/revoke': return json(await revoke(env, a, String(b.userId), String(b.grantId)));
    case '/api/admin/user': return json(await saveUser(env, a, b));
    case '/api/admin/role': return json(await saveRole(env, a, b));
    case '/api/reset': if (a.role !== 'admin') return json({ ok: false, error: 'admin only' }, 403); await reset(env); return json({ ok: true, data: 'reset' });
    case '/api/deals/stage': return json(await updateStage(env, a, Number(b.id), String(b.stage)));
    case '/api/deals/delete': return json(await deleteDeal(env, a, Number(b.id)));
    case '/api/contacts': return json(await createContact(env, a, { name: String(b.name || ''), email: String(b.email || ''), account: b.account }));
  }
  return json({ error: 'not found' }, 404);
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (['/authorize', '/login', '/logout'].includes(pathname)) return handleAuth(request, env);
    if (pathname.startsWith('/api/')) return api(request, env, pathname);
    // Public page: it holds no data and gets access only through OAuth.
    if (pathname === '/client') return new Response(CLIENT, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (!(await sessionUser(request, env))) return Response.redirect(new URL('/login', request.url).toString(), 302);
    return new Response(UI, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as any).props as Props;
    const actor = await loadActor(env, props.userId, 'mcp_agent', props.scopes);
    if (!actor) return json({ error: 'access_denied', error_description: `${MCP_ERR}account disabled` }, 403);
    return createMcpHandler(buildServer(env, actor), { route: '/mcp' })(request, env, ctx);
  },
};

const provider = new OAuthProvider({
  apiRoute: '/mcp',
  apiHandler: apiHandler as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/token',
  clientRegistrationEndpoint: '/register',
  scopesSupported: ALL_SCOPES,
  resourceMetadata: {
    resource: 'https://crm-mcp-demo.moosylog.workers.dev/mcp',
  },
});

// Endpoints that MCP clients, gateways and proxies talk to. Errors from these always start with "CRM MCP App:".
const machinePath = (p: string) => p === '/mcp' || p.startsWith('/mcp/') || p === '/token' || p === '/register' || p.startsWith('/.well-known/');
const tag = (m: unknown) => { const t = String(m); return t.startsWith(MCP_ERR) ? t : MCP_ERR + t; };

// The OAuth library and the MCP SDK write their own error bodies. Prefix them without touching the OAuth `error` code,
// because clients read that code.
async function branded(res: Response): Promise<Response> {
  if (res.status < 400) return res;
  const type = res.headers.get('content-type') ?? '';
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  if (!type && (await res.clone().text()) === '') { // e.g. the library's bare 401 for a missing token; clients still read the headers
    headers.set('content-type', 'application/json');
    const error_description = tag(res.status === 401 ? 'authentication required' : res.statusText || 'request failed');
    return new Response(JSON.stringify({ error: res.status === 401 ? 'unauthorized' : 'request_failed', error_description }), { status: res.status, statusText: res.statusText, headers });
  }
  if (type.includes('json')) {
    const body: any = await res.clone().json().catch(() => null);
    if (!body || typeof body !== 'object') return res;
    if (body.error && typeof body.error === 'object') body.error.message = tag(body.error.message ?? 'request failed'); // JSON-RPC
    else if (typeof body.error === 'string') body.error_description = tag(body.error_description ?? body.error); // OAuth
    else return res;
    return new Response(JSON.stringify(body), { status: res.status, statusText: res.statusText, headers });
  }
  if (type.startsWith('text/plain')) return new Response(tag(await res.clone().text()), { status: res.status, statusText: res.statusText, headers });
  return res;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const machine = machinePath(new URL(request.url).pathname);
    try {
      const res = await provider.fetch(request, env, ctx);
      return machine ? await branded(res) : res;
    } catch (e) {
      // Without this, an exception becomes Cloudflare's generic Error 1101 page.
      console.error(`${MCP_ERR}unhandled error`, e);
      const message = `${MCP_ERR}internal error: ${e instanceof Error ? e.message : String(e)}`;
      return machine ? json({ error: 'server_error', error_description: message }, 500)
        : new Response(message, { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  },
};
