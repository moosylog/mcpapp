// System agent checks against a running Worker:  npx wrangler dev --local   then   npm run test:agents
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const BASE = process.env.BASE || 'http://localhost:8787';
let passed = 0, failed = 0;
const check = (name, cond, extra) => { cond ? passed++ : failed++; console.log(`${cond ? '  ok  ' : ' FAIL '} ${name}${cond ? '' : '  ' + JSON.stringify(extra ?? '').slice(0, 300)}`); };

const login = await fetch(BASE + '/login', { method: 'POST', redirect: 'manual', headers: { Origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=alice&password=demo1234' });
const cookie = login.headers.get('set-cookie').split(';')[0];
const api = async (path, body) => (await fetch(BASE + path, body ? { method: 'POST', headers: { cookie, Origin: BASE, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers: { cookie } })).json();
const secretFor = async (id, extra = {}) => (await api('/api/admin/agent/secret', { id, ...extra })).data.clientSecret;
const token = async (id, secret, params = {}) => {
  const res = await fetch(BASE + '/token', { method: 'POST', headers: { authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded', origin: 'http://client.example' }, body: new URLSearchParams({ grant_type: 'client_credentials', resource: BASE + '/mcp', ...params }) });
  return { status: res.status, headers: res.headers, ...(await res.json()) };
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

const meta = await (await fetch(BASE + '/.well-known/oauth-authorization-server')).json();
check('metadata advertises client_credentials with client_secret_basic', meta.grant_types_supported.includes('client_credentials') && meta.grant_types_supported.includes('authorization_code') && meta.token_endpoint_auth_methods_supported.includes('client_secret_basic'), meta);
const pre = await fetch(BASE + '/token', { method: 'OPTIONS', headers: { origin: 'http://client.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } });
check('browser preflight allows the Authorization header', /authorization|\*/i.test(pre.headers.get('access-control-allow-headers') ?? ''), [...pre.headers]);

const s1 = await secretFor('pipeline-bot', { replace: true });
let t = await token('pipeline-bot', s1);
check('pipeline-bot gets a 10 minute token and no refresh token', t.status === 200 && t.expires_in === 600 && !t.refresh_token && t.scope === 'crm:deals.read crm:deals.write', t);
check('token response has CORS', t.headers.get('access-control-allow-origin') === 'http://client.example');
let bad = await token('pipeline-bot', randomBytes(32).toString('hex'));
check('wrong secret is invalid_client', bad.status === 401 && bad.error === 'invalid_client', bad);
check('unknown client is invalid_client', (await token('nobody', s1)).error === 'invalid_client');
check('wrong resource is invalid_target', (await token('pipeline-bot', s1, { resource: 'https://other.example/mcp' })).error === 'invalid_target');
check('scope the agent does not hold is invalid_scope', (await token('pipeline-bot', s1, { scope: 'crm:contacts.read' })).error === 'invalid_scope');

const p = client(t.access_token);
const tools = await p.tools();
check('tools/list shows only usable tools', tools.join() === 'crm_summary,get_deal,list_deals,search_crm,update_deal,update_deal_stage,whoami_permissions', tools);
let r = await p.call('whoami_permissions');
check('whoami shows the system principal and owner', r.data.principalType === 'system' && r.data.agentId === 'pipeline-bot' && r.data.owner === 'bob', r.data);
r = await p.call('list_deals', { limit: 100 });
const accounts = [...new Set(r.data.items.map((d) => d.account))].sort();
check('list_deals is limited to the data scope', accounts.join() === 'Acme Corp,Globex,Initech', accounts);
r = await p.call('update_deal_stage', { id: 2, stage: 'Negotiation' });
check('in-scope stage change succeeds', !r.err, r.text);
r = await p.call('update_deal_stage', { id: 4, stage: 'Qualified' });
check('out-of-scope deal is denied', r.err && /data scope/.test(r.text), r.text);
r = await p.call('update_deal', { id: 2, account: 'Hooli' });
check('cannot move a deal out of scope', r.err && /data scope/.test(r.text), r.text);
r = await p.call('get_deal', { id: 1 });
check('scoped agent gets no tasks or notes with a deal', !r.data.tasks && !r.data.notes && !r.data.contact, r.data);
r = await p.call('crm_summary');
check('summary counts only in-scope deals', r.data.pipeline.by_stage.reduce((n, x) => n + x.count, 0) === 4, r.data);
r = await p.call('create_contact', { name: 'x' });
check('a hidden tool cannot be called', r.err, r.text);

const e = await token('enrichment-agent', await secretFor('enrichment-agent'));
const en = client(e.access_token);
check('enrichment-agent has contact read and create only', (await en.tools()).join() === 'bulk_create_contacts,create_contact,crm_summary,get_contact,list_contacts,search_crm,whoami_permissions', await en.tools());
r = await en.call('create_contact', { name: 'Agent Made', email: `a${Date.now()}@example.com`, account: 'Testco' });
check('enrichment-agent creates a contact', !r.err && r.data.via === 'mcp_system', r.text);
r = await en.call('create_contact', { name: 'x', owner_id: 'bob' });
check('agent cannot assign an owner', r.err && /only admins/.test(r.text), r.text);

const rep = client((await token('report-agent', await secretFor('report-agent'))).access_token);
r = await rep.call('list_deals');
check('report-agent sees masked emails', r.data.items.every((d) => !d.contact_email || d.contact_email.includes('***')), r.data);

check('disabled agent is refused', (await token('disabled-bot', await secretFor('disabled-bot'))).error === 'invalid_client');
check('expired agent is refused', (await token('expired-bot', await secretFor('expired-bot'))).error === 'invalid_client');
check('expired secret is refused', (await token('report-agent', await secretFor('report-agent', { days: 0 }))).error === 'invalid_client');

const s2 = await secretFor('pipeline-bot');
check('rotation: old and new secret both work', (await token('pipeline-bot', s1)).status === 200 && (await token('pipeline-bot', s2)).status === 200);
const s3 = await secretFor('pipeline-bot', { replace: true });
check('replace: old secrets stop working', (await token('pipeline-bot', s1)).status === 401 && (await token('pipeline-bot', s2)).status === 401);
check('replace: a live token from an old secret stops too', (await p.rpc('tools/list')).status === 401);
t = await token('pipeline-bot', s3);
await api('/api/admin/agent', { id: 'pipeline-bot', active: false });
check('disabling stops a live token', (await client(t.access_token).rpc('tools/list')).status === 401);
await api('/api/admin/agent', { id: 'pipeline-bot', active: true });
check('a made-up system token is rejected', (await client('crms_' + 'a'.repeat(64)).rpc('tools/list')).status === 401);

// Expiry and audience cannot be produced through the API, so write token records straight into the local KV.
if (/^http:\/\/localhost[:/]/.test(BASE + '/')) {
  const cred = (await api('/api/admin/agent/secret', { id: 'pipeline-bot' })).data.credentialId;
  const seeded = async (record) => {
    const tok = 'crms_' + randomBytes(32).toString('hex');
    const value = JSON.stringify({ kind: 'system', agentId: 'pipeline-bot', scopes: ['crm:deals.read'], credentialId: cred, tokenId: 'seeded', resource: BASE + '/mcp', expires: Date.now() + 600_000, ...record });
    execFileSync('npx', ['wrangler', 'kv', 'key', 'put', '--local', '--binding', 'OAUTH_KV', 'systoken:' + createHash('sha256').update(tok).digest('hex'), value], { stdio: 'ignore' });
    return (await client(tok).rpc('tools/list')).status;
  };
  const control = await seeded({});
  check('control: a seeded token record is accepted', control === 200, control);
  const old = await seeded({ expires: Date.now() - 1000 });
  check('an expired token is rejected', old === 401, old);
  const aud = await seeded({ resource: 'https://other.example/mcp' });
  check('a token for another audience is rejected', aud === 401, aud);
} else console.log(' skip  expired token and wrong audience (need the local KV)');

const audit = (await api('/api/state')).audit;
const row = audit.find((x) => x.agent_id === 'pipeline-bot' && x.action === 'deals:update' && !x.allowed);
check('audit records principal, agent, owner, credential and token', row && row.principal_type === 'system' && row.owner === 'bob' && row.credential_id && row.token_id && row.channel === 'mcp_system', row ?? audit[0]);
check('audit never holds a secret', ![s1, s2, s3].some((s) => JSON.stringify(audit).includes(s)));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
