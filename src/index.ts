import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp';
import UI from './ui.html';
import CLIENT from './client.html';
import {
  Env, R, addNote, auditList, createContact, createDeal, createTask, deleteContact, deleteDeal, deleteNote, deleteTask, exportCsv, importContacts, reset, state,
  updateContact, updateDeal, updateStage, updateTask,
} from './crm';
import { MCP_ERR, buildServer, Props, SystemProps } from './mcp';
import { createAgent, listAgents, loadSystemActor, manageAgent, patchMetadata, resolveSystemToken, revokeCredential, rotateSecret, systemToken, updateAgent } from './agents';
import { handleAuth } from './oauth';
import { currentSid, loadActor, random, sessionUser } from './auth';
import { access, changePassword, deleteUser, revoke, saveProfile, saveRole, saveUser, connections, endWebSession } from './admin';
import { ALL_SCOPES } from './policy';

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
// Turns a data-layer result into JSON with a meaningful status code. The web UI reads `ok` and `error`.
const reply = (r: R | { ok: boolean; error?: string }) => {
  if (r.ok) return json(r);
  const code = (r as any).code, err = (r as any).error;
  return json(r, code === 'denied' || err === 'admin only' ? 403 : code === 'not_found' ? 404 : code === 'invalid' ? 422 : 400);
};
const n = (v: unknown) => Number(v);

