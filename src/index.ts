import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp';
import UI from './ui.html';
import { Env, createContact, deleteDeal, reset, state, updateStage } from './crm';
import { buildServer, Props } from './mcp';
import { handleAuthorize } from './oauth';
import { ALL_SCOPES, Actor, USERS } from './policy';

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

async function api(request: Request, env: Env, path: string): Promise<Response> {
  const cookie = request.headers.get('Cookie')?.match(/persona=(\w+)/)?.[1];
  const userId = cookie && USERS[cookie] ? cookie : 'alice';
  const a: Actor = { userId, role: USERS[userId].role, channel: 'web_ui', scopes: [] };
  if (path === '/api/state') return json(await state(env, a));
  if (request.method !== 'POST') return json({ error: 'not found' }, 404);
  const b: any = await request.json().catch(() => ({}));
  switch (path) {
    case '/api/reset': await reset(env); return json({ ok: true, data: 'reset' });
    case '/api/deals/stage': return json(await updateStage(env, a, Number(b.id), String(b.stage)));
    case '/api/deals/delete': return json(await deleteDeal(env, a, Number(b.id)));
    case '/api/contacts': return json(await createContact(env, a, { name: String(b.name || ''), email: String(b.email || ''), account: b.account }));
  }
  return json({ error: 'not found' }, 404);
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/authorize') return handleAuthorize(request, env);
    if (pathname.startsWith('/api/')) return api(request, env, pathname);
    return new Response(UI, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as any).props as Props;
    return createMcpHandler(buildServer(env, props), { route: '/mcp' })(request, env, ctx);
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
