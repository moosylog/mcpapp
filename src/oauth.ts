import type { Env } from './crm';
import { ALL_SCOPES, MCP_CEILING, USERS } from './policy';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');
const page = (body: string, status = 200) => new Response(
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize agent</title>
<style>body{margin:0;background:#eef1f5;color:#1b2430;font:15px/1.5 "Public Sans",system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border:1px solid #dde3ea;border-radius:6px;padding:28px;width:min(520px,92vw)}h1{font-size:20px;margin:0 0 4px}p{margin:4px 0 16px;color:#6a7686}
select,button{font:inherit;padding:8px 10px;width:100%;border:1px solid #c9d1db;border-radius:4px;background:#fff}button{background:#2f5bea;color:#fff;border:0;margin-top:16px;cursor:pointer}button:disabled{background:#aab4c3;cursor:not-allowed}
label.row{display:block;padding:8px 10px;border:1px solid #dde3ea;border-radius:4px;margin-top:8px}label.off{background:#fdf0dc;color:#7a3e05}.tag{display:block;font-size:12px}
#note{color:#b3261e;margin-top:12px}</style><main>${body}</main>`, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  if (request.method === 'POST') {
    const f = await request.formData();
    const oauthReq = JSON.parse(String(f.get('oauthReq')));
    const userId = String(f.get('user'));
    if (!USERS[userId]) return page('<h1>Unknown user</h1>', 400);
    const ceiling = MCP_CEILING[userId];
    if (!ceiling.length) return page(`<h1>Agent access blocked</h1><p>Policy forbids AI agents from connecting on behalf of ${esc(USERS[userId].name)}.</p>`, 403);
    const requested: string[] = oauthReq.scope?.length ? oauthReq.scope : ALL_SCOPES;
    // granted = approved at consent ∩ requested ∩ policy ceiling
    const granted = f.getAll('scopes').map(String).filter((s) => requested.includes(s) && ceiling.includes(s));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: oauthReq, userId, metadata: { label: USERS[userId].name }, scope: granted, props: { userId, scopes: granted },
    });
    return Response.redirect(redirectTo, 302);
  }
  const oauthReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  const client = await env.OAUTH_PROVIDER.lookupClient(oauthReq.clientId);
  const requested: string[] = oauthReq.scope?.length ? oauthReq.scope : ALL_SCOPES;
  const options = Object.entries(USERS).map(([id, u]) => `<option value="${id}">${u.name}, ${u.title}</option>`).join('');
  return page(`<h1>${esc(client?.clientName || 'An MCP client')} wants to act for you</h1>
<p>Choose who you are, then approve what the agent may do on your behalf.</p>
<form method="POST"><input type="hidden" name="oauthReq" value="${esc(JSON.stringify(oauthReq))}">
<select name="user" id="user">${options}</select><div id="scopes"></div><div id="note"></div>
<button id="go">Approve selected scopes</button></form>
<script>
var C=${json(MCP_CEILING)},R=${json(requested)},sel=document.getElementById('user');
function draw(){var c=C[sel.value]||[];
document.getElementById('scopes').innerHTML=R.map(function(s){var ok=c.indexOf(s)>-1;
return '<label class="row'+(ok?'':' off')+'"><input type="checkbox" name="scopes" value="'+s+'"'+(ok?' checked':' disabled')+'> '+s+(ok?'':'<span class="tag">Policy downgrade: stripped by corporate MCP policy</span>')+'</label>'}).join('');
document.getElementById('note').textContent=c.length?'':'Agents are blocked for this user by policy.';
document.getElementById('go').disabled=!c.length}
sel.onchange=draw;draw();
</script>`);
}
