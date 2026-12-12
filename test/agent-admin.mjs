// Phase 2 checks: the admin APIs behind the System agents tab.  npx wrangler dev --local   then   npm run test:agent-admin
const BASE = process.env.BASE || 'http://localhost:8787';
let passed = 0, failed = 0;
const check = (name, cond, extra) => { cond ? passed++ : failed++; console.log(`${cond ? '  ok  ' : ' FAIL '} ${name}${cond ? '' : '  ' + JSON.stringify(extra ?? '').slice(0, 300)}`); };

const signIn = async (user) => {
  const res = await fetch(BASE + '/login', { method: 'POST', redirect: 'manual', headers: { Origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: `username=${user}&password=demo1234` });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  return async (path, body) => {
    const res = await fetch(BASE + path, body ? { method: 'POST', headers: { cookie, Origin: BASE, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers: { cookie } });
    return { status: res.status, ...(await res.json()) };
  };
};
const admin = await signIn('alice'), bob = await signIn('bob');
const token = async (id, secret, params = {}) => {
  const res = await fetch(BASE + '/token', { method: 'POST', headers: { authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'client_credentials', resource: BASE + '/mcp', ...params }) });
  return { status: res.status, ...(await res.json()) };
};
const client = (access) => {
  const rpc = async (method, params = {}) => {
    const res = await fetch(BASE + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const text = await res.text(), line = text.split('\n').find((l) => l.startsWith('data:'));
    return { status: res.status, ...JSON.parse(line ? line.slice(5) : text) };
  };
  const call = async (name, args = {}) => { const j = await rpc('tools/call', { name, arguments: args }); const t = j.result?.content?.[0]?.text ?? JSON.stringify(j); let data; try { data = JSON.parse(t); } catch { data = t; } return { err: !!j.result?.isError || !!j.error, data, text: t }; };
  return { rpc, call, tools: async () => (await rpc('tools/list')).result.tools.map((t) => t.name).sort() };
};
const agentOf = async (id) => (await admin('/api/admin/agents')).data.find((x) => x.id === id);

// access control
check('a non-admin cannot list agents', (await bob('/api/admin/agents')).status === 403);
check('a non-admin cannot create an agent', (await bob('/api/admin/agent/create', { id: 'bobs-bot', owner: 'bob', role: 'sales_rep', scopes: ['crm:deals.read'] })).status === 403);
check('a non-admin cannot edit an agent', (await bob('/api/admin/agent/update', { id: 'pipeline-bot', role: 'admin' })).status === 403);
check('a non-admin cannot revoke a secret', (await bob('/api/admin/agent/credential/revoke', { id: 'pipeline-bot', credentialId: 'x' })).status === 403);
check('the access snapshot carries agents for admins only', Array.isArray((await admin('/api/access')).agents) && !('agents' in (await bob('/api/access'))));

// list
const list = (await admin('/api/admin/agents')).data;
check('list has the five demo agents', ['pipeline-bot', 'enrichment-agent', 'report-agent', 'disabled-bot', 'expired-bot'].every((id) => list.some((x) => x.id === id)), list.map((x) => x.id));
check('disabled and expired agents show their status', list.find((x) => x.id === 'disabled-bot').status === 'disabled' && list.find((x) => x.id === 'expired-bot').status === 'expired');
check('list shows the effective scopes of pipeline-bot', list.find((x) => x.id === 'pipeline-bot').effectiveScopes.join() === 'crm:deals.read,crm:deals.write', list.find((x) => x.id === 'pipeline-bot'));
check('list never holds a secret or hash', !/secret_hash|clientSecret/.test(JSON.stringify(list)));

// validation
const id = 'test-' + Date.now().toString(36), base = { id, owner: 'bob', role: 'sales_rep', scopes: ['crm:deals.read'] };
const bad = async (name, patch, re) => { const r = await admin('/api/admin/agent/create', { ...base, ...patch }); check(name, r.status === 422 && re.test(r.error), r); };
await bad('client ID must be lowercase', { id: 'Bad_ID' }, /client ID/);
await bad('client ID cannot be taken', { id: 'pipeline-bot' }, /already taken/);
await bad('owner must exist', { owner: 'nobody' }, /owner/);
await bad('role must exist', { role: 'wizard' }, /role/);
await bad('a delete scope can never be granted', { scopes: ['crm:deals.read', 'crm:deals.delete'] }, /never be granted/);
await bad('confidential notes can never be granted', { scopes: ['crm:confidential.read'] }, /never be granted/);
await bad('an unknown scope is refused', { scopes: ['crm:everything'] }, /unknown scope/);
await bad('at least one permission is required', { scopes: [] }, /at least one/);
await bad('a stage must be a real stage', { dataScope: { stages: ['Imaginary'] } }, /stages/);
await bad('accounts must be a list', { dataScope: { accounts: 'Acme Corp' } }, /accounts/);
await bad('expiry must be a date', { expires: 'soon' }, /expiry/);
check('nothing was created by the refused requests', !(await agentOf(id)) && !(await agentOf('Bad_ID')));

// create with a secret
const made = await admin('/api/admin/agent/create', { ...base, name: 'Test bot', purpose: 'Phase 2 test', dataScope: { accounts: ['Acme Corp'] }, days: 30 });
check('create returns the agent and its secret once', made.ok && made.data.secret.clientId === id && /^[0-9a-f]{20,}$/i.test(made.data.secret.clientSecret) && made.data.agent.status === 'active', made);
const secret = made.data.secret.clientSecret;
check('a later list does not repeat the secret', !JSON.stringify(await admin('/api/admin/agents')).includes(secret));
let t = await token(id, secret);
check('the new agent gets a token with its scopes', t.status === 200 && t.scope === 'crm:deals.read', t);
const c = client(t.access_token);
check('its tools match its grants', (await c.tools()).join() === 'crm_summary,get_deal,list_deals,search_crm,whoami_permissions', await c.tools());
let r = await c.call('list_deals', { limit: 100 });
check('its data scope applies', !r.err && r.data.items.length > 0 && r.data.items.every((d) => d.account === 'Acme Corp'), r.data);
r = await c.call('whoami_permissions');
check('whoami shows the owner chosen by the admin', r.data.owner === 'bob' && r.data.principalType === 'system', r.data);

// edit takes effect on a live token
let u = await admin('/api/admin/agent/update', { id, dataScope: { accounts: ['Globex'] } });
check('edit data scope', u.ok && u.data.agent.dataScope.accounts.join() === 'Globex', u);
r = await c.call('list_deals', { limit: 100 });
check('a live token follows the new data scope at once', !r.err && r.data.items.length > 0 && r.data.items.every((d) => d.account === 'Globex'), r.data);
u = await admin('/api/admin/agent/update', { id, owner: 'diana', name: 'Renamed', purpose: 'Changed' });
r = await c.call('whoami_permissions');
check('edit owner, name and purpose', u.ok && u.data.agent.name === 'Renamed' && u.data.agent.purpose === 'Changed' && r.data.owner === 'diana', [u, r.data]);
u = await admin('/api/admin/agent/update', { id, role: 'contractor' });
r = await c.call('list_deals');
check('changing to a role without the permission refuses a live token', u.ok && r.err, [u, r.text]);
check('and the tools list empties of deal tools', !(await c.tools()).includes('list_deals'));
u = await admin('/api/admin/agent/update', { id, role: 'sales_rep', scopes: ['crm:deals.read', 'crm:deals.write'], dataScope: {} });
check('widening the grants does not widen a token already issued', u.ok && !(await c.tools()).includes('update_deal'), u);
t = await token(id, secret);
check('a new token carries the wider grants', t.scope === 'crm:deals.read crm:deals.write' && (await client(t.access_token).tools()).includes('update_deal'), t);
check('widening beyond the role ceiling gives nothing extra', (await admin('/api/admin/agent/update', { id, role: 'auditor' })).data.agent.effectiveScopes.join() === 'crm:deals.read');
u = await admin('/api/admin/agent/update', { id, role: 'sales_rep', expires: '2020-01-01' });
check('an expiry in the past ends a live token', u.ok && (await c.rpc('tools/list')).status === 401 && (await token(id, secret)).error === 'invalid_client', u);
check('the list shows it as expired', (await agentOf(id)).status === 'expired');
u = await admin('/api/admin/agent/update', { id, expires: null });
check('removing the expiry brings it back', u.ok && (await token(id, secret)).status === 200 && (await agentOf(id)).expiresAt === null, u);
u = await admin('/api/admin/agent/update', { id, expires: '2099-12-31' });
check('a plain date means the end of that day', u.data.agent.expiresAt === '2099-12-31T23:59:59.999Z', u.data?.agent?.expiresAt);
check('editing an unknown agent is 404', (await admin('/api/admin/agent/update', { id: 'ghost', role: 'admin' })).status === 404);
check('an invalid edit changes nothing', (await admin('/api/admin/agent/update', { id, role: 'wizard' })).status === 422 && (await agentOf(id)).role === 'sales_rep');

// rotation and revoking one secret
const s2 = (await admin('/api/admin/agent/secret', { id })).data;
let a = await agentOf(id);
check('rotation keeps the previous secret for now', (await token(id, secret)).status === 200 && (await token(id, s2.clientSecret)).status === 200 && a.credentials.filter((x) => x.status === 'active').length === 2, a.credentials);
const first = a.credentials.find((x) => x.status === 'active' && x.id !== s2.credentialId);
const rv = await admin('/api/admin/agent/credential/revoke', { id, credentialId: first.id });
check('revoking one secret stops only that one', rv.ok && (await token(id, secret)).status === 401 && (await token(id, s2.clientSecret)).status === 200, rv);
check('revoking it again is 404', (await admin('/api/admin/agent/credential/revoke', { id, credentialId: first.id })).status === 404);
check('another agent\'s secret cannot be revoked through this one', (await admin('/api/admin/agent/credential/revoke', { id: 'report-agent', credentialId: s2.credentialId })).status === 404);
const s3 = (await admin('/api/admin/agent/secret', { id, replace: true })).data;
check('regenerate with replace stops every older secret at once', (await token(id, s2.clientSecret)).status === 401 && (await token(id, s3.clientSecret)).status === 200);

// create without a secret, and status words
const bare = await admin('/api/admin/agent/create', { ...base, id: id + '-b', secret: false });
check('create without a secret shows no_secret', bare.ok && !bare.data.secret && bare.data.agent.status === 'no_secret', bare);
check('such an agent cannot get a token', (await token(id + '-b', 'x'.repeat(32))).error === 'invalid_client');
await admin('/api/admin/agent/secret', { id: id + '-b', days: 0 });
check('an agent with only an expired secret shows secret_expired', (await agentOf(id + '-b')).status === 'secret_expired');
await admin('/api/admin/agent', { id, active: false });
check('a disabled agent shows disabled', (await agentOf(id)).status === 'disabled');
await admin('/api/admin/agent', { id, active: true });
check('last used is set once a token was issued', !!(await agentOf(id)).lastUsedAt);

// audit
const sys = (await admin('/api/audit?channel=mcp_system')).data;
check('audit filter: system rows only', sys.length > 0 && sys.every((x) => x.channel === 'mcp_system' && x.principal_type === 'system'), sys[0]);
const mine = (await admin(`/api/audit?channel=mcp_system&agent=${id}`)).data;
check('audit filter: one agent', mine.length > 0 && mine.every((x) => x.agent_id === id));
check('audit filter: denied only', (await admin('/api/audit?denied=1')).data.every((x) => !x.allowed));
check('audit filter: web rows exclude agents', (await admin('/api/audit?channel=web_ui')).data.every((x) => x.channel === 'web_ui'));
check('audit limit is honoured and capped', (await admin('/api/audit?limit=3')).data.length === 3 && (await admin('/api/audit?limit=99999')).data.length <= 500);
check('a non-admin never sees system agent rows', (await bob('/api/audit?channel=mcp_system')).data.length === 0);
const web = (await admin('/api/audit?channel=web_ui&limit=200')).data;
check('create, update and secret changes are audited', ['agent:create', 'agent:update', 'agent:secret'].every((x) => web.some((w) => w.action === x && w.detail.includes(id))), web.slice(0, 5));
check('the audit trail holds no secret', ![secret, s2.clientSecret, s3.clientSecret].some((x) => JSON.stringify(web).includes(x) || JSON.stringify(sys).includes(x)));

// reset keeps what an admin made and restores the demo agents
await admin('/api/admin/agent/update', { id: 'pipeline-bot', owner: 'alice', dataScope: {} });
check('reset needs an admin', (await bob('/api/reset', {})).status === 403);
await admin('/api/reset', {});
const after = await agentOf('pipeline-bot');
check('reset restores the demo agent to its starting setup', after.owner === 'bob' && after.dataScope.accounts?.join() === 'Acme Corp,Globex,Initech', after);
check('reset keeps an agent the admin created, and its secret', !!(await agentOf(id)) && (await token(id, s3.clientSecret)).status === 200);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
