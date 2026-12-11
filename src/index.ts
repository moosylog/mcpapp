import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp';
import UI from './ui.html';
import CLIENT from './client.html';
import { Env, createContact, deleteDeal, reset, state, updateStage } from './crm';
import { buildServer, Props } from './mcp';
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
    if (!actor) return json({ error: 'account disabled' }, 403);
    return createMcpHandler(buildServer(env, actor), { route: '/mcp' })(request, env, ctx);
  },
};

export default new OAuthProvider({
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