async function api(request: Request, env: Env, path: string, query: URLSearchParams): Promise<Response> {
  const userId = await sessionUser(request, env);
  const a = userId ? await loadActor(env, userId, 'web_ui') : null;
  if (!a) return json({ ok: false, error: 'sign in required' }, 401);
  const isPost = request.method === 'POST';
  if (isPost && request.headers.get('Origin') !== new URL(request.url).origin) return json({ ok: false, error: 'cross-site request' }, 403);

  if (!isPost) {
    if (path === '/api/access') return json(await access(env, a));
    if (path === '/api/state') return json(await state(env, a));
    if (path === '/api/audit') return json({ ok: true, data: await auditList(env, a, query) });
    if (path === '/api/admin/connections') return a.role === 'admin' ? json({ ok: true, data: await connections(env, currentSid(request)) }) : json({ ok: false, error: 'admin only' }, 403);
    if (path === '/api/admin/agents') return a.role === 'admin' ? json({ ok: true, data: await listAgents(env) }) : json({ ok: false, error: 'admin only' }, 403);
    const m = path.match(/^\/api\/export\/(contacts|deals|tasks)\.csv$/);
    if (m) {
      const r = await exportCsv(env, a, m[1]);
      return r.ok ? new Response(r.data.csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${r.data.name}"`, 'cache-control': 'no-store' } }) : reply(r);
    }
    return json({ ok: false, error: 'not found' }, 404);
  }

  const b: any = await request.json().catch(() => ({}));
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ ok: false, error: 'expected a JSON object' }, 400);
  switch (path) {
    // account
    case '/api/me/profile': return reply(await saveProfile(env, a, b));
    case '/api/me/password': return reply(await changePassword(env, a, b, currentSid(request)));
    case '/api/grants/revoke': return reply(await revoke(env, a, String(b.userId), String(b.grantId)));
    // admin
    case '/api/admin/session/end': return reply(await endWebSession(env, a, b, currentSid(request)));
    case '/api/admin/user': return reply(await saveUser(env, a, b));
    case '/api/admin/user/delete': return reply(await deleteUser(env, a, b));
    case '/api/admin/agent': return reply(await manageAgent(env, a, b));
    case '/api/admin/agent/create': return reply(await createAgent(env, a, b));
    case '/api/admin/agent/update': return reply(await updateAgent(env, a, b));
    case '/api/admin/agent/credential/revoke': return reply(await revokeCredential(env, a, b));
    case '/api/admin/agent/secret': return reply(await rotateSecret(env, a, b));
    case '/api/admin/role': return reply(await saveRole(env, a, b));
    case '/api/reset': if (a.role !== 'admin') return json({ ok: false, error: 'admin only' }, 403); await reset(env); return json({ ok: true, data: 'reset' });
    // contacts
    case '/api/contacts':
    case '/api/contacts/create': return reply(await createContact(env, a, b));
    case '/api/contacts/update': return reply(await updateContact(env, a, n(b.id), b));
    case '/api/contacts/delete': return reply(await deleteContact(env, a, n(b.id)));
    case '/api/contacts/import': return reply(await importContacts(env, a, b.rows));
    // deals
    case '/api/deals/create': return reply(await createDeal(env, a, b));
    case '/api/deals/update': return reply(await updateDeal(env, a, n(b.id), b));
    case '/api/deals/stage': return reply(await updateStage(env, a, n(b.id), String(b.stage)));
    case '/api/deals/delete': return reply(await deleteDeal(env, a, n(b.id)));
    // tasks
    case '/api/tasks/create': return reply(await createTask(env, a, b));
    case '/api/tasks/update': return reply(await updateTask(env, a, n(b.id), b));
    case '/api/tasks/delete': return reply(await deleteTask(env, a, n(b.id)));
    // notes
    case '/api/notes/create': return reply(await addNote(env, a, b));
    case '/api/notes/delete': return reply(await deleteNote(env, a, n(b.id)));
  }
  return json({ ok: false, error: 'not found' }, 404);
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (['/authorize', '/login', '/logout'].includes(pathname)) return handleAuth(request, env);
    if (pathname.startsWith('/api/')) {
      try { return await api(request, env, pathname, new URL(request.url).searchParams); }
      catch (e) { console.error('api error', pathname, e); return json({ ok: false, error: 'Something went wrong on the server. Try again.' }, 500); }
    }
    // Public page: it holds no data and gets access only through OAuth.
    if (pathname === '/client') return new Response(CLIENT, { headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' } });
    if (!(await sessionUser(request, env))) return Response.redirect(new URL('/login', request.url).toString(), 302);
    const nonce = random().slice(0, 32);
    return new Response(UI.replaceAll('__NONCE__', nonce), {
      headers: {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      },
    });
  },
};

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as any).props as Props | SystemProps;
    let actor;
    if ('kind' in props) {
      // Checked on every request, so disabling an agent or replacing its secret takes effect on a live token.
      actor = await loadSystemActor(env, props);
      if (!actor) {
        const res = json({ error: 'invalid_token', error_description: `${MCP_ERR}agent or credential is disabled, expired or revoked` }, 401);
        res.headers.set('www-authenticate', `Bearer error="invalid_token", resource_metadata="${new URL(request.url).origin}/.well-known/oauth-protected-resource/mcp"`);
        res.headers.set('access-control-allow-origin', request.headers.get('Origin') ?? '*');
        res.headers.set('access-control-expose-headers', 'WWW-Authenticate');
        return res;
      }
    } else actor = await loadActor(env, props.userId, 'mcp_agent', props.scopes);
    if (!actor) return json({ error: 'access_denied', error_description: `${MCP_ERR}account disabled` }, 403);
    return createMcpHandler(buildServer(env, actor), { route: '/mcp' })(request, env, ctx);
  },
};

// The OAuth "resource" must match the URL clients connect to, so it is taken from the request's own origin.
// That keeps the Worker working on workers.dev under any name, on a custom domain, and in local development.
const providers = new Map<string, OAuthProvider>();
const providerFor = (origin: string) => {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider({
      apiRoute: '/mcp',
      apiHandler: apiHandler as any,
      defaultHandler: defaultHandler as any,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      scopesSupported: ALL_SCOPES,
      resourceMetadata: { resource: `${origin}/mcp` },
      resolveExternalToken: resolveSystemToken as any, // system agent tokens; everything else the library issued itself
    });
    providers.set(origin, p);
  }
  return p;
};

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
    const url = new URL(request.url), machine = machinePath(url.pathname);
    try {
      // The OAuth library has no client credentials grant, so that one is handled here.
      let res = (url.pathname === '/token' ? await systemToken(request, env) : null) ?? await providerFor(url.origin).fetch(request, env, ctx);
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) res = await patchMetadata(res);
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
